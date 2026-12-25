import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { estimateCost, runCalibration } from "../lib/context-health-calibration.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

// Context-health calibration is the only meta-harness probe with a
// real cloud-call cost. We hard-cap inputs so a typo can't trigger a
// $50 run, and we require the caller to round-trip an estimate so a
// price change between display and submit can't happen silently.
const MAX_TEST_SIZE_TOKENS = 200_000;
const MAX_TRIALS_PER_SIZE = 10;
const COST_TOLERANCE_USD = 0.05;

const ALLOWED_STATUSES = new Set(["pending", "applied", "rejected", "dismissed"]);

// GET /v1/meta-harness/recommendations - list with optional ?status= filter
router.get("/v1/meta-harness/recommendations", async (req, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    if (status !== undefined && !ALLOWED_STATUSES.has(status)) {
      res.status(400).json({ error: "Invalid status filter" });
      return;
    }
    const limitRaw = parseInt((req.query.limit as string) ?? "100", 10);
    const limit = Math.min(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 100, 500);

    const params: unknown[] = [];
    let where = "";
    if (status) {
      where = "WHERE mhc.status = $1";
      params.push(status);
    }
    params.push(limit);

    const result = await query(
      `SELECT mhc.id, mhc.report_id, mhc.title, mhc.rationale, mhc.category,
              mhc.severity, mhc.risk_level, mhc.status, mhc.applied_notes,
              mhc.action, mhc.executed_at, mhc.execution_result,
              mhc.applied_at, mhc.rejected_at, mhc.created_at, mhc.updated_at,
              r.period_start, r.period_end
       FROM meta_harness_changes mhc
       LEFT JOIN reports r ON r.id = mhc.report_id
       ${where}
       ORDER BY
         CASE mhc.status WHEN 'pending' THEN 0 ELSE 1 END,
         CASE mhc.severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END,
         mhc.created_at DESC
       LIMIT $${params.length}`,
      params
    );
    res.json({ recommendations: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/meta-harness/recommendations/:id/apply - apply a recommendation.
// Advisory recs (no action): metadata-only, as always. Actioned recs
// (migration 119): the whitelisted action executes FIRST; only a successful
// execution marks the row applied. A failed execution keeps the row pending
// with the failure recorded in execution_result and returns 422.
router.post("/v1/meta-harness/recommendations/:id/apply", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const notes = (req.body as { notes?: string } | undefined)?.notes ?? null;
    const existing = await query<{ id: string; status: string; action: unknown }>(
      `SELECT id, status, action FROM meta_harness_changes WHERE id = $1`,
      [req.params.id],
    );
    if (existing.rows.length === 0) {
      res.status(404).json({ error: "Recommendation not found" });
      return;
    }
    const rec = existing.rows[0];

    if (rec.action !== null && rec.action !== undefined) {
      if (rec.status === "applied") {
        // Never re-execute an already-applied action from a double click.
        const current = await query(`SELECT * FROM meta_harness_changes WHERE id = $1`, [req.params.id]);
        res.json(current.rows[0]);
        return;
      }
      const { executeAction } = await import("../lib/meta-harness/actions.js");
      const execution = await executeAction(rec.action);
      if (!execution.ok) {
        await query(
          `UPDATE meta_harness_changes SET execution_result = $1, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(execution), req.params.id],
        );
        res.status(422).json({ error: `Action execution failed: ${execution.error}`, execution_result: execution });
        return;
      }
      const result = await query(
        `UPDATE meta_harness_changes
         SET status = 'applied', applied_at = NOW(), executed_at = NOW(),
             execution_result = $1, applied_notes = $2, updated_at = NOW()
         WHERE id = $3 RETURNING *`,
        [JSON.stringify(execution), notes, req.params.id],
      );
      res.json(result.rows[0]);
      return;
    }

    const result = await query(
      `UPDATE meta_harness_changes
       SET status = 'applied', applied_at = NOW(), applied_notes = $1, updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [notes, req.params.id]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/meta-harness/executions - the autonomy audit trail: every
// recommendation whose action actually ran (or was attempted), newest first.
router.get("/v1/meta-harness/executions", async (req, res) => {
  try {
    const limitRaw = parseInt((req.query.limit as string) ?? "50", 10);
    const limit = Math.min(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 50, 200);
    const result = await query(
      `SELECT id, title, category, risk_level, status, action, executed_at,
              execution_result, applied_notes, updated_at
       FROM meta_harness_changes
       WHERE action IS NOT NULL AND execution_result IS NOT NULL
       ORDER BY COALESCE(executed_at, updated_at) DESC
       LIMIT $1`,
      [limit],
    );
    res.json({ executions: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/meta-harness/actions - the whitelisted executable-action registry.
// Discoverability for a hackable install: what the scan is allowed to change.
router.get("/v1/meta-harness/actions", async (_req, res) => {
  try {
    const { ACTION_REGISTRY } = await import("../lib/meta-harness/actions.js");
    res.json({
      actions: Object.values(ACTION_REGISTRY).map((spec) => ({
        type: spec.type,
        description: spec.description,
        params: spec.params_doc,
        risk_floor: spec.risk_floor,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/meta-harness/recommendations/:id/reject - mark rejected
router.post("/v1/meta-harness/recommendations/:id/reject", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const notes = (req.body as { notes?: string } | undefined)?.notes ?? null;
    const result = await query(
      `UPDATE meta_harness_changes
       SET status = 'rejected', rejected_at = NOW(), applied_notes = $1, updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [notes, req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Recommendation not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/meta-harness/summary - counts by status, plus pending breakdowns by
// severity / risk / category. Powers the "Pending updates: 7 - Critical: 3"
// panel above the recommendation list.
router.get("/v1/meta-harness/summary", async (_req, res) => {
  try {
    const result = await query<{
      status: string;
      severity: string | null;
      risk_level: string | null;
      category: string | null;
      cnt: string;
    }>(
      `SELECT status, severity, risk_level, category, COUNT(*)::text AS cnt
       FROM meta_harness_changes
       GROUP BY status, severity, risk_level, category`,
    );

    const counts = { pending: 0, applied: 0, rejected: 0, dismissed: 0 } as Record<string, number>;
    const pendingBySeverity: Record<string, number> = { info: 0, warn: 0, critical: 0 };
    const pendingByRisk: Record<string, number> = { low: 0, medium: 0, high: 0 };
    const pendingByCategory: Record<string, number> = {};

    for (const row of result.rows) {
      const n = parseInt(row.cnt, 10);
      if (row.status in counts) counts[row.status] += n;
      if (row.status === "pending") {
        if (row.severity && row.severity in pendingBySeverity) pendingBySeverity[row.severity] += n;
        if (row.risk_level && row.risk_level in pendingByRisk) pendingByRisk[row.risk_level] += n;
        const cat = row.category ?? "general";
        pendingByCategory[cat] = (pendingByCategory[cat] ?? 0) + n;
      }
    }

    res.json({
      counts,
      pending_by_severity: pendingBySeverity,
      pending_by_risk: pendingByRisk,
      pending_by_category: pendingByCategory,
      total_pending: counts.pending,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/meta-harness/recommendations/bulk-apply - apply many at once.
// Filters: optional `recommendation_ids` array (apply only these), optional
// `include_risk_levels` array (default ["low","medium"] - high-risk requires
// explicit opt-in). Always limited to status='pending'; already-applied or
// rejected rows go in skipped, never re-applied. Per-row failures don't fail
// the whole call - callers see them in `failed` and can retry individually.
router.post("/v1/meta-harness/recommendations/bulk-apply", async (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      recommendation_ids?: unknown;
      include_risk_levels?: unknown;
      notes?: unknown;
    };

    const ALLOWED_RISKS = new Set(["low", "medium", "high"]);
    let riskLevels: string[];
    if (Array.isArray(body.include_risk_levels)) {
      riskLevels = (body.include_risk_levels as unknown[])
        .filter((v): v is string => typeof v === "string" && ALLOWED_RISKS.has(v));
      if (riskLevels.length === 0) {
        res.status(400).json({ error: "include_risk_levels must contain at least one of low/medium/high" });
        return;
      }
    } else {
      // Safe default: low + medium. High-risk requires explicit opt-in.
      riskLevels = ["low", "medium"];
    }

    let ids: string[] | null = null;
    if (Array.isArray(body.recommendation_ids)) {
      ids = (body.recommendation_ids as unknown[])
        .filter((v): v is string => typeof v === "string" && UUID_REGEX.test(v));
      if (ids.length === 0) {
        res.status(400).json({ error: "recommendation_ids must contain at least one valid UUID" });
        return;
      }
    }

    const notes = typeof body.notes === "string" ? body.notes.slice(0, 500) : null;

    // Single SELECT (with FOR UPDATE semantics implicit via the followup
    // UPDATE) to figure out which rows are eligible vs skipped. Keeps the
    // per-row UPDATE loop small and lets us return precise reasons.
    const candidatesParams: unknown[] = [];
    let candidatesWhere = "";
    if (ids) {
      candidatesParams.push(ids);
      candidatesWhere = `WHERE id = ANY($${candidatesParams.length}::uuid[])`;
    }
    const candidates = await query<{
      id: string; status: string; risk_level: string; title: string; action: unknown;
    }>(
      `SELECT id, status, risk_level, title, action FROM meta_harness_changes ${candidatesWhere}`,
      candidatesParams,
    );

    const applied: Array<{ id: string; title: string }> = [];
    const failed: Array<{ id: string; title: string; error: string }> = [];
    const skipped: Array<{ id: string; title: string; reason: string }> = [];
    const { executeAction } = await import("../lib/meta-harness/actions.js");

    for (const row of candidates.rows) {
      if (row.status !== "pending") {
        skipped.push({ id: row.id, title: row.title, reason: `already ${row.status}` });
        continue;
      }
      if (!riskLevels.includes(row.risk_level)) {
        skipped.push({ id: row.id, title: row.title, reason: `risk=${row.risk_level} not included` });
        continue;
      }
      try {
        // Actioned recs execute for real; a failed execution goes to `failed`
        // (row stays pending with the failure recorded) instead of being
        // silently flagged applied.
        if (row.action !== null && row.action !== undefined) {
          const execution = await executeAction(row.action);
          if (!execution.ok) {
            await query(
              `UPDATE meta_harness_changes SET execution_result = $1, updated_at = NOW() WHERE id = $2`,
              [JSON.stringify(execution), row.id],
            );
            failed.push({ id: row.id, title: row.title, error: execution.error ?? "action execution failed" });
            continue;
          }
          const upd = await query(
            `UPDATE meta_harness_changes
             SET status = 'applied', applied_at = NOW(), executed_at = NOW(), execution_result = $1,
                 applied_notes = COALESCE($2, applied_notes), updated_at = NOW()
             WHERE id = $3 AND status = 'pending'`,
            [JSON.stringify(execution), notes, row.id],
          );
          const rowCount = (upd as { rowCount: number }).rowCount ?? 0;
          if (rowCount === 1) applied.push({ id: row.id, title: row.title });
          else skipped.push({ id: row.id, title: row.title, reason: "raced with another apply" });
          continue;
        }

        const upd = await query(
          `UPDATE meta_harness_changes
           SET status = 'applied', applied_at = NOW(), applied_notes = COALESCE($1, applied_notes), updated_at = NOW()
           WHERE id = $2 AND status = 'pending'`,
          [notes, row.id],
        );
        const rowCount = (upd as { rowCount: number }).rowCount ?? 0;
        if (rowCount === 1) {
          applied.push({ id: row.id, title: row.title });
        } else {
          // Lost the race - another caller applied it between SELECT and UPDATE.
          skipped.push({ id: row.id, title: row.title, reason: "raced with another apply" });
        }
      } catch (err) {
        failed.push({
          id: row.id,
          title: row.title,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    res.json({
      applied,
      failed,
      skipped,
      summary: {
        applied_count: applied.length,
        failed_count: failed.length,
        skipped_count: skipped.length,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/meta-harness/status - last improvement run + currently-running flag.
router.get("/v1/meta-harness/status", async (_req, res) => {
  try {
    const { getMetaHarnessRunStatus } = await import("../lib/observability/reporter.js");
    const { getNextWeeklyReportTime } = await import("../lib/observability/schedule-info.js");
    const { getNextScanTime } = await import("../lib/meta-harness/schedule.js");
    const status = getMetaHarnessRunStatus();
    const lastRun = await query<{ id: string; created_at: Date; report_type: string }>(
      `SELECT id, created_at, report_type
       FROM reports
       WHERE report_type IN ('weekly', 'manual_improvement', 'scheduled_improvement')
       ORDER BY created_at DESC LIMIT 1`,
    );
    res.json({
      running: status.running,
      started_at: status.started_at,
      last_run_at: lastRun.rows[0]?.created_at ?? null,
      last_run_type: lastRun.rows[0]?.report_type ?? null,
      last_run_id: lastRun.rows[0]?.id ?? null,
      next_scheduled_at: await getNextWeeklyReportTime(),
      next_scan_at: await getNextScanTime(),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ───────────────────── Scan schedule config ─────────────────────
//
// The background self-improvement scan is a BullMQ repeatable whose cadence
// lives in the meta_harness_config singleton (default: every 24h). PUT
// changes take effect immediately - the repeatable is re-synced before the
// response is sent. This is deliberately a plain table + two endpoints so a
// hackable install can also flip it straight from psql + an api restart.

// GET /v1/meta-harness/config - current scan schedule + next fire time
router.get("/v1/meta-harness/config", async (_req, res) => {
  try {
    const { getMetaHarnessConfig, getNextScanTime } = await import("../lib/meta-harness/schedule.js");
    const config = await getMetaHarnessConfig();
    res.json({ ...config, next_scan_at: await getNextScanTime() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/meta-harness/config - update any of schedule_enabled,
// interval_hours (1-720), auto_apply_low_risk; re-syncs the repeatable.
router.put("/v1/meta-harness/config", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: {
      schedule_enabled?: boolean;
      interval_hours?: number;
      auto_apply_low_risk?: boolean;
    } = {};

    if ("schedule_enabled" in body) {
      if (typeof body.schedule_enabled !== "boolean") {
        res.status(400).json({ error: "schedule_enabled must be a boolean" });
        return;
      }
      patch.schedule_enabled = body.schedule_enabled;
    }
    if ("interval_hours" in body) {
      const hours = Number(body.interval_hours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
        res.status(400).json({ error: "interval_hours must be an integer between 1 and 720" });
        return;
      }
      patch.interval_hours = hours;
    }
    if ("auto_apply_low_risk" in body) {
      if (typeof body.auto_apply_low_risk !== "boolean") {
        res.status(400).json({ error: "auto_apply_low_risk must be a boolean" });
        return;
      }
      patch.auto_apply_low_risk = body.auto_apply_low_risk;
    }
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: "Provide at least one of: schedule_enabled, interval_hours, auto_apply_low_risk" });
      return;
    }

    const { updateMetaHarnessConfig, getNextScanTime } = await import("../lib/meta-harness/schedule.js");
    const config = await updateMetaHarnessConfig(patch);
    res.json({ ...config, next_scan_at: await getNextScanTime() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/meta-harness/run-now - fire the self-improvement loop immediately.
// Reuses the recommendation extractor from the scheduled weekly report path,
// minus Telegram/push notifications. Concurrency-guarded; a second click while
// a run is in flight returns 409.
router.post("/v1/meta-harness/run-now", async (_req, res) => {
  try {
    const { runMetaHarnessImprovementNow, getMetaHarnessRunStatus } = await import("../lib/observability/reporter.js");
    if (getMetaHarnessRunStatus().running) {
      res.status(409).json({ error: "An improvement run is already in progress.", running: true });
      return;
    }
    const result = await runMetaHarnessImprovementNow();
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

// POST /v1/meta-harness/recommendations/:id/reset - clear status back to pending
router.post("/v1/meta-harness/recommendations/:id/reset", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const result = await query(
      `UPDATE meta_harness_changes
       SET status = 'pending', applied_at = NULL, rejected_at = NULL,
           applied_notes = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Recommendation not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─────────────────── Context-health calibration ────────────────────
//
// Three routes for the manual-trigger probe:
//   POST /estimate     → returns a cost estimate without running anything
//   POST /             → starts a run; returns immediately with the id
//                        while the actual probe runs async in the bg
//   GET  /             → list (latest first; ?model= optional filter)
//   GET  /:id          → single run with raw_results
//
// Auto-derivation of threshold overrides is OUT OF SCOPE for v1.
// Users review the accuracy curves and set per-model overrides
// manually via the Models page. Once we've seen enough real
// probe data to know the methodology is sound, a follow-up can
// add a "propose overrides" step.

router.post("/v1/meta-harness/context-health-calibration/estimate", async (req, res) => {
  const body = req.body as {
    model_name?: string;
    test_size_low?: number;
    test_size_high?: number;
    trials_per_size?: number;
  };
  if (typeof body.model_name !== "string" || !body.model_name.trim()) {
    res.status(400).json({ error: "model_name is required" });
    return;
  }
  const low = Number(body.test_size_low);
  const high = Number(body.test_size_high);
  const trials = Number(body.trials_per_size ?? 3);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= low) {
    res.status(400).json({ error: "test_size_low and test_size_high must be positive with high > low" });
    return;
  }
  if (high > MAX_TEST_SIZE_TOKENS) {
    res.status(400).json({ error: `test_size_high cannot exceed ${MAX_TEST_SIZE_TOKENS} tokens` });
    return;
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > MAX_TRIALS_PER_SIZE) {
    res.status(400).json({ error: `trials_per_size must be 1-${MAX_TRIALS_PER_SIZE}` });
    return;
  }
  try {
    const m = await query<{ context_window: number; input_cost_per_million: string; output_cost_per_million: string }>(
      "SELECT context_window, input_cost_per_million, output_cost_per_million FROM model_registry WHERE name = $1 LIMIT 1",
      [body.model_name],
    );
    if (m.rows.length === 0) {
      res.status(404).json({ error: `Model '${body.model_name}' not found` });
      return;
    }
    if (high > m.rows[0].context_window) {
      res.status(400).json({ error: `test_size_high (${high}) exceeds model context window (${m.rows[0].context_window})` });
      return;
    }
    const estimate = estimateCost({
      testSizeLow: low,
      testSizeHigh: high,
      trialsPerSize: trials,
      inputCostPerMillion: Number(m.rows[0].input_cost_per_million),
      outputCostPerMillion: Number(m.rows[0].output_cost_per_million),
    });
    res.json(estimate);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/meta-harness/context-health-calibration", async (req, res) => {
  const body = req.body as {
    model_name?: string;
    test_size_low?: number;
    test_size_high?: number;
    trials_per_size?: number;
    acknowledged_cost_usd?: number;
  };
  if (typeof body.model_name !== "string" || !body.model_name.trim()) {
    res.status(400).json({ error: "model_name is required" });
    return;
  }
  const low = Number(body.test_size_low);
  const high = Number(body.test_size_high);
  const trials = Number(body.trials_per_size ?? 3);
  const ack = Number(body.acknowledged_cost_usd);
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high <= low) {
    res.status(400).json({ error: "test_size_low and test_size_high must be positive with high > low" });
    return;
  }
  if (high > MAX_TEST_SIZE_TOKENS) {
    res.status(400).json({ error: `test_size_high cannot exceed ${MAX_TEST_SIZE_TOKENS} tokens` });
    return;
  }
  if (!Number.isInteger(trials) || trials < 1 || trials > MAX_TRIALS_PER_SIZE) {
    res.status(400).json({ error: `trials_per_size must be 1-${MAX_TRIALS_PER_SIZE}` });
    return;
  }
  if (!Number.isFinite(ack) || ack < 0) {
    res.status(400).json({ error: "acknowledged_cost_usd is required (use the /estimate endpoint to get a value)" });
    return;
  }

  try {
    const m = await query<{ context_window: number; input_cost_per_million: string; output_cost_per_million: string }>(
      "SELECT context_window, input_cost_per_million, output_cost_per_million FROM model_registry WHERE name = $1 LIMIT 1",
      [body.model_name],
    );
    if (m.rows.length === 0) {
      res.status(404).json({ error: `Model '${body.model_name}' not found` });
      return;
    }
    if (high > m.rows[0].context_window) {
      res.status(400).json({ error: `test_size_high (${high}) exceeds model context window (${m.rows[0].context_window})` });
      return;
    }
    const estimate = estimateCost({
      testSizeLow: low,
      testSizeHigh: high,
      trialsPerSize: trials,
      inputCostPerMillion: Number(m.rows[0].input_cost_per_million),
      outputCostPerMillion: Number(m.rows[0].output_cost_per_million),
    });
    if (Math.abs(estimate.estimated_cost_usd - ack) > COST_TOLERANCE_USD) {
      res.status(400).json({
        error: `acknowledged_cost_usd (${ack}) does not match current estimate (${estimate.estimated_cost_usd}); request a fresh estimate`,
        current_estimate: estimate,
      });
      return;
    }

    const inserted = await query<{ id: string }>(
      `INSERT INTO context_health_calibration_runs
         (model_name, status, test_size_tokens_low, test_size_tokens_high, trials_per_size, cost_estimate_usd)
       VALUES ($1, 'pending', $2, $3, $4, $5)
       RETURNING id`,
      [body.model_name, low, high, trials, estimate.estimated_cost_usd],
    );
    const runId = inserted.rows[0].id;

    // Fire-and-forget - the probe runs in the background and writes
    // its terminal state back to the row. Caller polls GET /:id.
    (async () => {
      await query(
        "UPDATE context_health_calibration_runs SET status = 'running' WHERE id = $1",
        [runId],
      );
      try {
        const result = await runCalibration({
          modelName: body.model_name as string,
          testSizeLow: low,
          testSizeHigh: high,
          trialsPerSize: trials,
        });
        const actualInput = result.low.total_input_tokens + result.high.total_input_tokens;
        const actualOutput = result.low.total_output_tokens + result.high.total_output_tokens;
        const actualCost =
          (actualInput / 1_000_000) * Number(m.rows[0].input_cost_per_million) +
          (actualOutput / 1_000_000) * Number(m.rows[0].output_cost_per_million);
        await query(
          `UPDATE context_health_calibration_runs
             SET status = 'complete',
                 accuracy_low = $1,
                 accuracy_high = $2,
                 cost_actual_usd = $3,
                 raw_results = $4,
                 completed_at = NOW()
           WHERE id = $5`,
          [result.low.accuracy, result.high.accuracy, Math.round(actualCost * 10000) / 10000, JSON.stringify(result), runId],
        );
        logEvent("info", "context-health-calibration", `Run ${runId} complete`, {
          metadata: { model: body.model_name, low: result.low.accuracy, high: result.high.accuracy, delta: result.delta },
        });
      } catch (err) {
        await query(
          `UPDATE context_health_calibration_runs
             SET status = 'error', error_message = $1, completed_at = NOW()
           WHERE id = $2`,
          [err instanceof Error ? err.message : String(err), runId],
        ).catch(() => undefined);
      }
    })();

    res.status(202).json({ id: runId, status: "pending", cost_estimate_usd: estimate.estimated_cost_usd });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/meta-harness/context-health-calibration", async (req, res) => {
  const modelFilter = typeof req.query.model === "string" ? req.query.model.trim() : "";
  try {
    const params: unknown[] = [];
    let where = "";
    if (modelFilter) {
      where = "WHERE model_name = $1";
      params.push(modelFilter);
    }
    const result = await query(
      `SELECT id, model_name, status, test_size_tokens_low, test_size_tokens_high,
              trials_per_size, accuracy_low, accuracy_high, cost_estimate_usd,
              cost_actual_usd, error_message, created_at, completed_at
         FROM context_health_calibration_runs
         ${where}
         ORDER BY created_at DESC
         LIMIT 100`,
      params,
    );
    res.json({ runs: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/meta-harness/context-health-calibration/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid run ID" });
    return;
  }
  try {
    const result = await query(
      "SELECT * FROM context_health_calibration_runs WHERE id = $1",
      [req.params.id],
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Calibration run not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
