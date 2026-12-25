/**
 * Library tests for services/api/src/lib/autoskill/tester.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts's startApp), then calls the single
 * exported function `testSkillCandidate` directly and asserts mocked
 * side-effects (SQL writes, log events, notification dispatch).
 *
 * MOCKED (all I/O): db.js (SQL-matching fake driving in-memory tables),
 * llm.js (chatCompletion - scripted skill + judge responses), push.js
 * (sendPushNotification), telegram-notify.js (sendTelegramNotification),
 * observability/logger.js (logEvent). The module has no module-load-time
 * side effects and uses no global fetch of its own, so nothing else needs
 * mocking. There are no pure helpers to keep real - every path is I/O.
 *
 * The function is `Promise<void>` and dispatches two fire-and-forget
 * notifications via `.catch(() => {})`. Our mocked sender returns a resolved
 * promise, so we flush the microtask queue (await a setImmediate) before
 * asserting the notification sinks to keep results deterministic.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface CandidateRow {
  id: string;
  pattern_id: string;
  name: string;
  slug: string;
  instructions: string;
  model_tier: string;
}

interface PatternRow {
  id: string;
  task_ids: string[];
}

interface TaskRow {
  id: string;
  input_message: string;
  output_message: string | null;
  result: string | null;
}

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface ChatCall {
  messages: Array<{ role: string; content: string }>;
  options: unknown;
}

// A scripted chatCompletion response queue. Each entry is consumed in order
// by successive chatCompletion() calls. An entry may be a literal content
// string (resolves to { content }) or an Error (rejects).
type ChatScriptEntry = { content: string } | { error: Error };

interface PushCall {
  title: string;
  body: string;
  url?: string;
}

interface LogCall {
  level: string;
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
}

interface State {
  candidates: CandidateRow[];
  patterns: PatternRow[];
  tasks: TaskRow[];
  sqlCalls: SqlCall[];
  // Mutations applied to skill_candidates via UPDATE ... = 'x'.
  candidateStatus: Record<string, string>;
  candidateTestResults: Record<string, string>;
  candidateTestPassed: Record<string, boolean>;
  patternStatus: Record<string, string>;
  chatScript: ChatScriptEntry[];
  chatCalls: ChatCall[];
  logs: LogCall[];
  pushCalls: PushCall[];
  pushRejects: boolean;
  telegramCalls: string[];
  telegramRejects: boolean;
  queryThrowOn: ((sql: string) => boolean) | null;
}

const S: State = {
  candidates: [],
  patterns: [],
  tasks: [],
  sqlCalls: [],
  candidateStatus: {},
  candidateTestResults: {},
  candidateTestPassed: {},
  patternStatus: {},
  chatScript: [],
  chatCalls: [],
  logs: [],
  pushCalls: [],
  pushRejects: false,
  telegramCalls: [],
  telegramRejects: false,
  queryThrowOn: null,
};

function reset(): void {
  S.candidates = [];
  S.patterns = [];
  S.tasks = [];
  S.sqlCalls = [];
  S.candidateStatus = {};
  S.candidateTestResults = {};
  S.candidateTestPassed = {};
  S.patternStatus = {};
  S.chatScript = [];
  S.chatCalls = [];
  S.logs = [];
  S.pushCalls = [];
  S.pushRejects = false;
  S.telegramCalls = [];
  S.telegramRejects = false;
  S.queryThrowOn = null;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// Allow fire-and-forget .catch() chains on the notification senders to settle.
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      if (S.queryThrowOn && S.queryThrowOn(s)) {
        throw new Error(`db boom: ${s.slice(0, 40)}`);
      }

      // 1. Load candidate.
      if (s.startsWith("SELECT id, pattern_id, name, slug, instructions, model_tier FROM skill_candidates")) {
        const [id] = params as [string];
        const c = S.candidates.find((x) => x.id === id);
        return { rows: c ? [c] : [] };
      }

      // 2. Load pattern task_ids.
      if (s.startsWith("SELECT task_ids FROM prompt_patterns WHERE id = $1")) {
        const [id] = params as [string];
        const p = S.patterns.find((x) => x.id === id);
        return { rows: p ? [{ task_ids: p.task_ids }] : [] };
      }

      // 3. Load tasks (id = ANY($1) LIMIT $2).
      if (s.startsWith("SELECT id, input_message, output_message, result FROM tasks WHERE id = ANY($1)")) {
        const [ids, limit] = params as [string[], number];
        const idSet = new Set(ids);
        const matched = S.tasks.filter((t) => idSet.has(t.id)).slice(0, limit);
        return { rows: matched };
      }

      // skill_candidates status updates (status = 'x').
      if (s.startsWith("UPDATE skill_candidates SET status =")) {
        // The status literal is embedded in the SQL, not a bind param.
        const m = s.match(/SET status = '([^']+)'/);
        const id = params[params.length - 1] as string;
        if (m) S.candidateStatus[id] = m[1];
        return { rows: [] };
      }

      // skill_candidates test_results upsert (params: test_results, test_passed, id).
      if (s.startsWith("UPDATE skill_candidates SET test_results = $1")) {
        const [testResults, passed, id] = params as [string, boolean, string];
        S.candidateTestResults[id] = testResults;
        S.candidateTestPassed[id] = passed;
        return { rows: [] };
      }

      // prompt_patterns status update.
      if (s.startsWith("UPDATE prompt_patterns SET status =")) {
        const m = s.match(/SET status = '([^']+)'/);
        const id = params[params.length - 1] as string;
        if (m) S.patternStatus[id] = m[1];
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
});

// ─── llm.js - scripted chatCompletion ─────────────────────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      _tools: unknown,
      options: unknown,
    ) => {
      S.chatCalls.push({ messages, options });
      const entry = S.chatScript.shift();
      if (!entry) {
        throw new Error("chatScript underrun - test did not queue enough responses");
      }
      if ("error" in entry) throw entry.error;
      return {
        content: entry.content,
        model: "test-model",
        input_tokens: 1,
        output_tokens: 1,
        cost_usd: 0,
        routing_reason: "test",
        fallback_used: false,
        tool_call_count: 0,
      };
    },
  },
});

// ─── observability/logger.js ──────────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ): Promise<void> => {
      S.logs.push({ level, component, message, metadata: options?.metadata });
      return Promise.resolve();
    },
  },
});

// ─── push.js ───────────────────────────────────────────────────────────────────

mock.module("../lib/push.js", {
  namedExports: {
    sendPushNotification: (title: string, body: string, url?: string): Promise<void> => {
      S.pushCalls.push({ title, body, url });
      if (S.pushRejects) return Promise.reject(new Error("push boom"));
      return Promise.resolve();
    },
  },
});

// ─── telegram-notify.js ─────────────────────────────────────────────────────────

mock.module("../lib/telegram-notify.js", {
  namedExports: {
    sendTelegramNotification: (text: string): Promise<void> => {
      S.telegramCalls.push(text);
      if (S.telegramRejects) return Promise.reject(new Error("telegram boom"));
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type TesterModule = typeof import("../lib/autoskill/tester.js");
async function load(): Promise<TesterModule> {
  return import(`../lib/autoskill/tester.js?t=${Date.now()}-${Math.random()}`) as Promise<TesterModule>;
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const CAND_ID = "cand-1";
const PAT_ID = "pat-1";

function candidate(over: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: CAND_ID,
    pattern_id: PAT_ID,
    name: "Summarizer",
    slug: "summarizer",
    instructions: "Summarize the input.",
    model_tier: "fast",
    ...over,
  };
}

function pattern(over: Partial<PatternRow> = {}): PatternRow {
  return { id: PAT_ID, task_ids: ["task-1"], ...over };
}

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task-1",
    input_message: "please summarize this long document",
    output_message: "a short summary",
    result: null,
    ...over,
  };
}

// Convenience: queue a content / error chat response.
const content = (c: string): ChatScriptEntry => ({ content: c });
const errorEntry = (msg: string): ChatScriptEntry => ({ error: new Error(msg) });
const passJudgment = (reason = "good enough"): ChatScriptEntry =>
  content(JSON.stringify({ pass: true, reason }));
const failJudgment = (reason = "worse"): ChatScriptEntry =>
  content(JSON.stringify({ pass: false, reason }));

// ══════════════════════════════════════════════════════════════════════════════
// Early-return guards
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - candidate not found returns early (no status writes)", async () => {
  reset();
  // No candidate rows seeded.
  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  // Only the candidate SELECT happened; no UPDATE status to 'testing'.
  assert.equal(S.candidateStatus[CAND_ID], undefined);
  assert.equal(S.sqlCalls.length, 1);
  assert.ok(S.sqlCalls[0].sql.includes("FROM skill_candidates"));
});

test("testSkillCandidate - pattern not found returns early (status not set to testing)", async () => {
  reset();
  S.candidates.push(candidate());
  // No pattern seeded → patternResult empty → early return.
  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  assert.equal(S.candidateStatus[CAND_ID], undefined, "never advanced to testing");
  // Candidate + pattern SELECTs ran, nothing further.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE skill_candidates SET status =")), false);
});

// ══════════════════════════════════════════════════════════════════════════════
// Happy path - all tests pass → pending_review + notifications
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - all pass → pending_review, pattern presented, notifies", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern({ task_ids: ["task-1"] }));
  S.tasks.push(task({ id: "task-1", result: null, output_message: "the original answer" }));
  // skill execution, then judge → pass.
  S.chatScript = [content("a skill answer"), passJudgment("comparable")];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  // Status transitioned: testing → (results) → pending_review.
  assert.equal(S.candidateStatus[CAND_ID], "pending_review");
  assert.equal(S.patternStatus[PAT_ID], "presented");
  assert.equal(S.candidateTestPassed[CAND_ID], true);
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ pass: boolean; task_id: string }>;
  assert.equal(results.length, 1);
  assert.equal(results[0].pass, true);
  assert.equal(results[0].task_id, "task-1");

  // logEvent info emitted with candidate metadata.
  const infoLog = S.logs.find((l) => l.level === "info" && /validated/.test(l.message));
  assert.ok(infoLog, "info validation log emitted");
  assert.equal((infoLog!.metadata as { candidate_id: string }).candidate_id, CAND_ID);
  assert.equal((infoLog!.metadata as { slug: string }).slug, "summarizer");

  // Both notifications dispatched.
  assert.equal(S.telegramCalls.length, 1);
  assert.match(S.telegramCalls[0], /Summarizer/);
  assert.equal(S.pushCalls.length, 1);
  assert.equal(S.pushCalls[0].title, "AutoSkill: New Candidate");
  assert.equal(S.pushCalls[0].url, "/autoskill");

  // chatCompletion was called twice (exec + judge) with correct routing context.
  assert.equal(S.chatCalls.length, 2);
  const execOpts = S.chatCalls[0].options as { routingContext: { context: string } };
  assert.equal(execOpts.routingContext.context, "skill-testing");
  const judgeOpts = S.chatCalls[1].options as { routingContext: { context: string } };
  assert.equal(judgeOpts.routingContext.context, "skill-judgment");
  // Exec system prompt is the candidate's instructions.
  assert.equal(S.chatCalls[0].messages[0].content, "Summarize the input.");
});

test("testSkillCandidate - notification rejections are swallowed (no throw)", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig" }));
  S.chatScript = [content("skill out"), passJudgment()];
  S.telegramRejects = true;
  S.pushRejects = true;

  const mod = await load();
  // Must not reject despite both senders rejecting (.catch(() => {})).
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "pending_review");
  assert.equal(S.telegramCalls.length, 1);
  assert.equal(S.pushCalls.length, 1);
});

// ══════════════════════════════════════════════════════════════════════════════
// Failure path - a failing judgment → draft + warn log, no notifications
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - a failed test → status draft, warn log, no notify", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "the original answer" }));
  S.chatScript = [content("skill answer"), failJudgment("less complete")];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "draft");
  assert.equal(S.candidateTestPassed[CAND_ID], false);
  assert.equal(S.patternStatus[PAT_ID], undefined, "pattern not advanced on failure");
  const warnLog = S.logs.find((l) => l.level === "warn" && /failed testing/.test(l.message));
  assert.ok(warnLog, "warn log emitted");
  assert.equal((warnLog!.metadata as { failed: number }).failed, 1);
  // No notifications on failure.
  assert.equal(S.telegramCalls.length, 0);
  assert.equal(S.pushCalls.length, 0);
});

// ══════════════════════════════════════════════════════════════════════════════
// Per-task branch coverage
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - task with no original output auto-passes without calling LLM", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  // result and output_message both falsy → originalOutput === "" → auto-pass.
  S.tasks.push(task({ result: null, output_message: null }));
  // No chat responses queued - none should be consumed.

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.chatCalls.length, 0, "no LLM call for empty-output task");
  assert.equal(S.candidateStatus[CAND_ID], "pending_review");
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ pass: boolean; reason: string }>;
  assert.equal(results[0].pass, true);
  assert.match(results[0].reason, /No original output/);
});

test("testSkillCandidate - task.result preferred over output_message as the baseline", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "RESULT baseline", output_message: "fallback message" }));
  S.chatScript = [content("skill output"), passJudgment()];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  // The judge prompt (2nd chat call) embeds the chosen baseline (result).
  const judgeUser = S.chatCalls[1].messages[1].content;
  assert.match(judgeUser, /RESULT baseline/);
  assert.equal(judgeUser.includes("fallback message"), false);
});

test("testSkillCandidate - skill execution throws → recorded as fail (no judge call)", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig answer" }));
  // First chat call (skill exec) throws; no judge call should follow.
  S.chatScript = [errorEntry("rate limited")];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.chatCalls.length, 1, "judge never invoked after exec failure");
  assert.equal(S.candidateStatus[CAND_ID], "draft");
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ pass: boolean; reason: string }>;
  assert.equal(results[0].pass, false);
  assert.match(results[0].reason, /Skill execution failed: rate limited/);
});

test("testSkillCandidate - judge throws → recorded as fail", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig answer" }));
  // exec ok, judge throws.
  S.chatScript = [content("skill output"), errorEntry("judge exploded")];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "draft");
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ pass: boolean; reason: string }>;
  assert.equal(results[0].pass, false);
  assert.match(results[0].reason, /Judgment failed: judge exploded/);
});

test("testSkillCandidate - unparseable judge JSON defaults to pass", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig answer" }));
  // exec ok, judge returns non-JSON → JSON.parse throws → defaults to pass.
  S.chatScript = [content("skill output"), content("this is not json at all")];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "pending_review", "defaulted-to-pass → validated");
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ pass: boolean; reason: string }>;
  assert.equal(results[0].pass, true);
  assert.match(results[0].reason, /Could not parse judgment/);
});

test("testSkillCandidate - judge JSON wrapped in ```json fences is stripped + parsed", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig answer" }));
  const fenced = "```json\n" + JSON.stringify({ pass: true, reason: "fenced ok" }) + "\n```";
  S.chatScript = [content("skill output"), content(fenced)];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "pending_review");
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as Array<{ reason: string }>;
  assert.equal(results[0].reason, "fenced ok");
});

// ══════════════════════════════════════════════════════════════════════════════
// MAX_TESTS limit + mixed results
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - caps at MAX_TESTS (3) tasks via LIMIT param", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern({ task_ids: ["t1", "t2", "t3", "t4", "t5"] }));
  for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
    S.tasks.push(task({ id, result: `orig-${id}` }));
  }
  // Each of the 3 capped tasks needs an exec + judge response (6 total).
  S.chatScript = [
    content("o1"), passJudgment(),
    content("o2"), passJudgment(),
    content("o3"), passJudgment(),
  ];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  // The tasks SELECT bound LIMIT = 3 (MAX_TESTS).
  const taskCall = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id, input_message, output_message, result FROM tasks"));
  assert.ok(taskCall);
  assert.equal(taskCall!.params[1], 3);
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as unknown[];
  assert.equal(results.length, 3, "only 3 tasks tested");
  assert.equal(S.chatCalls.length, 6);
});

test("testSkillCandidate - mixed pass+fail across tasks → overall fail (draft)", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern({ task_ids: ["t1", "t2"] }));
  S.tasks.push(task({ id: "t1", result: "o1" }), task({ id: "t2", result: "o2" }));
  S.chatScript = [
    content("a"), passJudgment(),
    content("b"), failJudgment("regression"),
  ];

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "draft");
  const warnLog = S.logs.find((l) => l.level === "warn");
  assert.ok(warnLog);
  assert.equal((warnLog!.metadata as { failed: number }).failed, 1);
});

test("testSkillCandidate - empty task list → vacuously all-pass → pending_review", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern({ task_ids: [] }));
  // No tasks rows → results empty → every() true → validated, 0/0 tests.
  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.equal(S.candidateStatus[CAND_ID], "pending_review");
  assert.equal(S.candidateTestPassed[CAND_ID], true);
  const results = JSON.parse(S.candidateTestResults[CAND_ID]) as unknown[];
  assert.equal(results.length, 0);
  // Notifications still fire on a vacuous pass.
  assert.equal(S.telegramCalls.length, 1);
  assert.equal(S.pushCalls.length, 1);
});

// ══════════════════════════════════════════════════════════════════════════════
// Outer catch - DB error anywhere is logged as error, no throw
// ══════════════════════════════════════════════════════════════════════════════

test("testSkillCandidate - db error in candidate load is caught + logged error", async () => {
  reset();
  S.queryThrowOn = (sql) => sql.startsWith("SELECT id, pattern_id, name, slug");
  const mod = await load();
  // Must not throw.
  await mod.testSkillCandidate(CAND_ID);
  const errLog = S.logs.find((l) => l.level === "error" && /Skill testing failed/.test(l.message));
  assert.ok(errLog, "error log emitted from outer catch");
  assert.equal((errLog!.metadata as { candidate_id: string }).candidate_id, CAND_ID);
});

test("testSkillCandidate - db error during results write is caught + logged error", async () => {
  reset();
  S.candidates.push(candidate());
  S.patterns.push(pattern());
  S.tasks.push(task({ result: "orig" }));
  S.chatScript = [content("out"), passJudgment()];
  // Throw on the results upsert, after the loop.
  S.queryThrowOn = (sql) => sql.startsWith("UPDATE skill_candidates SET test_results = $1");

  const mod = await load();
  await mod.testSkillCandidate(CAND_ID);
  await flush();

  assert.ok(S.logs.some((l) => l.level === "error" && /Skill testing failed/.test(l.message)));
  // Never reached pending_review (threw before).
  assert.notEqual(S.candidateStatus[CAND_ID], "pending_review");
});
