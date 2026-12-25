import express, { Router } from "express";
import { mkdir, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { query } from "../lib/db.js";
import { runTurn, sessionDirFor, rewindToCheckpoint, recordCheckpoint } from "../lib/code-agent/agent.js";
import { buildTree, readFileView, saveFile, deleteFile, placeUpload, sanitizeFilename, resolveInside } from "../lib/code-agent/files.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

const MAX_CODE_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Look up a session's workspace dir, or null when the session is unknown. */
async function sessionDir(sessionId: string): Promise<string | null> {
  const r = await query<{ workspace: string }>("SELECT workspace FROM code_sessions WHERE id = $1", [sessionId]);
  return r.rows.length ? sessionDirFor(r.rows[0].workspace) : null;
}

// GET /v1/code/sessions/:id/files - recursive workspace tree for the explorer.
router.get("/v1/code/sessions/:id/files", async (req, res) => {
  try {
    const dir = await sessionDir(req.params.id);
    if (!dir) { res.status(404).json({ error: "not found" }); return; }
    res.json(await buildTree(dir));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/code/sessions/:id/file?path= - file content for the viewer.
router.get("/v1/code/sessions/:id/file", async (req, res) => {
  const relPath = String(req.query.path ?? "");
  if (!relPath) { res.status(400).json({ error: "path is required" }); return; }
  try {
    const dir = await sessionDir(req.params.id);
    if (!dir) { res.status(404).json({ error: "not found" }); return; }
    res.json(await readFileView(dir, relPath));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes("ENOENT") ? 404 : 400).json({ error: msg });
  }
});

// POST /v1/code/sessions/:id/file - save an edit made in the viewer (checkpointed).
router.post("/v1/code/sessions/:id/file", async (req, res) => {
  const { path: relPath, content } = (req.body ?? {}) as { path?: string; content?: string };
  if (!relPath || typeof content !== "string") { res.status(400).json({ error: "path and content are required" }); return; }
  try {
    const dir = await sessionDir(req.params.id);
    if (!dir) { res.status(404).json({ error: "not found" }); return; }
    const { previous } = await saveFile(dir, relPath, content);
    await recordCheckpoint(req.params.id, relPath, previous, `${previous === null ? "Created" : "Edited"} ${relPath} (you)`);
    res.json({ saved: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/code/sessions/:id/file?path= - remove a file (checkpointed, rewindable).
router.delete("/v1/code/sessions/:id/file", async (req, res) => {
  const relPath = String(req.query.path ?? "");
  if (!relPath) { res.status(400).json({ error: "path is required" }); return; }
  try {
    const dir = await sessionDir(req.params.id);
    if (!dir) { res.status(404).json({ error: "not found" }); return; }
    const { previous } = await deleteFile(dir, relPath);
    if (previous !== null) {
      await recordCheckpoint(req.params.id, relPath, previous, `Deleted ${relPath} (you)`);
    }
    res.json({ deleted: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes("ENOENT") ? 404 : 400).json({ error: msg });
  }
});

// POST /v1/code/sessions/:id/upload - attach a file into the workspace.
// Raw-bytes upload (X-Filename, optional X-Path dir), the /v1/files pattern,
// so no multipart dependency is needed.
router.post(
  "/v1/code/sessions/:id/upload",
  express.raw({ type: () => true, limit: `${Math.ceil(MAX_CODE_UPLOAD_BYTES / (1024 * 1024))}mb` }),
  async (req, res) => {
    const data = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(data) || data.length === 0) { res.status(400).json({ error: "empty upload" }); return; }
    if (data.length > MAX_CODE_UPLOAD_BYTES) { res.status(413).json({ error: "file too large (25 MB max)" }); return; }
    const filename = sanitizeFilename(String(req.headers["x-filename"] ?? "upload"));
    const subdir = String(req.headers["x-path"] ?? "").replace(/^\/+/, "").trim();
    const relPath = subdir ? `${subdir}/${filename}` : filename;
    try {
      const dir = await sessionDir(req.params.id);
      if (!dir) { res.status(404).json({ error: "not found" }); return; }
      let previous: string | null = null;
      try { previous = await readFile(resolveInside(dir, relPath), "utf-8"); } catch { /* new file */ }
      await placeUpload(dir, relPath, data);
      await recordCheckpoint(req.params.id, relPath, previous, `Uploaded ${relPath}`);
      res.status(201).json({ path: relPath, size: data.length });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// GET /v1/code/sessions/:id/download?path= - download a workspace file.
router.get("/v1/code/sessions/:id/download", async (req, res) => {
  const relPath = String(req.query.path ?? "");
  if (!relPath) { res.status(400).json({ error: "path is required" }); return; }
  try {
    const dir = await sessionDir(req.params.id);
    if (!dir) { res.status(404).json({ error: "not found" }); return; }
    res.download(resolveInside(dir, relPath), basename(relPath));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PATCH /v1/code/sessions/:id - rename or switch the session's model.
router.patch("/v1/code/sessions/:id", async (req, res) => {
  const { title, model } = (req.body ?? {}) as { title?: string; model?: string | null };
  if (title === undefined && model === undefined) { res.status(400).json({ error: "nothing to update" }); return; }
  try {
    const r = await query(
      `UPDATE code_sessions SET
         title = COALESCE($2, title),
         model = CASE WHEN $3::boolean THEN $4 ELSE model END,
         updated_at = NOW()
       WHERE id = $1 RETURNING id, title, model`,
      [req.params.id, title?.trim() || null, model !== undefined, model === null || model === "" ? null : model ?? null],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ session: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/code/sessions/:id/checkpoints - the rewindable change history.
router.get("/v1/code/sessions/:id/checkpoints", async (req, res) => {
  try {
    const r = await query(
      `SELECT id, file_path, (prev_content IS NULL) AS created_file, label, created_at
         FROM code_checkpoints WHERE session_id = $1
        ORDER BY created_at DESC, id DESC LIMIT 100`,
      [req.params.id],
    );
    res.json({ checkpoints: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/code/sessions/:id/rewind - restore state to before a checkpoint.
router.post("/v1/code/sessions/:id/rewind", async (req, res) => {
  const { checkpoint_id } = (req.body ?? {}) as { checkpoint_id?: string };
  if (!checkpoint_id) { res.status(400).json({ error: "checkpoint_id is required" }); return; }
  try {
    const result = await rewindToCheckpoint(req.params.id, checkpoint_id);
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.includes("not found") ? 404 : msg.includes("wait for it") ? 409 : 500).json({ error: msg });
  }
});

// POST /v1/code/sessions - create a session (and its workspace folder).
router.post("/v1/code/sessions", async (req, res) => {
  const { title, workspace } = (req.body ?? {}) as { title?: string; workspace?: string };
  try {
    const id = crypto.randomUUID();
    const dir = (workspace && workspace.trim())
      ? workspace.trim().replace(/^\/+/, "")
      : `code/${id.slice(0, 8)}`;
    sessionDirFor(dir); // traversal check before insert
    await mkdir(sessionDirFor(dir), { recursive: true });
    const r = await query(
      "INSERT INTO code_sessions (id, title, workspace) VALUES ($1, $2, $3) RETURNING *",
      [id, (title && title.trim()) || "New session", dir],
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/code/sessions
router.get("/v1/code/sessions", async (_req, res) => {
  try {
    const r = await query(
      `SELECT id, title, workspace, status, model, created_at, updated_at,
              jsonb_array_length(messages) AS message_count
         FROM code_sessions ORDER BY updated_at DESC LIMIT 50`,
    );
    res.json({ sessions: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/code/sessions/:id - full transcript (the UI polls this while running).
router.get("/v1/code/sessions/:id", async (req, res) => {
  try {
    const r = await query("SELECT * FROM code_sessions WHERE id = $1", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ session: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/code/sessions/:id/message - one agent turn at a time per session.
router.post("/v1/code/sessions/:id/message", async (req, res) => {
  const { content } = (req.body ?? {}) as { content?: string };
  if (!content || !content.trim()) { res.status(400).json({ error: "content is required" }); return; }
  try {
    const claimed = await query<{ id: string; title: string }>(
      "UPDATE code_sessions SET status = 'running', updated_at = NOW() WHERE id = $1 AND status <> 'running' RETURNING id, title",
      [req.params.id],
    );
    if (claimed.rows.length === 0) {
      const exists = await query("SELECT 1 FROM code_sessions WHERE id = $1", [req.params.id]);
      res.status(exists.rows.length ? 409 : 404).json({ error: exists.rows.length ? "The agent is already working; wait for it to finish." : "not found" });
      return;
    }
    // First message names the session.
    if (claimed.rows[0].title === "New session") {
      await query("UPDATE code_sessions SET title = $2 WHERE id = $1", [req.params.id, content.trim().slice(0, 80)]).catch(() => {});
    }
    void runTurn(req.params.id, content.trim()).catch((e) => logEvent("error", "code-agent", `runTurn crashed: ${e}`));
    res.json({ started: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/code/sessions/:id - removes the session record (files stay in /workspace).
router.delete("/v1/code/sessions/:id", async (req, res) => {
  try {
    const r = await query("DELETE FROM code_sessions WHERE id = $1 RETURNING id", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
