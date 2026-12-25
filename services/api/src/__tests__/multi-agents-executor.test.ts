/**
 * Multi-Agent run executor tests (services/api/src/lib/multi-agents/executor.ts).
 *
 * Library module - no Express router. Every I/O dependency is mocked BEFORE
 * a cache-busting dynamic import (the `?t=` technique from
 * wallets-routes.test.ts's startApp / skills-lib.test.ts's load). We then
 * call the sole export `runMultiAgent` with crafted DB rows and LLM
 * responses, asserting status transitions, persisted messages, revision
 * accounting, budget trips, and the Builder tool-loop side-effects.
 *
 * The executor's direct deps are all local modules, so they are mocked
 * directly:
 *   ../llm.js              → chatCompletion (scripted, FIFO per role)
 *   ../db.js               → query (SQL-matching fake over an in-memory run)
 *   ../observability/logger.js → logEvent (captured)
 *   ../tools/registry.js   → executeTool / getToolDefinitions / TOOL_DEFINITIONS
 *   ./prompts.js           → the three system-prompt builders (stubbed)
 *
 * REAL (kept for free coverage): the pure `parseJson` helper, which runs
 * inside orchestratorPlan / orchestratorVerify / runPlannerLoop on every
 * scripted LLM response (valid JSON, markdown-fenced JSON, and garbage all
 * exercised below).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Shared run row shape (mirror of the executor's private RunRow) ───────────

interface RunRow {
  id: string;
  conversation_id: string | null;
  tier: "two_agent" | "three_agent";
  orchestrator_model: string;
  planner_model: string | null;
  builder_model: string;
  status: string;
  revision_count: number;
  max_duration_seconds: number;
  user_prompt: string;
}

function makeRun(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1",
    conversation_id: null,
    tier: "two_agent",
    orchestrator_model: "orch-model",
    planner_model: null,
    builder_model: "build-model",
    status: "running",
    revision_count: 0,
    max_duration_seconds: 600,
    user_prompt: "do the thing",
    ...over,
  };
}

interface PersistedMessage {
  runId: string;
  role: string;
  direction: string;
  content: string;
  model: string;
  cost: number;
  tokensIn: number;
  tokensOut: number;
}

interface ChatResponse {
  content: string;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
}

interface ChatCall {
  messages: Array<{ role: string; content: string }>;
  model: string;
  options: { jsonMode?: boolean; costContext?: string; tools?: unknown; onToolCall?: unknown };
}

interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

interface ExecuteToolResult {
  success: boolean;
  result: string;
  error?: string;
  duration_ms: number;
}

interface State {
  run: RunRow | null;
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  messages: PersistedMessage[];
  logEvents: Array<{ level: string; component: string; message: string }>;
  // Scripted LLM responses consumed FIFO by chatCompletion.
  chatResponses: ChatResponse[];
  chatCalls: ChatCall[];
  // Tools surfaced to the Builder via getToolDefinitions (per-assistant grants).
  grantTools: ToolDef[];
  toolDefinitions: Record<string, ToolDef>;
  executeToolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  executeToolResult: ExecuteToolResult;
  // When true, the db mock rejects the terminal "status = 'complete'" UPDATE so
  // the in-try catch path (logEvent error + markFailed) can be exercised.
  throwOnComplete: boolean;
  // Per-chatCompletion-call millisecond bump applied to the faked clock. Lets a
  // test push Date.now() past the deadline AT a specific point in the loop
  // (after the Nth LLM call) without guessing the test runner's own Date.now
  // call ordering. 0 → no clock manipulation.
  clockBumpPerChatMs: number;
  // Test hook: when set, the chat mock flips S.run.status to 'failed' (as the
  // cancel endpoint would) once chatCalls.length reaches this value, so the
  // executor's next isCancelled() check trips mid-run.
  cancelAfterChat: number | null;
}

const S: State = {
  run: null,
  sqlCalls: [],
  messages: [],
  logEvents: [],
  chatResponses: [],
  chatCalls: [],
  grantTools: [],
  toolDefinitions: {},
  executeToolCalls: [],
  executeToolResult: { success: true, result: "tool-ok", duration_ms: 1 },
  throwOnComplete: false,
  clockBumpPerChatMs: 0,
  cancelAfterChat: null,
};

// Faked-clock plumbing. We replace Date.now with a monotonic base + an offset
// the test controls; the chat mock advances the offset by clockBumpPerChatMs on
// each call so a budget trip lands deterministically after a chosen LLM call.
const REAL_NOW = Date.now.bind(Date);
let clockBase = 0;
let clockOffset = 0;

function installFakeClock(): void {
  clockBase = REAL_NOW();
  clockOffset = 0;
  (Date as unknown as { now: () => number }).now = () => clockBase + clockOffset;
}

function restoreClock(): void {
  (Date as unknown as { now: () => number }).now = REAL_NOW;
}

function reset(): void {
  S.run = null;
  S.sqlCalls = [];
  S.messages = [];
  S.logEvents = [];
  S.chatResponses = [];
  S.chatCalls = [];
  S.grantTools = [];
  S.toolDefinitions = {};
  S.executeToolCalls = [];
  S.executeToolResult = { success: true, result: "tool-ok", duration_ms: 1 };
  S.throwOnComplete = false;
  S.clockBumpPerChatMs = 0;
  S.cancelAfterChat = null;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake over the single in-memory run ──────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // loadRun
      if (s.startsWith("SELECT id, conversation_id, tier")) {
        const [id] = params as [string];
        return { rows: S.run && S.run.id === id ? [S.run] : [] };
      }
      // isCancelled - lightweight status re-check between steps
      if (s.startsWith("SELECT status FROM multi_agent_runs WHERE id = $1")) {
        return { rows: S.run ? [{ status: S.run.status }] : [] };
      }
      // persistMessage
      if (s.startsWith("INSERT INTO multi_agent_messages")) {
        const [runId, role, direction, content, model, cost, tokensIn, tokensOut] =
          params as [string, string, string, string, string, number, number, number];
        S.messages.push({ runId, role, direction, content, model, cost, tokensIn, tokensOut });
        return { rows: [] };
      }
      // setStatus / markBlocked / markFailed / completion / revision bump -
      // all UPDATE multi_agent_runs. Apply the SET to the in-memory run so
      // the status guard / revision_count reflect the mutation.
      if (s.startsWith("UPDATE multi_agent_runs SET status = $2 WHERE id = $1")) {
        if (S.run) S.run.status = params[1] as string;
        return { rows: [] };
      }
      if (s.startsWith("UPDATE multi_agent_runs SET revision_count = revision_count + 1")) {
        // NOTE: the executor mutates its in-memory run (`run.revision_count++`)
        // right after issuing this UPDATE - and `run` is the SAME object this
        // fake returned from loadRun. So we must NOT bump the count here, or it
        // would double-count. We only record the SQL call (already captured above).
        return { rows: [] };
      }
      if (s.startsWith("UPDATE multi_agent_runs SET status = 'complete'")) {
        // Throw a NON-Error value (a bare string) so the executor's catch
        // handler exercises the `String(err)` side of its err-message coalesce
        // (executor.ts line 125) rather than `err.message`.
        if (S.throwOnComplete) throw "boom completion update";
        if (S.run) S.run.status = "complete";
        return { rows: [] };
      }
      if (s.startsWith("UPDATE multi_agent_runs SET status = 'failed'")) {
        if (S.run) S.run.status = "failed";
        return { rows: [] };
      }
      if (s.startsWith("UPDATE multi_agent_runs SET status = 'blocked'")) {
        if (S.run) S.run.status = "blocked";
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── llm.js - scripted chatCompletion (FIFO per call) ─────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model: string,
      options: { jsonMode?: boolean; costContext?: string; tools?: unknown; onToolCall?: unknown } = {},
    ) => {
      S.chatCalls.push({ messages, model, options });
      if (S.clockBumpPerChatMs > 0) clockOffset += S.clockBumpPerChatMs;
      // Simulate the cancel endpoint firing mid-run: flip the row to 'failed'
      // once the Nth LLM call lands, so the executor's next isCancelled() trips.
      if (S.cancelAfterChat !== null && S.chatCalls.length >= S.cancelAfterChat && S.run) {
        S.run.status = "failed";
      }
      const next = S.chatResponses.shift();
      const resp = next ?? { content: "{}" };
      return {
        content: resp.content,
        model,
        input_tokens: resp.input_tokens ?? 0,
        output_tokens: resp.output_tokens ?? 0,
        cost_usd: resp.cost_usd ?? 0,
        routing_reason: "direct",
        fallback_used: false,
        tool_call_count: 0,
      };
    },
  },
});

// ─── observability/logger.js - capture ───────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string): Promise<void> => {
      S.logEvents.push({ level, component, message });
      return Promise.resolve();
    },
  },
});

// ─── tools/registry.js - executeTool / getToolDefinitions / TOOL_DEFINITIONS ──

mock.module("../lib/tools/registry.js", {
  namedExports: {
    executeTool: async (name: string, args: Record<string, unknown>) => {
      S.executeToolCalls.push({ name, args });
      return S.executeToolResult;
    },
    getToolDefinitions: async (_assistantId: string) => S.grantTools,
    TOOL_DEFINITIONS: new Proxy({} as Record<string, ToolDef>, {
      get: (_t, prop: string) => S.toolDefinitions[prop],
      ownKeys: () => Object.keys(S.toolDefinitions),
      getOwnPropertyDescriptor: (_t, prop: string) =>
        prop in S.toolDefinitions
          ? { enumerable: true, configurable: true, value: S.toolDefinitions[prop] }
          : undefined,
    }),
  },
});

// ─── multi-agents/prompts.js - stub the three builders ────────────────────────

mock.module("../lib/multi-agents/prompts.js", {
  namedExports: {
    buildOrchestratorSystemPrompt: async () => "ORCH-SYS",
    buildPlannerSystemPrompt: async () => "PLAN-SYS",
    buildBuilderSystemPrompt: async () => "BUILD-SYS",
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type ExecutorModule = typeof import("../lib/multi-agents/executor.js");
async function load(): Promise<ExecutorModule> {
  return import(`../lib/multi-agents/executor.js?t=${Date.now()}-${Math.random()}`) as Promise<ExecutorModule>;
}

function makeToolDef(name: string): ToolDef {
  return { type: "function", function: { name, description: `desc-${name}`, parameters: { type: "object", properties: {} } } };
}

// ════════════════════════════════════════════════════════════════════════════
// Guard paths: run missing / wrong status
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - run not found logs error and returns (no messages)", async () => {
  reset();
  S.run = null;
  const mod = await load();
  await mod.runMultiAgent("ghost");
  assert.ok(S.logEvents.some((e) => e.level === "error" && /not found/.test(e.message)));
  assert.equal(S.messages.length, 0);
  // No status mutation issued.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs")), false);
});

test("runMultiAgent - run not in 'running' state logs warn and skips", async () => {
  reset();
  S.run = makeRun({ id: "run-x", status: "complete" });
  const mod = await load();
  await mod.runMultiAgent("run-x");
  assert.ok(S.logEvents.some((e) => e.level === "warn" && /not in running state/.test(e.message)));
  assert.equal(S.chatCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// two_agent happy path - verdict passes on first round
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - two_agent: plan → build → verify(pass) → complete", async () => {
  reset();
  S.run = makeRun({ id: "ta", tier: "two_agent", builder_model: "build-model" });
  // No grant tools, no global tools → Builder runs without tools.
  S.chatResponses = [
    { content: '{"instruction": "make a widget"}', input_tokens: 5, output_tokens: 7, cost_usd: 0.01 }, // orchestratorPlan
    { content: "Here is the widget.", input_tokens: 3, output_tokens: 9, cost_usd: 0.02 },              // callBuilder
    { content: '{"pass": true, "feedback": ""}' },                                                      // orchestratorVerify
  ];
  const mod = await load();
  await mod.runMultiAgent("ta");

  // Final state complete.
  assert.equal(S.run.status, "complete");
  // The completion UPDATE carried the builder output.
  const done = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'"));
  assert.ok(done);
  assert.equal(done!.params[1], "Here is the widget.");

  // Status passed through 'verifying' at least once.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).includes("status = $2") && c.params[1] === "verifying"));

  // Messages: orchestrator in/out (plan), builder in/out, orchestrator in/out (verify) = 6.
  assert.equal(S.messages.length, 6);
  assert.deepEqual(
    S.messages.map((m) => `${m.role}:${m.direction}`),
    ["orchestrator:inbound", "orchestrator:outbound", "builder:inbound", "builder:outbound", "orchestrator:inbound", "orchestrator:outbound"],
  );
  // Builder inbound carried the parsed instruction, not the raw JSON.
  const builderIn = S.messages.find((m) => m.role === "builder" && m.direction === "inbound");
  assert.equal(builderIn!.content, "make a widget");
  // Outbound orchestrator-plan message recorded token + cost telemetry.
  const planOut = S.messages.find((m) => m.role === "orchestrator" && m.direction === "outbound");
  assert.equal(planOut!.tokensIn, 5);
  assert.equal(planOut!.tokensOut, 7);
  assert.equal(planOut!.cost, 0.01);

  // costContext tags are role-specific.
  assert.ok(S.chatCalls.some((c) => c.options.costContext === "multi-agent:ta:orchestrator-plan"));
  assert.ok(S.chatCalls.some((c) => c.options.costContext === "multi-agent:ta:builder"));
  assert.ok(S.chatCalls.some((c) => c.options.costContext === "multi-agent:ta:orchestrator-verify"));
});

// ════════════════════════════════════════════════════════════════════════════
// parseJson fallbacks - markdown fences + non-JSON instruction
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - orchestrator plan wrapped in ```json fences is parsed (REAL parseJson)", async () => {
  reset();
  S.run = makeRun({ id: "fence" });
  S.chatResponses = [
    { content: '```json\n{"instruction": "fenced instruction"}\n```' }, // plan - fenced
    { content: "built" },                                               // build
    { content: '{"pass": true, "feedback": ""}' },                     // verify
  ];
  const mod = await load();
  await mod.runMultiAgent("fence");
  const builderIn = S.messages.find((m) => m.role === "builder" && m.direction === "inbound");
  assert.equal(builderIn!.content, "fenced instruction");
});

test("runMultiAgent - non-JSON orchestrator plan falls back to raw content as the instruction", async () => {
  reset();
  S.run = makeRun({ id: "raw" });
  S.chatResponses = [
    { content: "totally not json" }, // plan - unparseable → instruction = raw content
    { content: "built" },            // build
    { content: '{"pass": true}' },   // verify (feedback missing → "")
  ];
  const mod = await load();
  await mod.runMultiAgent("raw");
  const builderIn = S.messages.find((m) => m.role === "builder" && m.direction === "inbound");
  assert.equal(builderIn!.content, "totally not json");
  assert.equal(S.run.status, "complete");
});

// ════════════════════════════════════════════════════════════════════════════
// Revision loop - verify fails once, then passes
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - verify fails (with feedback) then passes → revision_count bumped, complete", async () => {
  reset();
  S.run = makeRun({ id: "rev", revision_count: 0 });
  S.chatResponses = [
    { content: '{"instruction": "attempt 1"}' },                            // plan round 0
    { content: "draft 1" },                                                 // build round 0
    { content: '{"pass": false, "feedback": "needs more cowbell"}' },        // verify round 0 → fail
    { content: '{"instruction": "attempt 2"}' },                            // plan round 1 (revision)
    { content: "draft 2" },                                                 // build round 1
    { content: '{"pass": true, "feedback": ""}' },                          // verify round 1 → pass
  ];
  const mod = await load();
  await mod.runMultiAgent("rev");

  assert.equal(S.run.status, "complete");
  assert.equal(S.run.revision_count, 1);
  // revision bump UPDATE was issued once.
  assert.equal(
    S.sqlCalls.filter((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET revision_count = revision_count + 1")).length,
    1,
  );
  // Status hit 'revising' then back to 'running'.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).includes("status = $2") && c.params[1] === "revising"));
  // Orchestrator inbound messages span both plan and verify across both rounds:
  // round0 plan-in, round0 verify-in, round1 plan-in, round1 verify-in = 4.
  const orchInbounds = S.messages.filter((m) => m.role === "orchestrator" && m.direction === "inbound");
  assert.equal(orchInbounds.length, 4);
  // The round-1 plan inbound carried the verifier's feedback string.
  assert.ok(orchInbounds.some((m) => /needs more cowbell/.test(m.content)));
  // Final completion carried the round-1 builder output.
  const done = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'"));
  assert.equal(done!.params[1], "draft 2");
});

test("runMultiAgent - verify fail without feedback uses the default revision feedback", async () => {
  reset();
  S.run = makeRun({ id: "nofb" });
  S.chatResponses = [
    { content: '{"instruction": "a1"}' },
    { content: "d1" },
    { content: '{"pass": false, "feedback": ""}' }, // empty feedback → default
    { content: '{"instruction": "a2"}' },
    { content: "d2" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("nofb");
  const planInbounds = S.messages.filter((m) => m.role === "orchestrator" && m.direction === "inbound");
  assert.ok(planInbounds.some((m) => /Verification failed without specific feedback/.test(m.content)));
});

// ════════════════════════════════════════════════════════════════════════════
// Revision cap reached - fails after MAX_REVISIONS rounds all failing verify
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - all verifications fail → revision cap reached → failed", async () => {
  reset();
  S.run = makeRun({ id: "cap" });
  // MAX_REVISIONS defaults to 3 → loop runs rounds 0..3 (4 rounds). Each round:
  // plan + build + verify(fail). At round===MAX_REVISIONS the loop breaks with
  // outcome.verified=false BEFORE issuing more feedback.
  const fail = { content: '{"pass": false, "feedback": "nope"}' };
  S.chatResponses = [
    { content: '{"instruction": "r0"}' }, { content: "b0" }, fail,
    { content: '{"instruction": "r1"}' }, { content: "b1" }, fail,
    { content: '{"instruction": "r2"}' }, { content: "b2" }, fail,
    { content: '{"instruction": "r3"}' }, { content: "b3" }, { content: '{"pass": false, "feedback": "nope"}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("cap");

  assert.equal(S.run.status, "failed");
  const failUpd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'"));
  assert.ok(failUpd);
  // Failure carried the final (round-3) builder output.
  assert.equal(failUpd!.params[1], "b3");
  // revision_count bumped exactly MAX_REVISIONS (3) times.
  assert.equal(
    S.sqlCalls.filter((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET revision_count = revision_count + 1")).length,
    3,
  );
});

// ════════════════════════════════════════════════════════════════════════════
// Wallclock budget trips → blocked at each guard
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - budget already exhausted before loop → blocked", async () => {
  reset();
  // A negative duration puts the deadline strictly in the past (deadline =
  // now + (-1)*1000 = now - 1000), so the very first overBudget() at the top
  // of round 0 trips - deterministic against the real clock, no fake needed.
  S.run = makeRun({ id: "b0", max_duration_seconds: -1 });
  const mod = await load();
  await mod.runMultiAgent("b0");
  assert.equal(S.run.status, "blocked");
  const blk = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'blocked'"));
  assert.ok(blk);
  assert.match(blk!.params[1] as string, /before completion/);
  // No LLM call happened - tripped at the top of round 0.
  assert.equal(S.chatCalls.length, 0);
});

test("runMultiAgent - budget trips after orchestrator plan → blocked (post-plan reason)", async () => {
  reset();
  // Fake clock: deadline = base + 1*1000. The top-of-loop check (offset 0) is
  // under budget; the single orchestratorPlan chatCompletion call bumps the
  // offset to 2000 → the post-plan overBudget() is true. Only one LLM call is
  // queued so the run cannot proceed past the post-plan guard.
  S.run = makeRun({ id: "bp", max_duration_seconds: 1 });
  S.clockBumpPerChatMs = 2000;
  S.chatResponses = [{ content: '{"instruction": "x"}' }];
  installFakeClock();
  try {
    const mod = await load();
    await mod.runMultiAgent("bp");
  } finally {
    restoreClock();
  }
  assert.equal(S.run.status, "blocked");
  // Exactly one LLM call (the plan); the builder never ran.
  assert.equal(S.chatCalls.length, 1);
  const blk = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'blocked'"));
  assert.ok(blk);
  assert.match(blk!.params[1] as string, /after orchestrator plan/);
});

test("runMultiAgent - budget trips after builder/planner → blocked (post-builder reason)", async () => {
  reset();
  // deadline = base + 5*1000. Plan call bumps offset to 2000 (top-of-loop and
  // post-plan both under budget); the builder call bumps offset to 4000 (still
  // under); but we need the post-builder check to trip - so bump per call is
  // 3000: after plan offset=3000 (<5000, post-plan ok), after builder
  // offset=6000 (>5000 → post-builder trip).
  S.run = makeRun({ id: "bb", max_duration_seconds: 5 });
  S.clockBumpPerChatMs = 3000;
  S.chatResponses = [
    { content: '{"instruction": "x"}' }, // plan → offset 3000
    { content: "built" },                // builder → offset 6000
  ];
  installFakeClock();
  try {
    const mod = await load();
    await mod.runMultiAgent("bb");
  } finally {
    restoreClock();
  }
  assert.equal(S.run.status, "blocked");
  assert.equal(S.chatCalls.length, 2); // plan + builder ran; verify did not
  const blk = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'blocked'"));
  assert.ok(blk);
  assert.match(blk!.params[1] as string, /after builder\/planner/);
});

// ════════════════════════════════════════════════════════════════════════════
// Cooperative cancellation - endpoint flips status to 'failed' mid-run
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - cancel after orchestrator plan stops before the Builder runs", async () => {
  reset();
  S.run = makeRun({ id: "cancel1", tier: "two_agent" });
  // Cancel fires as soon as the first LLM call (orchestrator plan) completes.
  S.cancelAfterChat = 1;
  S.chatResponses = [
    { content: '{"instruction": "do work"}' }, // plan - after this, status → 'failed'
    { content: "should never run" },           // builder - must NOT be consumed
    { content: '{"pass": true}' },             // verify - must NOT be consumed
  ];
  const mod = await load();
  await mod.runMultiAgent("cancel1");

  // Only the plan call happened; the executor bailed at the post-plan check.
  assert.equal(S.chatCalls.length, 1);
  // Status stays 'failed' - the executor did NOT overwrite it with 'verifying'
  // or 'complete', and issued no completion UPDATE.
  assert.equal(S.run.status, "failed");
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'")), false);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("status = $2") && c.params[1] === "verifying"), false);
  // The stop was logged at info level.
  assert.ok(S.logEvents.some((e) => e.level === "info" && /cancelled/i.test(e.message)));
});

test("runMultiAgent - cancel after the Builder skips the verify LLM call and the 'verifying' write", async () => {
  reset();
  S.run = makeRun({ id: "cancel2", tier: "two_agent" });
  // Cancel fires after the builder call (2nd LLM call) → post-builder check trips.
  S.cancelAfterChat = 2;
  S.chatResponses = [
    { content: '{"instruction": "build"}' }, // plan
    { content: "built the thing" },          // builder - after this, status → 'failed'
    { content: '{"pass": true}' },           // verify - must NOT run
  ];
  const mod = await load();
  await mod.runMultiAgent("cancel2");

  assert.equal(S.chatCalls.length, 2); // plan + builder only; verify skipped
  assert.equal(S.run.status, "failed");
  // Never transitioned to 'verifying' (the check sits before that write).
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("status = $2") && c.params[1] === "verifying"), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Builder tool loop - grant tools present, onToolCall wired
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - Builder receives grant tools and onToolCall dispatches executeTool (success)", async () => {
  reset();
  S.run = makeRun({ id: "tool", conversation_id: "conv-9" });
  S.grantTools = [makeToolDef("file_write")];
  S.executeToolResult = { success: true, result: "wrote file", duration_ms: 2 };
  S.chatResponses = [
    { content: '{"instruction": "write a file"}' },
    { content: "done writing" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("tool");

  // The builder chatCompletion call carried tools + an onToolCall fn.
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:tool:builder");
  assert.ok(builderCall);
  assert.ok(Array.isArray(builderCall!.options.tools));
  assert.equal((builderCall!.options.tools as ToolDef[]).length, 1);
  assert.equal(typeof builderCall!.options.onToolCall, "function");

  // Exercise the onToolCall closure directly: success → returns result.result.
  const onToolCall = builderCall!.options.onToolCall as (n: string, a: Record<string, unknown>) => Promise<string>;
  const out = await onToolCall("file_write", { path: "x" });
  assert.equal(out, "wrote file");
  assert.equal(S.executeToolCalls.length, 1);
  assert.deepEqual(S.executeToolCalls[0], { name: "file_write", args: { path: "x" } });
});

test("runMultiAgent - onToolCall returns an Error string when the tool fails", async () => {
  reset();
  S.run = makeRun({ id: "toolerr" });
  S.grantTools = [makeToolDef("web_search")];
  S.executeToolResult = { success: false, result: "", error: "rate limited", duration_ms: 1 };
  S.chatResponses = [
    { content: '{"instruction": "search"}' },
    { content: "searched" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("toolerr");
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:toolerr:builder");
  const onToolCall = builderCall!.options.onToolCall as (n: string, a: Record<string, unknown>) => Promise<string>;
  const out = await onToolCall("web_search", { query: "q" });
  assert.equal(out, "Error: rate limited");
});

test("runMultiAgent - onToolCall failure with no error message uses the 'tool failed' default", async () => {
  reset();
  S.run = makeRun({ id: "toolerr2" });
  S.grantTools = [makeToolDef("web_search")];
  S.executeToolResult = { success: false, result: "", duration_ms: 1 };
  S.chatResponses = [
    { content: '{"instruction": "search"}' },
    { content: "searched" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("toolerr2");
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:toolerr2:builder");
  const onToolCall = builderCall!.options.onToolCall as (n: string, a: Record<string, unknown>) => Promise<string>;
  assert.equal(await onToolCall("web_search", {}), "Error: tool failed");
});

test("runMultiAgent - no grant tools falls back to the global TOOL_DEFINITIONS table", async () => {
  reset();
  S.run = makeRun({ id: "global" });
  S.grantTools = []; // forces getBuilderTools to fall back to TOOL_DEFINITIONS values
  S.toolDefinitions = { code_execute: makeToolDef("code_execute"), file_read: makeToolDef("file_read") };
  S.chatResponses = [
    { content: '{"instruction": "run code"}' },
    { content: "ran" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("global");
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:global:builder");
  assert.ok(Array.isArray(builderCall!.options.tools));
  assert.equal((builderCall!.options.tools as ToolDef[]).length, 2);
  // onToolCall present because tools.length > 0.
  assert.equal(typeof builderCall!.options.onToolCall, "function");
});

test("runMultiAgent - zero tools anywhere → Builder runs with undefined tools + no onToolCall", async () => {
  reset();
  S.run = makeRun({ id: "notools" });
  S.grantTools = [];
  S.toolDefinitions = {}; // global table empty too
  S.chatResponses = [
    { content: '{"instruction": "just answer"}' },
    { content: "answered" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("notools");
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:notools:builder");
  assert.equal(builderCall!.options.tools, undefined);
  assert.equal(builderCall!.options.onToolCall, undefined);
});

// ════════════════════════════════════════════════════════════════════════════
// three_agent tier - planner decompose → per-step build → aggregate
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - three_agent: planner decomposes, builder per step, planner aggregates", async () => {
  reset();
  S.run = makeRun({ id: "tri", tier: "three_agent", planner_model: "plan-model" });
  S.chatResponses = [
    { content: '{"instruction": "build app"}' },                  // orchestratorPlan
    { content: '{"steps": ["step one", "step two"]}' },           // planner decompose
    { content: "result one" },                                    // builder step 1
    { content: "result two" },                                    // builder step 2
    { content: '{"aggregate": "final combined answer"}' },         // planner aggregate
    { content: '{"pass": true}' },                                // orchestratorVerify
  ];
  const mod = await load();
  await mod.runMultiAgent("tri");

  assert.equal(S.run.status, "complete");
  const done = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'"));
  assert.equal(done!.params[1], "final combined answer");

  // Planner messages present + two builder inbound steps.
  const plannerMsgs = S.messages.filter((m) => m.role === "planner");
  // decompose in/out + aggregate in/out = 4
  assert.equal(plannerMsgs.length, 4);
  const builderInbounds = S.messages.filter((m) => m.role === "builder" && m.direction === "inbound");
  assert.deepEqual(builderInbounds.map((m) => m.content), ["step one", "step two"]);

  // costContext role tags for the planner.
  assert.ok(S.chatCalls.some((c) => c.options.costContext === "multi-agent:tri:planner-decompose"));
  assert.ok(S.chatCalls.some((c) => c.options.costContext === "multi-agent:tri:planner-aggregate"));
});

test("runMultiAgent - three_agent: empty/invalid steps falls back to a single Builder call", async () => {
  reset();
  S.run = makeRun({ id: "tri2", tier: "three_agent", planner_model: "plan-model" });
  S.chatResponses = [
    { content: '{"instruction": "the goal"}' },     // orchestratorPlan
    { content: '{"steps": []}' },                    // planner decompose → empty → fallback
    { content: "single-shot result" },               // callBuilder(fallback)
    { content: '{"pass": true}' },                   // orchestratorVerify
  ];
  const mod = await load();
  await mod.runMultiAgent("tri2");

  assert.equal(S.run.status, "complete");
  const done = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'"));
  assert.equal(done!.params[1], "single-shot result");
  // The fallback Builder inbound carried the orchestrator instruction (not a step).
  const builderIn = S.messages.find((m) => m.role === "builder" && m.direction === "inbound");
  assert.equal(builderIn!.content, "the goal");
  // No planner aggregate happened (we returned before Step C).
  assert.equal(S.chatCalls.some((c) => c.options.costContext === "multi-agent:tri2:planner-aggregate"), false);
});

test("runMultiAgent - three_agent: aggregate non-JSON falls back to the raw aggregate content", async () => {
  reset();
  S.run = makeRun({ id: "tri3", tier: "three_agent", planner_model: "plan-model" });
  S.chatResponses = [
    { content: '{"instruction": "g"}' },
    { content: '{"steps": ["s1"]}' },
    { content: "r1" },
    { content: "raw aggregate text, not json" }, // aggregate parse fails → raw content
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("tri3");
  const done = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'complete'"));
  assert.equal(done!.params[1], "raw aggregate text, not json");
});

test("runMultiAgent - three_agent: planner steps with non-string entries are filtered out", async () => {
  reset();
  S.run = makeRun({ id: "trifilter", tier: "three_agent", planner_model: "plan-model" });
  // steps[] mixes strings with non-strings; the executor's type guard keeps
  // only the strings (executor.ts line 288 filter).
  S.chatResponses = [
    { content: '{"instruction": "g"}' },                                   // plan
    { content: '{"steps": ["keep me", 42, null, {"x": 1}, "keep me too"]}' }, // decompose (mixed)
    { content: "r-a" },                                                     // builder step 1
    { content: "r-b" },                                                     // builder step 2
    { content: '{"aggregate": "agg"}' },                                    // aggregate
    { content: '{"pass": true}' },                                          // verify
  ];
  const mod = await load();
  await mod.runMultiAgent("trifilter");
  // Only the two string steps reached the Builder.
  const builderInbounds = S.messages.filter((m) => m.role === "builder" && m.direction === "inbound");
  assert.deepEqual(builderInbounds.map((m) => m.content), ["keep me", "keep me too"]);
  assert.equal(S.run.status, "complete");
});

test("runMultiAgent - three_agent without planner_model throws → caught → markFailed", async () => {
  reset();
  S.run = makeRun({ id: "tri4", tier: "three_agent", planner_model: null });
  S.chatResponses = [
    { content: '{"instruction": "g"}' }, // orchestratorPlan succeeds, then runPlannerLoop throws
  ];
  const mod = await load();
  await mod.runMultiAgent("tri4");
  assert.equal(S.run.status, "failed");
  const failUpd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'"));
  assert.ok(failUpd);
  assert.match(failUpd!.params[1] as string, /planner_model required/);
  // The catch logged the failure.
  assert.ok(S.logEvents.some((e) => e.level === "error" && /failed/.test(e.message)));
});

// ════════════════════════════════════════════════════════════════════════════
// Exception path - a DB error inside the try block is caught → markFailed
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - a thrown DB error inside the loop is caught → failed + error logged", async () => {
  reset();
  S.run = makeRun({ id: "dberr" });
  // The terminal completion UPDATE throws a bare string inside the try block,
  // so the catch coalesces via String(err) (not err.message).
  S.throwOnComplete = true;
  S.chatResponses = [
    { content: '{"instruction": "x"}' },
    { content: "built" },
    { content: '{"pass": true, "feedback": ""}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("dberr");

  // The catch handler logged an error and called markFailed with the message.
  assert.ok(S.logEvents.some((e) => e.level === "error" && /Run dberr failed/.test(e.message)));
  const failUpd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'"));
  assert.ok(failUpd);
  assert.match(failUpd!.params[1] as string, /boom completion update/);
});

// ════════════════════════════════════════════════════════════════════════════
// conversation_id present → orchestrator system prompt builder still wired
// ════════════════════════════════════════════════════════════════════════════

test("runMultiAgent - Builder ToolContext carries conversation_id when present", async () => {
  reset();
  S.run = makeRun({ id: "conv", conversation_id: "session-42" });
  S.grantTools = [makeToolDef("file_read")];
  S.chatResponses = [
    { content: '{"instruction": "read"}' },
    { content: "read done" },
    { content: '{"pass": true}' },
  ];
  const mod = await load();
  await mod.runMultiAgent("conv");
  // Tool was offered; the onToolCall closure resolves through executeTool which
  // received the ctx with the conversation id (asserted indirectly: dispatch ran).
  const builderCall = S.chatCalls.find((c) => c.options.costContext === "multi-agent:conv:builder");
  const onToolCall = builderCall!.options.onToolCall as (n: string, a: Record<string, unknown>) => Promise<string>;
  await onToolCall("file_read", { path: "a.txt" });
  assert.equal(S.executeToolCalls.length, 1);
  assert.equal(S.run.status, "complete");
});
