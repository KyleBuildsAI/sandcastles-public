import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { taskQueue } from "../lib/queue.js";
import type { AgentDefinition, AgentRun, AgentStep } from "../lib/agents/types.js";
import { coraStage } from "../lib/agents/cora.js";
import { validateModelForExecution } from "../lib/model-validation.js";

const router = Router();

// ── Agent Definitions CRUD ──────────────────────────────────────────

router.get("/v1/agents", async (req, res) => {
  try {
    const conditions: string[] = ["enabled = true"];
    const params: unknown[] = [];
    let idx = 1;

    if (req.query.template === "true") {
      conditions.push("is_template = true");
    } else if (req.query.template === "false") {
      conditions.push("is_template = false");
    }

    if (req.query.include_disabled === "true") {
      conditions.shift(); // remove enabled = true
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await query<AgentDefinition & { run_count: string; last_run_status: string | null }>(
      `SELECT a.*,
              COALESCE(rc.cnt, 0) AS run_count,
              lr.status AS last_run_status
       FROM agents a
       LEFT JOIN (SELECT agent_id, COUNT(*) AS cnt FROM agent_runs GROUP BY agent_id) rc ON rc.agent_id = a.id
       LEFT JOIN LATERAL (SELECT status FROM agent_runs WHERE agent_id = a.id ORDER BY created_at DESC LIMIT 1) lr ON true
       ${where}
       ORDER BY a.is_template DESC, a.name`,
      params
    );

    res.json({
      agents: result.rows.map((a) => ({
        ...a,
        max_cost_usd: Number(a.max_cost_usd),
        run_count: parseInt(a.run_count as unknown as string, 10),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Suggested agent topics for quick-start. Registered BEFORE /:idOrSlug so
// Express does not match the literal "suggestions" segment as a slug param.
router.get("/v1/agents/suggestions", async (_req, res) => {
  res.json({
    suggestions: [
      { title: "Research a Topic", description: "Deep dive into any subject with web research", template: "research", example_goal: "Research the latest advances in quantum computing and summarize key breakthroughs" },
      { title: "Write a Blog Post", description: "Research and write a complete article", template: "research", example_goal: "Write a 1500-word blog post about the future of AI agents in 2026" },
      { title: "Build a Script", description: "Write, test, and debug code automatically", template: "coder", example_goal: "Create a Python script that scrapes weather data and sends a daily email summary" },
      { title: "Analyze Data", description: "Process and analyze datasets for insights", template: "data", example_goal: "Analyze sales data from Q1 2026 and identify top trends" },
      { title: "Competitive Analysis", description: "Research competitors and produce a report", template: "research", example_goal: "Analyze the top 5 competitors in the AI agent space and compare their features" },
      { title: "Code Review", description: "Review a codebase for issues and improvements", template: "coder", example_goal: "Review the authentication module for security vulnerabilities and suggest fixes" },
      { title: "Market Research", description: "Research market trends and opportunities", template: "research", example_goal: "Research the self-hosted AI market size, growth trends, and key players" },
      { title: "Create Documentation", description: "Generate docs from code or specifications", template: "general-agent", example_goal: "Generate API documentation for all endpoints in the project" },
    ],
  });
});

router.get("/v1/agents/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query<AgentDefinition>(`SELECT * FROM agents WHERE ${col} = $1`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Agent not found" }); return; }
    res.json({ ...result.rows[0], max_cost_usd: Number(result.rows[0].max_cost_usd) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Turn a display name into a URL-safe slug.
function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
}

// Find a slug not already taken, appending -2, -3, ... on collision. Custom
// agents are created by users who should not have to think about slugs.
async function uniqueSlug(base: string): Promise<string> {
  const taken = new Set(
    (await query<{ slug: string }>("SELECT slug FROM agents WHERE slug = $1 OR slug LIKE $2", [base, `${base}-%`])).rows.map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) { if (!taken.has(`${base}-${n}`)) return `${base}-${n}`; }
  return `${base}-${Date.now()}`;
}

router.post("/v1/agents", async (req, res) => {
  const body = req.body as Partial<AgentDefinition>;
  if (!body.name || !body.system_prompt) {
    res.status(400).json({ error: "name and system_prompt are required" });
    return;
  }
  try {
    // Slug is derived from the name and auto-deduped, so the creator UI never
    // has to ask the user for one or handle a 409.
    const slug = await uniqueSlug(body.slug?.trim() ? slugify(body.slug) : slugify(body.name));
    const result = await query<AgentDefinition>(
      `INSERT INTO agents (name, slug, description, system_prompt, goal_template, assistant_id, model, max_iterations, max_cost_usd, timeout_minutes, tools, config, is_template)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        body.name, slug, body.description ?? null, body.system_prompt,
        body.goal_template ?? null, body.assistant_id ?? "general", body.model ?? null,
        body.max_iterations ?? 50, body.max_cost_usd ?? 5.00, body.timeout_minutes ?? 120,
        body.tools ?? [], JSON.stringify(body.config ?? {}), body.is_template ?? false,
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

router.put("/v1/agents/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  const body = req.body as Partial<AgentDefinition>;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    const fields: Array<[string, unknown]> = [
      ["name", body.name], ["description", body.description], ["system_prompt", body.system_prompt],
      ["goal_template", body.goal_template], ["assistant_id", body.assistant_id], ["model", body.model],
      ["max_iterations", body.max_iterations], ["max_cost_usd", body.max_cost_usd],
      ["timeout_minutes", body.timeout_minutes], ["enabled", body.enabled],
    ];

    for (const [key, val] of fields) {
      if (val !== undefined) { sets.push(`${key} = $${idx++}`); params.push(val); }
    }
    if (body.tools !== undefined) { sets.push(`tools = $${idx++}`); params.push(body.tools); }
    if (body.config !== undefined) { sets.push(`config = $${idx++}`); params.push(JSON.stringify(body.config)); }

    if (sets.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    sets.push("updated_at = NOW()");
    params.push(param);

    const result = await query<AgentDefinition>(
      `UPDATE agents SET ${sets.join(", ")} WHERE ${col} = $${idx} RETURNING *`, params
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Agent not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/agents/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query(`DELETE FROM agents WHERE ${col} = $1 RETURNING id`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Agent not found" }); return; }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Agent Runs ──────────────────────────────────────────────────────

// v1.4.2 - duration-cap range. Mirrors config/sandcastles.yaml
// agent_caps.{min,max,default}_duration_seconds. Re-read from env on
// each request so a config change doesn't require an API restart.
const DURATION_MIN_SEC = 300;
const DURATION_MAX_SEC = 14400;
function durationDefaultSeconds(): number {
  const raw = process.env.AGENT_CAPS_DEFAULT_MAX_DURATION_SECONDS;
  if (!raw) return 3600;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= DURATION_MIN_SEC && n <= DURATION_MAX_SEC ? n : 3600;
}

router.post("/v1/agents/:idOrSlug/runs", async (req, res) => {
  const param = req.params.idOrSlug;
  const {
    goal,
    model: modelOverride,
    max_duration_seconds: maxDurationRaw,
    max_iterations: maxItersRaw,
    max_cost_usd: maxCostRaw,
    clarification_mode: clarificationModeRaw,
  } = req.body as {
    goal?: string;
    model?: string;
    max_duration_seconds?: number;
    max_iterations?: number;
    max_cost_usd?: number;
    clarification_mode?: string;
  };
  if (!goal || typeof goal !== "string" || goal.trim().length === 0) {
    res.status(400).json({ error: "goal is required" });
    return;
  }

  // v1.4.2 - duration cap. Either user-provided (validated) or default
  // from config. Always set on the agent_runs row so the runner can
  // enforce immediately on first iteration.
  let maxDurationSeconds: number = durationDefaultSeconds();
  if (maxDurationRaw !== undefined) {
    if (
      typeof maxDurationRaw !== "number" ||
      !Number.isFinite(maxDurationRaw) ||
      !Number.isInteger(maxDurationRaw) ||
      maxDurationRaw < DURATION_MIN_SEC ||
      maxDurationRaw > DURATION_MAX_SEC
    ) {
      res.status(400).json({
        error: `max_duration_seconds must be an integer in [${DURATION_MIN_SEC}, ${DURATION_MAX_SEC}] (5 min - 4 hr).`,
      });
      return;
    }
    maxDurationSeconds = maxDurationRaw;
  }

  // Migration 061 - per-run step + cost overrides. NULL when the user
  // didn't customize so effectiveCaps falls back to the agent default.
  // Range mirrors the DB CHECK constraints; failing fast at the route
  // is friendlier than letting Postgres bounce the INSERT.
  let maxIterationsOverride: number | null = null;
  if (maxItersRaw !== undefined && maxItersRaw !== null) {
    if (typeof maxItersRaw !== "number" || !Number.isFinite(maxItersRaw)
        || !Number.isInteger(maxItersRaw) || maxItersRaw < 1 || maxItersRaw > 500) {
      res.status(400).json({ error: "max_iterations must be an integer in [1, 500]." });
      return;
    }
    maxIterationsOverride = maxItersRaw;
  }
  let maxCostOverride: number | null = null;
  if (maxCostRaw !== undefined && maxCostRaw !== null) {
    if (typeof maxCostRaw !== "number" || !Number.isFinite(maxCostRaw)
        || maxCostRaw < 0.0001 || maxCostRaw > 1000) {
      res.status(400).json({ error: "max_cost_usd must be a number in [0.0001, 1000]." });
      return;
    }
    maxCostOverride = maxCostRaw;
  }

  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const agentResult = await query<AgentDefinition>(`SELECT * FROM agents WHERE ${col} = $1 AND enabled = true`, [param]);
    if (agentResult.rows.length === 0) { res.status(404).json({ error: "Agent not found or disabled" }); return; }
    const agent = agentResult.rows[0];

    // Apply goal template if present.
    //
    // Loud guard against double-wrap: if the user-submitted `goal`
    // already begins with the template's literal prefix (the slice
    // before the first {{placeholder}}), reject with 400 instead of
    // silently re-wrapping. This is how we ended up with goals
    // stored as "Implement the following specification: Implement
    // the following specification: ... ×4" - successive resubmits
    // of an already-wrapped string. Failing loud at the boundary
    // forces the caller to submit the raw goal text exactly once.
    let resolvedGoal = goal;
    if (agent.goal_template) {
      const literalPrefix = agent.goal_template.split(/\{\{/)[0].trim();
      if (literalPrefix.length > 0 && goal.trim().startsWith(literalPrefix)) {
        res.status(400).json({
          error: `Goal already begins with the agent's template prefix ("${literalPrefix.slice(0, 80)}${literalPrefix.length > 80 ? "…" : ""}"). Submit the raw goal text only - the server applies the template.`,
          reason: "goal_double_wrap",
        });
        return;
      }
      resolvedGoal = agent.goal_template.replace(/\{\{(\w+)\}\}/g, () => goal);
    }

    // v1.4.0.1 Issue 4 - per-run model override.
    // Validate against model_registry to fail loud on typos rather than
    // letting the runner discover an unknown model mid-call.
    // v1.5 - clarification mode persisted on context. Heavy is the
    // sole default (matches the user's spec); the runner gates the
    // pre-research clarification + in-run assumption pauses by this.
    const clarificationMode: "heavy" | "balanced" | "minimal" =
      clarificationModeRaw === "balanced" || clarificationModeRaw === "minimal"
        ? clarificationModeRaw
        : "heavy";
    let runContext: Record<string, unknown> = { clarification_mode: clarificationMode };
    // v1.4.2 - single funnel for unknown / disabled / health_failed.
    // The guard rejects models whose last "hi" connection test came
    // back failed, so we never enqueue a run that's guaranteed to die
    // at step 1 with "Invalid model name passed in model=…".
    if (modelOverride && typeof modelOverride === "string" && modelOverride !== agent.model) {
      const v = await validateModelForExecution(modelOverride);
      if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
      runContext = { model_override: modelOverride };
    }
    // Also validate the agent's default model when the user didn't
    // override - same friendly message instead of letting the runner
    // die mid-step.
    const effectiveModel = (modelOverride && typeof modelOverride === "string") ? modelOverride : agent.model;
    if (effectiveModel) {
      const v = await validateModelForExecution(effectiveModel);
      if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
    }

    const runResult = await query<AgentRun>(
      `INSERT INTO agent_runs (agent_id, goal, status, context, max_duration_seconds, max_iterations, max_cost_usd)
       VALUES ($1, $2, 'pending', $3, $4, $5, $6) RETURNING *`,
      [agent.id, resolvedGoal, JSON.stringify(runContext), maxDurationSeconds, maxIterationsOverride, maxCostOverride]
    );
    const run = runResult.rows[0];

    // Enqueue the run
    await taskQueue.add("agent_run", { runId: run.id }, { attempts: 1 });

    res.status(202).json({
      run_id: run.id,
      agent_id: agent.id,
      agent_name: agent.name,
      goal: resolvedGoal,
      status: "pending",
      max_duration_seconds: maxDurationSeconds,
      // Echo back the EFFECTIVE limits the runner will enforce so the
      // dashboard can render "Steps X / Y" without re-fetching.
      max_iterations: maxIterationsOverride ?? agent.max_iterations,
      max_cost_usd: maxCostOverride ?? Number(agent.max_cost_usd),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/agents/:idOrSlug/runs", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const agentResult = await query<{ id: string }>(`SELECT id FROM agents WHERE ${col} = $1`, [param]);
    if (agentResult.rows.length === 0) { res.status(404).json({ error: "Agent not found" }); return; }

    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const runs = await query<AgentRun>(
      `SELECT * FROM agent_runs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [agentResult.rows[0].id, limit, offset]
    );

    res.json({ runs: runs.rows.map((r) => ({ ...r, cost_usd: Number(r.cost_usd) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/agent-runs", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);
    const statusFilter = req.query.status as string | undefined;

    let where = "";
    const params: unknown[] = [limit, offset];
    if (statusFilter) { where = "WHERE r.status = $3"; params.push(statusFilter); }

    const runs = await query<AgentRun & { agent_name: string; agent_slug: string }>(
      `SELECT r.*, a.name AS agent_name, a.slug AS agent_slug
       FROM agent_runs r JOIN agents a ON r.agent_id = a.id
       ${where} ORDER BY r.created_at DESC LIMIT $1 OFFSET $2`,
      params
    );

    res.json({ runs: runs.rows.map((r) => ({ ...r, cost_usd: Number(r.cost_usd) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/agent-runs/active", async (_req, res) => {
  try {
    const runs = await query<AgentRun & { agent_name: string }>(
      `SELECT r.*, a.name AS agent_name FROM agent_runs r JOIN agents a ON r.agent_id = a.id
       WHERE r.status IN ('running', 'paused', 'awaiting_input', 'pending')
       ORDER BY r.created_at DESC`
    );
    res.json({ runs: runs.rows.map((r) => ({ ...r, cost_usd: Number(r.cost_usd) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Agent run history - MUST be before :runId to avoid route collision
router.get("/v1/agent-runs/history", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const runs = await query<AgentRun & { agent_name: string; agent_slug: string; step_count: string }>(
      `SELECT r.*, a.name AS agent_name, a.slug AS agent_slug,
              COALESCE(sc.cnt, 0) AS step_count
       FROM agent_runs r
       JOIN agents a ON r.agent_id = a.id
       LEFT JOIN (SELECT run_id, COUNT(*) AS cnt FROM agent_steps GROUP BY run_id) sc ON sc.run_id = r.id
       WHERE r.status IN ('completed', 'failed', 'cancelled')
       ORDER BY r.completed_at DESC NULLS LAST, r.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const countResult = await query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM agent_runs WHERE status IN ('completed', 'failed', 'cancelled')"
    );

    res.json({
      runs: runs.rows.map((r) => ({ ...r, cost_usd: Number(r.cost_usd), step_count: parseInt(r.step_count as unknown as string, 10) })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/agent-runs/:runId", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  try {
    // v1.4.0 Phase F - left-join the linked task so the dashboard can
    // drive Blocked-state UI from tasks.lifecycle_phase + error_details
    // (the BlockedReport from Phase A.1) rather than from
    // agent_runs.status (which can lag - see backlog).
    const runResult = await query<AgentRun & {
      agent_name: string;
      agent_slug: string;
      task_lifecycle_phase: string | null;
      task_error_details: Record<string, unknown> | null;
      agent_max_iterations: number;
      agent_max_cost_usd: string;
    }>(
      `SELECT r.*, a.name AS agent_name, a.slug AS agent_slug,
              a.max_iterations AS agent_max_iterations,
              a.max_cost_usd   AS agent_max_cost_usd,
              t.lifecycle_phase AS task_lifecycle_phase,
              t.error_details   AS task_error_details
       FROM agent_runs r
       JOIN agents a ON r.agent_id = a.id
       LEFT JOIN tasks t ON r.task_id = t.id
       WHERE r.id = $1`, [runId]
    );
    if (runResult.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }

    const stepsResult = await query<AgentStep>(
      "SELECT * FROM agent_steps WHERE run_id = $1 ORDER BY step_number ASC LIMIT 100", [runId]
    );

    const run = runResult.rows[0];

    // Compute the effective limits the runner is enforcing on this
    // run. The dashboard renders "Steps X / Y" / "Cost X / Y" against
    // these. extend_steps / extend_cost from agent_runs.context bump
    // the effective cap so a user who hit the cap and clicked Continue
    // sees the bumped value here too.
    const ctx = (run.context as Record<string, unknown> | null | undefined) ?? {};
    const extendSteps = Number(ctx.extend_steps ?? 0) || 0;
    const extendCost = Number(ctx.extend_cost ?? 0) || 0;
    const effectiveMaxIter = (run.max_iterations ?? run.agent_max_iterations) + extendSteps;
    const effectiveMaxCost = Number(run.max_cost_usd ?? run.agent_max_cost_usd) + extendCost;

    // Migration 062 - server-computed active elapsed (excludes paused
    // intervals). Single source of truth so Simple/Workflow/Debug all
    // agree. Frontend ticks this locally only when status === "running".
    //   completed/failed/cancelled → completed_at - started_at - total_paused
    //   paused/awaiting_input      → paused_at    - started_at - total_paused
    //   running/pending            → now          - started_at - total_paused
    // Legacy rows with NULL started_at return null (pre-run state).
    const totalPaused = Number((run as unknown as { total_paused_seconds?: number }).total_paused_seconds ?? 0);
    const startedMs = run.started_at ? new Date(run.started_at).getTime() : null;
    let endpointMs: number | null = null;
    let activeElapsedSeconds: number | null = null;
    if (startedMs !== null) {
      const isTerminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
      const isPaused = run.status === "paused" || run.status === "awaiting_input";
      if (isTerminal && run.completed_at) endpointMs = new Date(run.completed_at).getTime();
      else if (isPaused && run.paused_at) endpointMs = new Date(run.paused_at).getTime();
      else endpointMs = Date.now();
      activeElapsedSeconds = Math.max(0, Math.floor((endpointMs - startedMs) / 1000) - totalPaused);
    }

    // Migration 064 - derive model fields the dashboard renders as
    // ActiveModelChip. requested_model = what the user picked at
    // run-create time (or the agent's default); active_model = the
    // most recent step's resolved model (post-fallback); models_used
    // = distinct list across all steps; any_fallback_used = true if
    // any step's fallback chain fired.
    const stepRows = stepsResult.rows as Array<typeof stepsResult.rows[number] & { model?: string | null; fallback_used?: boolean }>;
    const requestedModel = (run.context as Record<string, unknown> | null | undefined)?.model_override as string | undefined
      ?? (await query<{ model: string | null }>("SELECT model FROM agents WHERE id = $1", [run.agent_id])).rows[0]?.model
      ?? null;
    const llmStepsWithModel = stepRows.filter((s) => typeof s.model === "string" && s.model.length > 0);
    const activeModel = llmStepsWithModel.length > 0
      ? llmStepsWithModel[llmStepsWithModel.length - 1].model
      : requestedModel;
    const modelsUsed = Array.from(new Set(llmStepsWithModel.map((s) => s.model as string)));
    const anyFallbackUsed = stepRows.some((s) => s.fallback_used === true);

    res.json({
      ...run,
      cost_usd: Number(run.cost_usd),
      max_cost_usd: run.max_cost_usd === null ? null : Number(run.max_cost_usd),
      // Effective limits the runner enforces, computed once on the
      // server so the dashboard renders the right numbers without
      // re-implementing effectiveCaps.
      effective_max_iterations: effectiveMaxIter,
      effective_max_cost_usd: effectiveMaxCost,
      // Migration 062 active-elapsed timing.
      total_paused_seconds: totalPaused,
      active_elapsed_seconds: activeElapsedSeconds,
      // Migration 064 - model visibility fields. Drives the
      // ActiveModelChip rendered across Simple/Workflow/Kanban/Debug.
      requested_model: requestedModel,
      active_model: activeModel,
      models_used: modelsUsed,
      any_fallback_used: anyFallbackUsed,
      steps: stepRows.map((s) => ({ ...s, cost_usd: Number(s.cost_usd), cora_stage: coraStage(s.phase) })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/agent-runs/:runId/steps", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "50", 10), 200);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const steps = await query<AgentStep>(
      "SELECT * FROM agent_steps WHERE run_id = $1 ORDER BY step_number ASC LIMIT $2 OFFSET $3",
      [runId, limit, offset]
    );
    res.json({ steps: steps.rows.map((s) => ({ ...s, cost_usd: Number(s.cost_usd), cora_stage: coraStage(s.phase) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Pause / Resume / Cancel
router.post("/v1/agent-runs/:runId/pause", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  try {
    const result = await query(
      "UPDATE agent_runs SET status = 'paused', paused_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'running' RETURNING id",
      [runId]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Run not found or not running" }); return; }
    res.json({ paused: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/agent-runs/:runId/resume", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  try {
    // Migration 062 - accumulate paused interval before clearing
    // paused_at. The COALESCE guards against a NULL paused_at on a
    // legacy paused row (extremely unlikely, but cheap insurance).
    const result = await query(
      `UPDATE agent_runs
         SET status = 'pending',
             total_paused_seconds = total_paused_seconds
               + COALESCE(EXTRACT(EPOCH FROM (NOW() - paused_at))::INTEGER, 0),
             paused_at = NULL,
             updated_at = NOW()
       WHERE id = $1 AND status = 'paused'
       RETURNING id`,
      [runId]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Run not found or not paused" }); return; }
    await taskQueue.add("agent_run", { runId }, { attempts: 1 });
    res.json({ resumed: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/agent-runs/:runId/cancel", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  try {
    // Migration 062 - if the run was paused/awaiting_input when
    // cancelled, accumulate the paused interval so the final
    // active_elapsed reflects only active runtime. Avoids a
    // user-confusing "5 minutes elapsed" on a run paused for hours.
    const result = await query(
      `UPDATE agent_runs
         SET status = 'cancelled',
             completed_at = NOW(),
             total_paused_seconds = total_paused_seconds
               + CASE WHEN paused_at IS NOT NULL
                      THEN COALESCE(EXTRACT(EPOCH FROM (NOW() - paused_at))::INTEGER, 0)
                      ELSE 0 END,
             paused_at = NULL,
             updated_at = NOW()
       WHERE id = $1 AND status IN ('running', 'paused', 'pending', 'awaiting_input')
       RETURNING id`,
      [runId]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Run not found or already terminal" }); return; }
    res.json({ cancelled: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/agent-runs/:runId/input", async (req, res) => {
  const { runId } = req.params;
  const {
    message, extend_steps, extend_cost, extend_duration_seconds,
    clarification_answers, use_recommended_defaults,
    always_allow_session,
  } = req.body as {
    message?: string; extend_steps?: number; extend_cost?: number; extend_duration_seconds?: number;
    clarification_answers?: Array<{ question_key: string; option_id: string; custom_text?: string }>;
    use_recommended_defaults?: boolean;
    /** v1.5 - when true AND this is an in-run clarification, save
     *  the user's chosen answer as a session-scoped auto-allow rule.
     *  The fingerprint comes from context.clarification_trigger_meta
     *  (server-authoritative), the action_category from the
     *  selected option via categoryForOptionId. Safety categories
     *  are filtered server-side; the client cannot bypass. */
    always_allow_session?: boolean;
  };
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  // Clarification flows can resume without a message - the answers
  // ARE the message. For all other resume paths, message is required.
  const isClarification = !!use_recommended_defaults || (Array.isArray(clarification_answers) && clarification_answers.length > 0);
  if (!message && !isClarification) {
    res.status(400).json({ error: "message is required" });
    return;
  }

  // v1.4.2 - extend_duration_seconds is bounded by the same range as
  // the run's base max_duration_seconds (5 min - 4 hr). Each click
  // accumulates; no hard global ceiling on total extension (mirrors
  // extend_steps / extend_cost).
  if (extend_duration_seconds !== undefined) {
    if (
      typeof extend_duration_seconds !== "number" ||
      !Number.isFinite(extend_duration_seconds) ||
      !Number.isInteger(extend_duration_seconds) ||
      extend_duration_seconds < DURATION_MIN_SEC ||
      extend_duration_seconds > DURATION_MAX_SEC
    ) {
      res.status(400).json({
        error: `extend_duration_seconds must be an integer in [${DURATION_MIN_SEC}, ${DURATION_MAX_SEC}] (5 min - 4 hr).`,
      });
      return;
    }
  }

  try {
    const run = await query<AgentRun>("SELECT * FROM agent_runs WHERE id = $1 AND status = 'awaiting_input'", [runId]);
    if (run.rows.length === 0) { res.status(404).json({ error: "Run not found or not awaiting input" }); return; }

    // v1.4.0.1 Issue 2 - extensions are run-scoped, not agent-scoped.
    //
    // Pre-fix: this handler bumped the AGENT row's max_iterations /
    // max_cost_usd, which silently drifted the canonical agent config
    // every time a user clicked "Continue (+30 steps)". Future runs
    // of the same agent inherited the bumps; UI edits looked like
    // they had no effect.
    //
    // Post-fix: extensions live in agent_runs.context (JSONB,
    // already exists, no schema work). checkGuards reads
    // agent.max_iterations + run.context.extend_steps as the run's
    // effective cap. Same pattern Phase B used for constraints.
    //
    // v1.4.2 - extend_duration_seconds joins the same JSONB blob.
    if (extend_steps || extend_cost || extend_duration_seconds) {
      const existing = (run.rows[0].context as Record<string, unknown> | null | undefined) ?? {};
      const prevSteps = Number(existing.extend_steps ?? 0) || 0;
      const prevCost = Number(existing.extend_cost ?? 0) || 0;
      const prevDuration = Number(existing.extend_duration_seconds ?? 0) || 0;
      const nextSteps = prevSteps + (extend_steps ?? 0);
      const nextCost = prevCost + (extend_cost ?? 0);
      const nextDuration = prevDuration + (extend_duration_seconds ?? 0);
      await query(
        "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
        [JSON.stringify({ extend_steps: nextSteps, extend_cost: nextCost, extend_duration_seconds: nextDuration }), runId],
      );
    }

    // Clarification (v1.5) - handles BOTH the pre-research gate
    // and in-run assumption pauses. Distinguished by
    // context.clarification_in_run: when true, the answer maps to
    // the most recent question (in-run MC) and we append it to
    // context.in_run_clarification_history rather than overwriting
    // the pre-research answer set.
    if (isClarification) {
      const ctxRow = (run.rows[0].context as Record<string, unknown> | null | undefined) ?? {};
      const questionSet = Array.isArray(ctxRow.clarification_questions)
        ? (ctxRow.clarification_questions as Array<{ key: string; recommended: string; options: Array<{ id: string; label: string }> }>)
        : [];
      const { resolveAnswers, useRecommendedDefaults } = await import("../lib/agents/clarification.js");
      const answers = use_recommended_defaults
        ? useRecommendedDefaults(questionSet as never)
        : resolveAnswers(questionSet as never, clarification_answers ?? null);

      const isInRun = ctxRow.clarification_in_run === true;
      if (isInRun) {
        // Append to history; clear the in-run flags so the runner
        // re-enters the loop instead of hitting the pre-research gate.
        // The runner reads in_run_clarification_history and folds the
        // newest entry into the next think prompt as binding guidance.
        const history = Array.isArray(ctxRow.in_run_clarification_history)
          ? (ctxRow.in_run_clarification_history as Array<{ question: unknown; answers: unknown; resolved_at: string; plan_item?: string | null }>)
          : [];
        const planItem = (ctxRow.in_run_pending_plan_item as string | null | undefined) ?? null;
        history.push({
          question: questionSet[0] ?? null,
          answers,
          resolved_at: new Date().toISOString(),
          plan_item: planItem,
        });

        // v1.5 - session auto-allow rule. When the user clicked
        // "Always allow for this agent session" we record the
        // chosen answer + fingerprint into context.session_auto_allows
        // so the runner skips this exact question on next encounter.
        // Server-side validation: action_category must be safe;
        // unsafe categories silently dropped.
        let nextSessionAutoAllows = Array.isArray(ctxRow.session_auto_allows)
          ? (ctxRow.session_auto_allows as Array<unknown>) as never
          : [];
        if (always_allow_session) {
          const triggerMeta = ctxRow.clarification_trigger_meta as { question_type?: string; tool_name?: string | null; error_class?: string | null; plan_phase?: string | null } | undefined;
          if (triggerMeta && typeof triggerMeta.question_type === "string") {
            const { categoryForOptionId, appendAutoAllow } = await import("../lib/agents/session-auto-allow.js");
            const ans = answers[0];
            if (ans) {
              const opt = (questionSet[0]?.options ?? []).find((o: { id: string }) => o.id === ans.option_id);
              const cat = categoryForOptionId(triggerMeta.question_type, ans.option_id);
              nextSessionAutoAllows = appendAutoAllow(nextSessionAutoAllows as never, {
                question_type: triggerMeta.question_type,
                tool_name: triggerMeta.tool_name ?? null,
                error_class: triggerMeta.error_class ?? null,
                plan_phase: triggerMeta.plan_phase ?? null,
                action_category: cat,
                selected_option_id: ans.option_id,
                selected_option_label: (opt as { label?: string } | undefined)?.label ?? ans.option_id,
                custom_text: ans.custom_text,
              }) as never;
            }
          }
        }

        const merged = {
          ...ctxRow,
          in_run_clarification_history: history,
          clarification_pending: false,
          clarification_in_run: false,
          // Clear the per-pause card-state so the dashboard returns
          // to the normal Run Story view between assumption pauses.
          clarification_questions: [],
          clarification_reason: null,
          clarification_trigger_meta: null,
          in_run_pending_plan_item: null,
          in_run_pending_action: null,
          session_auto_allows: nextSessionAutoAllows,
        };
        await query("UPDATE agent_runs SET context = $1 WHERE id = $2", [JSON.stringify(merged), runId]);
      } else {
        // Pre-research gate (existing behavior).
        await query(
          "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
          [JSON.stringify({ clarification_answers: answers, clarification_done: true, clarification_pending: false }), runId],
        );
      }
    }

    // Store user input as an observe step
    const obsLabel = isClarification
      ? (use_recommended_defaults
          ? "User selected: recommended defaults"
          : `User clarification answers: ${JSON.stringify(clarification_answers ?? [])}`)
      : `User input: ${message}`;
    await query(
      `INSERT INTO agent_steps (run_id, step_number, phase, observation, status)
       VALUES ($1, $2, 'observe', $3, 'completed')`,
      [runId, run.rows[0].current_step + 1, obsLabel]
    );

    // Migration 062 - accumulate paused interval. The run was in
    // awaiting_input which is a paused state for elapsed-time
    // accounting, so the gap from when paused_at was stamped to NOW
    // shouldn't count as active runtime.
    await query(
      `UPDATE agent_runs
         SET status = 'pending',
             current_step = current_step + 1,
             total_paused_seconds = total_paused_seconds
               + CASE WHEN paused_at IS NOT NULL
                      THEN COALESCE(EXTRACT(EPOCH FROM (NOW() - paused_at))::INTEGER, 0)
                      ELSE 0 END,
             paused_at = NULL,
             updated_at = NOW()
       WHERE id = $1`,
      [runId]
    );

    await taskQueue.add("agent_run", { runId }, { attempts: 1 });
    res.json({ resumed: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// v1.5 - clear a session-scoped auto-allow rule. Pass `fingerprint`
// to clear one specific rule, or omit to clear all rules for this run.
// Returns the resulting count so the dashboard can refresh its
// "Session auto-allow active" badge.
router.post("/v1/agent-runs/:runId/auto-allow/clear", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }
  const { fingerprint } = req.body as { fingerprint?: string };
  try {
    const r = await query<{ context: Record<string, unknown> }>(
      "SELECT context FROM agent_runs WHERE id = $1", [runId]
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }
    const ctx = r.rows[0].context ?? {};
    const { removeAutoAllow } = await import("../lib/agents/session-auto-allow.js");
    const current = Array.isArray(ctx.session_auto_allows) ? ctx.session_auto_allows as Array<{ fingerprint: string }> : [];
    const next = fingerprint
      ? removeAutoAllow(current as never, fingerprint)
      : []; // no fingerprint = clear all
    await query(
      "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
      [JSON.stringify({ session_auto_allows: next }), runId]
    );
    res.json({ cleared: true, remaining_rules: next.length });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PATCH run settings (adjust steps, cost budget mid-flight)
router.patch("/v1/agent-runs/:runId/settings", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }

  const { max_iterations, max_cost_usd, timeout_minutes } = req.body as {
    max_iterations?: number; max_cost_usd?: number; timeout_minutes?: number
  };

  try {
    // Update the agent definition linked to this run
    const runResult = await query<{ agent_id: string }>("SELECT agent_id FROM agent_runs WHERE id = $1", [runId]);
    if (runResult.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }

    const sets: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (max_iterations !== undefined) { sets.push(`max_iterations = $${idx++}`); params.push(max_iterations); }
    if (max_cost_usd !== undefined) { sets.push(`max_cost_usd = $${idx++}`); params.push(max_cost_usd); }
    if (timeout_minutes !== undefined) { sets.push(`timeout_minutes = $${idx++}`); params.push(timeout_minutes); }

    if (sets.length === 0) { res.status(400).json({ error: "No settings to update" }); return; }
    sets.push("updated_at = NOW()");
    params.push(runResult.rows[0].agent_id);

    await query(`UPDATE agents SET ${sets.join(", ")} WHERE id = $${idx}`, params);
    res.json({ updated: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Prompt crafting - interactive wizard that asks clarifying questions
router.post("/v1/agents/craft-prompt", async (req, res) => {
  const { description, context, model: requestedModel } = req.body as {
    description?: string;
    context?: Array<{ role: string; content: string }>;
    model?: string;
  };
  if (!description) { res.status(400).json({ error: "description is required" }); return; }
  // Model gate (v1.5) - Wizard sends a favorite model in the body.
  // Server requires it (cannot proceed without an explicit pick) so
  // the Wizard surfaces a model selector rather than silently using
  // a hardcoded default. Empty string treated as missing.
  if (!requestedModel || typeof requestedModel !== "string" || requestedModel.trim().length === 0) {
    res.status(400).json({ error: "model is required - pick a favorite model in the Wizard before starting" });
    return;
  }
  // Same health gate as agent-run start. The Wizard otherwise crashes
  // on the first chatCompletion call when the picked model is broken.
  const wizardCheck = await validateModelForExecution(requestedModel);
  if (!wizardCheck.ok) {
    res.status(400).json({ error: wizardCheck.message, reason: wizardCheck.reason, details: wizardCheck.details });
    return;
  }

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      {
        role: "system",
        content: `You are a prompt crafting wizard. Help the user define a clear agent goal by asking one clarifying question at a time.

CRITICAL: You MUST respond with ONLY valid JSON. No markdown, no extra text, no code fences. Just the raw JSON object.

When you need more information (confidence < 95%), respond EXACTLY like this:
{"ready":false,"confidence":45,"question":"Your single clarifying question here?","suggestions":["Option A","Option B","Option C"]}

When you have enough info (confidence >= 95%), respond EXACTLY like this:
{"ready":true,"confidence":97,"agent_config":{"name":"Agent Name","goal":"The full refined goal","template":"research","max_iterations":50,"max_cost_usd":3.00,"tools":["web_search","web_fetch"]}}

Valid templates: research, coder, data, general-agent
Valid tools: web_search, web_fetch, code_execute, shell_exec, file_read, file_write

Rules:
- Ask ONE question per turn, not multiple
- Always provide 3-4 clickable suggestions
- Increase confidence with each answer
- Keep questions short and specific`
      },
    ];

    // Add conversation history if continuing
    if (context && context.length > 0) {
      for (const msg of context) {
        messages.push({ role: msg.role as "user" | "assistant", content: msg.content });
      }
    }

    messages.push({ role: "user", content: description });

    // Use the user's chosen model. Falls back to claude-haiku only
    // if the model resolves to nothing (defensive - the route
    // requires it above so this branch should be unreachable).
    const response = await chatCompletion(messages, requestedModel || "claude-haiku", { costContext: "agent-craft", maxTokens: 1000, temperature: 0.5 });

    let parsed: Record<string, unknown>;
    try {
      // Try direct parse first
      parsed = JSON.parse(response.content.trim());
    } catch {
      try {
        // Strip markdown fences
        const cleaned = response.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
        parsed = JSON.parse(cleaned);
      } catch {
        // Extract first JSON object from mixed text
        const jsonMatch = response.content.match(/\{[\s\S]*?"(?:ready|confidence|question)"[\s\S]*?\}/);
        if (jsonMatch) {
          try { parsed = JSON.parse(jsonMatch[0]); } catch {
            parsed = { ready: false, confidence: 0, question: response.content.replace(/```[\s\S]*?```/g, "").trim() };
          }
        } else {
          parsed = { ready: false, confidence: 0, question: response.content.replace(/```[\s\S]*?```/g, "").trim() };
        }
      }
    }

    res.json(parsed);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Generate a complete custom-agent DRAFT from a plain-English description.
// Powers the "Describe it, I'll build it" button in the agent creator: the
// user says what they want, the model returns a ready-to-edit definition
// (personality prompt, tools, icon, colour, limits) which the form pre-fills
// so the user stays the author and can tweak anything before saving.
router.post("/v1/agents/generate", async (req, res) => {
  const { description, model: requestedModel } = req.body as { description?: string; model?: string };
  if (!description || !description.trim()) { res.status(400).json({ error: "description is required" }); return; }

  const ICONS = ["bot", "brain", "rocket", "sparkles", "code", "book", "database", "bug", "briefcase", "graduation", "plane", "flask", "radar", "compass", "feather", "palette", "shield", "target", "trophy", "lightbulb", "flame", "globe", "mail", "music"];
  const COLORS = ["accent", "green", "purple", "yellow", "cyan", "pink", "orange", "red", "emerald", "sky", "fuchsia", "amber", "lime", "rose", "teal", "indigo"];

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    const system = `You design autonomous AI agents. Given a plain-English description, output ONE agent definition as raw JSON only (no markdown, no code fences, no commentary).

Schema (all fields required):
{"name":"2-4 word title","description":"one friendly sentence on what it does","personality":"a strong second-person system prompt telling the agent who it is, how it works step by step, and its standards (3-6 sentences)","goal_template":"a fill-in-the-blank example goal a user would type","assistant_id":"one of: general, coder, researcher, writer","tools":["subset of: web_search, web_fetch, code_execute, shell_exec, file_read, file_write"],"icon":"one of: ${ICONS.join(", ")}","color":"one of: ${COLORS.join(", ")}","max_iterations":integer 20-120,"max_cost_usd":number 1-10}

Pick assistant_id, tools, icon and color that fit the agent's job. Coding agents get coder + code_execute/file tools; research agents get researcher + web tools. Never use em dashes.`;

    const response = await chatCompletion(
      [{ role: "system", content: system }, { role: "user", content: description.trim() }],
      requestedModel && requestedModel.trim() ? requestedModel : "claude-haiku",
      { costContext: "agent-generate", maxTokens: 1200, temperature: 0.6 },
    );

    let draft: Record<string, unknown>;
    try {
      draft = JSON.parse(response.content.trim());
    } catch {
      const cleaned = response.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (!match) { res.status(502).json({ error: "The model did not return a usable agent. Try rephrasing." }); return; }
      draft = JSON.parse(match[0]);
    }

    // Clamp to the allowed vocab so the UI never gets a surprise value.
    const pick = <T>(value: unknown, allowed: T[], fallback: T): T =>
      (allowed as unknown[]).includes(value) ? value as T : fallback;
    const toolSet = new Set(["web_search", "web_fetch", "code_execute", "shell_exec", "file_read", "file_write"]);

    res.json({
      name: String(draft.name ?? "New Agent").slice(0, 60),
      description: String(draft.description ?? "").slice(0, 240),
      system_prompt: String(draft.personality ?? draft.system_prompt ?? "").slice(0, 4000),
      goal_template: String(draft.goal_template ?? "").slice(0, 400),
      assistant_id: pick(draft.assistant_id, ["general", "coder", "researcher", "writer"], "general"),
      tools: Array.isArray(draft.tools) ? draft.tools.filter((t) => toolSet.has(String(t))) : [],
      icon: pick(draft.icon, ICONS, "bot"),
      color: pick(draft.color, COLORS, "accent"),
      max_iterations: Math.min(120, Math.max(20, Math.round(Number(draft.max_iterations) || 50))),
      max_cost_usd: Math.min(10, Math.max(1, Number(draft.max_cost_usd) || 5)),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// SSE endpoint for real-time events
router.get("/v1/agent-runs/:runId/events", async (req, res) => {
  const { runId } = req.params;
  if (!UUID_REGEX.test(runId)) { res.status(400).json({ error: "Invalid run ID" }); return; }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  // Send initial state
  try {
    const runResult = await query<AgentRun & { agent_name: string }>(
      "SELECT r.*, a.name AS agent_name FROM agent_runs r JOIN agents a ON r.agent_id = a.id WHERE r.id = $1",
      [runId]
    );
    if (runResult.rows.length > 0) {
      res.write(`data: ${JSON.stringify({ type: "init", run: { ...runResult.rows[0], cost_usd: Number(runResult.rows[0].cost_usd) } })}\n\n`);
    }
  } catch {
    // Initial load failed, continue with events
  }

  // Poll for new steps every 2 seconds (simpler than Redis pub/sub for now)
  let lastStep = 0;
  const interval = setInterval(async () => {
    try {
      const run = await query<AgentRun>("SELECT status, current_step, plan, cost_usd, result, error FROM agent_runs WHERE id = $1", [runId]);
      if (run.rows.length === 0) { clearInterval(interval); res.end(); return; }

      const currentRun = run.rows[0];
      const newSteps = await query<AgentStep>(
        "SELECT * FROM agent_steps WHERE run_id = $1 AND step_number > $2 ORDER BY step_number ASC",
        [runId, lastStep]
      );

      for (const step of newSteps.rows) {
        res.write(`data: ${JSON.stringify({ type: "step", step: { ...step, cost_usd: Number(step.cost_usd) } })}\n\n`);
        lastStep = step.step_number;
      }

      // Send status update
      res.write(`data: ${JSON.stringify({ type: "status", status: currentRun.status, cost_usd: Number(currentRun.cost_usd), current_step: currentRun.current_step, plan: currentRun.plan })}\n\n`);

      // Close if terminal
      if (["completed", "failed", "cancelled"].includes(currentRun.status)) {
        res.write(`data: ${JSON.stringify({ type: "done", result: currentRun.result, error: currentRun.error })}\n\n`);
        clearInterval(interval);
        res.end();
      }
    } catch {
      // Polling error, continue
    }
  }, 2000);

  req.on("close", () => {
    clearInterval(interval);
  });
});

export default router;
