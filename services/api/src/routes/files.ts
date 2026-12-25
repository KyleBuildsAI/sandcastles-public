/**
 * Files - chat-attached uploads + project library.
 *
 * Routes:
 *   POST   /v1/files/upload                              raw bytes upload
 *   GET    /v1/files/:id                                 metadata
 *   GET    /v1/files/:id/serve                           bytes
 *   DELETE /v1/files/:id                                 unlink + remove storage if no other refs
 *   GET    /v1/conversations/:id/files                   list chat-scoped + linked-via-message files
 *   GET    /v1/projects/:id/files                        list project-scoped files
 *   POST   /v1/projects/:id/files/:fileId                promote a chat file to project scope
 *   DELETE /v1/projects/:id/files/:fileId                detach from project (back to chat scope)
 *
 * Upload uses express.raw - same pattern as the meeting audio route.
 * The client sends bytes with X-Filename / X-Conversation-Id / X-Project-Id
 * headers. No new dependency is needed; multipart parsing isn't required
 * because the chat composer always uploads one file per request.
 */
import { Router } from "express";
import express from "express";
import { join, resolve, extname, dirname } from "node:path";
import { mkdir, writeFile, readFile, stat, unlink } from "node:fs/promises";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { fireFileUploadedTriggers } from "../lib/workflows/file-trigger-fire.js";
import {
  extractFile, ALLOWED_MIME, MAX_UPLOAD_BYTES, resolveMime,
} from "../lib/files/extract.js";

const router = Router();

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const FILES_DIR = join(WORKSPACE_DIR, "files");

interface FileRow {
  id: string;
  conversation_id: string | null;
  project_id: string | null;
  original_filename: string;
  stored_filename: string;
  mime_type: string;
  file_extension: string | null;
  size_bytes: number | string;
  storage_path: string;
  scope: "chat" | "project" | "library";
  status: string;
  extracted_text_path: string | null;
  extracted_text_preview: string | null;
  metadata: Record<string, unknown>;
  created_by: string;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

const SAFE_NAME_RE = /[^a-zA-Z0-9._\- ]+/g;
function sanitizeFilename(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "file";
  const cleaned = base.replace(SAFE_NAME_RE, "_").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "file";
}

function ymdPath(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}/${m}`;
}

function safeJoin(base: string, rel: string): string | null {
  const candidate = resolve(base, rel.replace(/^\/+/, ""));
  const baseR = resolve(base);
  if (!candidate.startsWith(baseR + "/") && candidate !== baseR) return null;
  return candidate;
}

router.post(
  "/v1/files/upload",
  express.raw({ type: () => true, limit: `${Math.ceil(MAX_UPLOAD_BYTES / (1024 * 1024))}mb` }),
  async (req, res) => {
    const buf = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ error: "Empty upload" });
      return;
    }
    if (buf.length > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: `File too large. Max ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.` });
      return;
    }
    const original = sanitizeFilename(String(req.headers["x-filename"] ?? "upload"));
    // Browsers send application/octet-stream for files the OS lacks
    // a mime registration for (.md, .ts, .py, .rs, etc.). resolveMime
    // re-derives a real type from the extension before we extract.
    const rawMime = String(req.headers["content-type"] ?? "application/octet-stream");
    const mime = resolveMime(rawMime, original);
    if (!ALLOWED_MIME.has(mime) && !mime.startsWith("text/") && !mime.startsWith("image/")) {
      res.status(415).json({ error: `Unsupported file type: ${mime}` });
      return;
    }
    const ext = extname(original).slice(1).toLowerCase() || guessExt(mime);
    const conversation_id = pickUuid(req.headers["x-conversation-id"]);
    const project_id = pickUuid(req.headers["x-project-id"]);
    const scopeHdr = String(req.headers["x-scope"] ?? "chat").toLowerCase();
    const scope = (scopeHdr === "project" || scopeHdr === "library") ? scopeHdr : "chat";

    try {
      const now = new Date();
      const subdir = ymdPath(now);
      const dir = join(FILES_DIR, subdir);
      await mkdir(dir, { recursive: true });

      // Stored filename: <id>__<original>. The id makes collisions
      // impossible and lets us look up the row from the path if needed.
      // We need the id BEFORE writing; insert with a placeholder path,
      // then update.
      const insertResult = await query<FileRow>(
        `INSERT INTO files (
           conversation_id, project_id,
           original_filename, stored_filename, mime_type, file_extension,
           size_bytes, storage_path, scope, status
         ) VALUES ($1,$2,$3,'__pending__',$4,$5,$6,'__pending__',$7,'uploading')
         RETURNING *`,
        [conversation_id, project_id, original, mime, ext || null, buf.length, scope],
      );
      const row = insertResult.rows[0];
      const stored = `${row.id}__${original}`;
      const relPath = `files/${subdir}/${stored}`;
      const absPath = join(WORKSPACE_DIR, relPath);
      await writeFile(absPath, buf);

      // Extract text in-process. For first-pass formats this is fast
      // enough that doing it sync keeps the route simple. Heavy
      // formats are stubbed and return immediately.
      const ext_result = await extractFile(absPath, mime);

      // Persist preview (and full text if it fits) to a sibling file.
      let extractedPath: string | null = null;
      if (ext_result.full_text && ext_result.full_text.length > 0) {
        const txtPath = `files/${subdir}/${row.id}.extracted.txt`;
        const abs = join(WORKSPACE_DIR, txtPath);
        await writeFile(abs, ext_result.full_text, "utf8");
        extractedPath = txtPath;
      }

      const updated = await query<FileRow>(
        `UPDATE files
            SET stored_filename = $1, storage_path = $2,
                status = $3, extracted_text_path = $4,
                extracted_text_preview = $5, metadata = $6,
                error_message = $7, updated_at = NOW()
          WHERE id = $8
          RETURNING *`,
        [stored, relPath,
         ext_result.status, extractedPath,
         ext_result.preview, JSON.stringify(ext_result.metadata),
         ext_result.error ?? null, row.id],
      );
      const finalRow = updated.rows[0];
      fireFileUploadedTriggers({
        fileId: finalRow.id,
        originalFilename: finalRow.original_filename,
        storedFilename: finalRow.stored_filename,
        storagePath: finalRow.storage_path,
        mimeType: finalRow.mime_type,
        sizeBytes: typeof finalRow.size_bytes === "string" ? parseInt(finalRow.size_bytes, 10) : finalRow.size_bytes,
        scope: finalRow.scope,
        conversationId: finalRow.conversation_id,
        projectId: finalRow.project_id,
      }).catch(() => undefined);
      res.status(201).json({ file: finalRow });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

router.get("/v1/files/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const r = await query<FileRow>(`SELECT * FROM files WHERE id = $1 AND status != 'deleted'`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ file: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/files/:id/serve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).send("Invalid id"); return; }
  try {
    const r = await query<FileRow>(`SELECT * FROM files WHERE id = $1 AND status != 'deleted'`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).send("Not found"); return; }
    const f = r.rows[0];
    const abs = safeJoin(WORKSPACE_DIR, f.storage_path);
    if (!abs) { res.status(403).send("Forbidden"); return; }
    try {
      const s = await stat(abs);
      if (!s.isFile()) { res.status(404).send("Missing"); return; }
      res.setHeader("Content-Type", f.mime_type);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Disposition", `inline; filename="${f.original_filename}"`);
      // Uploaded files are immutable per id (the bytes for a file id never
      // change), so the browser can cache the preview hard and never
      // re-download it. This is what makes Library thumbnails load instantly
      // on revisit instead of re-fetching every file every time.
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      res.setHeader("Last-Modified", s.mtime.toUTCString());
      // Conditional revalidation: honor If-Modified-Since with a cheap 304.
      const ims = req.headers["if-modified-since"];
      if (ims && new Date(ims).getTime() >= Math.floor(s.mtime.getTime() / 1000) * 1000) {
        res.status(304).end();
        return;
      }
      const buf = await readFile(abs);
      res.send(buf);
    } catch {
      res.status(404).send("File missing on disk");
    }
  } catch (err) {
    res.status(500).send(err instanceof Error ? err.message : String(err));
  }
});

router.delete("/v1/files/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const r = await query<FileRow>(`SELECT * FROM files WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Not found" }); return; }
    const f = r.rows[0];
    // If the file is still referenced by a message, soft-delete; the
    // bytes stay on disk so historic messages still render. Hard
    // delete only when no message_attachments rows remain.
    const refs = await query<{ count: string }>(
      `SELECT count(*) FROM message_attachments WHERE file_id = $1`, [f.id],
    );
    const refCount = parseInt(refs.rows[0].count, 10);
    if (refCount > 0) {
      await query(`UPDATE files SET status = 'deleted', updated_at = NOW() WHERE id = $1`, [f.id]);
      res.json({ deleted: true, mode: "soft", references: refCount });
      return;
    }
    // Hard delete: remove the bytes.
    const abs = safeJoin(WORKSPACE_DIR, f.storage_path);
    if (abs) { try { await unlink(abs); } catch { /* already gone */ } }
    if (f.extracted_text_path) {
      const t = safeJoin(WORKSPACE_DIR, f.extracted_text_path);
      if (t) { try { await unlink(t); } catch { /* */ } }
    }
    await query(`DELETE FROM files WHERE id = $1`, [f.id]);
    res.json({ deleted: true, mode: "hard" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/conversations/:id/files", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    // Files referenced by ANY message in this conversation, plus
    // files explicitly conversation_id = :id (e.g. uploaded but not
    // yet sent). De-dup by id.
    const r = await query<FileRow>(
      `SELECT DISTINCT f.* FROM files f
         LEFT JOIN message_attachments ma ON ma.file_id = f.id
         LEFT JOIN messages m ON m.id = ma.message_id
        WHERE f.status != 'deleted'
          AND (f.conversation_id = $1 OR m.conversation_id = $1)
        ORDER BY f.created_at DESC`,
      [req.params.id],
    );
    res.json({ files: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/projects/:id/files", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const r = await query<FileRow>(
      `SELECT * FROM files WHERE project_id = $1 AND status != 'deleted'
         ORDER BY created_at DESC`,
      [req.params.id],
    );
    res.json({ files: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/projects/:id/files/:fileId", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id) || !UUID_REGEX.test(req.params.fileId)) {
    res.status(400).json({ error: "Invalid id" }); return;
  }
  try {
    // Verify project exists.
    const p = await query<{ id: string }>(`SELECT id FROM projects WHERE id = $1`, [req.params.id]);
    if (p.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    const upd = await query<FileRow>(
      `UPDATE files SET project_id = $1, scope = 'project', updated_at = NOW()
        WHERE id = $2 AND status != 'deleted'
        RETURNING *`,
      [req.params.id, req.params.fileId],
    );
    if (upd.rows.length === 0) { res.status(404).json({ error: "File not found" }); return; }
    res.json({ file: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/projects/:id/files/:fileId", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id) || !UUID_REGEX.test(req.params.fileId)) {
    res.status(400).json({ error: "Invalid id" }); return;
  }
  try {
    const upd = await query<FileRow>(
      `UPDATE files SET project_id = NULL, scope = 'chat', updated_at = NOW()
        WHERE id = $1 AND project_id = $2
        RETURNING *`,
      [req.params.fileId, req.params.id],
    );
    if (upd.rows.length === 0) { res.status(404).json({ error: "File not in project" }); return; }
    res.json({ file: upd.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

function pickUuid(h: string | string[] | undefined): string | null {
  const v = Array.isArray(h) ? h[0] : h;
  if (typeof v !== "string") return null;
  return UUID_REGEX.test(v) ? v : null;
}
function guessExt(mime: string): string {
  if (mime === "application/pdf") return "pdf";
  if (mime === "application/json") return "json";
  if (mime.startsWith("text/")) return mime.slice(5).split(";")[0];
  if (mime.startsWith("image/")) return mime.slice(6).split(";")[0].replace("jpeg", "jpg");
  return "bin";
}

void dirname;
export default router;
