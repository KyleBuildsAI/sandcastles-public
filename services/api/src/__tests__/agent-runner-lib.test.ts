/**
 * agent-runner library tests (services/api/src/lib/agents/agent-runner.ts).
 *
 * Single mega-export: runAgent(runId, signal). The module pulls in a
 * deep I/O graph at load time (db→pg, websocket→ws, push→web-push,
 * embeddings→workstation-manager, planner→llm→router). We mock EVERY
 * direct ../ and ./ dependency that touches I/O BEFORE the dynamic
 * import so the module loads without a database, gateway, or push
 * config. Pure helpers we KEEP real for free coverage:
 *   - ./timeout.js        (withPhaseTimeout, StallTimeoutError, *TimeoutMs)
 *   - ./tool-preflight.js (preflightToolCall, buildPreflightContext)
 *   - ./clarification.js  (DEFAULT_CLARIFICATION_QUESTIONS, builders)
 *   - ./loop-detector.js  (detectActionLoop, evaluateSemanticLoop, …)
 *   - ./session-auto-allow.js (buildFingerprint, findAutoAllow)
 *   - ./constraint-extractor.js is MOCKED (it calls the LLM); the
 *     renderLockedConstraintsBlock path runs through the real
 *     extractor only if imported - but the runner imports the symbol,
 *     so we mock the whole module and supply a pure render shim.
 *
 * The db fake is an in-memory store keyed off the SQL text. Each test
 * resets the store + scriptable planner/think handlers, then imports
 * agent-runner with a unique cache-busting query suffix (copied from
 * wallets-routes.test.ts) so module-level Maps (semanticLoopStates,
 * chainLoopStates) start clean per test.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type {
  AgentRun,
  AgentDefinition,
  AgentStep,
  AgentPlan,
  AgentAction,
} from "../lib/agents/types.js";

// ── In-memory DB store ────────────────────────────────────────────────────
interface RunRow {
  id: string;
  agent_id: string;
  task_id: string | null;
  goal: string;
  status: string;
  current_step: number;
  total_steps: number;
  plan: AgentPlan | null;
  result: string | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  context: Record<string, unknown>;
  max_duration_seconds: number | null;
  max_iterations: number | null;
  max_cost_usd: number | null;
  total_paused_seconds: number;
  started_at: string | null;
  paused_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface StepRow {
  id: string;
  run_id: string;
  step_number: number;
  phase: string;
  thought: string | null;
  action: string | null;
  observation: string | null;
  plan_diff: string | null;
  status: string;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  duration_ms: number | null;
  error: string | null;
  model: string | null;
  fallback_used: boolean;
  created_at: string;
}

interface AgentRowDef {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  system_prompt: string;
  goal_template: string | null;
  assistant_id: string;
  model: string | null;
  max_iterations: number;
  max_cost_usd: number;
  timeout_minutes: number;
  tools: string[];
  config: Record<string, unknown>;
  is_template: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface Store {
  runs: RunRow[];
  agents: AgentRowDef[];
  steps: StepRow[];
  assistants: Array<{ id: string; slug: string }>;
  messages: Array<{ task_id: string; conversation_id: string; created_at: string }>;
  tasks: Array<{ id: string; status: string }>;
  stepSeq: number;
  taskSeq: number;
}

const store: Store = {
  runs: [],
  agents: [],
  steps: [],
  assistants: [],
  messages: [],
  tasks: [],
  stepSeq: 0,
  taskSeq: 0,
};

const sqlCalls: Array<{ sql: string; params: unknown[] }> = [];

function findRun(id: string): RunRow | undefined {
  return store.runs.find((r) => r.id === id);
}

/** Apply a single `UPDATE agent_runs SET ... WHERE id = $N` mutation by
 *  walking the SET fragments. Handles the parameterised forms the runner
 *  emits; the timing/jsonb_set/COALESCE expressions are best-effort and
 *  mapped to concrete in-memory writes. */
function applyRunUpdate(sql: string, params: unknown[]): void {
  const s = sql.replace(/\s+/g, " ").trim();
  const idParam = params[params.length - 1] as string;
  const run = findRun(idParam);
  if (!run) return;
  const rec = run as unknown as Record<string, unknown>;

  // context = context || $1   (JSON merge)
  if (s.includes("context = context || $1")) {
    const patch = JSON.parse(params[0] as string) as Record<string, unknown>;
    run.context = { ...run.context, ...patch };
    return;
  }
  // context = $1   (full replace)
  if (/SET context = \$1 WHERE id = \$2/.test(s)) {
    run.context = JSON.parse(params[0] as string) as Record<string, unknown>;
    return;
  }
  // jsonb_set(... '{semantic_loop_history}' / '{chain_loop_history}', $1, ...)
  if (s.includes("jsonb_set")) {
    const m = s.match(/'\{(\w+)\}'/);
    if (m) run.context = { ...run.context, [m[1]]: JSON.parse(params[0] as string) };
    return;
  }
  // plan = $1, total_steps = $2 WHERE id = $3
  if (s.includes("plan = $1, total_steps = $2")) {
    run.plan = JSON.parse(params[0] as string) as AgentPlan;
    run.total_steps = params[1] as number;
    return;
  }
  // plan = $1 WHERE id = $2
  if (/SET plan = \$1 WHERE id = \$2/.test(s)) {
    run.plan = JSON.parse(params[0] as string) as AgentPlan;
    return;
  }
  // task_id = $1 WHERE id = $2
  if (/SET task_id = \$1 WHERE id = \$2/.test(s)) {
    run.task_id = params[0] as string;
    return;
  }
  // counters: tokens_in = tokens_in + $1, ... current_step = $4
  if (s.includes("tokens_in = tokens_in + $1")) {
    run.tokens_in += params[0] as number;
    run.tokens_out += params[1] as number;
    run.cost_usd += params[2] as number;
    run.current_step = params[3] as number;
    return;
  }
  // status='failed', error=$1, completed_at=NOW()
  if (s.includes("status = 'failed', error = $1, completed_at = NOW()")) {
    run.status = "failed";
    run.error = params[0] as string;
    run.completed_at = new Date().toISOString();
    return;
  }
  // setRunStatus generic: UPDATE agent_runs SET status = $1, updated_at = NOW(), [extras...] WHERE id = $N
  if (s.startsWith("UPDATE agent_runs SET status = $1")) {
    run.status = params[0] as string;
    // Walk extra `key = $idx` fragments (started_at, completed_at, error, result, paused_at, …)
    const setPart = s.substring(s.indexOf("SET") + 3, s.lastIndexOf("WHERE"));
    for (const frag of setPart.split(",")) {
      const m = frag.trim().match(/^(\w+) = \$(\d+)$/);
      if (m && m[1] !== "status") {
        rec[m[1]] = params[parseInt(m[2], 10) - 1];
      }
    }
    return;
  }
}

const dbFake = {
  query: async (sql: string, params: unknown[] = []) => {
    sqlCalls.push({ sql, params });
    const s = sql.replace(/\s+/g, " ").trim();

    // ── SELECTs ──────────────────────────────────────────────────────────
    if (s.startsWith("SELECT * FROM agent_runs WHERE id = $1")) {
      const r = findRun(params[0] as string);
      return { rows: r ? [{ ...r }] : [] };
    }
    if (s.startsWith("SELECT status, paused_at, total_paused_seconds FROM agent_runs WHERE id = $1")) {
      const r = findRun(params[0] as string);
      return { rows: r ? [{ status: r.status, paused_at: r.paused_at, total_paused_seconds: r.total_paused_seconds }] : [] };
    }
    if (s.startsWith("SELECT * FROM agents WHERE id = $1")) {
      const a = store.agents.find((x) => x.id === params[0]);
      return { rows: a ? [{ ...a }] : [] };
    }
    if (s.startsWith("SELECT task_id FROM agent_runs WHERE id = $1 AND task_id IS NOT NULL")) {
      const r = findRun(params[0] as string);
      return { rows: r && r.task_id ? [{ task_id: r.task_id }] : [] };
    }
    if (s.startsWith("SELECT id FROM assistants WHERE slug = $1")) {
      const a = store.assistants.find((x) => x.slug === params[0]);
      return { rows: a ? [{ id: a.id }] : [] };
    }
    if (s.startsWith("SELECT * FROM agent_steps WHERE run_id = $1 ORDER BY step_number ASC")) {
      const rows = store.steps
        .filter((st) => st.run_id === params[0])
        .sort((a, b) => a.step_number - b.step_number)
        .map((st) => ({ ...st, action: st.action ? JSON.parse(st.action) : null, plan_diff: st.plan_diff ? JSON.parse(st.plan_diff) : null }));
      return { rows };
    }
    if (s.startsWith("SELECT observation FROM agent_steps WHERE run_id=$1 AND phase='observe'")) {
      const rows = store.steps
        .filter((st) => st.run_id === params[0] && st.phase === "observe")
        .sort((a, b) => b.step_number - a.step_number);
      return { rows: rows.length ? [{ observation: rows[0].observation }] : [] };
    }
    if (s.startsWith("SELECT conversation_id FROM messages WHERE task_id = $1")) {
      const m = store.messages.filter((x) => x.task_id === params[0]).sort((a, b) => a.created_at.localeCompare(b.created_at));
      return { rows: m.length ? [{ conversation_id: m[0].conversation_id }] : [] };
    }
    if (s.includes("FROM agent_runs ar") && s.includes("JOIN tasks t")) {
      return { rows: [{ project_id: null }] };
    }
    if (s.startsWith("SELECT id FROM artifacts")) {
      return { rows: [] };
    }
    if (s.startsWith("SELECT * FROM artifacts WHERE id = $1")) {
      return { rows: [] };
    }

    // ── INSERTs ──────────────────────────────────────────────────────────
    if (s.startsWith("INSERT INTO agent_steps")) {
      store.stepSeq += 1;
      const id = `step-${store.stepSeq}`;
      const [run_id, step_number, phase, thought, action, observation, plan_diff, status, tokens_in, tokens_out, cost_usd, duration_ms, error, model, fallback_used] =
        params as [string, number, string, string | null, string | null, string | null, string | null, string, number, number, number, number | null, string | null, string | null, boolean];
      store.steps.push({
        id, run_id, step_number, phase, thought, action, observation, plan_diff,
        status, tokens_in, tokens_out, cost_usd, duration_ms, error,
        model: model ?? null, fallback_used: fallback_used ?? false,
        created_at: new Date().toISOString(),
      });
      return { rows: [{ id }] };
    }
    if (s.startsWith("INSERT INTO tasks")) {
      store.taskSeq += 1;
      const id = `task-${store.taskSeq}`;
      store.tasks.push({ id, status: "executing" });
      return { rows: [{ id }] };
    }
    if (s.startsWith("INSERT INTO artifacts")) {
      return { rows: [{ id: "artifact-1" }] };
    }

    // ── UPDATEs ──────────────────────────────────────────────────────────
    if (s.startsWith("UPDATE agent_runs SET") || s.includes("UPDATE agent_runs SET")) {
      applyRunUpdate(sql, params);
      return { rows: [] };
    }
    if (s.startsWith("UPDATE tasks SET")) {
      return { rows: [] };
    }
    if (s.startsWith("UPDATE artifacts SET")) {
      return { rows: [] };
    }

    return { rows: [] };
  },
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: { query: dbFake.query, pool: { end: async () => {} } },
});

// ── websocket / push / logger ───────────────────────────────────────────
const broadcasts: Array<Record<string, unknown>> = [];
mock.module("../lib/websocket.js", {
  namedExports: { broadcastEvent: (ev: Record<string, unknown>) => { broadcasts.push(ev); } },
});

const pushCalls: Array<{ title: string; body: string; url?: string }> = [];
mock.module("../lib/push.js", {
  namedExports: {
    sendPushNotification: async (title: string, body: string, url?: string) => { pushCalls.push({ title, body, url }); },
  },
});

const logCalls: Array<{ level: string; msg: string }> = [];
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, _component: string, message: string) => { logCalls.push({ level, msg: message }); return Promise.resolve(); },
  },
});

// ── tools/registry - executeTool returns scripted synthetic results ──────
const toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
let toolHandler: (tool: string, args: Record<string, unknown>) => { success: boolean; result: string; error?: string } =
  (_tool, _args) => ({ success: true, result: "synthetic tool output" });
mock.module("../lib/tools/registry.js", {
  namedExports: {
    TOOL_DEFINITIONS: {},
    executeTool: async (toolName: string, input: Record<string, unknown>) => {
      toolCalls.push({ tool: toolName, args: input });
      const r = toolHandler(toolName, input);
      return { success: r.success, result: r.result, error: r.error, duration_ms: 1 };
    },
  },
});

// ── embeddings - generateEmbedding returns a tiny vector ──────────────────
let embedHandler: (text: string) => Promise<number[] | null> = async () => [0.1, 0.2, 0.3];
mock.module("../lib/embeddings.js", {
  namedExports: { generateEmbedding: async (text: string) => embedHandler(text) },
});

// ── workflows/event-trigger-fire - dynamic-imported on complete/failed ────
// Real module pulls workflows/executor.js (heavy graph); mock to keep the
// dynamic import cheap + deterministic. Fire-and-forget in the source.
const emittedEvents: Array<{ type: string; payload: unknown }> = [];
mock.module("../lib/workflows/event-trigger-fire.js", {
  namedExports: {
    emitProjectEvent: async (type: string, payload: unknown) => { emittedEvents.push({ type, payload }); },
  },
});

// ── lifecycle - setTaskBlocked records ────────────────────────────────────
const blockedReports: Array<{ taskId: string; reason: string; summary: string }> = [];
mock.module("../lib/lifecycle.js", {
  namedExports: {
    setTaskBlocked: async (taskId: string, report: { reason: string; summary: string }) => {
      blockedReports.push({ taskId, reason: report.reason, summary: report.summary });
    },
  },
});

// ── capability-preflight - ok/gap scriptable ──────────────────────────────
let preflightResult: { ok: boolean; violations: unknown[]; usable_tools: string[] } = {
  ok: true, violations: [], usable_tools: ["web_search", "file_write"],
};
mock.module("../lib/agents/capability-preflight.js", {
  namedExports: {
    runCapabilityPreflight: async () => preflightResult,
  },
});

// ── constraint-extractor / validator - pure shims ────────────────────────
let extractHandler: () => Promise<{ constraints: unknown[]; tokens_in: number; tokens_out: number; cost_usd: number; fallback: boolean }> =
  async () => ({ constraints: [], tokens_in: 0, tokens_out: 0, cost_usd: 0, fallback: false });
mock.module("../lib/agents/constraint-extractor.js", {
  namedExports: {
    extractConstraints: async () => extractHandler(),
    renderLockedConstraintsBlock: (constraints: unknown[]) =>
      constraints.length > 0 ? `LOCKED CONSTRAINTS:\n${constraints.length}` : "",
  },
});

let validateHandler: () => Promise<{ violations: unknown[]; tokens_in: number; tokens_out: number; cost_usd: number }> =
  async () => ({ violations: [], tokens_in: 0, tokens_out: 0, cost_usd: 0 });
mock.module("../lib/agents/constraint-validator.js", {
  namedExports: {
    validatePlanAgainstConstraints: async () => validateHandler(),
    renderViolationFeedback: (violations: unknown[]) => `VIOLATIONS: ${(violations as unknown[]).length}`,
  },
});

// ── agent-planner - scripted plan + think + replan ───────────────────────
interface PlanResult { plan: AgentPlan; tokens_in: number; tokens_out: number; cost_usd: number; model: string; fallback_used: boolean }
interface ThinkResult { summary: string; thought: string; action: AgentAction; tokens_in: number; tokens_out: number; cost_usd: number; model: string; fallback_used: boolean }

const defaultPlan: AgentPlan = {
  goal: "g",
  items: [{ key: "step1", description: "do the thing", status: "todo" }],
  reasoning: "because",
};

let planHandler: () => Promise<PlanResult> = async () => ({
  plan: { ...defaultPlan, items: defaultPlan.items.map((i) => ({ ...i })) },
  tokens_in: 10, tokens_out: 5, cost_usd: 0.01, model: "test-model", fallback_used: false,
});

// FIFO queue of think results; falls back to a `complete` when drained.
let thinkQueue: ThinkResult[] = [];
// When set, the next generateNextAction call throws this instead of
// returning. Stays set across calls (the failure paths want repeated
// throws). mock.module is one-shot per path, so throws are routed
// through this module-level flag rather than a re-registered mock.
let thinkThrowError: Error | null = null;
function mockThinkThrow(err: Error): void { thinkThrowError = err; }
const thinkCalls: Array<{ overrides: unknown; model: string | null }> = [];
function think(action: AgentAction, over: Partial<ThinkResult> = {}): ThinkResult {
  return {
    summary: "summary", thought: "thinking about it", action,
    tokens_in: 2, tokens_out: 1, cost_usd: 0.001, model: "test-model", fallback_used: false,
    ...over,
  };
}

let replanHandler: () => Promise<PlanResult> = async () => ({
  plan: { ...defaultPlan, items: defaultPlan.items.map((i) => ({ ...i })) },
  tokens_in: 3, tokens_out: 2, cost_usd: 0.002, model: "test-model", fallback_used: false,
});

mock.module("../lib/agents/agent-planner.js", {
  namedExports: {
    generateInitialPlan: async () => planHandler(),
    generateNextAction: async (
      _sys: string, _goal: string, _plan: AgentPlan, _steps: AgentStep[],
      _tools: string[], model: string | null, overrides: unknown,
    ) => {
      thinkCalls.push({ overrides, model });
      if (thinkThrowError) throw thinkThrowError;
      const next = thinkQueue.shift();
      if (next) return next;
      return think({ type: "complete", message: "all done" });
    },
    replanAfterFailure: async () => replanHandler(),
  },
});

// ── Builders + reset ──────────────────────────────────────────────────────
function makeAgent(over: Partial<AgentRowDef> = {}): AgentRowDef {
  return {
    id: "agent-1", name: "Tester", slug: "tester", description: null,
    system_prompt: "You are a tester.", goal_template: null, assistant_id: "tester-assistant",
    model: "test-model", max_iterations: 25, max_cost_usd: 5, timeout_minutes: 60,
    tools: ["web_search", "file_write"], config: {}, is_template: false, enabled: true,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z", ...over,
  };
}

function makeRun(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1", agent_id: "agent-1", task_id: null, goal: "Build a thing",
    status: "pending", current_step: 0, total_steps: 0, plan: null, result: null, error: null,
    tokens_in: 0, tokens_out: 0, cost_usd: 0,
    // minimal mode skips the pre-research clarification gate AND in-run pauses
    context: { clarification_mode: "minimal", clarification_done: true },
    max_duration_seconds: null, max_iterations: null, max_cost_usd: null,
    total_paused_seconds: 0, started_at: null, paused_at: null, completed_at: null,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z", ...over,
  };
}

function reset(): void {
  store.runs = [];
  store.agents = [];
  store.steps = [];
  store.assistants = [{ id: "assistant-uuid-1", slug: "tester-assistant" }];
  store.messages = [];
  store.tasks = [];
  store.stepSeq = 0;
  store.taskSeq = 0;
  sqlCalls.length = 0;
  broadcasts.length = 0;
  pushCalls.length = 0;
  logCalls.length = 0;
  toolCalls.length = 0;
  blockedReports.length = 0;
  emittedEvents.length = 0;
  thinkCalls.length = 0;
  thinkQueue = [];
  thinkThrowError = null;
  preflightResult = { ok: true, violations: [], usable_tools: ["web_search", "file_write"] };
  toolHandler = () => ({ success: true, result: "synthetic tool output" });
  embedHandler = async () => [0.1, 0.2, 0.3];
  extractHandler = async () => ({ constraints: [], tokens_in: 0, tokens_out: 0, cost_usd: 0, fallback: false });
  validateHandler = async () => ({ violations: [], tokens_in: 0, tokens_out: 0, cost_usd: 0 });
  planHandler = async () => ({
    plan: { ...defaultPlan, items: defaultPlan.items.map((i) => ({ ...i })) },
    tokens_in: 10, tokens_out: 5, cost_usd: 0.01, model: "test-model", fallback_used: false,
  });
  replanHandler = async () => ({
    plan: { ...defaultPlan, items: defaultPlan.items.map((i) => ({ ...i })) },
    tokens_in: 3, tokens_out: 2, cost_usd: 0.002, model: "test-model", fallback_used: false,
  });
  // WORKSPACE_DIR must point somewhere writable for ensureProjectDir's mkdirSync.
  process.env.WORKSPACE_DIR = "/tmp/agent-runner-test-ws";
  // Disable the semantic-loop detector by default so the common happy path
  // doesn't depend on embedding similarity. Individual tests re-enable.
  process.env.AGENT_SEMLOOP_ENABLED = "false";
  process.env.AGENT_CHAINLOOP_ENABLED = "false";
}

type RunAgentFn = (runId: string, signal: AbortSignal) => Promise<void>;
async function loadRunner(): Promise<{ runAgent: RunAgentFn }> {
  const mod = await import(`../lib/agents/agent-runner.js?t=${Date.now()}-${Math.random()}`);
  return mod as { runAgent: RunAgentFn };
}

const NEVER_ABORT = new AbortController().signal;

// ── Tests ───────────────────────────────────────────────────────────────

test("successful tool-call loop terminates on complete", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun());
  // think → tool_call (file_write), then drained → complete
  // plan_item is a TOP-LEVEL property of the action (not inside args) -
  // the runner reads (action as Record<string,unknown>).plan_item.
  const fileWriteAction = { type: "tool_call", tool: "file_write", args: { path: "out.txt", content: "hi" }, plan_item: "step1" } as unknown as AgentAction;
  thinkQueue = [think(fileWriteAction)];
  toolHandler = () => ({ success: true, result: "wrote file" });

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "completed", "run finished completed");
  assert.equal(run.result, "all done");
  // The tool was actually dispatched with the (preflight-passed) args.
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].tool, "file_write");
  // A plan was generated + persisted.
  assert.ok(run.plan, "plan persisted on run");
  assert.equal(run.plan!.items[0].status, "done", "plan item marked done after success");
  // Completion fired a push + completed WS event.
  assert.ok(pushCalls.some((p) => p.title === "Agent Complete"));
  assert.ok(broadcasts.some((b) => b.type === "agent_event" && (b.data as Record<string, unknown>).agent_event_type === "completed"));
  // A linked task got created.
  assert.equal(store.tasks.length, 1);
});

test("plan persists then resume path skips re-planning", async () => {
  reset();
  store.agents.push(makeAgent());
  // Pre-seed a plan so the !run.plan branch is skipped (resume path).
  const seededPlan: AgentPlan = { goal: "g", items: [{ key: "k", description: "d", status: "todo" }], reasoning: "seed" };
  store.runs.push(makeRun({ plan: seededPlan, current_step: 2 }));
  thinkQueue = [think({ type: "complete", message: "resumed-complete" })];

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  // generateInitialPlan never invoked because a plan already existed.
  assert.ok(!sqlCalls.some((c) => /plan = \$1, total_steps = \$2/.test(c.sql)), "no initial-plan persist on resume");
  assert.equal(findRun("run-1")!.status, "completed");
  assert.equal(findRun("run-1")!.result, "resumed-complete");
});

test("guard rejection (max iterations) pauses run awaiting_input", async () => {
  reset();
  // max_iterations override of 1, current_step already at 1 → guard askUser.
  store.agents.push(makeAgent({ max_iterations: 1 }));
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" }, current_step: 5, max_iterations: 1 }));

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  // checkGuards returns askUser → setRunStatus("awaiting_input") then break.
  assert.equal(findRun("run-1")!.status, "awaiting_input");
  // No think occurred (we broke before THINK).
  assert.equal(thinkCalls.length, 0);
  assert.ok(pushCalls.some((p) => p.title === "Agent needs input"));
});

test("guard duration_cap records a BlockedReport and pauses", async () => {
  reset();
  store.agents.push(makeAgent());
  // Started 10000s ago with a 60s active cap → duration_cap guard fires.
  const started = new Date(Date.now() - 10_000_000).toISOString();
  store.runs.push(makeRun({
    plan: { goal: "g", items: [], reasoning: "" },
    started_at: started, max_duration_seconds: 60, total_paused_seconds: 0, status: "running",
  }));

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  assert.equal(findRun("run-1")!.status, "awaiting_input");
  assert.ok(blockedReports.some((b) => b.reason === "duration_cap"), "duration_cap blocked report written");
  assert.equal(thinkCalls.length, 0);
});

test("capability preflight gap returns early without planning", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun());
  preflightResult = { ok: false, violations: [{ kind: "x" }], usable_tools: [] };

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  // Returns immediately after preflight - never plans, never thinks.
  assert.equal(thinkCalls.length, 0);
  assert.ok(!sqlCalls.some((c) => /plan = \$1, total_steps = \$2/.test(c.sql)));
  // Status was flipped to running but the loop never ran.
  assert.equal(findRun("run-1")!.status, "running");
});

test("clarification gate pauses on first pass when not in minimal mode", async () => {
  reset();
  store.agents.push(makeAgent());
  // Fresh run, no plan yet, heavy mode (not done) → pre-research gate fires.
  store.runs.push(makeRun({ context: {} }));

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "awaiting_input", "paused at clarification gate");
  assert.equal(run.context.clarification_pending, true);
  assert.ok(blockedReports.some((b) => b.reason === "awaiting_clarification"));
  // Plan WAS generated (gate is after planning), but no think happened.
  assert.equal(thinkCalls.length, 0);
  assert.ok(run.plan, "plan generated before gate");
});

test("think failure path: 3 consecutive failures → run failed", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" } }));
  // Every think throws a non-parse error; after maxConsecutiveFailures=3 → failed.
  mockThinkThrow(new Error("model exploded"));

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "failed");
  assert.ok((run.error ?? "").includes("consecutive failures"));
});

test("parse_loop: consecutive JSON-parse failures block the run", async () => {
  reset();
  process.env.AGENT_LOOPS_PARSE_FAILURE_THRESHOLD = "3";
  store.agents.push(makeAgent());
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" } }));
  // isParseFailure matches messages starting with "Failed to parse JSON".
  mockThinkThrow(new Error("Failed to parse JSON: unexpected token"));

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "failed");
  assert.ok(blockedReports.some((b) => b.reason === "parse_loop"), "parse_loop blocked report");
  delete process.env.AGENT_LOOPS_PARSE_FAILURE_THRESHOLD;
});

test("fail action terminates the run as failed", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" } }));
  thinkQueue = [think({ type: "fail", message: "cannot proceed" })];

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "failed");
  assert.equal(run.error, "cannot proceed");
});

test("message_user action pauses run awaiting_input", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" } }));
  thinkQueue = [think({ type: "message_user", message: "what next?" })];

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  assert.equal(findRun("run-1")!.status, "awaiting_input");
});

test("tool error observation marks plan item failed and continues to complete", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun());
  const searchAction = { type: "tool_call", tool: "web_search", args: { query: "test query" }, plan_item: "step1" } as unknown as AgentAction;
  thinkQueue = [think(searchAction)];
  toolHandler = () => ({ success: false, result: "", error: "search denied" });

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  const run = findRun("run-1")!;
  assert.equal(run.status, "completed", "next think drained → complete");
  // The errored tool produced an observe step with status=failed.
  assert.ok(store.steps.some((s) => s.phase === "observe" && s.status === "failed"));
});

test("aborted signal before loop pauses a running run", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun({ plan: { goal: "g", items: [], reasoning: "" }, status: "running" }));
  const ac = new AbortController();
  ac.abort();

  const { runAgent } = await loadRunner();
  await runAgent("run-1", ac.signal);

  // while(!signal.aborted) body never runs; abort handler flips running→paused.
  assert.equal(findRun("run-1")!.status, "paused");
  assert.equal(thinkCalls.length, 0);
});

test("missing run throws", async () => {
  reset();
  const { runAgent } = await loadRunner();
  await assert.rejects(() => runAgent("does-not-exist", NEVER_ABORT), /not found/);
});

test("constraint extraction failure is swallowed (fail-soft) and run proceeds", async () => {
  reset();
  store.agents.push(makeAgent());
  store.runs.push(makeRun());
  extractHandler = async () => { throw new Error("extractor boom"); };
  thinkQueue = [think({ type: "complete", message: "ok despite extractor failure" })];

  const { runAgent } = await loadRunner();
  await runAgent("run-1", NEVER_ABORT);

  assert.equal(findRun("run-1")!.status, "completed");
  assert.ok(logCalls.some((l) => l.level === "warn" && l.msg.includes("Constraint extraction failed")));
});
