import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

export interface ExperimentResult {
  experimentId: string;
  variant: "a" | "b";
  modification: Record<string, unknown>;
}

interface ExperimentMetrics {
  samples: number;
  success_rate: number;
  avg_latency_ms: number;
  avg_cost_usd: number;
  total_cost_usd: number;
}

interface Experiment {
  id: string;
  name: string;
  experiment_type: string;
  target: string;
  variant_a: Record<string, unknown>;
  variant_b: Record<string, unknown>;
  traffic_split: number;
  min_samples: number;
  status: string;
}

// In-memory cache with 60s TTL
let experimentCache: Map<string, Experiment> = new Map();
let cacheTime = 0;
const CACHE_TTL = 60000;

async function getActiveExperiments(): Promise<Map<string, Experiment>> {
  if (Date.now() - cacheTime < CACHE_TTL && experimentCache.size > 0) return experimentCache;
  const result = await query<Experiment>(
    "SELECT id, name, experiment_type, target, variant_a, variant_b, traffic_split, min_samples, status FROM experiments WHERE status = $1",
    ["running"]
  );
  experimentCache = new Map();
  for (const e of result.rows) {
    experimentCache.set(`${e.experiment_type}:${e.target}`, {
      ...e,
      traffic_split: Number(e.traffic_split),
    });
  }
  cacheTime = Date.now();
  return experimentCache;
}

export function clearExperimentCache(): void {
  experimentCache = new Map();
  cacheTime = 0;
}

export async function checkExperiment(
  type: "routing" | "prompt" | "skill",
  target: string,
  taskId: string
): Promise<ExperimentResult | null> {
  try {
    const cache = await getActiveExperiments();
    const experiment = cache.get(`${type}:${target}`);
    if (!experiment) return null;

    // Roll the dice
    const variant: "a" | "b" = Math.random() < experiment.traffic_split ? "b" : "a";

    // Record assignment
    await query(
      `INSERT INTO experiment_assignments (experiment_id, task_id, variant)
       VALUES ($1, $2, $3)
       ON CONFLICT (experiment_id, task_id) DO NOTHING`,
      [experiment.id, taskId, variant]
    );

    const modification = variant === "b" ? experiment.variant_b : experiment.variant_a;

    return {
      experimentId: experiment.id,
      variant,
      modification,
    };
  } catch {
    // fire-and-forget
    return null; // Never block the request path
  }
}

export async function evaluateExperiment(experimentId: string): Promise<{
  a: ExperimentMetrics;
  b: ExperimentMetrics;
  recommendation: "a" | "b" | "insufficient_data";
}> {
  const expResult = await query<Experiment>(
    "SELECT * FROM experiments WHERE id = $1",
    [experimentId]
  );
  if (expResult.rows.length === 0) throw new Error("Experiment not found");
  const exp = { ...expResult.rows[0], traffic_split: Number(expResult.rows[0].traffic_split) };

  // Aggregate per-variant metrics
  const metricsQuery = await query<{
    variant: string;
    samples: string;
    success_rate: string;
    avg_latency: string | null;
    avg_cost: string | null;
    total_cost: string | null;
  }>(
    `SELECT
       ea.variant,
       COUNT(DISTINCT ea.task_id) AS samples,
       COALESCE(AVG(CASE WHEN t.status = 'completed' THEN 1.0 ELSE 0.0 END), 0) AS success_rate,
       AVG(t.latency_ms) FILTER (WHERE t.latency_ms IS NOT NULL) AS avg_latency,
       AVG(cl.cost_usd) AS avg_cost,
       SUM(cl.cost_usd) AS total_cost
     FROM experiment_assignments ea
     LEFT JOIN tasks t ON ea.task_id = t.id
     LEFT JOIN cost_log cl ON ea.task_id = cl.task_id
     WHERE ea.experiment_id = $1
     GROUP BY ea.variant`,
    [experimentId]
  );

  const defaultMetrics: ExperimentMetrics = { samples: 0, success_rate: 0, avg_latency_ms: 0, avg_cost_usd: 0, total_cost_usd: 0 };
  const a = { ...defaultMetrics };
  const b = { ...defaultMetrics };

  for (const row of metricsQuery.rows) {
    const m: ExperimentMetrics = {
      samples: parseInt(row.samples, 10),
      success_rate: Math.round(parseFloat(row.success_rate) * 10000) / 100,
      avg_latency_ms: Math.round(parseFloat(row.avg_latency ?? "0")),
      avg_cost_usd: Math.round(parseFloat(row.avg_cost ?? "0") * 100000) / 100000,
      total_cost_usd: Math.round(parseFloat(row.total_cost ?? "0") * 100000) / 100000,
    };
    if (row.variant === "a") Object.assign(a, m);
    else if (row.variant === "b") Object.assign(b, m);
  }

  // Determine recommendation
  let recommendation: "a" | "b" | "insufficient_data" = "insufficient_data";
  if (a.samples >= exp.min_samples && b.samples >= exp.min_samples) {
    if (a.success_rate > b.success_rate) recommendation = "a";
    else if (b.success_rate > a.success_rate) recommendation = "b";
    else if (a.avg_cost_usd < b.avg_cost_usd) recommendation = "a";
    else if (b.avg_cost_usd < a.avg_cost_usd) recommendation = "b";
    else if (a.avg_latency_ms <= b.avg_latency_ms) recommendation = "a";
    else recommendation = "b";
  }

  // Store results on experiment
  const results = { a, b, recommendation };
  await query(
    "UPDATE experiments SET results = $1 WHERE id = $2",
    [JSON.stringify(results), experimentId]
  );

  return results;
}

export async function promoteExperiment(experimentId: string, winner: "a" | "b"): Promise<void> {
  const expResult = await query<Experiment>(
    "SELECT * FROM experiments WHERE id = $1",
    [experimentId]
  );
  if (expResult.rows.length === 0) throw new Error("Experiment not found");
  const exp = expResult.rows[0];

  if (winner === "b") {
    // Apply variant B permanently
    switch (exp.experiment_type) {
      case "routing": {
        const mod = exp.variant_b as { model?: string; tier?: string; rule_action?: Record<string, unknown> };
        const action = mod.rule_action ?? mod;
        await query(
          "UPDATE routing_rules SET action = $1 WHERE name = $2",
          [JSON.stringify(action), exp.target]
        );
        break;
      }
      case "prompt": {
        const mod = exp.variant_b as { system_prompt?: string };
        if (mod.system_prompt) {
          await query(
            "UPDATE assistants SET system_prompt = $1 WHERE slug = $2",
            [mod.system_prompt, exp.target]
          );
        }
        break;
      }
      case "skill": {
        const mod = exp.variant_b as { instructions?: string };
        if (mod.instructions) {
          await query(
            "UPDATE skills SET instructions = $1 WHERE slug = $2",
            [mod.instructions, exp.target]
          );
        }
        break;
      }
    }
  }

  await query(
    "UPDATE experiments SET status = 'promoted', winner = $1, completed_at = NOW() WHERE id = $2",
    [winner, experimentId]
  );

  clearExperimentCache();
  logEvent("info", "api", `Experiment promoted: ${exp.name} (winner: ${winner})`, {
    metadata: { experiment_id: experimentId, winner },
  });
}

export async function revertExperiment(experimentId: string): Promise<void> {
  const expResult = await query<{ name: string }>(
    "SELECT name FROM experiments WHERE id = $1",
    [experimentId]
  );
  if (expResult.rows.length === 0) throw new Error("Experiment not found");

  await query(
    "UPDATE experiments SET status = 'reverted', winner = 'a', completed_at = NOW() WHERE id = $1",
    [experimentId]
  );

  clearExperimentCache();
  logEvent("info", "api", `Experiment reverted: ${expResult.rows[0].name}`, {
    metadata: { experiment_id: experimentId },
  });
}
