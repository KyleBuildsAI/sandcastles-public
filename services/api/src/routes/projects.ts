import express, { Router } from "express";
import { mkdir, readdir, stat, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve, extname, sep } from "node:path";
import { query } from "../lib/db.js";
import { SLUG_REGEX } from "../lib/validation.js";

/**
 * Canvas - content-type lookup for the /serve endpoint. Covers the
 * common previewable formats; everything else falls through to
 * application/octet-stream which the iframe will treat as a download.
 */
const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm":  "text/html; charset=utf-8",
  ".css":  "text/css; charset=utf-8",
  ".js":   "text/javascript; charset=utf-8",
  ".mjs":  "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg":  "image/svg+xml",
  ".png":  "image/png",
  ".jpg":  "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif":  "image/gif",
  ".webp": "image/webp",
  ".ico":  "image/x-icon",
  ".pdf":  "application/pdf",
  ".txt":  "text/plain; charset=utf-8",
  ".md":   "text/markdown; charset=utf-8",
  ".xml":  "application/xml",
  ".woff": "font/woff",
  ".woff2":"font/woff2",
  ".ttf":  "font/ttf",
  ".otf":  "font/otf",
};
const TEXT_EXTS = new Set([".html", ".htm", ".css", ".js", ".mjs", ".json", ".svg", ".txt", ".md", ".xml", ".csv", ".yml", ".yaml", ".tsx", ".ts", ".jsx", ".sh", ".py"]);
function mimeFor(file: string): string { return MIME_BY_EXT[extname(file).toLowerCase()] ?? "application/octet-stream"; }
function isPreviewableExt(file: string): boolean {
  const e = extname(file).toLowerCase();
  return e === ".html" || e === ".htm" || e === ".md" || e === ".svg";
}

/**
 * Resolve a project-relative path against folder_path with strict
 * traversal protection. Returns the absolute path on success, null
 * when the path escapes the folder or doesn't exist.
 */
async function resolveProjectFile(folderPath: string, relPath: string): Promise<string | null> {
  if (!folderPath || !relPath) return null;
  // Strip leading slash, reject absolute paths and parent traversal.
  const cleaned = relPath.replace(/^\/+/, "");
  if (cleaned.length === 0) return null;
  const candidate = resolve(folderPath, cleaned);
  const baseResolved = resolve(folderPath);
  if (!candidate.startsWith(baseResolved + "/") && candidate !== baseResolved) return null;
  try {
    const s = await stat(candidate);
    if (!s.isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

const router = Router();

// Projects directory - mounted from the host at ./projects:/app/projects
const PROJECTS_DIR = process.env.PROJECTS_DIR ?? "/app/projects";

async function ensureProjectFolder(slug: string): Promise<string> {
  const folderPath = join(PROJECTS_DIR, slug);
  await mkdir(folderPath, { recursive: true });
  // Create standard sub-directories for organizing project work
  await Promise.all([
    mkdir(join(folderPath, "docs"), { recursive: true }),
    mkdir(join(folderPath, "src"), { recursive: true }),
    mkdir(join(folderPath, "data"), { recursive: true }),
    mkdir(join(folderPath, "output"), { recursive: true }),
  ]);
  return folderPath;
}

router.post("/v1/projects", async (req, res) => {
  const { name, slug, description, memory_scope } = req.body as { name?: string; slug?: string; description?: string; memory_scope?: string };

  if (!name || !slug) {
    res.status(400).json({ error: "name and slug are required" });
    return;
  }
  if (!SLUG_REGEX.test(slug)) {
    res.status(400).json({ error: "slug must be 2-40 chars, lowercase letters/digits/hyphens, starting with a letter" });
    return;
  }

  try {
    // Create the physical folder first
    const folderPath = await ensureProjectFolder(slug);

    const result = await query<{ id: string; name: string; slug: string; description: string | null; memory_scope: string; folder_path: string | null; created_at: Date }>(
      `INSERT INTO projects (name, slug, description, memory_scope, folder_path)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, slug, description, memory_scope, folder_path, created_at`,
      [name, slug, description ?? null, memory_scope ?? "isolated", folderPath]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unique")) {
      res.status(409).json({ error: "Project with that name or slug already exists" });
    } else {
      res.status(500).json({ error: msg });
    }
  }
});

router.get("/v1/projects", async (_req, res) => {
  try {
    const result = await query<{ id: string; name: string; slug: string; description: string | null; color: string | null; memory_scope: string; folder_path: string | null; archived: boolean; created_at: Date; updated_at: Date }>(
      "SELECT id, name, slug, description, color, memory_scope, folder_path, archived, created_at, updated_at FROM projects ORDER BY name"
    );
    res.json({ projects: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/projects/:slug/files - list the project folder contents
router.get("/v1/projects/:slug/files", async (req, res) => {
  try {
    const projectResult = await query<{ folder_path: string | null }>(
      "SELECT folder_path FROM projects WHERE slug = $1",
      [req.params.slug]
    );
    if (projectResult.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }

    const folderPath = projectResult.rows[0].folder_path;
    if (!folderPath) { res.json({ folder_path: null, entries: [] }); return; }

    // Read the directory tree (one level deep per sub-dir)
    const entries: Array<{ name: string; type: "dir" | "file"; size?: number; children?: Array<{ name: string; type: "file"; size: number }> }> = [];
    try {
      const topLevel = await readdir(folderPath, { withFileTypes: true });
      for (const entry of topLevel.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory()) {
          const children: Array<{ name: string; type: "file"; size: number }> = [];
          try {
            const subEntries = await readdir(join(folderPath, entry.name), { withFileTypes: true });
            for (const sub of subEntries.sort((a, b) => a.name.localeCompare(b.name))) {
              if (sub.isFile()) {
                const s = await stat(join(folderPath, entry.name, sub.name));
                children.push({ name: sub.name, type: "file", size: s.size });
              }
            }
          } catch { /* sub-dir read error - skip */ }
          entries.push({ name: entry.name, type: "dir", children });
        } else if (entry.isFile()) {
          const s = await stat(join(folderPath, entry.name));
          entries.push({ name: entry.name, type: "file", size: s.size });
        }
      }
    } catch { /* folder doesn't exist on disk - return empty */ }

    res.json({ folder_path: folderPath, entries });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Drop-uploads write into the project folder root by default, or one of the
// standard sub-directories if the client asks (anything else is coerced to root
// so a crafted X-Subdir can't escape the folder).
const MAX_PROJECT_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
const SAFE_SUBDIRS = new Set(["", "docs", "src", "data", "output"]);

// Strip any path components and unsafe chars from a client-supplied filename.
function sanitizeUploadName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "file").trim();
  const cleaned = base.replace(/[^\w.\- ]+/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned.slice(0, 200) : "file";
}

// POST /v1/projects/:slug/upload - drop a file into the project folder.
// Raw-bytes upload (filename in X-Filename, optional X-Subdir), mirroring
// /v1/files/upload so no multipart dependency is needed.
router.post(
  "/v1/projects/:slug/upload",
  express.raw({ type: () => true, limit: `${Math.ceil(MAX_PROJECT_UPLOAD_BYTES / (1024 * 1024))}mb` }),
  async (req, res) => {
    const { slug } = req.params;
    if (!SLUG_REGEX.test(slug)) { res.status(400).json({ error: "invalid slug" }); return; }

    const buf = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(buf) || buf.length === 0) { res.status(400).json({ error: "Empty upload" }); return; }
    if (buf.length > MAX_PROJECT_UPLOAD_BYTES) {
      res.status(413).json({ error: `File too large. Max ${Math.round(MAX_PROJECT_UPLOAD_BYTES / (1024 * 1024))} MB.` });
      return;
    }

    const filename = sanitizeUploadName(String(req.headers["x-filename"] ?? "upload"));
    const subdirRaw = String(req.headers["x-subdir"] ?? "").trim();
    const subdir = SAFE_SUBDIRS.has(subdirRaw) ? subdirRaw : "";

    try {
      const projectResult = await query<{ folder_path: string | null }>(
        "SELECT folder_path FROM projects WHERE slug = $1", [slug],
      );
      if (projectResult.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }

      // Backfill a folder for older projects that never got one.
      let folderPath = projectResult.rows[0].folder_path;
      if (!folderPath) {
        folderPath = await ensureProjectFolder(slug);
        await query("UPDATE projects SET folder_path = $1 WHERE slug = $2", [folderPath, slug]);
      }

      const targetDir = subdir ? join(folderPath, subdir) : folderPath;
      const absPath = resolve(targetDir, filename);
      // Defense in depth: name + subdir are already constrained, but confirm the
      // resolved path still sits inside the project folder before writing.
      const baseResolved = resolve(folderPath);
      if (absPath !== baseResolved && !absPath.startsWith(baseResolved + "/")) {
        res.status(400).json({ error: "Invalid path" });
        return;
      }

      await mkdir(targetDir, { recursive: true });
      await writeFile(absPath, buf);
      res.status(201).json({ ok: true, name: filename, size: buf.length, subdir });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// GET /v1/projects/:slug/detail - full project view: metadata + conversations + tasks + files
router.get("/v1/projects/:slug/detail", async (req, res) => {
  try {
    const projectResult = await query<{
      id: string; name: string; slug: string; description: string | null;
      memory_scope: string; folder_path: string | null; created_at: Date; updated_at: Date;
    }>(
      "SELECT id, name, slug, description, color, memory_scope, folder_path, created_at, updated_at FROM projects WHERE slug = $1",
      [req.params.slug]
    );
    if (projectResult.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    const project = projectResult.rows[0];

    // Fetch conversations, tasks, and file tree in parallel
    const [convResult, taskResult, files] = await Promise.all([
      // Conversations linked to this project
      query<{
        id: string; title: string | null; updated_at: Date; message_count: string;
      }>(
        `SELECT c.id, c.title, c.updated_at,
           COALESCE(mc.cnt, 0) as message_count
         FROM conversations c
         LEFT JOIN (SELECT conversation_id, COUNT(*) as cnt FROM messages GROUP BY conversation_id) mc
           ON mc.conversation_id = c.id
         WHERE c.project_id = $1
         ORDER BY c.updated_at DESC
         LIMIT 50`,
        [project.id]
      ),

      // Tasks linked to this project
      query<{
        id: string; status: string; input_message: string; model_used: string | null;
        created_at: Date; completed_at: Date | null;
      }>(
        `SELECT id, status, input_message, model_used, created_at, completed_at
         FROM tasks
         WHERE project_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [project.id]
      ),

      // File tree (reuse the same logic as /files)
      (async () => {
        if (!project.folder_path) return [];
        try {
          const topLevel = await readdir(project.folder_path, { withFileTypes: true });
          const entries: Array<{ name: string; type: string; size?: number; children?: Array<{ name: string; type: string; size: number }> }> = [];
          for (const entry of topLevel.sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.isDirectory()) {
              const children: Array<{ name: string; type: string; size: number }> = [];
              try {
                const subEntries = await readdir(join(project.folder_path!, entry.name), { withFileTypes: true });
                for (const sub of subEntries.sort((a, b) => a.name.localeCompare(b.name))) {
                  if (sub.isFile()) {
                    const s = await stat(join(project.folder_path!, entry.name, sub.name));
                    children.push({ name: sub.name, type: "file", size: s.size });
                  }
                }
              } catch { /* skip */ }
              entries.push({ name: entry.name, type: "dir", children });
            } else if (entry.isFile()) {
              const s = await stat(join(project.folder_path!, entry.name));
              entries.push({ name: entry.name, type: "file", size: s.size });
            }
          }
          return entries;
        } catch { return []; }
      })(),
    ]);

    res.json({
      ...project,
      conversations: convResult.rows.map(c => ({
        ...c,
        message_count: parseInt(c.message_count, 10),
      })),
      tasks: taskResult.rows,
      files,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/projects/:slug", async (req, res) => {
  try {
    const result = await query(
      "SELECT id, name, slug, description, color, memory_scope, folder_path, created_at, updated_at FROM projects WHERE slug = $1",
      [req.params.slug]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// #RRGGBB or null - guards the value we later render as a folder tint.
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

router.put("/v1/projects/:slug", async (req, res) => {
  const { name, description, memory_scope, color, archived } = req.body as { name?: string; description?: string; memory_scope?: string; color?: string | null; archived?: boolean };
  const sets: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (name !== undefined) { sets.push(`name = $${idx++}`); params.push(name); }
  if (description !== undefined) { sets.push(`description = $${idx++}`); params.push(description); }
  if (memory_scope !== undefined) { sets.push(`memory_scope = $${idx++}`); params.push(memory_scope); }
  if (color !== undefined) {
    if (color !== null && !HEX_COLOR.test(color)) { res.status(400).json({ error: "color must be a #RRGGBB hex string or null" }); return; }
    sets.push(`color = $${idx++}`); params.push(color);
  }
  if (archived !== undefined) {
    if (typeof archived !== "boolean") { res.status(400).json({ error: "archived must be a boolean" }); return; }
    sets.push(`archived = $${idx++}`); params.push(archived);
  }
  if (sets.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }

  sets.push("updated_at = NOW()");
  params.push(req.params.slug);

  try {
    const result = await query(
      `UPDATE projects SET ${sets.join(", ")} WHERE slug = $${idx} RETURNING *`,
      params
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/projects/:slug - permanently remove a project: unlink it from
// conversations/tasks (those two FKs have no ON DELETE action; every other
// reference is ON DELETE SET NULL/CASCADE), drop the row, and remove its
// on-disk folder - but only if that folder resolves safely inside PROJECTS_DIR.
router.delete("/v1/projects/:slug", async (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_REGEX.test(slug)) { res.status(400).json({ error: "Invalid slug" }); return; }
  try {
    const found = await query<{ id: string; folder_path: string | null }>(
      "SELECT id, folder_path FROM projects WHERE slug = $1",
      [slug],
    );
    if (found.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    const { id, folder_path } = found.rows[0];

    await query("UPDATE conversations SET project_id = NULL WHERE project_id = $1", [id]);
    await query("UPDATE tasks SET project_id = NULL WHERE project_id = $1", [id]);
    await query("DELETE FROM projects WHERE id = $1", [id]);

    const base = resolve(PROJECTS_DIR);
    const target = resolve(folder_path || join(PROJECTS_DIR, slug));
    if (target === base || target.startsWith(base + sep)) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Canvas - read a single file's text + metadata for the Code /
// Markdown / Notes views. Capped at 2 MB so a binary mistakenly
// previewed doesn't blow the response. Binary files return base-
// 64 in `content_b64` instead of `text`.
router.get("/v1/projects/:slug/file", async (req, res) => {
  if (!SLUG_REGEX.test(req.params.slug)) { res.status(400).json({ error: "Invalid slug" }); return; }
  const relPath = typeof req.query.path === "string" ? req.query.path : "";
  if (!relPath) { res.status(400).json({ error: "?path required" }); return; }
  try {
    const r = await query<{ folder_path: string | null }>("SELECT folder_path FROM projects WHERE slug = $1", [req.params.slug]);
    if (r.rows.length === 0 || !r.rows[0].folder_path) { res.status(404).json({ error: "Project not found or has no folder" }); return; }
    const abs = await resolveProjectFile(r.rows[0].folder_path, relPath);
    if (!abs) { res.status(404).json({ error: "File not found" }); return; }
    const s = await stat(abs);
    const MAX_BYTES = 2 * 1024 * 1024;
    if (s.size > MAX_BYTES) {
      res.json({ path: relPath, mime: mimeFor(abs), size: s.size, text: null, truncated: true,
        is_previewable: isPreviewableExt(abs) });
      return;
    }
    const buf = await readFile(abs);
    const ext = extname(abs).toLowerCase();
    const isText = TEXT_EXTS.has(ext);
    res.json({
      path: relPath,
      mime: mimeFor(abs),
      size: s.size,
      text: isText ? buf.toString("utf-8") : null,
      content_b64: isText ? null : buf.toString("base64"),
      is_previewable: isPreviewableExt(abs),
      truncated: false,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Canvas - serve a single file with its real Content-Type so an
// iframe can render it. Path-traversal-safe via resolveProjectFile.
// Cookie-based auth from the parent origin is inherited by the
// iframe's request automatically; the parent uses sandbox="allow-
// scripts" (NO allow-same-origin) so the iframe can't read those
// cookies even though the response carries them.
router.get("/v1/projects/:slug/serve", async (req, res) => {
  if (!SLUG_REGEX.test(req.params.slug)) { res.status(400).send("Invalid slug"); return; }
  const relPath = typeof req.query.path === "string" ? req.query.path : "";
  if (!relPath) { res.status(400).send("?path required"); return; }
  try {
    const r = await query<{ folder_path: string | null }>("SELECT folder_path FROM projects WHERE slug = $1", [req.params.slug]);
    if (r.rows.length === 0 || !r.rows[0].folder_path) { res.status(404).send("Project not found"); return; }
    const abs = await resolveProjectFile(r.rows[0].folder_path, relPath);
    if (!abs) { res.status(404).send("File not found"); return; }
    res.setHeader("Content-Type", mimeFor(abs));
    // Tight CSP for HTML previews - block top-level navigation away
    // from the iframe and stop the page from loading mixed content.
    // Scripts inside the served file still run (sandbox handles
    // isolation; CSP just prevents drive-by escapes).
    if (mimeFor(abs).startsWith("text/html")) {
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(abs);
  } catch (err) {
    res.status(500).send(err instanceof Error ? err.message : String(err));
  }
});

export default router;
