/**
 * Library tests for services/api/src/lib/observability/failure-analyzer.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts's startApp / openrouter-refresh.test.ts's
 * loadModule), then calls the single exported function `analyzeFailure` with
 * crafted inputs and asserts return shapes + mocked side-effects.
 *
 * MOCKED I/O deps:
 *   ../lib/db.js              - query() SQL-matching fake (tasks / subtasks /
 *                               recent-failures SELECTs + failure_analyses INSERT)
 *   ../lib/llm.js             - chatCompletion() returns a canned LLMResponse
 *   ../lib/observability/logger.js - logEvent() captured into a sink
 *
 * REAL (kept for free coverage): the internal `stringifyError` helper, exercised
 * through analyzeFailure with null / string / object error_details.
 *
 * analyzeFailure swallows ALL errors (outer try/catch logs + returns void), so
 * every branch path is asserted via the db/llm/log sinks rather than rejection.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface TaskRow {
  id: string;
  input_message: string;
  error_details: Record<string, unknown> | string | null;
  is_orchestrated: boolean;
}

interface SubtaskRow {
  key: string;
  description: string;
  status: string;
  error_details: Record<string, unknown> | string | null;
  model_used: string | null;
}

interface RecentFailureRow {
  input_message: string;
  error_details: Record<string, unknown> | string | null;
  created_at: Date;
}

interface LlmResponseStub {
  content: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  routing_reason: string;
  fallback_used: boolean;
  tool_call_count: number;
}

interface DbCall {
  sql: string;
  params: unknown[];
}

interface LlmCall {
  messages: Array<{ role: string; content: string }>;
  model?: string;
  options?: Record<string, unknown>;
}

interface LogCall {
  level: string;
  component: string;
  message: string;
  options?: { taskId?: string; subtaskId?: string; metadata?: Record<string, unknown> };
}

interface State {
  // Keyed by taskId → the failed task row (or null/absent → not found).
  tasks: Record<string, TaskRow | undefined>;
  subtasks: SubtaskRow[];
  recentFailures: RecentFailureRow[];
  // chatCompletion canned return; if set, returned. If chatThrows, rejects
  // with an Error; if chatRejectNonError is set, rejects with a non-Error value.
  chatResponse: LlmResponseStub;
  chatThrows: boolean;
  chatRejectNonError: boolean;
  // When set, the failure_analyses INSERT throws (drives the outer catch).
  insertThrows: boolean;
  // Sinks.
  sqlCalls: DbCall[];
  insertCalls: DbCall[];
  llmCalls: LlmCall[];
  logEvents: LogCall[];
}

function defaultChatResponse(): LlmResponseStub {
  return {
    content: JSON.stringify({
      what_happened: "The task failed",
      why: "Root cause",
      similar_count: 2,
      recommendations: ["Do X", "Do Y"],
      severity: "high",
    }),
    model: "claude-opus",
    input_tokens: 10,
    output_tokens: 20,
    cost_usd: 0.01,
    routing_reason: "direct",
    fallback_used: false,
    tool_call_count: 0,
  };
}

const S: State = {
  tasks: {},
  subtasks: [],
  recentFailures: [],
  chatResponse: defaultChatResponse(),
  chatThrows: false,
  chatRejectNonError: false,
  insertThrows: false,
  sqlCalls: [],
  insertCalls: [],
  llmCalls: [],
  logEvents: [],
};

function reset(): void {
  S.tasks = {};
  S.subtasks = [];
  S.recentFailures = [];
  S.chatResponse = defaultChatResponse();
  S.chatThrows = false;
  S.chatRejectNonError = false;
  S.insertThrows = false;
  S.sqlCalls = [];
  S.insertCalls = [];
  S.llmCalls = [];
  S.logEvents = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount?: number }> => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // 1. Load failed task.
      if (s.startsWith("SELECT id, input_message, error_details, is_orchestrated FROM tasks WHERE id = $1")) {
        const taskId = params[0] as string;
        const task = S.tasks[taskId];
        return { rows: task ? [task] : [] };
      }

      // 2. Load subtasks (orchestrated only).
      if (s.startsWith("SELECT key, description, status, error_details, model_used FROM subtasks WHERE task_id = $1")) {
        return { rows: [...S.subtasks] };
      }

      // 3. Load recent similar failures.
      if (s.startsWith("SELECT input_message, error_details, created_at FROM tasks WHERE status = 'failed' AND id != $1")) {
        return { rows: [...S.recentFailures] };
      }

      // 6. Insert into failure_analyses.
      if (s.startsWith("INSERT INTO failure_analyses")) {
        S.insertCalls.push({ sql: s, params });
        if (S.insertThrows) throw new Error("insert boom");
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
});

// ─── llm.js - chatCompletion stub ─────────────────────────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model?: string,
      options?: Record<string, unknown>,
    ): Promise<LlmResponseStub> => {
      S.llmCalls.push({ messages, model, options });
      if (S.chatRejectNonError) throw "string-rejection"; // non-Error throw → String(err) branch
      if (S.chatThrows) throw new Error("llm boom");
      return S.chatResponse;
    },
  },
});

// ─── observability/logger.js - logEvent sink ──────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { taskId?: string; subtaskId?: string; metadata?: Record<string, unknown> },
    ): Promise<void> => {
      S.logEvents.push({ level, component, message, options });
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type AnalyzerModule = typeof import("../lib/observability/failure-analyzer.js");
async function load(): Promise<AnalyzerModule> {
  return import(`../lib/observability/failure-analyzer.js?t=${Date.now()}-${Math.random()}`) as Promise<AnalyzerModule>;
}

const TASK_ID = "11111111-1111-4111-8111-111111111111";

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: TASK_ID,
    input_message: "do the thing",
    error_details: "timeout",
    is_orchestrated: false,
    ...over,
  };
}

// Find the INSERT params positions (taskId, what_happened, why, similar, recs, severity).
function insertParams(): unknown[] {
  assert.equal(S.insertCalls.length, 1, "exactly one failure_analyses INSERT");
  return S.insertCalls[0].params;
}

// ════════════════════════════════════════════════════════════════════════════
// Task-not-found early return
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - task not found → early return, no LLM, no insert, no log", async () => {
  reset();
  // S.tasks is empty → the SELECT returns 0 rows.
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  assert.equal(S.llmCalls.length, 0, "no LLM call when task absent");
  assert.equal(S.insertCalls.length, 0, "no insert");
  assert.equal(S.logEvents.length, 0, "no log event on early return");
  // Only the first SELECT ran.
  assert.equal(S.sqlCalls.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// Simple (non-orchestrated) chat task - happy path
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - simple chat task: no subtask query, parses JSON, inserts, logs info", async () => {
  reset();
  S.tasks[TASK_ID] = task({ is_orchestrated: false, error_details: "boom" });
  // No recent failures.
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  // Subtask query must NOT be issued for a simple task.
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT key, description, status, error_details, model_used FROM subtasks")),
    false,
    "no subtask query for simple chat task",
  );

  // LLM called once with opus model + failure-analysis cost context.
  assert.equal(S.llmCalls.length, 1);
  const call = S.llmCalls[0];
  assert.equal(call.model, "claude-opus");
  assert.equal((call.options as { costContext?: string }).costContext, "failure-analysis");
  assert.equal((call.options as { maxTokens?: number }).maxTokens, 1024);
  assert.equal((call.options as { temperature?: number }).temperature, 0.2);
  // The user-content prompt embeds the simple-task subtask sentinel + "No recent failures.".
  const userMsg = call.messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  assert.match(userMsg!.content, /N\/A \(simple chat task\)/);
  assert.match(userMsg!.content, /No recent failures\./);
  assert.match(userMsg!.content, /Error details: boom/);

  // Insert carries parsed analysis fields.
  const p = insertParams();
  assert.equal(p[0], TASK_ID);
  assert.equal(p[1], "The task failed"); // what_happened
  assert.equal(p[2], "Root cause"); // why
  assert.equal(p[3], 2); // similar_count
  assert.deepEqual(p[4], ["Do X", "Do Y"]); // recommendations
  assert.equal(p[5], "high"); // severity

  // Info completion log emitted with severity metadata.
  const info = S.logEvents.find((e) => e.level === "info" && e.component === "worker");
  assert.ok(info, "info completion log present");
  assert.equal(info!.options?.taskId, TASK_ID);
  assert.equal(info!.options?.metadata?.severity, "high");
});

// ════════════════════════════════════════════════════════════════════════════
// Orchestrated task WITH subtasks - subtask summary built (with + without error)
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - orchestrated with subtasks: summary embeds keys + per-subtask error", async () => {
  reset();
  S.tasks[TASK_ID] = task({ is_orchestrated: true, error_details: { code: "E_FAIL" } });
  S.subtasks = [
    { key: "st-1", description: "first subtask", status: "failed", error_details: { msg: "explode" }, model_used: "claude-sonnet" },
    { key: "st-2", description: "second subtask", status: "done", error_details: null, model_used: null },
  ];
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  // Subtask query WAS issued.
  assert.ok(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT key, description, status, error_details, model_used FROM subtasks")),
  );

  const userMsg = S.llmCalls[0].messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  // st-1 has error_details → "| Error: ..." segment present (object stringified).
  assert.match(userMsg!.content, /- st-1 \[failed\]: first subtask \| Error: /);
  assert.match(userMsg!.content, /explode/);
  // st-2 has null error_details → no "| Error:" segment for that line.
  assert.match(userMsg!.content, /- st-2 \[done\]: second subtask\n/);
  // The task-level object error_details is JSON-stringified into the prompt.
  assert.match(userMsg!.content, /Error details: \{"code":"E_FAIL"\}/);

  // Insert + info log still happen.
  assert.equal(S.insertCalls.length, 1);
  assert.ok(S.logEvents.some((e) => e.level === "info"));
});

// ════════════════════════════════════════════════════════════════════════════
// Orchestrated task with NO subtasks - falls back to the simple-task sentinel
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - orchestrated but zero subtasks → keeps 'N/A (simple chat task)' summary", async () => {
  reset();
  S.tasks[TASK_ID] = task({ is_orchestrated: true });
  S.subtasks = []; // query returns no rows → summary unchanged
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const userMsg = S.llmCalls[0].messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  assert.match(userMsg!.content, /Subtasks: N\/A \(simple chat task\)/);
  assert.equal(S.insertCalls.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// Recent-similar-failures branch (stringifyError: null / string / object)
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - recent failures summarized; covers null/string/object stringifyError", async () => {
  reset();
  S.tasks[TASK_ID] = task({ error_details: null }); // task-level null → "unknown error"
  S.recentFailures = [
    { input_message: "alpha failed task", error_details: null, created_at: new Date("2026-05-01T00:00:00Z") },
    { input_message: "beta failed task", error_details: "string err", created_at: new Date("2026-05-01T00:00:00Z") },
    { input_message: "gamma failed task", error_details: { nested: true }, created_at: new Date("2026-05-01T00:00:00Z") },
  ];
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const userMsg = S.llmCalls[0].messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  // null → "unknown error" (both task-level and recent-failure null).
  assert.match(userMsg!.content, /Error details: unknown error/);
  assert.match(userMsg!.content, /- "alpha failed task": unknown error/);
  // string → verbatim.
  assert.match(userMsg!.content, /- "beta failed task": string err/);
  // object → JSON.
  assert.match(userMsg!.content, /- "gamma failed task": \{"nested":true\}/);
  // "No recent failures." sentinel is NOT present when rows exist.
  assert.equal(/No recent failures\./.test(userMsg!.content), false);
  assert.equal(S.insertCalls.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// JSON-fence stripping (```json ... ```)
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - response wrapped in ```json fences is stripped + parsed", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  S.chatResponse = {
    ...defaultChatResponse(),
    content:
      "```json\n" +
      JSON.stringify({ what_happened: "wh", why: "y", similar_count: 5, recommendations: ["r"], severity: "critical" }) +
      "\n```",
  };
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const p = insertParams();
  assert.equal(p[1], "wh");
  assert.equal(p[3], 5);
  assert.deepEqual(p[4], ["r"]);
  assert.equal(p[5], "critical");
});

// ════════════════════════════════════════════════════════════════════════════
// Non-JSON response → fallback analysis (medium severity, sliced content)
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - non-JSON response falls back: what_happened=content slice, severity=medium", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  const garbage = "x".repeat(300); // > 200 chars to exercise the .slice(0, 200)
  S.chatResponse = { ...defaultChatResponse(), content: garbage };
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const p = insertParams();
  assert.equal((p[1] as string).length, 200, "what_happened sliced to 200 chars");
  assert.equal(p[2], "Could not parse structured analysis");
  assert.equal(p[3], 0); // fallback similar_count
  assert.deepEqual(p[4], []); // fallback recommendations
  assert.equal(p[5], "medium"); // fallback severity
});

// ════════════════════════════════════════════════════════════════════════════
// Invalid severity in parsed JSON → coerced to "medium"
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - parsed but invalid severity is coerced to medium", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  S.chatResponse = {
    ...defaultChatResponse(),
    content: JSON.stringify({ what_happened: "wh", why: "y", similar_count: 1, recommendations: ["r"], severity: "catastrophic" }),
  };
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const p = insertParams();
  assert.equal(p[5], "medium", "unknown severity coerced to medium");
  // The other fields survived (this is NOT the parse-fallback path).
  assert.equal(p[1], "wh");
  assert.equal(p[3], 1);
});

// ════════════════════════════════════════════════════════════════════════════
// Nullish coalescing on similar_count / recommendations
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - missing similar_count/recommendations default to 0 / []", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  // Valid severity, but similar_count + recommendations omitted (undefined).
  S.chatResponse = {
    ...defaultChatResponse(),
    content: JSON.stringify({ what_happened: "wh", why: "y", severity: "low" }),
  };
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const p = insertParams();
  assert.equal(p[3], 0, "similar_count ?? 0");
  assert.deepEqual(p[4], [], "recommendations ?? []");
  assert.equal(p[5], "low");
});

// ════════════════════════════════════════════════════════════════════════════
// Outer catch: chatCompletion throws → swallowed, error log emitted, no insert
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - chatCompletion throwing is swallowed + logged as error (no insert)", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  S.chatThrows = true;
  const mod = await load();
  // Must not reject (outer try/catch swallows).
  await mod.analyzeFailure(TASK_ID);

  assert.equal(S.insertCalls.length, 0, "no insert after LLM failure");
  const errLog = S.logEvents.find((e) => e.level === "error" && e.component === "worker");
  assert.ok(errLog, "error log emitted");
  assert.match(errLog!.message, /Failure analysis error: llm boom/);
  assert.equal(errLog!.options?.taskId, TASK_ID);
});

// ════════════════════════════════════════════════════════════════════════════
// Outer catch: failure_analyses INSERT throws → swallowed + error logged
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - insert failure is swallowed + logged as error, no info log", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  S.insertThrows = true;
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  // The insert WAS attempted (then threw) - captured before the throw.
  assert.equal(S.insertCalls.length, 1);
  // No success info log (the throw happened before logEvent("info", ...)).
  assert.equal(S.logEvents.some((e) => e.level === "info"), false);
  const errLog = S.logEvents.find((e) => e.level === "error");
  assert.ok(errLog);
  assert.match(errLog!.message, /Failure analysis error: insert boom/);
});

// ════════════════════════════════════════════════════════════════════════════
// Outer catch: non-Error rejection → String(err) branch of the error log
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - non-Error rejection is stringified via String(err) in the error log", async () => {
  reset();
  S.tasks[TASK_ID] = task();
  S.chatRejectNonError = true; // throws a bare string, not an Error
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  assert.equal(S.insertCalls.length, 0);
  const errLog = S.logEvents.find((e) => e.level === "error" && e.component === "worker");
  assert.ok(errLog);
  // err is not an Error → String(err) used verbatim.
  assert.match(errLog!.message, /Failure analysis error: string-rejection/);
});

// ════════════════════════════════════════════════════════════════════════════
// Long subtask description / error truncation (slice(0,100) / slice(0,150))
// ════════════════════════════════════════════════════════════════════════════
test("analyzeFailure - subtask description + error are truncated in the prompt", async () => {
  reset();
  S.tasks[TASK_ID] = task({ is_orchestrated: true });
  const longDesc = "d".repeat(200);
  const longErr = "e".repeat(400);
  S.subtasks = [
    { key: "st-long", description: longDesc, status: "failed", error_details: longErr, model_used: "m" },
  ];
  const mod = await load();
  await mod.analyzeFailure(TASK_ID);

  const userMsg = S.llmCalls[0].messages.find((m) => m.role === "user");
  assert.ok(userMsg);
  // description sliced to 100, error sliced to 150 → neither full string present.
  assert.equal(userMsg!.content.includes("d".repeat(101)), false, "description capped at 100");
  assert.equal(userMsg!.content.includes("e".repeat(151)), false, "error capped at 150");
  assert.ok(userMsg!.content.includes("d".repeat(100)), "100-char description prefix present");
  assert.equal(S.insertCalls.length, 1);
});
