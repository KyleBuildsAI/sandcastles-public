/**
 * Curator routes — the auto-organizer that files unfiled chat conversations
 * into project folders. See lib/curator.ts for the classification engine.
 *
 * Request bodies are validated against src/contracts/curator.ts schemas via
 * validateBody — the same schemas whose inferred types the dashboard imports,
 * so the payload shape is defined exactly once.
 */
import { Router } from "express";
import { query } from "../lib/db.js";
import { validateBody } from "../lib/validate.js";
import { CuratorScanRequest, CuratorApplyRequest, CuratorConfigUpdate } from "../contracts/curator.js";
import type { CuratorApplyRequestT, CuratorConfigUpdateT, CuratorScanRequestT } from "../contracts/curator.js";
import { scanAndSuggest, applyMove, getConfig, syncCuratorSchedule } from "../lib/curator.js";

const router = Router();

// POST /v1/curator/scan { apply?: boolean } — classify unfiled conversations.
// When apply=true, high-confidence matches (>= config threshold) are moved now.
router.post("/v1/curator/scan", validateBody(CuratorScanRequest), async (req, res) => {
  try {
    const { apply } = req.body as CuratorScanRequestT;
    const cfg = await getConfig();
    const result = await scanAndSuggest({ apply, threshold: cfg.confidence_threshold });
    if (apply) await query("UPDATE curator_config SET last_scan_at = NOW(), updated_at = NOW() WHERE id = 1");
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/curator/status — filed/unfiled counts, config, and the recent move log.
router.get("/v1/curator/status", async (_req, res) => {
  try {
    const [counts, folders, config, log] = await Promise.all([
      query<{ total: string; filed: string; unfiled: string }>(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE project_id IS NOT NULL) AS filed,
                COUNT(*) FILTER (WHERE project_id IS NULL) AS unfiled
           FROM conversations
          WHERE archived = false AND (metadata->>'source' IS DISTINCT FROM 'sandy-voice')`,
      ),
      query<{ count: string }>("SELECT COUNT(*) AS count FROM projects WHERE archived = false"),
      getConfig(),
      query<{ id: string; conversation_id: string; conversation_title: string | null; to_project_name: string | null; confidence: string | null; reason: string | null; auto: boolean; created_at: Date }>(
        `SELECT id, conversation_id, conversation_title, to_project_name, confidence, reason, auto, created_at
           FROM curator_log ORDER BY created_at DESC LIMIT 30`,
      ),
    ]);
    const c = counts.rows[0];
    res.json({
      counts: { total: +c.total, filed: +c.filed, unfiled: +c.unfiled, folders: +folders.rows[0].count },
      config,
      log: log.rows.map((r) => ({ ...r, confidence: r.confidence != null ? Number(r.confidence) : null })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/curator/apply — approve a single suggestion (move + log it as a
// user-approved move). UUID format is enforced by the contract schema.
router.post("/v1/curator/apply", validateBody(CuratorApplyRequest), async (req, res) => {
  const { conversation_id, project_id, reason, confidence } = req.body as CuratorApplyRequestT;
  try {
    const conv = await query<{ title: string | null }>("SELECT title FROM conversations WHERE id = $1", [conversation_id]);
    if (conv.rows.length === 0) { res.status(404).json({ error: "conversation not found" }); return; }
    const proj = await query<{ name: string }>("SELECT name FROM projects WHERE id = $1", [project_id]);
    if (proj.rows.length === 0) { res.status(400).json({ error: "project not found" }); return; }
    await applyMove({
      conversationId: conversation_id, title: conv.rows[0].title,
      toProjectId: project_id, toProjectName: proj.rows[0].name,
      confidence: confidence ?? 0, reason: reason || "Approved from Curator", auto: false,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET / PUT /v1/curator/config — the monitor settings.
router.get("/v1/curator/config", async (_req, res) => {
  try { res.json(await getConfig()); }
  catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
});

router.put("/v1/curator/config", validateBody(CuratorConfigUpdate), async (req, res) => {
  const b = req.body as CuratorConfigUpdateT;
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  if (typeof b.enabled === "boolean") { sets.push(`enabled = $${p++}`); params.push(b.enabled); }
  if (typeof b.auto_apply === "boolean") { sets.push(`auto_apply = $${p++}`); params.push(b.auto_apply); }
  if (typeof b.confidence_threshold === "number") { sets.push(`confidence_threshold = $${p++}`); params.push(b.confidence_threshold); }
  if (typeof b.interval_hours === "number") { sets.push(`interval_hours = $${p++}`); params.push(b.interval_hours); }
  sets.push("updated_at = NOW()");
  try {
    await query(`UPDATE curator_config SET ${sets.join(", ")} WHERE id = 1`, params);
    await syncCuratorSchedule(); // re-arm the monitor to match the new config
    res.json(await getConfig());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
