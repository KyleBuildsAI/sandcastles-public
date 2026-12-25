import { Router } from "express";
import { query } from "../lib/db.js";
import {
  evaluateExperiment,
  promoteExperiment,
  revertExperiment,
  clearExperimentCache,
} from "../lib/experiments/engine.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


// POST /v1/experiments - create
router.post("/v1/experiments", async (req, res) => {
  try {
    const { name, description, experiment_type, target, variant_a, variant_b, traffic_split, min_samples } =
      req.body as {
        name?: string; description?: string; experiment_type?: string; target?: string;
        variant_a?: unknown; variant_b?: unknown; traffic_split?: number; min_samples?: number;
      };

    if (!name || !experiment_type || !target || !variant_a || !variant_b) {
      res.status(400).json({ error: "name, experiment_type, target, variant_a, variant_b are required" });
      return;
    }

    if (!["routing", "prompt", "skill"].includes(experiment_type)) {
      res.status(400).json({ error: "experiment_type must be routing, prompt, or skill" });
      return;
    }

    const split = traffic_split ?? 0.20;
    if (split < 0.01 || split > 0.50) {
      res.status(400).json({ error: "traffic_split must be between 0.01 and 0.50" });
      return;
    }

    const samples = min_samples ?? 20;
    if (samples < 1) {
      res.status(400).json({ error: "min_samples must be >= 1" });
      return;
    }

    // Check for duplicate running experiment on same type+target
    const existing = await query<{ id: string }>(
      "SELECT id FROM experiments WHERE experiment_type = $1 AND target = $2 AND status = 'running'",
      [experiment_type, target]
    );
    if (existing.rows.length > 0) {
      res.status(409).json({ error: `An experiment is already running for ${experiment_type}:${target}` });
      return;
    }

    const result = await query<{ id: string; status: string; created_at: Date }>(
      `INSERT INTO experiments (name, description, experiment_type, target, variant_a, variant_b, traffic_split, min_samples)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, status, created_at`,
      [name, description ?? null, experiment_type, target, JSON.stringify(variant_a), JSON.stringify(variant_b), split, samples]
    );

    clearExperimentCache();

    res.status(201).json({
      id: result.rows[0].id,
      name,
      experiment_type,
      target,
      status: result.rows[0].status,
      traffic_split: split,
      min_samples: samples,
      created_at: result.rows[0].created_at,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/experiments - list
router.get("/v1/experiments", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    // Always exclude harness-kind rows - they live in /v1/harness/*.
    // Mixing them into the legacy A/B engine list would cause the
    // dashboard's ActiveExperiment renderer to choke on missing
    // variant_a/variant_b structure.
    const conditions: string[] = ["experiment_type <> 'harness'"];
    const params: unknown[] = [];
    let idx = 1;

    if (req.query.status) {
      conditions.push(`status = $${idx++}`);
      params.push(req.query.status);
    }

    const where = `WHERE ${conditions.join(" AND ")}`;

    params.push(limit, offset);
    const result = await query<{
      id: string; name: string; description: string | null; experiment_type: string;
      target: string; traffic_split: number; min_samples: number; status: string;
      winner: string | null; results: unknown; created_at: Date; completed_at: Date | null;
    }>(
      `SELECT id, name, description, experiment_type, target, traffic_split, min_samples,
              status, winner, results, created_at, completed_at
       FROM experiments ${where}
       ORDER BY created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      params
    );

    const countParams = params.slice(0, -2);
    const countWhere = conditions.length > 0
      ? `WHERE ${conditions.map((c, i) => c.replace(`$${i + 1}`, `$${i + 1}`)).join(" AND ")}`
      : "";
    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM experiments ${countWhere}`,
      countParams
    );

    res.json({
      experiments: result.rows.map((r) => ({
        ...r,
        traffic_split: Number(r.traffic_split),
      })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/experiments/:id - detail with evaluation
router.get("/v1/experiments/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid experiment ID" });
    return;
  }

  try {
    const result = await query<{
      id: string; name: string; description: string | null; experiment_type: string;
      target: string; variant_a: unknown; variant_b: unknown; traffic_split: number;
      min_samples: number; status: string; winner: string | null;
      created_at: Date; completed_at: Date | null;
    }>(
      `SELECT id, name, description, experiment_type, target, variant_a, variant_b,
              traffic_split, min_samples, status, winner, created_at, completed_at
       FROM experiments WHERE id = $1`,
      [req.params.id]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: "Experiment not found" });
      return;
    }

    const exp = result.rows[0];

    // Evaluate current results
    let results = null;
    try {
      results = await evaluateExperiment(exp.id);
    } catch { /* evaluation may fail if no assignments yet */ }

    res.json({
      ...exp,
      traffic_split: Number(exp.traffic_split),
      results,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/experiments/:id/promote
router.post("/v1/experiments/:id/promote", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid experiment ID" });
    return;
  }

  const winner = (req.body as { winner?: string })?.winner;
  if (winner !== "a" && winner !== "b") {
    res.status(400).json({ error: "winner must be 'a' or 'b'" });
    return;
  }

  try {
    await promoteExperiment(req.params.id, winner);
    res.json({ status: "promoted", winner });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/experiments/:id/revert
router.post("/v1/experiments/:id/revert", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid experiment ID" });
    return;
  }

  try {
    await revertExperiment(req.params.id);
    res.json({ status: "reverted" });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/experiments/:id/pause
router.post("/v1/experiments/:id/pause", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid experiment ID" });
    return;
  }

  try {
    const result = await query(
      "UPDATE experiments SET status = 'paused' WHERE id = $1 AND status = 'running'",
      [req.params.id]
    );
    if ((result as { rowCount: number }).rowCount === 0) {
      res.status(400).json({ error: "Experiment is not running" });
      return;
    }
    clearExperimentCache();
    res.json({ status: "paused" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/experiments/:id/resume
router.post("/v1/experiments/:id/resume", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid experiment ID" });
    return;
  }

  try {
    const result = await query(
      "UPDATE experiments SET status = 'running' WHERE id = $1 AND status = 'paused'",
      [req.params.id]
    );
    if ((result as { rowCount: number }).rowCount === 0) {
      res.status(400).json({ error: "Experiment is not paused" });
      return;
    }
    clearExperimentCache();
    res.json({ status: "running" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
