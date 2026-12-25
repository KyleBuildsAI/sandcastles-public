/**
 * Multi-Agent run routes.
 *
 * POST /v1/multi-agents/run            - start a new run, enqueue work
 * GET  /v1/multi-agents/runs           - list (optionally filtered by conversation)
 * GET  /v1/multi-agents/runs/:id       - full record + ordered messages
 * POST /v1/multi-agents/runs/:id/cancel - mark a running/blocked row as failed
 *
 * Mirrors the validation / response shapes used by /v1/workflows and
 * /v1/schedules. Validates each model against model_registry via the
 * shared validateModelForExecution helper.
 */
import { Router } from "express";
import { query } from "../lib/db.js";
import { taskQueue } from "../lib/queue.js";
import { validateModelForExecution } from "../lib/model-validation.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

const VALID_TIERS = new Set(["two_agent", "three_agent"]);
const DURATION_MIN_SEC = 300;
const DURATION_MAX_SEC = 14400;
const DEFAULT_DURATION_SEC = 1800;

// Per-run rollups for the list views: total spend and turn count, computed
// from multi_agent_messages so the run list shows cost/activity at a glance
// without a second round-trip. Scalar subqueries keep it to one query.
const RUN_ROLLUP_COLUMNS = `
  (SELECT COALESCE(SUM(cost_usd), 0)::float8 FROM multi_agent_messages WHERE run_id = multi_agent_runs.id) AS total_cost_usd,
  (SELECT COUNT(*)::int FROM multi_agent_messages WHERE run_id = multi_agent_runs.id) AS message_count`;

interface RunBody {
  prompt?: string;
  tier?: string;
  orchestrator_model?: string;
  planner_model?: string | null;
  builder_model?: string;
  conversation_id?: string | null;
  max_duration_seconds?: number;
}

router.post("/v1/multi-agents/run", async (req, res) => {
  const body = (req.body ?? {}) as RunBody;

  // Tier
  if (!body.tier || !VALID_TIERS.has(body.tier)) {
    return res.status(400).json({ error: "tier must be 'two_agent' or 'three_agent'" });
  }
  const tier = body.tier as "two_agent" | "three_agent";

  // Prompt
  if (typeof body.prompt !== "string" || body.prompt.trim().length === 0 || body.prompt.length > 10000) {
    return res.status(400).json({ error: "prompt is required (1-10000 chars)" });
  }

  // Tier ⇄ planner_model coherence
  if (tier === "two_agent" && body.planner_model) {
    return res.status(400).json({ error: "planner_model must be omitted when tier is 'two_agent'" });
  }
  if (tier === "three_agent" && (typeof body.planner_model !== "string" || body.planner_model.length === 0)) {
    return res.status(400).json({ error: "planner_model is required when tier is 'three_agent'" });
  }

  // Required model fields
  if (typeof body.orchestrator_model !== "string" || body.orchestrator_model.length === 0) {
    return res.status(400).json({ error: "orchestrator_model is required" });
  }
  if (typeof body.builder_model !== "string" || body.builder_model.length === 0) {
    return res.status(400).json({ error: "builder_model is required" });
  }

  // Validate every model against model_registry
  const modelsToValidate: Array<[string, string]> = [
    ["orchestrator_model", body.orchestrator_model],
    ["builder_model", body.builder_model],
  ];
  if (tier === "three_agent") modelsToValidate.push(["planner_model", body.planner_model as string]);

  for (const [field, name] of modelsToValidate) {
    const v = await validateModelForExecution(name);
    if (!v.ok) {
      return res.status(400).json({ error: `${field}: ${v.message}`, reason: v.reason });
    }
  }

  // Conversation FK
  if (body.conversation_id !== undefined && body.conversation_id !== null) {
    if (typeof body.conversation_id !== "string" || !UUID_REGEX.test(body.conversation_id)) {
      return res.status(400).json({ error: "conversation_id must be a UUID" });
    }
    const exists = await query("SELECT 1 FROM conversations WHERE id = $1", [body.conversation_id]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: "conversation_id not found" });
    }
  }

  // Duration cap
  let maxDuration = DEFAULT_DURATION_SEC;
  if (body.max_duration_seconds !== undefined) {
    const n = Number(body.max_duration_seconds);
    if (!Number.isInteger(n) || n < DURATION_MIN_SEC || n > DURATION_MAX_SEC) {
      return res.status(400).json({
        error: `max_duration_seconds must be an integer in [${DURATION_MIN_SEC}, ${DURATION_MAX_SEC}] (5 min - 4 hr).`,
      });
    }
    maxDuration = n;
  }

  // Insert
  const insert = await query<{ id: string; conversation_id: string | null }>(
    `INSERT INTO multi_agent_runs
       (conversation_id, tier, orchestrator_model, planner_model, builder_model,
        user_prompt, max_duration_seconds, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'running')
     RETURNING id, conversation_id`,
    [
      body.conversation_id ?? null,
      tier,
      body.orchestrator_model,
      tier === "three_agent" ? body.planner_model : null,
      body.builder_model,
      body.prompt,
      maxDuration,
    ],
  );

  const runId = insert.rows[0].id;

  // Enqueue executor job. Worker picks this up via job.name === "multi-agent-run".
  // attempts:1 - a multi-agent run is expensive and non-idempotent; the executor
  // records its own failure, and a permanent failure is dead-lettered + retryable.
  await taskQueue.add("multi-agent-run", { runId }, { attempts: 1 });

  res.json({ run_id: runId, conversation_id: insert.rows[0].conversation_id });
});

router.get("/v1/multi-agents/runs", async (req, res) => {
  const conversationId = req.query.conversation_id as string | undefined;
  const limit = Math.min(parseInt((req.query.limit as string) ?? "50", 10) || 50, 200);

  if (conversationId !== undefined) {
    if (!UUID_REGEX.test(conversationId)) {
      return res.status(400).json({ error: "conversation_id must be a UUID" });
    }
    const r = await query(
      `SELECT id, conversation_id, tier, orchestrator_model, planner_model, builder_model,
              status, revision_count, max_duration_seconds, started_at, completed_at, error,
              ${RUN_ROLLUP_COLUMNS}
         FROM multi_agent_runs
        WHERE conversation_id = $1
        ORDER BY started_at DESC
        LIMIT $2`,
      [conversationId, limit],
    );
    return res.json({ runs: r.rows });
  }

  const r = await query(
    `SELECT id, conversation_id, tier, orchestrator_model, planner_model, builder_model,
            status, revision_count, max_duration_seconds, started_at, completed_at, error,
            ${RUN_ROLLUP_COLUMNS}
       FROM multi_agent_runs
      ORDER BY started_at DESC
      LIMIT $1`,
    [limit],
  );
  res.json({ runs: r.rows });
});

router.get("/v1/multi-agents/runs/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: "id must be a UUID" });
  }
  const runResult = await query(
    `SELECT id, conversation_id, tier, orchestrator_model, planner_model, builder_model,
            status, revision_count, max_duration_seconds, user_prompt, final_output, error,
            started_at, completed_at
       FROM multi_agent_runs WHERE id = $1`,
    [id],
  );
  if (runResult.rows.length === 0) {
    return res.status(404).json({ error: "run not found" });
  }

  const messagesResult = await query(
    `SELECT id, role, direction, content, model_used, cost_usd, tokens_in, tokens_out, created_at
       FROM multi_agent_messages
      WHERE run_id = $1
      ORDER BY created_at ASC`,
    [id],
  );

  const totals = await query<{ total_cost: string; total_in: string; total_out: string }>(
    `SELECT COALESCE(SUM(cost_usd),0)::text AS total_cost,
            COALESCE(SUM(tokens_in),0)::text  AS total_in,
            COALESCE(SUM(tokens_out),0)::text AS total_out
       FROM multi_agent_messages WHERE run_id = $1`,
    [id],
  );

  res.json({
    run: runResult.rows[0],
    messages: messagesResult.rows,
    totals: {
      cost_usd: parseFloat(totals.rows[0].total_cost),
      tokens_in: parseInt(totals.rows[0].total_in, 10),
      tokens_out: parseInt(totals.rows[0].total_out, 10),
    },
  });
});

router.post("/v1/multi-agents/runs/:id/cancel", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) {
    return res.status(400).json({ error: "id must be a UUID" });
  }
  const result = await query(
    `UPDATE multi_agent_runs
        SET status = 'failed',
            error = COALESCE(error, 'Cancelled by user'),
            completed_at = NOW()
      WHERE id = $1 AND status IN ('running', 'verifying', 'revising', 'blocked')
      RETURNING id, status`,
    [id],
  );
  if (result.rows.length === 0) {
    return res.status(409).json({ error: "run is not in a cancellable state or does not exist" });
  }
  res.json({ run_id: id, status: result.rows[0].status });
});

export default router;
