import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


// GET /v1/failure-analyses - list analyses
router.get("/v1/failure-analyses", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (req.query.severity) {
      conditions.push(`fa.severity = $${idx++}`);
      params.push(req.query.severity);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    params.push(limit, offset);
    const result = await query<{
      id: string; task_id: string; what_happened: string; why: string;
      similar_failures: number; recommendations: string[]; severity: string;
      created_at: Date; input_message: string;
    }>(
      `SELECT fa.id, fa.task_id, fa.what_happened, fa.why, fa.similar_failures,
              fa.recommendations, fa.severity, fa.created_at, t.input_message
       FROM failure_analyses fa
       JOIN tasks t ON fa.task_id = t.id
       ${where}
       ORDER BY fa.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      params
    );

    const countParams = params.slice(0, -2);
    const countWhere = conditions.length > 0
      ? `WHERE ${conditions.map((c, i) => c.replace(`$${i + 1}`, `$${i + 1}`)).join(" AND ")}`
      : "";
    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM failure_analyses fa ${countWhere}`,
      countParams
    );

    res.json({
      analyses: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/failure-analyses/:taskId - get analysis for a specific task
router.get("/v1/failure-analyses/:taskId", async (req, res) => {
  if (!UUID_REGEX.test(req.params.taskId)) {
    res.status(400).json({ error: "Invalid task ID" });
    return;
  }

  try {
    const result = await query<{
      id: string; task_id: string; what_happened: string; why: string;
      similar_failures: number; recommendations: string[]; severity: string;
      created_at: Date;
    }>(
      "SELECT id, task_id, what_happened, why, similar_failures, recommendations, severity, created_at FROM failure_analyses WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1",
      [req.params.taskId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: "No analysis found for this task" });
      return;
    }

    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
