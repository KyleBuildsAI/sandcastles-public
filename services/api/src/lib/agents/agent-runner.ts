import { query } from "../db.js";
import { executeTool } from "../tools/registry.js";
import { broadcastEvent } from "../websocket.js";
import { sendPushNotification } from "../push.js";
import { logEvent } from "../observability/logger.js";
import { checkGuards } from "./agent-guard.js";
import { generateInitialPlan, generateNextAction, replanAfterFailure } from "./agent-planner.js";
import { setTaskBlocked } from "../lifecycle.js";
import {
  StallTimeoutError, withPhaseTimeout,
  thinkTimeoutMs, toolTimeoutMs, replanTimeoutMs,
} from "./timeout.js";
import { runCapabilityPreflight } from "./capability-preflight.js";
import { preflightToolCall, buildPreflightContext } from "./tool-preflight.js";
import {
  DEFAULT_CLARIFICATION_QUESTIONS,
  renderAnswersAsGuidance,
  buildAssumptionQuestion,
  type AssumptionTrigger,
  type ClarificationAnswer,
  type ClarificationQuestion,
} from "./clarification.js";
import {
  buildFingerprint, findAutoAllow,
  type SessionAutoAllow,
} from "./session-auto-allow.js";
import { extractConstraints, renderLockedConstraintsBlock, type Constraint } from "./constraint-extractor.js";
import { validatePlanAgainstConstraints, renderViolationFeedback } from "./constraint-validator.js";
import {
  detectActionLoop, detectChainLoop, detectSemanticLoop,
  detectParseLoop, isParseFailure,
  evaluateSemanticLoop, hasFreshEvidence, newSemanticLoopState, extractInnerThought,
  evaluateChainLoop, newChainLoopState,
  type SemanticLoopConfig, type SemanticLoopState, type SemanticLoopEvaluation,
  type ChainLoopConfig, type ChainLoopState,
} from "./loop-detector.js";
import { generateEmbedding } from "../embeddings.js";
import type { AgentDefinition, AgentRun, AgentStep, AgentPlan, AgentAction, AgentEvent, StepPhase } from "./types.js";

/** v1.4.0 Phase E - read loop-detection thresholds from env (config-
 *  loader hydrates these at startup) with safe defaults. */
function semanticThreshold(): number {
  const raw = process.env.AGENT_LOOPS_SEMANTIC_THRESHOLD;
  if (!raw) return 0.85;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.85;
}
function parseFailureThreshold(): number {
  const raw = process.env.AGENT_LOOPS_PARSE_FAILURE_THRESHOLD;
  if (!raw) return 3;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 2 ? n : 3;
}

/**
 * v1.5 - graduated semantic-loop config. Replaces the bool semantic-
 * loop block with a five-stage escalation. All keys env-driven with
 * safe defaults so a fresh container boots without per-key config.
 *
 * Defaults are educated guesses; the Meta-Harness will tune them
 * against real escalation-history data over weeks.
 */
function semanticLoopConfig(): SemanticLoopConfig {
  const num = (envName: string, fallback: number, min = 0, max = 1): number => {
    const raw = process.env[envName];
    if (!raw) return fallback;
    const n = parseFloat(raw);
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const intNum = (envName: string, fallback: number, min: number): number => {
    const raw = process.env[envName];
    if (!raw) return fallback;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const bool = (envName: string, fallback: boolean): boolean => {
    const raw = process.env[envName];
    if (raw === undefined) return fallback;
    return raw.toLowerCase() !== "false" && raw !== "0";
  };
  return {
    enabled: bool("AGENT_SEMLOOP_ENABLED", true),
    window: intNum("AGENT_SEMLOOP_WINDOW", 5, 2),
    warnThreshold: num("AGENT_SEMLOOP_WARN_THRESHOLD", 0.92, 0, 1),
    hardThreshold: num("AGENT_SEMLOOP_HARD_THRESHOLD", 0.97, 0, 1),
    freshEvidenceBypass: bool("AGENT_SEMLOOP_FRESH_BYPASS", true),
    maxNudges: intNum("AGENT_SEMLOOP_MAX_NUDGES", 2, 0),
    maxBlocksFromLoopAlone: intNum("AGENT_SEMLOOP_MAX_BLOCKS", 1, 0),
    modelSwapEnabled: bool("AGENT_SEMLOOP_MODEL_SWAP", true),
  };
}

function semanticLoopNudgeMessage(): string {
  const raw = process.env.AGENT_SEMLOOP_NUDGE_MESSAGE;
  if (raw && raw.length > 0) return raw;
  return [
    "You have been reasoning along similar lines for the last few steps without a tool call or new evidence. Try one of:",
    "1. Call a tool to gather new information",
    "2. Produce an intermediate output (file write, message, plan update) that commits to a direction",
    "3. State an explicit alternative approach you have not yet considered",
    "4. If you genuinely have nothing new to add, end the think phase and move to act.",
  ].join("\n");
}

function semanticLoopTemperatureBoost(): number {
  const raw = process.env.AGENT_SEMLOOP_SWAP_TEMPBOOST;
  if (!raw) return 0.2;
  const n = parseFloat(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.2;
}

/**
 * Per-run escalation state for the staged semantic-loop response.
 * In-memory only - the runner's lifetime is the process lifetime;
 * a restart drops in-flight counters which is acceptable since
 * the runs themselves restart on resume. The final block (Stage 5)
 * persists the escalation history to context.semantic_loop_history
 * so the dashboard can show the full chain after the fact.
 */
const semanticLoopStates = new Map<string, SemanticLoopState>();

function getSemanticLoopState(runId: string): SemanticLoopState {
  let s = semanticLoopStates.get(runId);
  if (!s) { s = newSemanticLoopState(); semanticLoopStates.set(runId, s); }
  return s;
}

/**
 * v1.5 - graduated chain_loop config. Same arc as semantic_loop:
 * nudge → steer → model swap → block. Default budgets are
 * deliberately tight (1 nudge each at Stage 2/3, 1 model swap, 1
 * block) because chain_loop fires on truly identical action shapes
 * - there's not much false-positive risk and we don't want to spend
 * many turns on recovery before falling back to block.
 */
function chainLoopConfig(): ChainLoopConfig {
  const intNum = (envName: string, fallback: number, min: number): number => {
    const raw = process.env[envName];
    if (!raw) return fallback;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const bool = (envName: string, fallback: boolean): boolean => {
    const raw = process.env[envName];
    if (raw === undefined) return fallback;
    return raw.toLowerCase() !== "false" && raw !== "0";
  };
  return {
    enabled: bool("AGENT_CHAINLOOP_ENABLED", true),
    maxNudges: intNum("AGENT_CHAINLOOP_MAX_NUDGES", 2, 0),
    maxBlocksFromLoopAlone: intNum("AGENT_CHAINLOOP_MAX_BLOCKS", 1, 0),
    modelSwapEnabled: bool("AGENT_CHAINLOOP_MODEL_SWAP", true),
  };
}

function chainLoopNudgeMessage(): string {
  const raw = process.env.AGENT_CHAINLOOP_NUDGE_MESSAGE;
  if (raw && raw.length > 0) return raw;
  return [
    "Your last two actions had an identical signature (same tool, same argument shape, same error class). That's a chain_loop - you're not making progress.",
    "Before the next action, do one of:",
    "1. Use a different tool entirely",
    "2. Materially change the arguments (different URL, different file, different query strategy)",
    "3. If the previous tool kept failing, fall back to a manual workaround (e.g. bash + curl instead of web_fetch) or skip this plan item",
    "4. If you genuinely have nothing else to try, end with action.type=\"fail\" and explain what's blocking you.",
  ].join("\n");
}

const chainLoopStates = new Map<string, ChainLoopState>();
function getChainLoopState(runId: string): ChainLoopState {
  let s = chainLoopStates.get(runId);
  if (!s) { s = newChainLoopState(); chainLoopStates.set(runId, s); }
  return s;
}

/**
 * Canvas integration. After a successful file_write tool call,
 * classify the path; if it's previewable and the agent run was
 * launched from a chat (we find the conversation via the run's
 * linked task), insert an artifact row. The chat sidebar polls
 * /v1/conversations/:id/artifacts every 5s and the side panel
 * auto-opens for auto_open_preference='auto' types (HTML, SVG,
 * Markdown ≥10 lines, Mermaid, image, PDF). Best-effort: any
 * error is soft-logged and never breaks the run.
 *
 * Versioning: when the agent writes the same file_path within
 * the same conversation, we treat it as a new version of the
 * existing artifact (PATCH the head). That maps "agent edited
 * the file" to "Canvas shows v2" without creating a duplicate
 * card in chat - exactly the spec's "Future agent edits update
 * the same Canvas artifact" behavior.
 */
async function createArtifactFromFileWrite(
  action: AgentAction,
  runId: string,
  linkedTaskId: string,
): Promise<void> {
  const args = (action as unknown as { args?: { path?: string; content?: string } }).args;
  const filePath = args?.path;
  if (!filePath || typeof filePath !== "string") return;

  // Resolve conversation. messages.task_id links agent runs to
  // their originating chat (when launched via the AgentButton).
  // Standalone agent runs have no chat link → skip artifact.
  const convRow = await query<{ conversation_id: string }>(
    `SELECT conversation_id FROM messages WHERE task_id = $1 ORDER BY created_at ASC LIMIT 1`,
    [linkedTaskId],
  ).catch(() => ({ rows: [] as Array<{ conversation_id: string }> }));
  if (convRow.rows.length === 0) return;
  const conversationId = convRow.rows[0].conversation_id;

  // Resolve project_id from the run.
  const projRow = await query<{ project_id: string | null }>(
    `SELECT t.project_id FROM agent_runs ar
       JOIN tasks t ON t.id = ar.task_id
      WHERE ar.id = $1`,
    [runId],
  ).catch(() => ({ rows: [] as Array<{ project_id: string | null }> }));
  const projectId = projRow.rows[0]?.project_id ?? null;

  // Classify and decide whether to surface as an artifact at all.
  // Skip 'unknown' / 'none' renderer types (lock files, .env, dotfiles)
  // - the user explicitly didn't want every file to become a card.
  const { classifyArtifact } = await import("../artifacts/classify.js");
  const cls = classifyArtifact(filePath, args?.content ?? null);
  if (cls.renderer_type === "none" && cls.auto_open_preference === "none") return;

  // De-dup: if an artifact for the same file_path already exists in
  // this conversation (head version, non-superseded), patch it
  // instead of inserting a sibling. Maps "agent re-wrote the file"
  // to a new version of the same artifact card.
  const existing = await query<{ id: string }>(
    `SELECT id FROM artifacts
      WHERE conversation_id = $1 AND file_path = $2
        AND status != 'superseded'
      ORDER BY version DESC LIMIT 1`,
    [conversationId, filePath],
  ).catch(() => ({ rows: [] as Array<{ id: string }> }));

  const title = filePath.split("/").pop() ?? filePath;
  if (existing.rows.length > 0) {
    // PATCH endpoint creates a new version row + supersedes the
    // parent. Inline call to the same DB logic to avoid spinning
    // through HTTP from inside the runner.
    const parent = await query(
      `SELECT * FROM artifacts WHERE id = $1`, [existing.rows[0].id],
    );
    const p = parent.rows[0] as Record<string, unknown>;
    if (!p) return;
    await query(
      `INSERT INTO artifacts (
         conversation_id, message_id, project_id, title, file_path,
         artifact_type, mime_type, renderer_type, is_previewable, is_editable,
         auto_open_preference, created_by, status, version, parent_artifact_id,
         version_note
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'agent','ready',$12,$13,$14)`,
      [conversationId, null, projectId, title, filePath,
       cls.artifact_type, cls.mime_type, cls.renderer_type,
       cls.is_previewable, cls.is_editable, cls.auto_open_preference,
       (p.version as number) + 1, p.id, `Agent edit (run ${runId.slice(0, 8)}, step)`],
    );
    await query(`UPDATE artifacts SET status = 'superseded', updated_at = NOW() WHERE id = $1`, [p.id]);
    return;
  }

  await query(
    `INSERT INTO artifacts (
       conversation_id, message_id, project_id, title, file_path,
       artifact_type, mime_type, renderer_type, is_previewable, is_editable,
       auto_open_preference, created_by, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'agent','ready')`,
    [conversationId, null, projectId, title, filePath,
     cls.artifact_type, cls.mime_type, cls.renderer_type,
     cls.is_previewable, cls.is_editable, cls.auto_open_preference],
  );
}

function emitAgentEvent(event: AgentEvent): void {
  broadcastEvent({
    type: "agent_event" as "task_update",
    task_id: event.run_id,
    data: { agent_event_type: event.type, ...event.data },
    timestamp: event.timestamp,
  });
}

async function loadRun(runId: string): Promise<AgentRun> {
  const result = await query<AgentRun>("SELECT * FROM agent_runs WHERE id = $1", [runId]);
  if (result.rows.length === 0) throw new Error(`Agent run ${runId} not found`);
  const row = result.rows[0];
  return { ...row, cost_usd: Number(row.cost_usd) };
}

async function loadAgent(agentId: string): Promise<AgentDefinition> {
  const result = await query<AgentDefinition>("SELECT * FROM agents WHERE id = $1", [agentId]);
  if (result.rows.length === 0) throw new Error(`Agent ${agentId} not found`);
  const row = result.rows[0];
  return { ...row, max_cost_usd: Number(row.max_cost_usd) };
}

async function loadSteps(runId: string): Promise<AgentStep[]> {
  const result = await query<AgentStep>(
    "SELECT * FROM agent_steps WHERE run_id = $1 ORDER BY step_number ASC",
    [runId]
  );
  return result.rows.map((r) => ({ ...r, cost_usd: Number(r.cost_usd) }));
}

async function saveStep(
  runId: string,
  stepNumber: number,
  phase: StepPhase,
  data: Partial<AgentStep> & { model?: string | null; fallback_used?: boolean }
): Promise<string> {
  const result = await query<{ id: string }>(
    `INSERT INTO agent_steps (run_id, step_number, phase, thought, action, observation, plan_diff, status, tokens_in, tokens_out, cost_usd, duration_ms, error, model, fallback_used)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
    [
      runId, stepNumber, phase,
      data.thought ?? null,
      data.action ? JSON.stringify(data.action) : null,
      data.observation ?? null,
      data.plan_diff ? JSON.stringify(data.plan_diff) : null,
      data.status ?? "completed",
      data.tokens_in ?? 0,
      data.tokens_out ?? 0,
      data.cost_usd ?? 0,
      data.duration_ms ?? null,
      data.error ?? null,
      // Migration 064 - per-step active model + fallback flag.
      data.model ?? null,
      data.fallback_used ?? false,
    ]
  );
  return result.rows[0].id;
}

async function updateRunCounters(runId: string, tokensIn: number, tokensOut: number, costUsd: number, step: number): Promise<void> {
  await query(
    `UPDATE agent_runs SET
       tokens_in = tokens_in + $1,
       tokens_out = tokens_out + $2,
       cost_usd = cost_usd + $3,
       current_step = $4,
       updated_at = NOW()
     WHERE id = $5`,
    [tokensIn, tokensOut, costUsd, step, runId]
  );
}

/**
 * Migration 062 - single source of truth for active-elapsed timing.
 *
 * The set of statuses that count as "paused" for elapsed-time
 * purposes. When the run enters one of these from a non-paused
 * status, paused_at is stamped. When it leaves one of these for a
 * non-paused status, the elapsed paused interval is added to
 * total_paused_seconds and paused_at is cleared. Terminal states
 * also exit paused-state if they were entered while paused - without
 * accumulating, because the user never resumed.
 */
const PAUSED_STATUSES = new Set(["paused", "awaiting_input"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

async function setRunStatus(runId: string, status: string, extra?: Record<string, unknown>): Promise<void> {
  // Read the current row so we can decide whether to stamp paused_at
  // (entering a paused state) or accumulate total_paused_seconds
  // (leaving one). One round-trip is cheap and keeps the write atomic.
  const current = await query<{ status: string; paused_at: string | null; total_paused_seconds: number }>(
    "SELECT status, paused_at, total_paused_seconds FROM agent_runs WHERE id = $1",
    [runId]
  );
  if (current.rows.length === 0) {
    // Row vanished mid-flight - nothing to update. Caller's emit still fires.
    return;
  }
  const prev = current.rows[0];

  const wasPaused = PAUSED_STATUSES.has(prev.status);
  const isPaused = PAUSED_STATUSES.has(status);

  const sets = ["status = $1", "updated_at = NOW()"];
  const params: unknown[] = [status];
  let idx = 2;

  // Caller-provided extras (started_at, completed_at, error, result, etc.).
  // Walk these first so timing-derived fields below can override the
  // common cases (paused_at, total_paused_seconds) deterministically.
  if (extra) {
    for (const [key, val] of Object.entries(extra)) {
      sets.push(`${key} = $${idx++}`);
      params.push(val);
    }
  }

  // Entering a paused state from a non-paused state: stamp paused_at.
  // Skip if the caller already passed paused_at explicitly (the
  // legacy callsite does for backwards compat).
  if (isPaused && !wasPaused && !(extra && "paused_at" in extra)) {
    sets.push(`paused_at = NOW()`);
  }
  // Leaving a paused state for any non-paused state (including
  // terminal): accumulate the paused interval and clear paused_at.
  // Use COALESCE so a stale NULL paused_at doesn't crash the
  // arithmetic; degrades to no-op accumulation in that edge case.
  else if (wasPaused && !isPaused && !(extra && "paused_at" in extra)) {
    sets.push(
      `total_paused_seconds = total_paused_seconds + COALESCE(EXTRACT(EPOCH FROM (NOW() - paused_at))::INTEGER, 0)`
    );
    sets.push(`paused_at = NULL`);
  }

  params.push(runId);
  await query(`UPDATE agent_runs SET ${sets.join(", ")} WHERE id = $${idx}`, params);

  emitAgentEvent({
    run_id: runId,
    type: "status_changed",
    data: { status },
    timestamp: new Date().toISOString(),
  });

  if (status === "failed") {
    const { emitProjectEvent } = await import("../workflows/event-trigger-fire.js");
    emitProjectEvent("agent_run_failed", {
      run_id: runId,
      error: extra?.error ?? null,
    }).catch(() => undefined);
  }

  // Quiet warn so terminal-states stamping bug regressions surface in logs.
  void wasPaused; void isPaused; void TERMINAL_STATUSES;
}

async function executeToolAction(
  action: AgentAction,
  taskId: string | null,
  assistantId: string,
  projectDir: string
): Promise<string> {
  if (!action.tool) return "Error: no tool specified";
  try {
    const result = await executeTool(action.tool, action.args ?? {}, {
      taskId: taskId ?? undefined,
      subtaskId: undefined,
      assistantId,
      workspaceDir: projectDir,
    });
    return result.success ? result.result : `Error: ${result.error}`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Create a project directory for this agent run */
async function ensureProjectDir(runId: string, goal: string, agentSlug: string): Promise<string> {
  const { mkdirSync, existsSync } = await import("fs");
  const baseDir = process.env.WORKSPACE_DIR ?? "/workspace";
  // Create a human-readable folder name from the goal
  const safeName = goal.slice(0, 40).replace(/[^a-zA-Z0-9 ]/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "project";
  const dirName = `${agentSlug}-${safeName}-${runId.slice(0, 8)}`;
  const fullPath = `${baseDir}/${dirName}`;
  if (!existsSync(fullPath)) {
    mkdirSync(fullPath, { recursive: true });
  }
  // Store the project dir in the run context
  await query("UPDATE agent_runs SET context = context || $1 WHERE id = $2",
    [JSON.stringify({ project_dir: fullPath, project_name: dirName }), runId]);
  return fullPath;
}

/** Create a linked tasks record so tool_executions FK is satisfied */
async function ensureLinkedTask(runId: string, goal: string, assistantSlug: string): Promise<string> {
  // Check if already linked
  const existing = await query<{ task_id: string }>("SELECT task_id FROM agent_runs WHERE id = $1 AND task_id IS NOT NULL", [runId]);
  if (existing.rows.length > 0 && existing.rows[0].task_id) return existing.rows[0].task_id;

  // Resolve assistant_id
  const aResult = await query<{ id: string }>("SELECT id FROM assistants WHERE slug = $1 LIMIT 1", [assistantSlug]);
  const assistantId = aResult.rows[0]?.id ?? null;

  // Create task
  const taskResult = await query<{ id: string }>(
    "INSERT INTO tasks (status, input_message, is_orchestrated, assistant_id) VALUES ('executing', $1, true, $2) RETURNING id",
    [goal.slice(0, 500), assistantId]
  );
  const taskId = taskResult.rows[0].id;

  // Link to run
  await query("UPDATE agent_runs SET task_id = $1 WHERE id = $2", [taskId, runId]);
  return taskId;
}

export async function runAgent(runId: string, signal: AbortSignal): Promise<void> {
  const run = await loadRun(runId);
  const agent = await loadAgent(run.agent_id);

  logEvent("info", "agent", `Agent run started: ${agent.name}`, { taskId: runId, metadata: { goal: run.goal.slice(0, 200) } });

  // Set running status. CRITICAL: only stamp started_at when this is
  // the first execution (no prior started_at). Resume paths
  // (paused→pending or awaiting_input→pending) re-enqueue the same
  // run, and overwriting started_at here would reset the elapsed
  // clock to 0 on every resume - exactly the bug migration 062
  // exists to prevent. setRunStatus's own enter/leave paused logic
  // handles total_paused_seconds; we only need to preserve the
  // original started_at here.
  const setRunningExtra: Record<string, unknown> = {};
  if (!run.started_at) setRunningExtra.started_at = new Date().toISOString();
  await setRunStatus(runId, "running", setRunningExtra);

  // Create a linked task record so tool_executions FK is satisfied
  const linkedTaskId = await ensureLinkedTask(runId, run.goal, agent.assistant_id);

  // Resolve assistant UUID for tool context
  const assistantRow = await query<{ id: string }>("SELECT id FROM assistants WHERE slug = $1 LIMIT 1", [agent.assistant_id]);
  const assistantUuid = assistantRow.rows[0]?.id ?? agent.assistant_id;

  // Create a project directory for file operations. Work sessions (and any
  // caller that pre-seeds context.project_dir) run in their CHOSEN folder -
  // e.g. an existing Projects folder - instead of a fresh per-run dir.
  const presetDir = (((run.context as Record<string, unknown> | null | undefined) ?? {}) as Record<string, unknown>).project_dir;
  let projectDir: string;
  if (typeof presetDir === "string" && presetDir.length > 0) {
    const { mkdirSync } = await import("fs");
    mkdirSync(presetDir, { recursive: true });
    projectDir = presetDir;
  } else {
    projectDir = await ensureProjectDir(runId, run.goal, agent.slug);
  }

  // v1.4.0.1 Issue 4 - per-run model override. context.model_override
  // is set by POST /v1/agents/:slug/runs when the user picks a model
  // in the run dialog. Falls back to the agent's configured default.
  const runContext = (run.context as Record<string, unknown> | null | undefined) ?? {};
  const modelForRun: string | null =
    typeof runContext.model_override === "string" && runContext.model_override.length > 0
      ? runContext.model_override
      : agent.model;

  // v1.4.0 Phase D.1 - Capability preflight. Three-way check before
  // burning any planner tokens: every tool the agent claims must
  // (a) exist in the registry and (b) be granted to the assistant.
  // Gap → setTaskBlocked + trust_prompt_required event → return.
  // The user resumes by elevating the grant, replanning without the
  // missing tool, or aborting.
  const preflight = await runCapabilityPreflight(runId, linkedTaskId, agent.slug);
  if (!preflight.ok) {
    // Leave a visible, actionable state - a bare return kept the run
    // showing "running" forever with zero steps.
    await query(
      `UPDATE agent_runs SET status = 'paused', paused_at = now(),
              error = $2 WHERE id = $1`,
      [runId, `Blocked before starting: ${preflight.violations.length} tool(s) unavailable to this agent (${preflight.violations.map((v) => v.tool).join(", ")}). Grant them in Trust, or edit the agent's toolset.`],
    ).catch(() => { /* status update must not mask the block */ });
    return;
  }

  // Available tool names - narrowed to the validated set. Even if the
  // agent.tools[] column drifted between preflight and the planner
  // call, the runner uses the validated subset.
  const toolNames = preflight.usable_tools;

  // v1.4.0 Phase B - extract hard constraints from the user goal
  // BEFORE planning. Constraints flow into:
  //   - agent_runs.context.constraints (source of truth)
  //   - the LOCKED CONSTRAINTS block injected into the planner prompt
  //   - the LOCKED CONSTRAINTS block injected into every step's prompt
  //   - the validator's diff after plan generation (max 3 retries
  //     before escalating to setTaskBlocked with reason=
  //     "constraint_violation")
  //
  // On extractor failure (twice malformed JSON) we fall through with
  // empty constraints - better to lose the protection than block.
  let constraints: Constraint[] = [];
  if (!run.plan) {
    // Only run extraction on the first pass. Resumed runs keep the
    // constraints already on the row.
    const existingConstraints = (run.context as Record<string, unknown> | null | undefined)
      ?.constraints as Constraint[] | undefined;
    if (existingConstraints && Array.isArray(existingConstraints) && existingConstraints.length > 0) {
      constraints = existingConstraints;
    } else {
      try {
        const extracted = await extractConstraints(run.goal);
        constraints = extracted.constraints;
        await query(
          "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
          [JSON.stringify({ constraints }), runId],
        );
        await updateRunCounters(runId, extracted.tokens_in, extracted.tokens_out, extracted.cost_usd, run.current_step);
        logEvent("info", "agent", `Constraints extracted: ${constraints.length}`, {
          taskId: runId,
          metadata: { count: constraints.length, fallback: extracted.fallback },
        });
      } catch (err) {
        // Fail-soft - log and continue with empty constraints.
        logEvent("warn", "agent", `Constraint extraction failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: runId });
      }
    }
  } else {
    const existingConstraints = (run.context as Record<string, unknown> | null | undefined)
      ?.constraints as Constraint[] | undefined;
    if (existingConstraints && Array.isArray(existingConstraints)) {
      constraints = existingConstraints;
    }
  }
  const lockedBlock = renderLockedConstraintsBlock(constraints);

  // Step 0: Generate initial plan (if no plan exists - supports resume)
  let plan: AgentPlan;
  let stepNumber = run.current_step;

  if (!run.plan) {
    try {
      const baseSystemWithDir = agent.system_prompt + `\n\nYour project directory is: ${projectDir}\nAll file operations (file_write, file_read) use paths relative to this directory. Write all code and project files here.`;
      // Inject LOCKED CONSTRAINTS into the planner system prompt.
      const systemWithDir = lockedBlock
        ? `${baseSystemWithDir}\n\n${lockedBlock}`
        : baseSystemWithDir;

      // Up to 4 plan-generation attempts (initial + 3 retries on
      // constraint violations). On the 4th failure, route to blocked.
      const MAX_PLAN_ATTEMPTS = 4;
      let planResult: Awaited<ReturnType<typeof generateInitialPlan>> | null = null;
      let lastViolationFeedback = "";
      for (let attempt = 1; attempt <= MAX_PLAN_ATTEMPTS; attempt++) {
        const goalForAttempt = lastViolationFeedback
          ? `${run.goal}\n\n${lastViolationFeedback}`
          : run.goal;
        planResult = await generateInitialPlan(systemWithDir, goalForAttempt, modelForRun, toolNames);

        // Validate the plan against constraints. Empty constraints
        // short-circuits to no violations.
        const validation = await validatePlanAgainstConstraints(planResult.plan, constraints);
        await updateRunCounters(runId, validation.tokens_in, validation.tokens_out, validation.cost_usd, run.current_step);

        if (validation.violations.length === 0) {
          // Plan respects all constraints - accept.
          break;
        }

        logEvent("info", "agent", `Plan attempt ${attempt} violated ${validation.violations.length} constraint(s)`, {
          taskId: runId,
          metadata: { violations: validation.violations.map((v) => v.diagnosis).join(",") },
        });

        if (attempt >= MAX_PLAN_ATTEMPTS) {
          // Escalate via Phase A.1 BlockedReport - no parallel path.
          await setTaskBlocked(linkedTaskId, {
            reason: "constraint_violation",
            summary: `plan generation violated constraints ${MAX_PLAN_ATTEMPTS} times`,
            phase: "plan",
            metadata: {
              run_id: runId,
              attempts: MAX_PLAN_ATTEMPTS,
              final_violations: validation.violations,
            },
          });
          await query(
            "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
            [`plan generation violated constraints ${MAX_PLAN_ATTEMPTS} times`, runId],
          );
          logEvent("warn", "agent", `Constraint validation: escalated after ${MAX_PLAN_ATTEMPTS} failed attempts`, { taskId: runId });
          return;
        }

        lastViolationFeedback = renderViolationFeedback(validation.violations);
      }

      // Successful plan
      plan = planResult!.plan;

      await query("UPDATE agent_runs SET plan = $1, total_steps = $2 WHERE id = $3",
        [JSON.stringify(plan), plan.items.length, runId]);
      await updateRunCounters(runId, planResult!.tokens_in, planResult!.tokens_out, planResult!.cost_usd, stepNumber);

      await saveStep(runId, stepNumber, "replan", {
        plan_diff: plan as unknown as Record<string, unknown>,
        status: "completed",
        tokens_in: planResult!.tokens_in,
        tokens_out: planResult!.tokens_out,
        cost_usd: planResult!.cost_usd,
        // Migration 064 - record which model produced the plan.
        model: planResult!.model,
        fallback_used: planResult!.fallback_used,
      });

      emitAgentEvent({
        run_id: runId,
        type: "plan_updated",
        data: { plan },
        timestamp: new Date().toISOString(),
      });

      stepNumber++;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await setRunStatus(runId, "failed", { error: errMsg, completed_at: new Date().toISOString() });
      logEvent("error", "agent", `Agent planning failed: ${errMsg}`, { taskId: runId });
      return;
    }
  } else {
    plan = run.plan;
  }

  // Mandatory human-in-the-loop clarification gate (v1.5).
  //
  // After the initial plan exists and BEFORE any tool call runs,
  // pause the run and ask the user 1-3 multiple-choice questions.
  // The /input endpoint accepts { clarification_answers } or
  // { use_recommended_defaults: true } to record the answer set on
  // run.context, sets clarification_done=true, and re-enqueues.
  //
  // On resume, the runner re-loads the run, sees clarification_done
  // is true, and proceeds straight to the main loop.
  {
    const ctx = (run.context as Record<string, unknown> | null | undefined) ?? {};
    const done = ctx.clarification_done === true;
    // v1.5 - clarification mode gates the pre-research questions.
    // heavy:    always ask (default)
    // balanced: skip the pre-research gate (user trusts the agent's
    //           plan; in-run assumption pauses still fire)
    // minimal:  skip pre-research gate entirely
    const mode = ctx.clarification_mode === "balanced" || ctx.clarification_mode === "minimal"
      ? ctx.clarification_mode
      : "heavy";
    const skipPreResearchGate = mode === "balanced" || mode === "minimal";
    if (!done && !skipPreResearchGate) {
      const questions: ClarificationQuestion[] =
        Array.isArray(ctx.clarification_questions) && (ctx.clarification_questions as unknown[]).length > 0
          ? (ctx.clarification_questions as ClarificationQuestion[])
          : DEFAULT_CLARIFICATION_QUESTIONS;

      // Persist the question set onto the run so the dashboard renders
      // the same questions on every refresh until they're answered.
      const nextContext = {
        ...ctx,
        clarification_questions: questions,
        clarification_pending: true,
      };
      await query("UPDATE agent_runs SET context = $1 WHERE id = $2", [JSON.stringify(nextContext), runId]);

      // Save a synthetic act step so Debug View renders this as a
      // normal event (status=completed, NOT failed). The next phase
      // will produce the matching observe step on resume.
      await saveStep(runId, stepNumber, "act", {
        action: { type: "message_user", message: "Asking the user for direction before research begins." },
        status: "completed",
        duration_ms: 0,
      });
      stepNumber++;
      await saveStep(runId, stepNumber, "observe", {
        observation: "Waiting for the user's clarification answers.",
        status: "completed",
      });
      stepNumber++;

      // Use awaiting_clarification BlockedReport so the dashboard
      // renders the AgentClarificationCard instead of the generic
      // BlockedPanel. Resume goes through the existing /input handler.
      await setTaskBlocked(linkedTaskId, {
        reason: "awaiting_clarification",
        summary: "Waiting on your input to choose the best direction.",
        phase: "act",
        step: stepNumber,
        metadata: { run_id: runId, question_count: questions.length },
      });
      await setRunStatus(runId, "awaiting_input");
      await updateRunCounters(runId, 0, 0, 0, stepNumber);
      emitAgentEvent({
        run_id: runId,
        type: "status_changed",
        data: { status: "awaiting_input", reason: "awaiting_clarification" },
        timestamp: new Date().toISOString(),
      });
      logEvent("info", "agent", "Clarification gate: paused for user direction", { taskId: runId });
      return;
    }

    // Gate previously passed - fold the answers into the plan's
    // reasoning so generateNextAction sees them as binding context.
    // Idempotent: only appends when the marker isn't already present.
    const answersRaw = ctx.clarification_answers;
    const questions = Array.isArray(ctx.clarification_questions)
      ? (ctx.clarification_questions as ClarificationQuestion[])
      : DEFAULT_CLARIFICATION_QUESTIONS;
    if (Array.isArray(answersRaw) && plan && !plan.reasoning?.includes("User clarifications (binding)")) {
      const guidance = renderAnswersAsGuidance(questions, answersRaw as ClarificationAnswer[]);
      plan = { ...plan, reasoning: `${plan.reasoning ?? ""}${guidance}` };
      await query("UPDATE agent_runs SET plan = $1 WHERE id = $2", [JSON.stringify(plan), runId]);
    }

    // In-run clarification history (v1.5 follow-up). When the user
    // answered an in-run assumption pause, append the latest entry's
    // resolved direction to plan.reasoning so generateNextAction
    // sees it as binding context for the upcoming think. Marked with
    // a unique signature per entry so re-runs of the same loop
    // don't re-append the same guidance.
    const history = Array.isArray(ctx.in_run_clarification_history)
      ? (ctx.in_run_clarification_history as Array<{ question: ClarificationQuestion | null; answers: ClarificationAnswer[]; resolved_at: string; plan_item?: string | null }>)
      : [];
    if (history.length > 0 && plan) {
      let updated = plan;
      for (const entry of history) {
        if (!entry.question) continue;
        const marker = `In-run clarification @${entry.resolved_at}`;
        if (updated.reasoning?.includes(marker)) continue;
        const opt = entry.question.options.find((o) => o.id === entry.answers[0]?.option_id);
        const customText = entry.answers[0]?.custom_text;
        const optLabel = customText && customText.trim().length > 0
          ? `"${customText.trim()}" (user-provided)`
          : (opt?.label ?? entry.answers[0]?.option_id ?? "(no answer)");
        const optDetail = customText ? "" : (opt?.detail ? ` (${opt.detail})` : "");
        const planScope = entry.plan_item ? ` [plan item: ${entry.plan_item}]` : "";
        const block = `\n\n${marker}${planScope}: ${entry.question.prompt} → ${optLabel}${optDetail}`;
        updated = { ...updated, reasoning: `${updated.reasoning ?? ""}${block}` };
      }
      if (updated !== plan) {
        plan = updated;
        await query("UPDATE agent_runs SET plan = $1 WHERE id = $2", [JSON.stringify(plan), runId]);
      }
    }
  }

  // Main autonomous loop
  let consecutiveFailures = 0;
  const maxConsecutiveFailures = 3;
  // v1.4.0 Phase E - parse-loop counter. Increments on JSON-parse
  // failures from generateNextAction (matched via isParseFailure).
  // Resets on any clean think. Threshold flips run to blocked with
  // reason="parse_loop".
  let consecutiveParseFailures = 0;

  // v1.5 - semantic-loop staged-escalation overrides for the next
  // think iteration. Set by the post-think evaluator when Stage 2/3/4
  // fires; consumed (and cleared) at the top of the next iteration.
  // Per-run counters live in semanticLoopStates (module-level Map).
  let nextThinkOverrides: { nudgeMessage?: string; forceTool?: boolean; temperatureOverride?: number; modelOverride?: string | null } = {};

  while (!signal.aborted) {
    // Reload run for latest counters
    const currentRun = await loadRun(runId);

    // Guard check
    const guard = checkGuards(currentRun, agent);
    if (!guard.allowed) {
      if (guard.askUser) {
        // Pause and ask the user whether to continue
        await setRunStatus(runId, "awaiting_input");
        await saveStep(runId, stepNumber, "observe", {
          observation: guard.reason,
          status: "completed",
        });
        emitAgentEvent({ run_id: runId, type: "status_changed", data: { status: "awaiting_input", reason: guard.reason }, timestamp: new Date().toISOString() });
        sendPushNotification("Agent needs input", guard.reason ?? "Continue?", `/agents/${runId}`).catch(() => {});
        logEvent("info", "agent", `Agent paused for user input: ${guard.reason}`, { taskId: runId });
        stepNumber++;
        break;
      }
      // v1.4.2 - guards that produce a blockedReason (today: duration_cap)
      // pause as awaiting_input AND record a BlockedReport. The dashboard
      // renders the BlockedPanel variant; the existing /input endpoint
      // accepts the resume because status is awaiting_input. The user
      // bumps the cap via extend_duration_seconds - no guidance
      // injection; that's still backlogged.
      if (guard.blockedReason) {
        await setRunStatus(runId, "awaiting_input");
        await saveStep(runId, stepNumber, "observe", {
          observation: guard.reason,
          status: "completed",
        });
        await setTaskBlocked(linkedTaskId, {
          reason: guard.blockedReason,
          summary: guard.reason ?? "Run blocked by guard",
          phase: "guard",
          step: stepNumber,
          metadata: { run_id: runId, ...(guard.blockedMetadata ?? {}) },
        });
        emitAgentEvent({ run_id: runId, type: "status_changed", data: { status: "awaiting_input", reason: guard.reason, blocked_reason: guard.blockedReason }, timestamp: new Date().toISOString() });
        sendPushNotification("Agent run blocked", guard.reason ?? "Blocked", `/agents/${runId}`).catch(() => {});
        logEvent("info", "agent", `Agent blocked by guard: ${guard.blockedReason} - ${guard.reason}`, { taskId: runId });
        stepNumber++;
        break;
      }
      await setRunStatus(runId, "failed", { error: guard.reason, completed_at: new Date().toISOString() });
      logEvent("info", "agent", `Agent stopped by guard: ${guard.reason}`, { taskId: runId });
      break;
    }

    if (guard.warning) {
      emitAgentEvent({
        run_id: runId,
        type: "error",
        data: { warning: guard.warning },
        timestamp: new Date().toISOString(),
      });
    }

    // THINK: Ask LLM what to do next
    emitAgentEvent({ run_id: runId, type: "step_started", data: { step: stepNumber, phase: "think" }, timestamp: new Date().toISOString() });

    const steps = await loadSteps(runId);
    let thought: string;
    let action: AgentAction;
    let thinkTokensIn = 0;
    let thinkTokensOut = 0;
    let thinkCost = 0;

    try {
      const thinkStart = Date.now();
      const baseSysWithDir = agent.system_prompt + `\n\nYour project directory is: ${projectDir}\nAll file operations use paths relative to this directory.`;
      // v1.4.0 Phase B - re-inject LOCKED CONSTRAINTS on every think.
      // The block is built once per run (lockedBlock) and threaded
      // through every step so the model can't drift mid-run.
      const sysWithDir = lockedBlock
        ? `${baseSysWithDir}\n\n${lockedBlock}`
        : baseSysWithDir;
      const tThink = thinkTimeoutMs();
      // v1.5 - semantic-loop staged escalation. The runner threads
      // per-iteration overrides set by the previous step's evaluator.
      // No-op for the common case (overrides empty/undefined).
      const semloopThinkOverrides = {
        nudgeMessage: nextThinkOverrides.nudgeMessage,
        forceTool: nextThinkOverrides.forceTool,
        temperatureOverride: nextThinkOverrides.temperatureOverride,
      };
      const modelForThisThink = nextThinkOverrides.modelOverride ?? modelForRun;
      const result = await withPhaseTimeout("think", tThink, () =>
        generateNextAction(sysWithDir, run.goal, plan, steps, toolNames, modelForThisThink, semloopThinkOverrides),
      );
      // Consume one-shot overrides - next iteration starts clean
      // unless the new evaluation sets them again.
      nextThinkOverrides = {};
      thought = result.thought;
      action = result.action;
      thinkTokensIn = result.tokens_in;
      thinkTokensOut = result.tokens_out;
      thinkCost = result.cost_usd;

      // v1.4.0 Phase F - persist {summary, thought} as a structured
      // JSON envelope inside the existing `thought` TEXT column. The
      // dashboard renderer parses this and shows summary by default,
      // thought only behind the "Show deep thinking" toggle. Old
      // pre-Phase-F rows are plain strings; the renderer falls back
      // to truncating the first ~140 chars when parse fails. This
      // keeps Phase F presentation-layer-only - no schema migration.
      const summary = result.summary || "";
      const persistedThought = JSON.stringify({ summary, thought });

      await saveStep(runId, stepNumber, "think", {
        thought: persistedThought,
        status: "completed",
        tokens_in: thinkTokensIn,
        tokens_out: thinkTokensOut,
        cost_usd: thinkCost,
        duration_ms: Date.now() - thinkStart,
        // Migration 064 - record which model did the thinking.
        model: result.model,
        fallback_used: result.fallback_used,
      });

      // WS event carries summary alongside thought so the live
      // dashboard can update the step row's headline without
      // parsing the persisted JSON envelope.
      emitAgentEvent({
        run_id: runId,
        type: "thought",
        data: { thought, summary, step: stepNumber },
        timestamp: new Date().toISOString(),
      });
      stepNumber++;
    } catch (err) {
      // Soft timeout: distinct path from regular failure. The run stalls
      // → blocked, not failed. User can resume.
      if (err instanceof StallTimeoutError) {
        await saveStep(runId, stepNumber, "think", { error: err.message, status: "failed" });
        await setTaskBlocked(linkedTaskId, {
          reason: "stall_timeout",
          summary: err.message,
          phase: err.phase,
          step: stepNumber,
          metadata: { run_id: runId, timeout_ms: err.timeoutMs },
        });
        await query(
          "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
          [err.message, runId],
        );
        logEvent("warn", "agent", `Agent stalled in think: ${err.message}`, { taskId: runId });
        break;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      await saveStep(runId, stepNumber, "think", { error: errMsg, status: "failed" });

      // v1.4.0 Phase E - parse_loop detector. JSON parse failures
      // get their own counter and reason. Same recovery semantics
      // as the other loop detectors: blocked, not failed.
      if (isParseFailure(err)) {
        consecutiveParseFailures++;
        if (detectParseLoop(consecutiveParseFailures, parseFailureThreshold())) {
          await setTaskBlocked(linkedTaskId, {
            reason: "parse_loop",
            summary: `${consecutiveParseFailures} consecutive JSON parse failures on think output`,
            phase: "think",
            step: stepNumber,
            metadata: { run_id: runId, last_error: errMsg.slice(0, 200) },
          });
          await query(
            "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
            [`parse_loop: ${consecutiveParseFailures} consecutive JSON parse failures`, runId],
          );
          logEvent("warn", "agent", `parse_loop blocked: ${consecutiveParseFailures} parse failures`, { taskId: runId });
          break;
        }
      }

      consecutiveFailures++;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        await setRunStatus(runId, "failed", { error: `${maxConsecutiveFailures} consecutive failures: ${errMsg}`, completed_at: new Date().toISOString() });
        break;
      }
      stepNumber++;
      continue;
    }
    // Successful think - reset parse-failure counter.
    consecutiveParseFailures = 0;

    // v1.5 - semantic_loop staged escalation. Replaces the legacy
    // bool block. Five stages: 0 clear → 1 silent → 2 nudge → 3
    // steer → 4 model swap → 5 block. Pure evaluator decides; runner
    // applies the action. Stage 5 is the only path that breaks the
    // run loop and matches the legacy reason/summary so dashboard +
    // alerting consumers see the same shape.
    {
      const semloopCfg = semanticLoopConfig();
      if (semloopCfg.enabled) {
        const stepsForSemantic = await loadSteps(runId);
        const thoughts = stepsForSemantic
          .filter((s) => s.phase === "think" && s.status === "completed" && typeof s.thought === "string" && (s.thought as string).length > 0)
          .map((s) => extractInnerThought(s.thought as string))
          .filter((t) => t.length > 0)
          .slice(-semloopCfg.window);
        const embeddings = thoughts.length >= 2
          ? await Promise.all(thoughts.map((t) => generateEmbedding(t)))
          : [];
        const fresh = hasFreshEvidence(stepsForSemantic, semloopCfg.window);
        const semloopState = getSemanticLoopState(runId);
        const evaluation = evaluateSemanticLoop(embeddings, fresh, semloopState, semloopCfg);

        // Structured log on every evaluation (debug for Stage 0 to
        // keep the volume manageable; warn/error for higher stages).
        const logFields = {
          phase: "think",
          step: stepNumber,
          windowSize: evaluation.windowSize,
          maxSimilarity: evaluation.maxSimilarity,
          meanSimilarity: evaluation.meanSimilarity,
          freshEvidence: evaluation.freshEvidence,
          stage: evaluation.stage,
          action: evaluation.action,
          nudgesIssued: semloopState.nudgesIssued,
          modelSwapsTriggered: semloopState.modelSwapsTriggered,
          reason: evaluation.reason,
        };
        const logLevel: "debug" | "info" | "warn" | "error" =
          evaluation.stage >= 5 ? "error"
          : evaluation.stage >= 3 ? "warn"
          : evaluation.stage >= 1 ? "info"
          : "debug";
        logEvent(logLevel, "agent", `semantic_loop stage=${evaluation.stage} action=${evaluation.action}`, {
          taskId: runId, metadata: logFields,
        });

        if (evaluation.stage >= 1) {
          semloopState.lastTriggerStep = stepNumber;
          semloopState.escalationHistory.push({
            step: stepNumber, stage: evaluation.stage, similarity: evaluation.maxSimilarity,
            threshold: evaluation.threshold, freshEvidence: evaluation.freshEvidence, action: evaluation.action,
          });
        }

        if (evaluation.action === "nudge") {
          semloopState.nudgesIssued++;
          nextThinkOverrides.nudgeMessage = semanticLoopNudgeMessage();
        } else if (evaluation.action === "steer") {
          semloopState.nudgesIssued++;
          nextThinkOverrides.nudgeMessage = semanticLoopNudgeMessage();
          nextThinkOverrides.forceTool = true;
        } else if (evaluation.action === "model_swap") {
          semloopState.modelSwapsTriggered++;
          // Clear the explicit model pin so the router picks the next
          // entry in its fallback chain on the next think; bump temp
          // by the configured amount to break the sampling pattern.
          nextThinkOverrides.modelOverride = null;
          nextThinkOverrides.temperatureOverride = Math.min(1, 0.3 + semanticLoopTemperatureBoost());
          nextThinkOverrides.nudgeMessage = semanticLoopNudgeMessage();
        } else if (evaluation.action === "block") {
          // Stage 5 - escalation exhausted. Persist history to the
          // run's context JSONB so the dashboard prompt can render
          // the full chain after the fact (no schema change needed
          // - context is already JSONB on agent_runs).
          await query(
            `UPDATE agent_runs SET context = jsonb_set(COALESCE(context, '{}'::jsonb), '{semantic_loop_history}', $1::jsonb, true) WHERE id = $2`,
            [JSON.stringify(semloopState.escalationHistory), runId],
          );
          await setTaskBlocked(linkedTaskId, {
            reason: "semantic_loop",
            summary: "last think blocks share high semantic similarity (escalation exhausted)",
            phase: "think",
            step: stepNumber,
            metadata: {
              run_id: runId, threshold: evaluation.threshold,
              escalation: "exhausted",
              nudgesIssued: semloopState.nudgesIssued,
              modelSwapsTriggered: semloopState.modelSwapsTriggered,
              maxSimilarity: evaluation.maxSimilarity,
              meanSimilarity: evaluation.meanSimilarity,
              windowSize: evaluation.windowSize,
            },
          });
          await query(
            "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
            [`semantic_loop: escalation exhausted (nudges=${semloopState.nudgesIssued}, swaps=${semloopState.modelSwapsTriggered})`, runId],
          );
          logEvent("error", "agent", `semantic_loop blocked at step ${stepNumber} after escalation`, {
            taskId: runId, metadata: { ...logFields, escalation: "exhausted" },
          });
          semanticLoopStates.delete(runId);
          break;
        }
      }
    }

    // Check for completion
    if (action.type === "complete") {
      await setRunStatus(runId, "completed", { result: action.message ?? "Task completed", completed_at: new Date().toISOString() });
      await updateRunCounters(runId, thinkTokensIn, thinkTokensOut, thinkCost, stepNumber);
      emitAgentEvent({ run_id: runId, type: "completed", data: { result: action.message }, timestamp: new Date().toISOString() });
      sendPushNotification("Agent Complete", `${agent.name}: ${run.goal.slice(0, 50)}`, `/agents`).catch(() => {});
      await query("UPDATE tasks SET status = 'completed', output_message = $1, completed_at = NOW() WHERE id = $2", [action.message ?? "", linkedTaskId]);
      logEvent("info", "agent", `Agent run completed: ${agent.name}`, { taskId: runId });
      const { emitProjectEvent: emit1 } = await import("../workflows/event-trigger-fire.js");
      emit1("task_completed", { task_id: linkedTaskId, run_id: runId, agent: agent.slug, output: action.message ?? "" }).catch(() => undefined);
      break;
    }

    if (action.type === "fail") {
      await setRunStatus(runId, "failed", { error: action.message ?? "Agent gave up", completed_at: new Date().toISOString() });
      await updateRunCounters(runId, thinkTokensIn, thinkTokensOut, thinkCost, stepNumber);
      logEvent("info", "agent", `Agent run failed: ${action.message}`, { taskId: runId });
      break;
    }

    // ACT: Execute the action
    emitAgentEvent({ run_id: runId, type: "action", data: { action, step: stepNumber }, timestamp: new Date().toISOString() });

    const actStart = Date.now();
    let observation: string;

    if (action.type === "tool_call") {
      const toolName = action.tool ?? "unknown";

      // Tool preflight (v1.5 reliability pass).
      //
      // Validate args BEFORE the tool wrapper runs. If validation
      // fails AND the issue can't be repaired deterministically from
      // current context (goal + plan item + prior search results),
      // pause the run as awaiting_input with a tool_validation
      // BlockedReport - never burn a tool call on something the
      // wrapper would just reject. If a repair succeeds, swap the
      // action's args and continue normally.
      {
        const stepsForPreflight = await loadSteps(runId);
        const planItemKey = (action as unknown as Record<string, unknown>).plan_item as string | undefined;
        const planItemDescription = planItemKey
          ? (plan.items.find((i) => i.key === planItemKey)?.description ?? null)
          : null;
        const ctx = buildPreflightContext({
          goal: run.goal,
          planItemDescription,
          steps: stepsForPreflight,
        });
        const result = preflightToolCall(toolName, action.args ?? {}, ctx);
        // v1.5 - in minimal clarification mode, skip the in-run pause
        // and let the tool wrapper produce its own error observation.
        // The action_loop detector still catches a 2nd identical
        // failure and surfaces a recoverable pause then. heavy and
        // balanced both pause at the first preflight failure.
        const inRunMode = (run.context as Record<string, unknown> | null | undefined)?.clarification_mode;
        const minimalMode = inRunMode === "minimal";
        if (!result.ok && !minimalMode) {
          // v1.5 follow-up - convert the preflight failure into an
          // in-run assumption pause that uses the SAME UI card as
          // the pre-research clarification. Builds a 4-option MC
          // question (Continue / Narrow / Skip / Custom) so the
          // user can drive recovery without restarting.
          let trigger: AssumptionTrigger;
          if (result.code === "missing_query") {
            trigger = { kind: "missing_query", toolName, planItemDescription, goal: run.goal };
          } else if (result.code === "missing_url") {
            trigger = { kind: "missing_url", toolName };
          } else if (result.code === "missing_source") {
            const url = ((action.args as { url?: string } | undefined)?.url ?? "").toString();
            trigger = { kind: "missing_source", toolName, url };
          } else if (result.code === "invalid_source") {
            const url = ((action.args as { url?: string } | undefined)?.url ?? "").toString();
            const got = ((action.args as { source?: unknown } | undefined)?.source ?? "").toString();
            trigger = { kind: "invalid_source", toolName, url, got };
          } else {
            trigger = { kind: "ambiguous_direction", reason: result.message };
          }
          const { question, reason } = buildAssumptionQuestion(trigger);

          // Session auto-allow check (v1.5 follow-up). Before pausing,
          // see if the user has already saved a "always allow for this
          // session" rule with a matching fingerprint. If so, apply it
          // directly + emit a calm system note in the trace, and skip
          // the pause entirely. The fingerprint covers
          // question_type / tool / error_class / plan_phase. Safety
          // categories (delete_file, etc.) are filtered server-side
          // by findAutoAllow → never reachable here.
          const ctxAA = (run.context as Record<string, unknown> | null | undefined) ?? {};
          const autoAllowRules = Array.isArray(ctxAA.session_auto_allows)
            ? (ctxAA.session_auto_allows as SessionAutoAllow[])
            : [];
          const incomingFingerprint = buildFingerprint({
            question_type: trigger.kind,
            tool_name: toolName,
            error_class: result.code,
            plan_phase: planItemKey ?? null,
            // Use the most-likely action_category for this trigger
            // (the fingerprint includes action_category, but the
            // user's saved rule will have THEIR chosen category;
            // we lookup by qt+tool+err+phase first then refine).
            action_category: "retry", // placeholder - findAutoAllow ignores act= component below
          });
          // Search by ALL safe categories so any saved rule for this
          // qt+tool+err+phase matches regardless of which option the
          // user originally picked.
          const matched = (() => {
            const fpPrefix = incomingFingerprint.replace(/\|act=.*$/, "|act=");
            for (const r of autoAllowRules) {
              if (r.fingerprint.startsWith(fpPrefix)) {
                // Re-validate via findAutoAllow's full safety + custom-text checks.
                const single = findAutoAllow([r], r.fingerprint);
                if (single) return single;
              }
            }
            return null;
          })();
          if (matched) {
            // Apply the saved choice. For category=custom we use
            // matched.custom_text as the binding instruction;
            // otherwise we treat the choice as a one-step direction
            // (continue / retry / narrow / skip).
            const note = matched.custom_text
              ? `Applied your saved session choice: ${matched.selected_option_label} - "${matched.custom_text}"`
              : `Applied your saved session choice: ${matched.selected_option_label}.`;
            await saveStep(runId, stepNumber, "act", {
              action: { type: "message_user", message: note },
              observation: note,
              status: "completed",
              duration_ms: Date.now() - actStart,
            });
            stepNumber++;
            await saveStep(runId, stepNumber, "observe", {
              observation: note,
              status: "completed",
            });
            stepNumber++;
            // Append to in_run_clarification_history so generateNextAction
            // sees the saved direction in plan.reasoning on the next loop iteration.
            const updatedHistory = Array.isArray(ctxAA.in_run_clarification_history)
              ? [...(ctxAA.in_run_clarification_history as unknown[])]
              : [];
            updatedHistory.push({
              question, // synthesized question shape
              answers: [{
                question_key: question.key,
                option_id: matched.selected_option_id,
                selected_option_label: matched.selected_option_label,
                ...(matched.custom_text ? { custom_text: matched.custom_text } : {}),
                answered_at: new Date().toISOString(),
              }],
              resolved_at: new Date().toISOString(),
              plan_item: planItemKey ?? null,
              auto_applied: true,
              auto_applied_fingerprint: matched.fingerprint,
            });
            await query(
              "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
              [JSON.stringify({ in_run_clarification_history: updatedHistory }), runId],
            );
            logEvent("info", "agent", `Auto-applied session choice for ${trigger.kind}: ${matched.selected_option_label}`, {
              taskId: runId,
              metadata: { event: "session_auto_allow_applied", fingerprint: matched.fingerprint },
            });
            // Continue the main loop - don't pause. Skip the
            // canonical "pause + setRunStatus(awaiting_input)" path
            // by `continue`-ing past the rest of the act block.
            continue;
          }

          // Persist the question + per-question reason on context so
          // the AgentClarificationCard (already in production for the
          // pre-research gate) renders without changes. Also mark the
          // pending plan item so /input can resume from the right spot.
          // Also surface the fingerprint so the card can offer
          // "Always allow for this agent session" with the correct id.
          const ctxNow = (run.context as Record<string, unknown> | null | undefined) ?? {};
          const nextContext = {
            ...ctxNow,
            // The card reads context.clarification_questions; we
            // overwrite with the in-run question (single MC, not the
            // 3-question pre-research set). The pre-research gate is
            // already past at this point - clarification_done is true
            // - so reusing the same key is safe and avoids client-side
            // branching.
            clarification_questions: [question],
            clarification_reason: reason,
            clarification_pending: true,
            clarification_in_run: true,
            // Drop any prior in-run answer so the card renders fresh.
            in_run_pending_plan_item: planItemKey ?? null,
            in_run_pending_action: { tool: toolName, args: action.args ?? {} },
            // Trigger metadata for "Always allow this session" - the
            // /input endpoint reads this when always_allow=true to
            // compute the fingerprint server-side. Keeping the
            // fingerprint inputs server-authoritative avoids client
            // tampering.
            clarification_trigger_meta: {
              question_type: trigger.kind,
              tool_name: toolName,
              error_class: result.code,
              plan_phase: planItemKey ?? null,
            },
          };
          await query("UPDATE agent_runs SET context = $1 WHERE id = $2", [JSON.stringify(nextContext), runId]);

          const observation = `Asking the user before continuing: ${result.userMessage}`;
          await saveStep(runId, stepNumber, "act", {
            action: { type: "message_user", message: `Asking the user for direction before research begins. ${result.userMessage}` },
            observation,
            status: "completed",
            duration_ms: Date.now() - actStart,
          });
          stepNumber++;
          await saveStep(runId, stepNumber, "observe", {
            observation: "Waiting for the user's clarification answers.",
            status: "completed",
          });
          await setTaskBlocked(linkedTaskId, {
            reason: "awaiting_clarification",
            summary: result.userMessage,
            phase: "act",
            step: stepNumber,
            metadata: { run_id: runId, tool: toolName, code: result.code, plan_item: planItemKey, in_run: true },
          });
          await setRunStatus(runId, "awaiting_input");
          await updateRunCounters(runId, thinkTokensIn, thinkTokensOut, thinkCost, stepNumber);
          emitAgentEvent({
            run_id: runId,
            type: "status_changed",
            data: { status: "awaiting_input", reason: "awaiting_clarification", code: result.code, in_run: true },
            timestamp: new Date().toISOString(),
          });
          logEvent("warn", "agent", `in-run clarification at step ${stepNumber}: ${result.code}`, { taskId: runId });
          break;
        }
        // Repair succeeded (or args were already valid). Apply repaired
        // args back onto the action so executeToolAction sees the
        // canonical version, AND so the action_loop detector compares
        // the post-repair shape (preventing endless retries with the
        // same broken action). Only the OK branch carries args - in
        // minimal mode we may also fall through here with !result.ok,
        // in which case we leave args alone and let the wrapper fail.
        if (result.ok && result.args !== action.args) {
          (action as unknown as { args: Record<string, unknown> }).args = result.args;
        }
      }

      const tTool = toolTimeoutMs(toolName);
      try {
        observation = await withPhaseTimeout(`act:${toolName}`, tTool, () =>
          executeToolAction(action, linkedTaskId, assistantUuid, projectDir),
        );
        // Canvas auto-create. After a successful file_write, classify
        // the path and - if the file is previewable + the run is
        // chat-linked - insert an artifact row tied to the
        // originating conversation. The chat polls
        // /v1/conversations/:id/artifacts every 5s and the side panel
        // auto-opens on auto_open_preference='auto'. Failures are
        // soft-logged so they never break the agent run.
        if (toolName === "file_write" && typeof observation === "string" && !observation.startsWith("Error:")) {
          createArtifactFromFileWrite(action, runId, linkedTaskId).catch((e) => {
            logEvent("warn", "canvas", `auto-artifact create failed: ${e instanceof Error ? e.message : String(e)}`, { taskId: runId });
          });
        }
      } catch (err) {
        if (err instanceof StallTimeoutError) {
          await saveStep(runId, stepNumber, "act", {
            action,
            error: err.message,
            status: "failed",
            duration_ms: Date.now() - actStart,
          });
          await setTaskBlocked(linkedTaskId, {
            reason: "stall_timeout",
            summary: err.message,
            phase: err.phase,
            step: stepNumber,
            metadata: { run_id: runId, tool: toolName, timeout_ms: err.timeoutMs },
          });
          await query(
            "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
            [err.message, runId],
          );
          logEvent("warn", "agent", `Agent stalled in tool ${toolName}: ${err.message}`, { taskId: runId });
          break;
        }
        // Non-timeout errors fall through to existing observation handling.
        observation = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if (action.type === "message_user") {
      await setRunStatus(runId, "awaiting_input");
      observation = "Waiting for user input...";
      await saveStep(runId, stepNumber, "act", { action, observation, status: "completed", duration_ms: Date.now() - actStart });
      await updateRunCounters(runId, thinkTokensIn, thinkTokensOut, thinkCost, stepNumber);
      stepNumber++;
      break; // Will resume when user provides input
    } else {
      observation = "Unknown action type";
    }

    const actDuration = Date.now() - actStart;

    await saveStep(runId, stepNumber, "act", {
      action,
      status: "completed",
      duration_ms: actDuration,
    });
    stepNumber++;

    // OBSERVE: Record the result
    const isError = observation.startsWith("Error:");
    await saveStep(runId, stepNumber, "observe", {
      observation,
      status: isError ? "failed" : "completed",
    });

    emitAgentEvent({ run_id: runId, type: "observation", data: { observation: observation.slice(0, 500), step: stepNumber }, timestamp: new Date().toISOString() });

    // v1.4.0 Phase E - action_loop + chain_loop detectors. Run after
    // every observe (the act + observe pair is now persisted). Pull
    // fresh steps from the DB so the just-saved act/observe rows
    // participate in detection.
    {
      const stepsForLoop = await loadSteps(runId);
      const planItemKey0 = (action as unknown as Record<string, unknown>).plan_item as string | undefined;
      if (detectActionLoop(stepsForLoop, planItemKey0 ?? null)) {
        // v1.5 - action_loop now routes through the in-run clarification
        // card with a failed_lookup MC question (Retry / Narrow / Skip
        // / Custom). Same UI as preflight pauses; same recovery model.
        const lastAct = action;
        const lastTool = (lastAct as { tool?: string }).tool ?? "the last tool";
        const lastObsRow = await query<{ observation: string | null }>(
          "SELECT observation FROM agent_steps WHERE run_id=$1 AND phase='observe' ORDER BY step_number DESC LIMIT 1",
          [runId]
        );
        const lastError = lastObsRow.rows[0]?.observation?.replace(/^Error:\s*/, "") ?? "unknown error";
        const { question, reason } = buildAssumptionQuestion({ kind: "failed_lookup", toolName: lastTool, lastError });
        const ctxNow = (run.context as Record<string, unknown> | null | undefined) ?? {};

        // v1.5 - session auto-allow check for action_loop pauses too.
        // Same fingerprint shape as preflight pauses; reuses any
        // matching saved rule for failed_lookup on this tool.
        const aaRules = Array.isArray(ctxNow.session_auto_allows)
          ? (ctxNow.session_auto_allows as SessionAutoAllow[]) : [];
        const fpPrefix = buildFingerprint({
          question_type: "failed_lookup",
          tool_name: lastTool,
          error_class: lastError.slice(0, 40),
          plan_phase: planItemKey0 ?? null,
          action_category: "retry",
        }).replace(/\|act=.*$/, "|act=");
        const aaMatched = (() => {
          for (const r of aaRules) {
            if (r.fingerprint.startsWith(fpPrefix)) {
              const single = findAutoAllow([r], r.fingerprint);
              if (single) return single;
            }
          }
          return null;
        })();
        if (aaMatched) {
          const note = aaMatched.custom_text
            ? `Applied your saved session choice: ${aaMatched.selected_option_label} - "${aaMatched.custom_text}"`
            : `Applied your saved session choice: ${aaMatched.selected_option_label}.`;
          await saveStep(runId, stepNumber, "act", {
            action: { type: "message_user", message: note },
            observation: note,
            status: "completed",
            duration_ms: 0,
          });
          stepNumber++;
          await saveStep(runId, stepNumber, "observe", {
            observation: note,
            status: "completed",
          });
          stepNumber++;
          const updatedHistory = Array.isArray(ctxNow.in_run_clarification_history)
            ? [...(ctxNow.in_run_clarification_history as unknown[])] : [];
          updatedHistory.push({
            question,
            answers: [{
              question_key: question.key,
              option_id: aaMatched.selected_option_id,
              selected_option_label: aaMatched.selected_option_label,
              ...(aaMatched.custom_text ? { custom_text: aaMatched.custom_text } : {}),
              answered_at: new Date().toISOString(),
            }],
            resolved_at: new Date().toISOString(),
            plan_item: planItemKey0 ?? null,
            auto_applied: true,
            auto_applied_fingerprint: aaMatched.fingerprint,
          });
          await query(
            "UPDATE agent_runs SET context = context || $1 WHERE id = $2",
            [JSON.stringify({ in_run_clarification_history: updatedHistory }), runId],
          );
          logEvent("info", "agent", `Auto-applied session choice for action_loop: ${aaMatched.selected_option_label}`, {
            taskId: runId,
            metadata: { event: "session_auto_allow_applied", fingerprint: aaMatched.fingerprint, source: "action_loop" },
          });
          continue;
        }

        await query("UPDATE agent_runs SET context = $1 WHERE id = $2", [
          JSON.stringify({
            ...ctxNow,
            clarification_questions: [question],
            clarification_reason: reason,
            clarification_pending: true,
            clarification_in_run: true,
            in_run_pending_plan_item: planItemKey0 ?? null,
            // Trigger meta for "Always allow this session" - same
            // shape as preflight pauses so /input fingerprints uniformly.
            clarification_trigger_meta: {
              question_type: "failed_lookup",
              tool_name: lastTool,
              error_class: lastError.slice(0, 40),
              plan_phase: planItemKey0 ?? null,
            },
          }),
          runId,
        ]);
        await setTaskBlocked(linkedTaskId, {
          reason: "awaiting_clarification",
          summary: "The agent got stuck retrying the same tool error. It needs your input before continuing.",
          phase: "act",
          step: stepNumber,
          metadata: { run_id: runId, plan_item: planItemKey0, in_run: true, source: "action_loop" },
        });
        await setRunStatus(runId, "awaiting_input");
        emitAgentEvent({
          run_id: runId,
          type: "status_changed",
          data: { status: "awaiting_input", reason: "awaiting_clarification", source: "action_loop" },
          timestamp: new Date().toISOString(),
        });
        logEvent("warn", "agent", `action_loop → in-run clarification at step ${stepNumber}`, { taskId: runId });
        break;
      }
      if (detectChainLoop(stepsForLoop)) {
        // v1.5 - staged chain_loop response. Same arc as semantic_loop:
        // first/second detection → nudge / steer (system note attached
        // to the next think); third → model swap (clear pin + bump
        // temp); fourth → block (legacy behavior). The runner threads
        // the recovery via nextThinkOverrides which the next think
        // iteration consumes once and clears.
        const cfg = chainLoopConfig();
        const state = getChainLoopState(runId);
        const ev = evaluateChainLoop(true, state, cfg);
        const logFields = {
          phase: "act", step: stepNumber, stage: ev.stage, action: ev.action,
          nudgesIssued: state.nudgesIssued, modelSwapsTriggered: state.modelSwapsTriggered,
          reason: ev.reason,
        };
        const logLevel: "debug" | "info" | "warn" | "error" =
          ev.stage >= 5 ? "error" : ev.stage >= 3 ? "warn" : ev.stage >= 1 ? "info" : "debug";
        logEvent(logLevel, "agent", `chain_loop stage=${ev.stage} action=${ev.action}`, {
          taskId: runId, metadata: logFields,
        });

        if (ev.stage >= 1) {
          state.lastTriggerStep = stepNumber;
          state.escalationHistory.push({ step: stepNumber, stage: ev.stage, action: ev.action, reason: ev.reason });
        }

        if (ev.action === "nudge") {
          state.nudgesIssued++;
          nextThinkOverrides.nudgeMessage = chainLoopNudgeMessage();
        } else if (ev.action === "steer") {
          state.nudgesIssued++;
          nextThinkOverrides.nudgeMessage = chainLoopNudgeMessage();
          nextThinkOverrides.forceTool = true;
        } else if (ev.action === "model_swap") {
          state.modelSwapsTriggered++;
          nextThinkOverrides.modelOverride = null;
          nextThinkOverrides.temperatureOverride = Math.min(1, 0.3 + 0.2);
          nextThinkOverrides.nudgeMessage = chainLoopNudgeMessage();
        } else if (ev.action === "block") {
          // Stage 5 - escalation exhausted. Persist history to context
          // JSONB so the dashboard can show the full chain after the fact.
          await query(
            `UPDATE agent_runs SET context = jsonb_set(COALESCE(context, '{}'::jsonb), '{chain_loop_history}', $1::jsonb, true) WHERE id = $2`,
            [JSON.stringify(state.escalationHistory), runId],
          );
          await setTaskBlocked(linkedTaskId, {
            reason: "chain_loop",
            summary: "current step's action signature matches the previous step's (escalation exhausted)",
            phase: "act",
            step: stepNumber,
            metadata: {
              run_id: runId, escalation: "exhausted",
              nudgesIssued: state.nudgesIssued,
              modelSwapsTriggered: state.modelSwapsTriggered,
            },
          });
          await query(
            "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
            [`chain_loop at step ${stepNumber}: escalation exhausted (nudges=${state.nudgesIssued}, swaps=${state.modelSwapsTriggered})`, runId],
          );
          logEvent("error", "agent", `chain_loop blocked at step ${stepNumber} after escalation`, {
            taskId: runId, metadata: { ...logFields, escalation: "exhausted" },
          });
          chainLoopStates.delete(runId);
          break;
        }
      }
    }

    // Update plan item status
    const planItemKey = (action as unknown as Record<string, unknown>).plan_item as string | undefined;
    if (planItemKey && plan.items) {
      const item = plan.items.find((i) => i.key === planItemKey);
      if (item) {
        item.status = isError ? "failed" : "done";
        if (!isError) item.result = observation.slice(0, 500);
        await query("UPDATE agent_runs SET plan = $1 WHERE id = $2", [JSON.stringify(plan), runId]);
        emitAgentEvent({ run_id: runId, type: "plan_updated", data: { plan }, timestamp: new Date().toISOString() });
      }
    }

    await updateRunCounters(runId, thinkTokensIn, thinkTokensOut, thinkCost, stepNumber);
    emitAgentEvent({ run_id: runId, type: "cost_update", data: { tokens_in: thinkTokensIn, tokens_out: thinkTokensOut, cost_usd: thinkCost }, timestamp: new Date().toISOString() });

    stepNumber++;

    if (isError) {
      consecutiveFailures++;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        // Try replanning, with a soft timeout. If replan stalls, the run
        // goes blocked (resumable), not failed.
        try {
          const tReplan = replanTimeoutMs();
          const replanResult = await withPhaseTimeout("replan", tReplan, () =>
            replanAfterFailure(agent.system_prompt, run.goal, plan, planItemKey ?? "unknown", observation, modelForRun),
          );
          plan = replanResult.plan;
          await query("UPDATE agent_runs SET plan = $1 WHERE id = $2", [JSON.stringify(plan), runId]);
          await saveStep(runId, stepNumber, "replan", {
            plan_diff: plan as unknown as Record<string, unknown>,
            status: "completed",
            tokens_in: replanResult.tokens_in,
            tokens_out: replanResult.tokens_out,
            cost_usd: replanResult.cost_usd,
            // Migration 064 - record which model produced the replan.
            model: replanResult.model,
            fallback_used: replanResult.fallback_used,
          });
          await updateRunCounters(runId, replanResult.tokens_in, replanResult.tokens_out, replanResult.cost_usd, stepNumber);
          emitAgentEvent({ run_id: runId, type: "plan_updated", data: { plan }, timestamp: new Date().toISOString() });
          consecutiveFailures = 0;
          stepNumber++;
        } catch (err) {
          if (err instanceof StallTimeoutError) {
            await saveStep(runId, stepNumber, "replan", { error: err.message, status: "failed" });
            await setTaskBlocked(linkedTaskId, {
              reason: "stall_timeout",
              summary: err.message,
              phase: err.phase,
              step: stepNumber,
              metadata: { run_id: runId, timeout_ms: err.timeoutMs },
            });
            await query(
              "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
              [err.message, runId],
            );
            logEvent("warn", "agent", `Agent stalled in replan: ${err.message}`, { taskId: runId });
            break;
          }
          await setRunStatus(runId, "failed", { error: "Replanning failed after consecutive errors", completed_at: new Date().toISOString() });
          break;
        }
      }
    } else {
      consecutiveFailures = 0;
    }
  }

  // Handle abort (pause/cancel)
  if (signal.aborted) {
    const currentRun = await loadRun(runId);
    if (currentRun.status === "running") {
      await setRunStatus(runId, "paused", { paused_at: new Date().toISOString() });
      logEvent("info", "agent", `Agent run paused: ${agent.name}`, { taskId: runId });
    }
  }
  // Drop in-memory loop-detector state for this run. Resume re-enters
  // runAgent from a fresh while-loop and clean state objects.
  semanticLoopStates.delete(runId);
  chainLoopStates.delete(runId);
}
