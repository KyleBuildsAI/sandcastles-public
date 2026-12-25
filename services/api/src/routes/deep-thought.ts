/**
 * Deep Thought routes - sessions for the deliberation engine
 * (lib/deep-thought/engine.ts). Same fire-and-forget + poll pattern as
 * Deep Research. One session runs at a time: hours of max-effort
 * reasoning is expensive, and two concurrent runs on a single-user
 * system means one of them was probably a mistake.
 */
import { Router } from "express";
import { query } from "../lib/db.js";
import { runDeepThought } from "../lib/deep-thought/engine.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

const MIN_MINUTES = 5;
const MAX_MINUTES = 8 * 60;

// POST /v1/deep-thought - begin a session. duration_minutes is the
// MINIMUM thinking time; the engine keeps deliberating past it until
// its referee verdict says the answer converged (capped at 2x).
router.post("/v1/deep-thought", async (req, res) => {
  const { question, model, duration_minutes, use_memory, use_tools } = (req.body ?? {}) as {
    question?: string; model?: string; duration_minutes?: number; use_memory?: boolean; use_tools?: boolean;
  };
  if (!question || typeof question !== "string" || question.trim().length < 12) {
    res.status(400).json({ error: "A question of at least 12 characters is required." });
    return;
  }
  const minutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Number(duration_minutes) || 120));
  try {
    const active = await query<{ id: string }>(
      "SELECT id FROM deep_thought_sessions WHERE status IN ('thinking', 'composing') LIMIT 1",
    );
    if (active.rows.length > 0) {
      res.status(409).json({ error: "A Deep Thought session is already running. Finish or cancel it before starting another.", active_id: active.rows[0].id });
      return;
    }
    const inserted = await query<{ id: string }>(
      `INSERT INTO deep_thought_sessions (question, model, duration_minutes, use_memory, use_tools)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [question.trim().slice(0, 4000), model && model !== "auto" ? model : null, minutes, use_memory !== false, use_tools !== false],
    );
    const id = inserted.rows[0].id;
    void runDeepThought(id).catch((e) => logEvent("error", "deep-thought", `session ${id} crashed: ${e}`));
    res.status(201).json({ id, status: "thinking" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/deep-thought - session list. Archived sessions are hidden
// unless ?archived=1 asks for them (then ONLY archived are returned,
// mirroring the workflow-archive pattern).
router.get("/v1/deep-thought", async (req, res) => {
  const wantArchived = req.query.archived === "1" || req.query.archived === "true";
  try {
    const r = await query(
      `SELECT id, question, status, phase, duration_minutes, rounds_completed,
              model, use_memory, use_tools, tokens_used, cost_usd, stop_reason, error,
              created_at, started_at, completed_at, archived_at,
              jsonb_array_length(journal) AS journal_entries
         FROM deep_thought_sessions
        WHERE archived_at IS ${wantArchived ? "NOT NULL" : "NULL"}
        ORDER BY created_at DESC LIMIT 50`,
    );
    res.json({ sessions: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/deep-thought/:id - full detail including journal + answer.
router.get("/v1/deep-thought/:id", async (req, res) => {
  try {
    const r = await query(
      `SELECT id, question, status, phase, duration_minutes, rounds_completed, journal,
              answer, model, use_memory, use_tools, tokens_used, cost_usd, stop_reason,
              error, wrap_requested, created_at, started_at, updated_at, completed_at,
              archived_at
         FROM deep_thought_sessions WHERE id = $1`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ session: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/deep-thought/:id/finish - wrap up early: skip remaining
// deliberation and compose the answer from the thinking so far.
router.post("/v1/deep-thought/:id/finish", async (req, res) => {
  try {
    const r = await query(
      `UPDATE deep_thought_sessions SET wrap_requested = true, updated_at = NOW()
        WHERE id = $1 AND status IN ('thinking', 'composing') RETURNING id, status`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "no running session with that id" }); return; }
    // An errored session can also be re-driven to composition via finish:
    // runDeepThought is idempotent over the journal.
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/deep-thought/:id/retry - re-run a session that errored (keeps
// the journal; the engine resumes from what is already thought).
router.post("/v1/deep-thought/:id/retry", async (req, res) => {
  try {
    const r = await query(
      `UPDATE deep_thought_sessions
          SET status = 'thinking', error = NULL, updated_at = NOW()
        WHERE id = $1 AND status = 'error' RETURNING id`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "no errored session with that id" }); return; }
    void runDeepThought(req.params.id).catch((e) => logEvent("error", "deep-thought", `retry ${req.params.id} crashed: ${e}`));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/deep-thought/:id/cancel - hard stop, no composition.
router.post("/v1/deep-thought/:id/cancel", async (req, res) => {
  try {
    const r = await query(
      `UPDATE deep_thought_sessions SET cancel_requested = true, updated_at = NOW()
        WHERE id = $1 AND status IN ('thinking', 'composing') RETURNING id`,
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "no running session with that id" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/deep-thought/:id/archive - hours of paid deliberation are
// never deleted, only shelved. Running sessions must be cancelled or
// finished first. There is deliberately NO delete endpoint.
router.post("/v1/deep-thought/:id/archive", async (req, res) => {
  try {
    const active = await query<{ id: string }>(
      "SELECT id FROM deep_thought_sessions WHERE id = $1 AND status IN ('thinking', 'composing')",
      [req.params.id],
    );
    if (active.rows.length > 0) {
      res.status(409).json({ error: "This session is still running - finish or cancel it before archiving." });
      return;
    }
    const r = await query(
      "UPDATE deep_thought_sessions SET archived_at = NOW(), updated_at = NOW() WHERE id = $1 AND archived_at IS NULL RETURNING id",
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "no unarchived session with that id" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/deep-thought/:id/unarchive - bring a shelved session back.
router.post("/v1/deep-thought/:id/unarchive", async (req, res) => {
  try {
    const r = await query(
      "UPDATE deep_thought_sessions SET archived_at = NULL, updated_at = NOW() WHERE id = $1 AND archived_at IS NOT NULL RETURNING id",
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "no archived session with that id" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
