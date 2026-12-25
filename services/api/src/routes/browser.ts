import { Router } from "express";
import { join, resolve } from "node:path";
import { query } from "../lib/db.js";
import { runBrowserTurn, requestBrowserCancel, SHOTS_DIR } from "../lib/browser-agent/agent.js";
import { stopBrowser } from "../lib/browser-agent/cdp.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();
const UUID_RE = /^[0-9a-f-]{36}$/i;

router.post("/v1/browser/sessions", async (req, res) => {
  const { title } = (req.body ?? {}) as { title?: string };
  try {
    const r = await query("INSERT INTO browser_sessions (title) VALUES ($1) RETURNING *", [(title && title.trim()) || "New session"]);
    res.status(201).json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/browser/sessions", async (_req, res) => {
  try {
    const r = await query(
      `SELECT id, title, status, model, created_at, updated_at, jsonb_array_length(messages) AS message_count
       FROM browser_sessions ORDER BY updated_at DESC LIMIT 50`,
    );
    res.json({ sessions: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/browser/sessions/:id", async (req, res) => {
  try {
    const r = await query("SELECT * FROM browser_sessions WHERE id = $1", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ session: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/browser/sessions/:id/message", async (req, res) => {
  const { content } = (req.body ?? {}) as { content?: string };
  if (!content || !content.trim()) { res.status(400).json({ error: "content is required" }); return; }
  try {
    const claimed = await query<{ id: string; title: string }>(
      "UPDATE browser_sessions SET status = 'running', updated_at = NOW() WHERE id = $1 AND status <> 'running' RETURNING id, title",
      [req.params.id],
    );
    if (claimed.rows.length === 0) {
      const exists = await query("SELECT 1 FROM browser_sessions WHERE id = $1", [req.params.id]);
      res.status(exists.rows.length ? 409 : 404).json({ error: exists.rows.length ? "The agent is already browsing; wait for it to finish." : "not found" });
      return;
    }
    if (claimed.rows[0].title === "New session") {
      await query("UPDATE browser_sessions SET title = $2 WHERE id = $1", [req.params.id, content.trim().slice(0, 80)]).catch(() => {});
    }
    void runBrowserTurn(req.params.id, content.trim()).catch((e) => logEvent("error", "browser-agent", `turn crashed: ${e}`));
    res.json({ started: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Stop a session: cancel any in-flight agent turn AND stop its Chromium
// container (frees memory/CPU - nothing consuming). Status -> 'stopped' (red).
router.post("/v1/browser/sessions/:id/stop", async (req, res) => {
  try {
    const exists = await query("SELECT 1 FROM browser_sessions WHERE id = $1", [req.params.id]);
    if (exists.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    requestBrowserCancel(req.params.id);
    await stopBrowser(req.params.id);
    await query("UPDATE browser_sessions SET status = 'stopped', updated_at = NOW() WHERE id = $1", [req.params.id]);
    logEvent("info", "browser-agent", `session ${req.params.id} stopped by user`);
    res.json({ ok: true, status: "stopped" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Resume a stopped session: mark it ready again (idle/yellow). The browser
// container is (re)started lazily on the next live-view attach or message.
router.post("/v1/browser/sessions/:id/resume", async (req, res) => {
  try {
    const r = await query(
      "UPDATE browser_sessions SET status = 'idle', error = NULL, updated_at = NOW() WHERE id = $1 AND status <> 'running' RETURNING id",
      [req.params.id],
    );
    if (r.rows.length === 0) {
      const exists = await query("SELECT 1 FROM browser_sessions WHERE id = $1", [req.params.id]);
      res.status(exists.rows.length ? 409 : 404).json({ error: exists.rows.length ? "already running" : "not found" });
      return;
    }
    res.json({ ok: true, status: "idle" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Screenshot files for the transcript. Path-safe: uuid dir + simple filename.
router.get("/v1/browser/sessions/:id/shot/:file", (req, res) => {
  const { id, file } = req.params;
  if (!UUID_RE.test(id) || !/^[0-9]+\.jpg$/.test(file)) { res.status(400).json({ error: "bad path" }); return; }
  const abs = resolve(join(SHOTS_DIR, id, file));
  if (!abs.startsWith(resolve(SHOTS_DIR))) { res.status(400).json({ error: "bad path" }); return; }
  res.sendFile(abs, (err) => { if (err && !res.headersSent) res.status(404).json({ error: "not found" }); });
});

// Delete the session AND its Chromium container.
router.delete("/v1/browser/sessions/:id", async (req, res) => {
  try {
    const r = await query("DELETE FROM browser_sessions WHERE id = $1 RETURNING id", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    await stopBrowser(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
