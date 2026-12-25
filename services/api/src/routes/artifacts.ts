/**
 * Artifacts - chat-attached Canvas data model.
 *
 * Routes:
 *   GET    /v1/conversations/:id/artifacts     list non-deleted artifacts
 *   POST   /v1/artifacts                       generic create (agent)
 *   POST   /v1/artifacts/from-action           create from chat plus-menu
 *   GET    /v1/artifacts/:id                   single + version chain
 *   PATCH  /v1/artifacts/:id                   update content/structured_data/title (versioning rules below)
 *   DELETE /v1/artifacts/:id                   soft-delete (status='deleted')
 *   GET    /v1/artifacts/:id/serve             raw bytes for iframe/preview
 *   POST   /v1/artifacts/:id/save-to-project   write current state into a project folder
 *   POST   /v1/artifacts/:id/export            render via exporters → save under canvas/exports/, return URL
 *   POST   /v1/artifacts/:id/audio             upload meeting audio (octet-stream)
 *
 * Versioning model (PATCH):
 *   - Title-only / metadata-only updates: in-place
 *     (status / error / title / autosave_enabled / last_saved_at).
 *   - structured_data updates (sheets / meetings) and content updates
 *     in workspace artifacts: in-place + bump last_saved_at.
 *     (Workspace artifacts autosave constantly - version explosions
 *      would be unusable. The user can request a snapshot via the
 *      future "Versions" button.)
 *   - Inline content changes for non-workspace types create a new
 *     row, mark parent superseded - same rules as 071.
 */

import { Router } from "express";
import { join, resolve, extname, basename, dirname } from "node:path";
import { stat, readFile, writeFile, mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import express from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import {
  classifyArtifact, mimeForArtifact,
} from "../lib/artifacts/classify.js";
import {
  exportArtifact, EXPORT_FORMATS, UnsupportedExportError,
  type ArtifactRowMin,
} from "../lib/artifacts/exporters.js";

const router = Router();

// Workspace files store. image_generate / doc artifacts created outside a
// project persist their bytes here and store a WORKSPACE_DIR-relative
// file_path (e.g. files/2026/05/<id>__name.png). Matches lib/tools/registry.ts.
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

interface Row {
  id: string;
  conversation_id: string;
  message_id: string | null;
  project_id: string | null;
  parent_folder_id: string | null;
  title: string;
  file_path: string | null;
  content: string | null;
  structured_data: unknown;
  source_file_path: string | null;
  artifact_type: string;
  mime_type: string | null;
  renderer_type: string;
  file_extension: string | null;
  export_paths: Record<string, string>;
  is_previewable: boolean;
  is_editable: boolean;
  auto_open_preference: string;
  is_saved_to_chat: boolean;
  is_saved_to_project: boolean;
  autosave_enabled: boolean;
  last_saved_at: Date | null;
  status: string;
  error_message: string | null;
  version: number;
  parent_artifact_id: string | null;
  version_note: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const WORKSPACE_TYPES = new Set(["document", "spreadsheet", "meeting_recording", "transcript", "notes"]);

const SAFE_FILENAME_RE = /[^a-zA-Z0-9._\- ]+/g;
function sanitizeFilename(name: string): string {
  const cleaned = name.replace(SAFE_FILENAME_RE, "_").trim() || "untitled";
  return cleaned.slice(0, 120);
}

function safeJoin(base: string, rel: string): string | null {
  const cleaned = rel.replace(/^\/+/, "");
  const candidate = resolve(base, cleaned);
  const baseResolved = resolve(base);
  if (!candidate.startsWith(baseResolved + "/") && candidate !== baseResolved) return null;
  return candidate;
}

router.get("/v1/conversations/:id/artifacts", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid conversation id" }); return; }
  try {
    const r = await query<Row>(
      `SELECT * FROM artifacts WHERE conversation_id = $1 AND status NOT IN ('superseded','deleted')
        ORDER BY created_at DESC`,
      [req.params.id],
    );
    res.json({ artifacts: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/artifacts/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  try {
    const r = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    let head = r.rows[0];
    while (head.status === "superseded") {
      const next = await query<Row>(`SELECT * FROM artifacts WHERE parent_artifact_id = $1 ORDER BY version DESC LIMIT 1`, [head.id]);
      if (next.rows.length === 0) break;
      head = next.rows[0];
    }
    const history: Row[] = [head];
    let cur = head;
    while (cur.parent_artifact_id) {
      const p = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [cur.parent_artifact_id]);
      if (p.rows.length === 0) break;
      history.push(p.rows[0]); cur = p.rows[0];
    }
    res.json({ artifact: head, history });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Generic create - agent / chat-extract path. Workspace types created
// via /v1/artifacts/from-action below.
router.post("/v1/artifacts", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const conversation_id = typeof body.conversation_id === "string" ? body.conversation_id : "";
  if (!UUID_REGEX.test(conversation_id)) { res.status(400).json({ error: "conversation_id (UUID) required" }); return; }
  const file_path = typeof body.file_path === "string" ? body.file_path : null;
  const content = typeof body.content === "string" ? body.content : null;
  const structured_data = body.structured_data ?? null;
  if (!file_path && !content && !structured_data) {
    res.status(400).json({ error: "Provide file_path, content, or structured_data" });
    return;
  }
  if (file_path && content) { res.status(400).json({ error: "Provide file_path OR content, not both" }); return; }
  const title = typeof body.title === "string" && body.title.trim().length > 0
    ? body.title.trim().slice(0, 200)
    : (file_path ? file_path.split("/").pop() ?? "Untitled" : "Inline artifact");
  const explicitType = typeof body.artifact_type === "string" ? body.artifact_type : undefined;
  const cls = classifyArtifact(file_path ?? "", content, explicitType);
  const message_id = typeof body.message_id === "string" && UUID_REGEX.test(body.message_id) ? body.message_id : null;
  const project_id = typeof body.project_id === "string" && UUID_REGEX.test(body.project_id) ? body.project_id : null;
  const created_by = (typeof body.created_by === "string" && ["agent","user","system"].includes(body.created_by)) ? body.created_by : "agent";
  const auto_open_preference = (typeof body.auto_open_preference === "string" && ["auto","button","none"].includes(body.auto_open_preference))
    ? body.auto_open_preference : cls.auto_open_preference;
  try {
    const r = await query<Row>(
      `INSERT INTO artifacts (
         conversation_id, message_id, project_id, title, file_path, content, structured_data,
         artifact_type, mime_type, renderer_type, is_previewable, is_editable,
         auto_open_preference, created_by, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'ready')
       RETURNING *`,
      [conversation_id, message_id, project_id, title, file_path, content,
       structured_data == null ? null : JSON.stringify(structured_data),
       cls.artifact_type, cls.mime_type, cls.renderer_type, cls.is_previewable,
       cls.is_editable, auto_open_preference, created_by],
    );
    res.status(201).json({ artifact: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Workspace creation: New Document / Spreadsheet / Meeting ────────

interface ActionPayload {
  conversation_id: string;
  action: "new_document" | "new_spreadsheet" | "new_meeting";
  title?: string;
  project_id?: string;
}

const ACTION_DEFAULTS: Record<ActionPayload["action"], {
  artifact_type: string; renderer_type: string; mime_type: string;
  default_title: string; structured: unknown; content: string | null;
  body_message: string;
}> = {
  new_document: {
    artifact_type: "document",
    renderer_type: "document",
    mime_type: "text/html; charset=utf-8",
    default_title: "Untitled Document",
    content: "",
    structured: null,
    body_message: "I've created a new blank document for you. You can start typing directly in Canvas, or ask me to help write or edit content.",
  },
  new_spreadsheet: {
    artifact_type: "spreadsheet",
    renderer_type: "spreadsheet",
    mime_type: "application/json; charset=utf-8",
    default_title: "Untitled Spreadsheet",
    content: null,
    structured: { cols: ["A", "B", "C", "D"], rows: Array.from({ length: 8 }, () => ["", "", "", ""]) },
    body_message: "I've created a new blank spreadsheet for you. You can start editing cells directly in Canvas, or ask me to help populate data.",
  },
  new_meeting: {
    artifact_type: "meeting_recording",
    renderer_type: "meeting",
    mime_type: "application/json; charset=utf-8",
    default_title: "Untitled Meeting",
    content: null,
    structured: { transcript: "", notes: "", summary: "", action_items: [] },
    body_message: "I've opened the meeting recorder. Click Record to begin, or paste a transcript below to generate notes, a summary, and action items.",
  },
};

router.post("/v1/artifacts/from-action", async (req, res) => {
  const body = (req.body ?? {}) as Partial<ActionPayload>;
  if (!body.action || !ACTION_DEFAULTS[body.action]) {
    res.status(400).json({ error: "action must be new_document, new_spreadsheet, or new_meeting" });
    return;
  }
  const project_id = typeof body.project_id === "string" && UUID_REGEX.test(body.project_id) ? body.project_id : null;
  const def = ACTION_DEFAULTS[body.action];
  const title = (typeof body.title === "string" && body.title.trim()) ? body.title.trim().slice(0, 200) : def.default_title;

  // Auto-create a conversation when the caller doesn't supply one -
  // lets the chat composer's "+ New Document/Spreadsheet/Meeting"
  // work on a brand-new (untitled) chat without the user having to
  // type a message first.
  let conversation_id = body.conversation_id;
  if (!conversation_id || !UUID_REGEX.test(conversation_id)) {
    try {
      const conv = await query<{ id: string }>(
        `INSERT INTO conversations (title, project_id) VALUES ($1, $2) RETURNING id`,
        [title, project_id],
      );
      conversation_id = conv.rows[0].id;
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
  }

  try {
    // Insert a system chat message so the artifact card has a parent.
    const { insertMessage } = await import("../lib/messages.js");
    const msgRow = await insertMessage({
      conversation_id,
      role: "assistant",
      content: def.body_message,
    });
    const message_id = msgRow.id;

    const art = await query<Row>(
      `INSERT INTO artifacts (
         conversation_id, message_id, project_id, title,
         content, structured_data,
         artifact_type, mime_type, renderer_type,
         is_previewable, is_editable, auto_open_preference,
         created_by, status, autosave_enabled
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,true,'auto','user','ready',true)
       RETURNING *`,
      [conversation_id, message_id, project_id, title,
       def.content,
       def.structured == null ? null : JSON.stringify(def.structured),
       def.artifact_type, def.mime_type, def.renderer_type],
    );

    res.status(201).json({ artifact: art.rows[0], message_id, conversation_id });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.patch("/v1/artifacts/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const newContent = typeof body.content === "string" ? body.content : null;
  const newStructured = body.structured_data !== undefined ? body.structured_data : undefined;
  const newFilePath = typeof body.file_path === "string" ? body.file_path : null;
  const newTitle = typeof body.title === "string" ? body.title.trim().slice(0, 200) : null;
  const versionNote = typeof body.version_note === "string" ? body.version_note.slice(0, 500) : null;
  const newStatus = typeof body.status === "string" && ["ready","error","pending","deleted"].includes(body.status) ? body.status : null;
  const newError = typeof body.error_message === "string" ? body.error_message.slice(0, 2000) : null;
  const autosaveEnabled = typeof body.autosave_enabled === "boolean" ? body.autosave_enabled : null;
  const isSavedToChat = typeof body.is_saved_to_chat === "boolean" ? body.is_saved_to_chat : null;
  if (newContent === null && newStructured === undefined && !newFilePath && !newTitle && !newStatus && !newError && autosaveEnabled === null && isSavedToChat === null) {
    res.status(400).json({ error: "no updatable fields supplied" });
    return;
  }
  try {
    const cur = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [req.params.id]);
    if (cur.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    const parent = cur.rows[0];

    // Workspace artifacts (document/spreadsheet/meeting) autosave in
    // place - versioning every keystroke would be unusable. Other
    // types follow the 071 versioning rules: content change = new row.
    const isWorkspace = WORKSPACE_TYPES.has(parent.artifact_type);
    const onlyMeta = newContent === null && newStructured === undefined && !newFilePath && !newTitle;

    if (isWorkspace || onlyMeta) {
      const sets: string[] = ["updated_at = NOW()"];
      const params: unknown[] = [];
      let i = 1;
      if (newTitle !== null)         { sets.push(`title = $${i++}`); params.push(newTitle); }
      if (newContent !== null)       { sets.push(`content = $${i++}`); params.push(newContent); }
      if (newStructured !== undefined) { sets.push(`structured_data = $${i++}`); params.push(newStructured == null ? null : JSON.stringify(newStructured)); }
      if (newStatus !== null)        { sets.push(`status = $${i++}`); params.push(newStatus); }
      if (newError !== null)         { sets.push(`error_message = $${i++}`); params.push(newError); }
      if (autosaveEnabled !== null)  { sets.push(`autosave_enabled = $${i++}`); params.push(autosaveEnabled); }
      if (isSavedToChat !== null)    { sets.push(`is_saved_to_chat = $${i++}`); params.push(isSavedToChat); }
      if (isWorkspace && (newContent !== null || newStructured !== undefined)) {
        sets.push(`last_saved_at = NOW()`);
      }
      params.push(req.params.id);
      const r = await query<Row>(
        `UPDATE artifacts SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`,
        params,
      );
      res.json({ artifact: r.rows[0] });
      return;
    }

    // Non-workspace content/title/path change → new version row.
    const fp = newFilePath ?? parent.file_path;
    const ct = newContent ?? parent.content;
    const cls = classifyArtifact(fp ?? "", newFilePath ? null : ct, parent.artifact_type);
    const r = await query<Row>(
      `INSERT INTO artifacts (
         conversation_id, message_id, project_id, title, file_path, content,
         artifact_type, mime_type, renderer_type, is_previewable, is_editable,
         auto_open_preference, created_by, status, version, parent_artifact_id, version_note
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ready',$14,$15,$16)
       RETURNING *`,
      [parent.conversation_id, parent.message_id, parent.project_id,
       newTitle ?? parent.title,
       newFilePath ?? (newContent ? null : parent.file_path),
       newContent ?? (newFilePath ? null : parent.content),
       cls.artifact_type, cls.mime_type, cls.renderer_type,
       cls.is_previewable, cls.is_editable, parent.auto_open_preference,
       parent.created_by,
       parent.version + 1, parent.id, versionNote],
    );
    await query(`UPDATE artifacts SET status = 'superseded', updated_at = NOW() WHERE id = $1`, [parent.id]);
    res.json({ artifact: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/artifacts/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  try {
    const r = await query(`UPDATE artifacts SET status = 'deleted', updated_at = NOW() WHERE id = $1 RETURNING id`, [req.params.id]);
    if (r.rowCount === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/artifacts/:id/serve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).send("Invalid artifact id"); return; }
  try {
    const r = await query<Row & { folder_path: string | null }>(
      `SELECT a.*, p.folder_path
         FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id
        WHERE a.id = $1`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).send("Artifact not found"); return; }
    const a = r.rows[0];
    const mime = a.mime_type ?? mimeForArtifact(a.file_path ?? a.title) ?? "text/plain; charset=utf-8";
    res.setHeader("Content-Type", mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Artifacts can be edited, so cache only briefly - enough to stop the
    // Library from re-fetching the same preview repeatedly, short enough that
    // an edit shows up quickly. The file-backed path below uses a longer,
    // mtime-based cache since generated files (images, etc.) are stable.
    res.setHeader("Cache-Control", "private, max-age=30");
    if (a.content !== null) {
      res.send(a.content);
      return;
    }
    if (a.structured_data != null) {
      res.send(JSON.stringify(a.structured_data));
      return;
    }
    if (!a.file_path) { res.status(404).send("Artifact has no body"); return; }
    // Project-backed artifacts resolve file_path against the project folder;
    // project-less ones (image_generate etc.) against the workspace files store.
    // The traversal guard below confines reads to whichever base is chosen.
    const base = a.folder_path ?? WORKSPACE_DIR;
    const cleaned = a.file_path.replace(/^\/+/, "");
    const candidate = resolve(base, cleaned);
    const baseResolved = resolve(base);
    if (!candidate.startsWith(baseResolved + "/") && candidate !== baseResolved) {
      res.status(403).send("Forbidden"); return;
    }
    try {
      const s = await stat(candidate);
      if (!s.isFile()) { res.status(404).send("Not a file"); return; }
      const total = s.size;
      // File-backed artifacts (generated images, saved files) are stable per
      // id - cache a day so Library previews load from cache on revisit.
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("Last-Modified", s.mtime.toUTCString());
      res.setHeader("Accept-Ranges", "bytes");
      // Range requests (needed for <video>/<audio> seeking).
      const range = req.headers.range;
      const m = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0;
        const end = m[2] ? parseInt(m[2], 10) : total - 1;
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
          res.status(416).setHeader("Content-Range", `bytes */${total}`);
          res.end();
          return;
        }
        const last = Math.min(end, total - 1);
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${last}/${total}`);
        res.setHeader("Content-Length", String(last - start + 1));
        createReadStream(candidate, { start, end: last }).pipe(res);
        return;
      }
      res.setHeader("Content-Length", String(total));
      createReadStream(candidate).pipe(res);
    } catch {
      res.status(404).send("File not found");
    }
  } catch (err) {
    res.status(500).send(err instanceof Error ? err.message : String(err));
  }
});

// ── Save to project folder ──────────────────────────────────────────

router.post("/v1/artifacts/:id/save-to-project", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const project_id = typeof body.project_id === "string" && UUID_REGEX.test(body.project_id) ? body.project_id : null;
  if (!project_id) { res.status(400).json({ error: "project_id (UUID) required" }); return; }
  // Optional sub-folder hint, e.g. 'documents', 'spreadsheets'.
  const folderHint = typeof body.folder === "string" ? body.folder : null;
  try {
    const arows = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [req.params.id]);
    if (arows.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    const a = arows.rows[0];

    const projRows = await query<{ folder_path: string | null }>(`SELECT folder_path FROM projects WHERE id = $1`, [project_id]);
    if (projRows.rows.length === 0 || !projRows.rows[0].folder_path) {
      res.status(404).json({ error: "Project not found or has no folder" });
      return;
    }
    const projectFolder = projRows.rows[0].folder_path;

    // Pick a sub-folder under canvas/ based on artifact type.
    const sub = folderHint
      ?? (a.artifact_type === "document"          ? "documents"
        : a.artifact_type === "spreadsheet"       ? "spreadsheets"
        : a.artifact_type === "meeting_recording" ? "meetings"
        : a.artifact_type === "transcript"        ? "meetings"
        : "documents");

    // Render canonical bytes for the artifact. Documents → md;
    // spreadsheets → csv; meetings → md. These are the "primary"
    // saved formats; per-format exports go in /exports/ via the
    // /export endpoint.
    let bytes: Buffer; let ext: string;
    if (a.artifact_type === "document") {
      ({ bytes, extension: ext } = await exportArtifact(toMin(a), "md"));
    } else if (a.artifact_type === "spreadsheet") {
      ({ bytes, extension: ext } = await exportArtifact(toMin(a), "csv"));
    } else if (a.artifact_type === "meeting_recording" || a.artifact_type === "transcript") {
      ({ bytes, extension: ext } = await exportArtifact(toMin(a), "md"));
    } else if (a.content !== null) {
      bytes = Buffer.from(a.content, "utf8");
      ext = (a.file_extension ?? extname(a.file_path ?? "").replace(/^\./, "")) || "txt";
    } else if (a.structured_data != null) {
      bytes = Buffer.from(JSON.stringify(a.structured_data, null, 2), "utf8");
      ext = "json";
    } else {
      res.status(400).json({ error: "Artifact has no body to save" });
      return;
    }

    const fileName = `${sanitizeFilename(a.title)}.${ext}`;
    const targetDir = safeJoin(projectFolder, `canvas/${sub}`);
    if (!targetDir) { res.status(400).json({ error: "Invalid folder path" }); return; }
    await mkdir(targetDir, { recursive: true });
    const targetPath = join(targetDir, fileName);
    await writeFile(targetPath, bytes);

    const relPath = targetPath.slice(projectFolder.length + 1);
    const updated = await query<Row>(
      `UPDATE artifacts SET project_id = $1, file_path = $2, file_extension = $3,
                            is_saved_to_project = true, last_saved_at = NOW(),
                            updated_at = NOW()
        WHERE id = $4 RETURNING *`,
      [project_id, relPath, ext, req.params.id],
    );
    res.json({ artifact: updated.rows[0], file_path: relPath, absolute_path: targetPath });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Export ────────────────────────────────────────────────────────

router.post("/v1/artifacts/:id/export", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const format = typeof body.format === "string" ? body.format.toLowerCase() : "";
  const persistToProject = body.persist === true;
  if (!format) { res.status(400).json({ error: "format required" }); return; }

  try {
    const arows = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [req.params.id]);
    if (arows.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    const a = arows.rows[0];

    let result;
    try {
      result = await exportArtifact(toMin(a), format);
    } catch (err) {
      if (err instanceof UnsupportedExportError) {
        res.status(400).json({ error: err.message, supported_formats: EXPORT_FORMATS[a.artifact_type] ?? [] });
        return;
      }
      throw err;
    }

    if (persistToProject) {
      // Persist alongside other exports under canvas/exports/.
      if (!a.project_id) { res.status(400).json({ error: "Cannot persist export - artifact has no project. Save it to a project first." }); return; }
      const projRows = await query<{ folder_path: string | null }>(`SELECT folder_path FROM projects WHERE id = $1`, [a.project_id]);
      const folderPath = projRows.rows[0]?.folder_path;
      if (!folderPath) { res.status(400).json({ error: "Project folder missing" }); return; }
      const dir = safeJoin(folderPath, "canvas/exports");
      if (!dir) { res.status(400).json({ error: "Invalid export path" }); return; }
      await mkdir(dir, { recursive: true });
      const fname = `${sanitizeFilename(a.title)}.${result.extension}`;
      const target = join(dir, fname);
      await writeFile(target, result.bytes);
      const rel = target.slice(folderPath.length + 1);
      const exportPaths = { ...(a.export_paths ?? {}), [format]: rel };
      await query(
        `UPDATE artifacts SET export_paths = $1, updated_at = NOW() WHERE id = $2`,
        [JSON.stringify(exportPaths), req.params.id],
      );
      res.json({ persisted: true, format, file_path: rel, mime: result.mime, size: result.bytes.length });
      return;
    }

    // Inline download: return bytes with disposition.
    res.setHeader("Content-Type", result.mime);
    res.setHeader("Content-Disposition", `attachment; filename="${sanitizeFilename(a.title)}.${result.extension}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(result.bytes);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Audio upload (meeting recorder) ────────────────────────────────

const RAW_AUDIO_LIMIT_MB = 50;

router.post(
  "/v1/artifacts/:id/audio",
  express.raw({ type: () => true, limit: `${RAW_AUDIO_LIMIT_MB}mb` }),
  async (req, res) => {
    if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
    const buf = req.body as Buffer;
    if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ error: "Empty audio body. POST audio/* bytes." });
      return;
    }
    const mime = req.headers["content-type"] ?? "audio/webm";
    const ext = String(mime).includes("ogg") ? "ogg"
              : String(mime).includes("mp4") ? "m4a"
              : String(mime).includes("mpeg") ? "mp3"
              : "webm";
    try {
      const arows = await query<Row>(`SELECT * FROM artifacts WHERE id = $1`, [req.params.id]);
      if (arows.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
      const a = arows.rows[0];
      if (!a.project_id) {
        res.status(400).json({
          error: "Audio upload requires a project. Save the meeting artifact to a project first.",
        });
        return;
      }
      const projRows = await query<{ folder_path: string | null }>(`SELECT folder_path FROM projects WHERE id = $1`, [a.project_id]);
      const folderPath = projRows.rows[0]?.folder_path;
      if (!folderPath) { res.status(400).json({ error: "Project folder missing" }); return; }
      const dir = safeJoin(folderPath, "canvas/meetings/audio");
      if (!dir) { res.status(400).json({ error: "Invalid path" }); return; }
      await mkdir(dir, { recursive: true });
      const fname = `${sanitizeFilename(a.title)}-${Date.now()}.${ext}`;
      const target = join(dir, fname);
      await writeFile(target, buf);
      const rel = target.slice(folderPath.length + 1);
      const sd = ((a.structured_data as Record<string, unknown>) ?? {});
      sd.audio_path = rel;
      sd.audio_mime = String(mime);
      sd.audio_size = buf.length;
      sd.recorded_at = sd.recorded_at ?? new Date().toISOString();
      const updated = await query<Row>(
        `UPDATE artifacts SET structured_data = $1, last_saved_at = NOW(), updated_at = NOW()
          WHERE id = $2 RETURNING *`,
        [JSON.stringify(sd), req.params.id],
      );
      res.json({ artifact: updated.rows[0], file_path: rel, size: buf.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// Quick lookup: list the formats available for a given artifact type.
router.get("/v1/artifacts/:id/exports", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid artifact id" }); return; }
  try {
    const r = await query<{ artifact_type: string; export_paths: Record<string, string> }>(
      `SELECT artifact_type, export_paths FROM artifacts WHERE id = $1`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "Artifact not found" }); return; }
    const t = r.rows[0].artifact_type;
    res.json({
      artifact_type: t,
      formats: EXPORT_FORMATS[t] ?? [],
      persisted: r.rows[0].export_paths ?? {},
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

function toMin(a: Row): ArtifactRowMin {
  return {
    id: a.id, title: a.title, artifact_type: a.artifact_type,
    content: a.content, structured_data: a.structured_data, mime_type: a.mime_type,
  };
}

export default router;

export { classifyArtifact };
void join; void extname; void basename; void dirname;
