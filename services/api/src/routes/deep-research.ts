import { Router } from "express";
import { query } from "../lib/db.js";
import { runDeepResearch } from "../lib/deep-research/pipeline.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

// POST /v1/deep-research - start a research run (fire-and-forget; poll the row).
router.post("/v1/deep-research", async (req, res) => {
  const { question, model, attachment_ids } = (req.body ?? {}) as { question?: string; model?: string; attachment_ids?: string[] };
  if (!question || typeof question !== "string" || question.trim().length < 8) {
    res.status(400).json({ error: "A research question of at least 8 characters is required." });
    return;
  }
  const attachmentIds = Array.isArray(attachment_ids) ? attachment_ids.filter((a) => typeof a === "string").slice(0, 20) : [];
  try {
    const inserted = await query<{ id: string }>(
      "INSERT INTO deep_research_runs (question, model, status, attachment_ids) VALUES ($1, $2, 'planning', $3::jsonb) RETURNING id",
      [question.trim().slice(0, 2000), model && model !== "auto" ? model : null, JSON.stringify(attachmentIds)],
    );
    const id = inserted.rows[0].id;
    void runDeepResearch(id).catch((e) => logEvent("error", "deep-research", `run ${id} crashed: ${e}`));
    res.status(201).json({ id, status: "planning" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/deep-research - recent runs (list view).
router.get("/v1/deep-research", async (_req, res) => {
  try {
    const r = await query(
      `SELECT id, question, title, status, sources_count, model, error, created_at, completed_at,
              jsonb_array_length(plan) AS sub_question_count
         FROM deep_research_runs ORDER BY created_at DESC LIMIT 50`,
    );
    res.json({ runs: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/deep-research/:id - full detail (status, plan, live progress, report).
router.get("/v1/deep-research/:id", async (req, res) => {
  try {
    const r = await query(
      `SELECT id, question, title, status, plan, sections, report, progress, sources_count,
              citations, model, error, created_at, updated_at, completed_at
         FROM deep_research_runs WHERE id = $1`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    // Sources grouped for the citations panel (capped so a 600-source run
    // doesn't bloat the poll response).
    const sources = await query(
      "SELECT sub_question, title, url, scraped FROM deep_research_sources WHERE run_id = $1 ORDER BY scraped DESC, created_at ASC LIMIT 600",
      [req.params.id],
    );
    res.json({ run: r.rows[0], sources: sources.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/deep-research/:id
router.delete("/v1/deep-research/:id", async (req, res) => {
  try {
    const r = await query("DELETE FROM deep_research_runs WHERE id = $1 RETURNING id", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
