import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


// GET /v1/reports - list reports
router.get("/v1/reports", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const result = await query<{
      id: string; report_type: string; period_start: Date;
      period_end: Date; summary: string; created_at: Date;
    }>(
      `SELECT id, report_type, period_start, period_end, summary, created_at
       FROM reports ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const countResult = await query<{ count: string }>("SELECT COUNT(*) AS count FROM reports");

    res.json({
      reports: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/reports/next-scheduled - next weekly-report fire time. MUST be
// registered before /v1/reports/:id so the literal path doesn't get captured
// by the param route.
router.get("/v1/reports/next-scheduled", async (_req, res) => {
  try {
    const { getNextWeeklyReportTime } = await import("../lib/observability/schedule-info.js");
    res.json({ next_run_at: await getNextWeeklyReportTime() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/reports/:id - get specific report (includes recommendations)
router.get("/v1/reports/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid report ID" });
    return;
  }

  try {
    const result = await query<{
      id: string; report_type: string; period_start: Date;
      period_end: Date; summary: string; data: unknown; created_at: Date;
    }>(
      "SELECT id, report_type, period_start, period_end, summary, data, created_at FROM reports WHERE id = $1",
      [req.params.id]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: "Report not found" });
      return;
    }

    const recsResult = await query(
      `SELECT id, report_id, title, rationale, category, severity, risk_level, status,
              action, executed_at, execution_result,
              applied_notes, applied_at, rejected_at, created_at
       FROM meta_harness_changes
       WHERE report_id = $1
       ORDER BY
         CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END,
         created_at DESC`,
      [req.params.id]
    );

    res.json({
      ...result.rows[0],
      recommendations: recsResult.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/reports/generate - manual trigger
router.post("/v1/reports/generate", async (_req, res) => {
  try {
    const { generateWeeklyReport } = await import("../lib/observability/reporter.js");
    await generateWeeklyReport();
    const report = await query<{
      id: string; report_type: string; period_start: Date;
      period_end: Date; summary: string; data: unknown; created_at: Date;
    }>("SELECT id, report_type, period_start, period_end, summary, data, created_at FROM reports ORDER BY created_at DESC LIMIT 1");
    res.json(report.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
