/**
 * Library tests for services/api/src/lib/worker.ts.
 *
 * Not a route - there is no Express router. worker.ts exports a single
 * BullMQ-style processor, `subtaskProcessor(job)`, which fans out on
 * `job.name` to a dozen dynamically-imported handlers plus a long
 * static-import subtask-execution path.
 *
 * The harness mocks EVERY I/O dependency BEFORE a cache-busting dynamic
 * import (the `?t=` technique from wallets-routes.test.ts / skills-lib.test.ts).
 * Critical: worker.ts STATICALLY imports `taskQueue` from ./queue.js, whose
 * module body does `new Queue(...)` against bullmq/ioredis at load time - so
 * ./queue.js MUST be mocked, which also keeps bullmq/ioredis from ever loading.
 *
 * We then INVOKE the captured processor directly with synthetic Job objects to
 * cover each branch (every job.name dispatch + the subtask path's
 * timeout / approval / execute / error / completion sub-branches).
 *
 * MOCKED (static deps of worker.ts): ./queue.js, ./db.js, ./websocket.js,
 *   ./push.js, ./approval.js, ./executor.js, ./observability/logger.js.
 * MOCKED (dynamically-imported handlers): memory/summarizer, backup,
 *   autoskill/{generator,tester,detector}, observability/{reporter,
 *   failure-analyzer}, schedules, memory/fact-extractor, openrouter-refresh,
 *   agents/agent-runner, multi-agents/executor.
 *
 * Determinism: the subtask execute path runs Promise.race([executeSubtask,
 * setTimeout(reject)]). To stop the losing timer from keeping the event loop
 * alive across the 3x repeat runs we install an unref()'d setTimeout shim for
 * the duration of the suite. Fire-and-forget `.catch()` chains (analyze-failure
 * enqueue, push notification) are flushed with a setImmediate await before
 * asserting their sinks.
 */
import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";

// ─── Shared, mutable state driven by the mocks ────────────────────────────────

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface WsEventLite {
  type: string;
  task_id: string;
  data: Record<string, unknown>;
  timestamp: string;
}

interface LogEventCall {
  level: string;
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
}

interface QueueAddCall {
  name: string;
  data: Record<string, unknown>;
}

interface PushCall {
  title: string;
  body: string;
  url?: string;
}

interface ExecuteResult {
  output: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
}

interface SubtaskRowLite {
  id: string;
  task_id: string;
  key: string;
  description: string;
  assistant_id: string | null;
  status: string;
  depends_on: string[];
}

interface TaskRowLite {
  id: string;
  input_message: string;
  created_at: Date;
  plan: unknown;
}

interface AssistantRowLite {
  id: string;
  is_default: boolean;
}

interface State {
  sqlCalls: SqlCall[];
  wsEvents: WsEventLite[];
  logEvents: LogEventCall[];
  queueAdds: QueueAddCall[];
  pushCalls: PushCall[];
  // queueAdd / push fire-and-forget rejection toggles
  queueAddRejects: boolean;
  pushRejects: boolean;

  // ─ dynamic-handler invocation captures ─
  summarizeArgs: unknown[];
  backupRan: boolean;
  pruneBackupsArg: number | null;
  scheduleDailyBackupRan: boolean;
  generateSkillArg: string | null;
  testSkillArg: string | null;
  detectPatternArg: string | null;
  weeklyReportRan: boolean;
  scheduleWeeklyRan: boolean;
  pruneLogsRan: boolean;
  scheduleDailyPruneRan: boolean;
  metaHarnessScanRan: boolean;
  runScheduledTaskArg: string | null;
  scheduleIdResult: string | null;
  analyzeFailureArg: string | null;
  extractFactsArgs: unknown[];
  catalogRefreshRan: boolean;
  catalogRefreshThrows: boolean;
  catalogThrowValue: unknown;
  scheduleOpenRouterRan: boolean;
  runAgentArgs: unknown[];
  runAgentThrows: boolean;
  runAgentThrowValue: unknown;
  runMultiAgentArg: string | null;
  runMultiAgentThrows: boolean;
  runMultiAgentThrowValue: unknown;

  // ─ subtask-path db fixtures ─
  subtask: SubtaskRowLite | null;
  task: TaskRowLite | null;
  assistantById: AssistantRowLite | null;
  defaultAssistant: AssistantRowLite | null;
  approvals: Array<{ id: string; status: string }>;
  readySubtasks: Array<{ id: string }>;
  checkComplete: { complete: boolean; allSucceeded: boolean };

  // ─ executor.js behaviour toggles ─
  executeResult: ExecuteResult;
  executeThrows: unknown;
  assembleRan: boolean;
  handleFailureCalls: Array<{ key: string; taskId: string; errorMsg: string }>;

  // createApproval result
  approvalId: string;
}

const S: State = blank();

function blank(): State {
  return {
    sqlCalls: [],
    wsEvents: [],
    logEvents: [],
    queueAdds: [],
    pushCalls: [],
    queueAddRejects: false,
    pushRejects: false,

    summarizeArgs: [],
    backupRan: false,
    pruneBackupsArg: null,
    scheduleDailyBackupRan: false,
    generateSkillArg: null,
    testSkillArg: null,
    detectPatternArg: null,
    weeklyReportRan: false,
    scheduleWeeklyRan: false,
    pruneLogsRan: false,
    scheduleDailyPruneRan: false,
    metaHarnessScanRan: false,
    runScheduledTaskArg: null,
    scheduleIdResult: null,
    analyzeFailureArg: null,
    extractFactsArgs: [],
    catalogRefreshRan: false,
    catalogRefreshThrows: false,
    catalogThrowValue: new Error("catalog boom"),
    scheduleOpenRouterRan: false,
    runAgentArgs: [],
    runAgentThrows: false,
    runAgentThrowValue: new Error("agent boom"),
    runMultiAgentArg: null,
    runMultiAgentThrows: false,
    runMultiAgentThrowValue: new Error("multi-agent boom"),

    subtask: null,
    task: null,
    assistantById: null,
    defaultAssistant: null,
    approvals: [],
    readySubtasks: [],
    checkComplete: { complete: false, allSucceeded: false },

    executeResult: { output: "EXEC-OUT", model: "m1", input_tokens: 11, output_tokens: 22, latency_ms: 33 },
    executeThrows: undefined,
    assembleRan: false,
    handleFailureCalls: [],

    approvalId: "approval-xyz",
  };
}

function reset(): void {
  Object.assign(S, blank());
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

// ─── setTimeout shim: unref()'d so the Promise.race loser can't pin the loop ──
const REAL_SET_TIMEOUT = globalThis.setTimeout;
before(() => {
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...a: unknown[]) => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    const t = REAL_SET_TIMEOUT(fn, ms, ...rest);
    if (typeof (t as { unref?: () => void }).unref === "function") (t as { unref: () => void }).unref();
    return t;
  }) as unknown as typeof setTimeout;
});
after(() => {
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = REAL_SET_TIMEOUT;
});

// ─── ./queue.js - taskQueue.add capture (mocked → bullmq never loads) ─────────

mock.module("../lib/queue.js", {
  namedExports: {
    connection: { host: "localhost", port: 6379 },
    taskQueue: {
      add: (name: string, data: Record<string, unknown>) => {
        S.queueAdds.push({ name, data });
        return S.queueAddRejects
          ? Promise.reject(new Error("queue add boom"))
          : Promise.resolve({ id: "job-id" });
      },
    },
    kairosQueue: { add: () => Promise.resolve({ id: "k" }) },
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
  },
});

// ─── ./db.js - SQL-matching fake over the subtask-path fixtures ───────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      if (s.startsWith("SELECT * FROM subtasks WHERE id = $1")) {
        return { rows: S.subtask ? [S.subtask] : [] };
      }
      if (s.startsWith("SELECT id, input_message, created_at, plan FROM tasks WHERE id = $1")) {
        return { rows: S.task ? [S.task] : [] };
      }
      if (s.startsWith("SELECT id, status FROM approvals WHERE subtask_id = $1")) {
        return { rows: S.approvals };
      }
      if (s.startsWith("SELECT * FROM assistants WHERE id = $1")) {
        return { rows: S.assistantById ? [S.assistantById] : [] };
      }
      if (s.startsWith("SELECT * FROM assistants WHERE is_default = true")) {
        return { rows: S.defaultAssistant ? [S.defaultAssistant] : [] };
      }
      // All UPDATE / INSERT statements are recorded above and need no rows.
      return { rows: [] };
    },
  },
});

// ─── ./websocket.js - broadcastEvent capture ──────────────────────────────────

mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (event: WsEventLite) => { S.wsEvents.push(event); },
  },
});

// ─── ./push.js - sendPushNotification capture ─────────────────────────────────

mock.module("../lib/push.js", {
  namedExports: {
    sendPushNotification: (title: string, body: string, url?: string): Promise<void> => {
      S.pushCalls.push({ title, body, url });
      return S.pushRejects ? Promise.reject(new Error("push boom")) : Promise.resolve();
    },
  },
});

// ─── ./approval.js - createApproval capture ───────────────────────────────────

mock.module("../lib/approval.js", {
  namedExports: {
    createApproval: async (_subtaskId: string, _tier: number, _category: string, _summary: string) => S.approvalId,
  },
});

// ─── ./executor.js - execute / ready / complete / assemble / failure ──────────

mock.module("../lib/executor.js", {
  namedExports: {
    executeSubtask: async (_subtask: unknown, _input: string, _assistant: unknown): Promise<ExecuteResult> => {
      if (S.executeThrows !== undefined) throw S.executeThrows;
      return S.executeResult;
    },
    getReadySubtasks: async (_taskId: string) => S.readySubtasks,
    checkTaskComplete: async (_taskId: string) => S.checkComplete,
    assembleResult: async (_taskId: string) => { S.assembleRan = true; },
    handleSubtaskFailure: async (subtask: { key: string }, taskId: string, errorMsg: string) => {
      S.handleFailureCalls.push({ key: subtask.key, taskId, errorMsg });
    },
  },
});

// ─── ./observability/logger.js - logEvent capture ─────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string, options?: { metadata?: Record<string, unknown> }) => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── Dynamically-imported handlers ────────────────────────────────────────────

mock.module("../lib/memory/summarizer.js", {
  namedExports: {
    summarizeConversation: async (...args: unknown[]) => { S.summarizeArgs = args; },
  },
});

mock.module("../lib/backup.js", {
  namedExports: {
    runBackup: async () => { S.backupRan = true; return { filename: "backup-2026.sql.gz" }; },
    pruneBackups: async (days: number) => { S.pruneBackupsArg = days; return 4; },
    scheduleDailyBackup: async () => { S.scheduleDailyBackupRan = true; },
  },
});

mock.module("../lib/autoskill/generator.js", {
  namedExports: {
    generateSkillCandidate: async (patternId: string) => { S.generateSkillArg = patternId; },
  },
});

mock.module("../lib/autoskill/tester.js", {
  namedExports: {
    testSkillCandidate: async (candidateId: string) => { S.testSkillArg = candidateId; },
  },
});

mock.module("../lib/autoskill/detector.js", {
  namedExports: {
    detectPattern: async (taskId: string) => { S.detectPatternArg = taskId; },
  },
});

mock.module("../lib/observability/reporter.js", {
  namedExports: {
    generateWeeklyReport: async () => { S.weeklyReportRan = true; },
    scheduleWeeklyReport: async () => { S.scheduleWeeklyRan = true; },
    pruneLogs: async () => { S.pruneLogsRan = true; },
    scheduleDailyPrune: async () => { S.scheduleDailyPruneRan = true; },
  },
});

mock.module("../lib/meta-harness/schedule.js", {
  namedExports: {
    runScheduledMetaHarnessScan: async () => { S.metaHarnessScanRan = true; },
  },
});

mock.module("../lib/schedules.js", {
  namedExports: {
    runScheduledTask: async (scheduleId: string) => { S.runScheduledTaskArg = scheduleId; },
    scheduleIdFromJobName: (_jobName: string) => S.scheduleIdResult,
  },
});

mock.module("../lib/observability/failure-analyzer.js", {
  namedExports: {
    analyzeFailure: async (taskId: string) => { S.analyzeFailureArg = taskId; },
  },
});

mock.module("../lib/memory/fact-extractor.js", {
  namedExports: {
    extractFacts: async (...args: unknown[]) => { S.extractFactsArgs = args; },
  },
});

mock.module("../lib/openrouter-refresh.js", {
  namedExports: {
    runCatalogRefresh: async () => {
      S.catalogRefreshRan = true;
      if (S.catalogRefreshThrows) throw S.catalogThrowValue;
    },
    scheduleOpenRouterRefresh: async () => { S.scheduleOpenRouterRan = true; },
  },
});

mock.module("../lib/agents/agent-runner.js", {
  namedExports: {
    runAgent: async (runId: string, signal: unknown) => {
      S.runAgentArgs = [runId, signal];
      if (S.runAgentThrows) throw S.runAgentThrowValue;
    },
  },
});

mock.module("../lib/multi-agents/executor.js", {
  namedExports: {
    runMultiAgent: async (runId: string) => {
      S.runMultiAgentArg = runId;
      if (S.runMultiAgentThrows) throw S.runMultiAgentThrowValue;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type WorkerModule = typeof import("../lib/worker.js");
async function load(): Promise<WorkerModule> {
  return import(`../lib/worker.js?t=${Date.now()}-${Math.random()}`) as Promise<WorkerModule>;
}

interface FakeJob {
  name: string;
  data: Record<string, unknown>;
}
function job(name: string, data: Record<string, unknown> = {}): FakeJob {
  return { name, data };
}
// worker's signature is Job<Record<string,unknown>>; our FakeJob is structurally
// sufficient for the fields the processor reads (name, data).
type ProcArg = Parameters<WorkerModule["subtaskProcessor"]>[0];
const asJob = (j: FakeJob): ProcArg => j as unknown as ProcArg;

// ════════════════════════════════════════════════════════════════════════════
// Named job dispatch branches
// ════════════════════════════════════════════════════════════════════════════

test("summarize-conversation - forwards conversationId/messages/privacy", async () => {
  reset();
  const mod = await load();
  const messages = [{ role: "user", content: "hi", created_at: new Date() }];
  await mod.subtaskProcessor(asJob(job("summarize-conversation", {
    conversationId: "conv-1", messages, privacy: "preferred",
  })));
  assert.deepEqual(S.summarizeArgs[0], "conv-1");
  assert.deepEqual(S.summarizeArgs[1], messages);
  assert.deepEqual(S.summarizeArgs[2], { privacy: "preferred" });
  // No subtask-path query was reached.
  assert.equal(S.sqlCalls.length, 0);
});

test("backup-db - runs backup, prunes with env retention, logs; no self-re-arm", async () => {
  reset();
  process.env.LOG_RETENTION_DAYS = "14";
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("backup-db")));
  delete process.env.LOG_RETENTION_DAYS;
  assert.equal(S.backupRan, true);
  assert.equal(S.pruneBackupsArg, 14);
  assert.equal(S.scheduleDailyBackupRan, false);
  const log = S.logEvents.find((e) => e.component === "backup");
  assert.ok(log);
  assert.match(log!.message, /backup-2026\.sql\.gz/);
  assert.match(log!.message, /Pruned 4 old backup/);
});

test("backup-db - missing LOG_RETENTION_DAYS defaults to 30", async () => {
  reset();
  delete process.env.LOG_RETENTION_DAYS;
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("backup-db")));
  assert.equal(S.pruneBackupsArg, 30);
});

test("generate-skill - forwards patternId", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("generate-skill", { patternId: "pat-9" })));
  assert.equal(S.generateSkillArg, "pat-9");
});

test("test-skill - forwards candidateId", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("test-skill", { candidateId: "cand-3" })));
  assert.equal(S.testSkillArg, "cand-3");
});

test("detect-pattern - forwards taskId", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("detect-pattern", { taskId: "task-7" })));
  assert.equal(S.detectPatternArg, "task-7");
});

test("weekly-report - generates; no self-re-arm (repeatable fires the next run)", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("weekly-report")));
  assert.equal(S.weeklyReportRan, true);
  assert.equal(S.scheduleWeeklyRan, false);
});

test("prune-logs - prunes; no self-re-arm (repeatable fires the next run)", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("prune-logs")));
  assert.equal(S.pruneLogsRan, true);
  assert.equal(S.scheduleDailyPruneRan, false);
});

test("meta-harness-scan - runs the scheduled scan", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("meta-harness-scan")));
  assert.equal(S.metaHarnessScanRan, true);
});

test("scheduled-task:* - resolves schedule id and runs it", async () => {
  reset();
  S.scheduleIdResult = "sched-42";
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("scheduled-task:sched-42")));
  assert.equal(S.runScheduledTaskArg, "sched-42");
});

test("scheduled-task:* - null schedule id is a no-op (runScheduledTask not called)", async () => {
  reset();
  S.scheduleIdResult = null;
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("scheduled-task:bogus")));
  assert.equal(S.runScheduledTaskArg, null);
});

test("analyze-failure - forwards taskId", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("analyze-failure", { taskId: "t-fail" })));
  assert.equal(S.analyzeFailureArg, "t-fail");
});

test("extract-facts - forwards all six positional args (present)", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("extract-facts", {
    inputMessage: "in", outputMessage: "out",
    taskId: "t1", conversationId: "c1", projectId: "p1", privacy: "required",
  })));
  assert.deepEqual(S.extractFactsArgs, ["in", "out", "t1", "c1", "p1", { privacy: "required" }]);
});

test("extract-facts - missing optional ids coalesce to null", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("extract-facts", { inputMessage: "in", outputMessage: "out" })));
  assert.deepEqual(S.extractFactsArgs, ["in", "out", null, null, null, { privacy: undefined }]);
});

test("refresh-openrouter-catalog - success path re-arms, no error insert", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("refresh-openrouter-catalog")));
  assert.equal(S.catalogRefreshRan, true);
  assert.equal(S.scheduleOpenRouterRan, true);
  // No failure snapshot insert was issued.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO openrouter_catalog_snapshot")), false);
});

test("refresh-openrouter-catalog - failure inserts error snapshot + logs + still re-arms", async () => {
  reset();
  S.catalogRefreshThrows = true;
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("refresh-openrouter-catalog")));
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO openrouter_catalog_snapshot"));
  assert.ok(ins, "error snapshot inserted");
  assert.deepEqual(ins!.params, ["catalog boom"]);
  assert.ok(S.logEvents.some((e) => e.level === "error" && e.component === "openrouter_refresh"));
  // Always re-arms even after failure.
  assert.equal(S.scheduleOpenRouterRan, true);
});

test("refresh-openrouter-catalog - non-Error throw uses String(err) for snapshot + raw err in log", async () => {
  reset();
  S.catalogRefreshThrows = true;
  S.catalogThrowValue = "plain string failure";
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("refresh-openrouter-catalog")));
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO openrouter_catalog_snapshot"));
  assert.ok(ins);
  assert.deepEqual(ins!.params, ["plain string failure"]);
  assert.equal(S.scheduleOpenRouterRan, true);
});

test("agent_run - success forwards runId + AbortSignal, no failure update", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("agent_run", { runId: "run-a" })));
  assert.equal(S.runAgentArgs[0], "run-a");
  assert.ok(S.runAgentArgs[1], "signal passed");
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE agent_runs SET status = 'failed'")), false);
});

test("agent_run - throw → failure UPDATE carries error message + runId", async () => {
  reset();
  S.runAgentThrows = true;
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("agent_run", { runId: "run-b" })));
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE agent_runs SET status = 'failed'"));
  assert.ok(upd);
  assert.deepEqual(upd!.params, ["agent boom", "run-b"]);
});

test("agent_run - non-Error throw → failure UPDATE coalesces via String(err)", async () => {
  reset();
  S.runAgentThrows = true;
  S.runAgentThrowValue = "agent string failure";
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("agent_run", { runId: "run-c" })));
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE agent_runs SET status = 'failed'"));
  assert.ok(upd);
  assert.deepEqual(upd!.params, ["agent string failure", "run-c"]);
});

test("multi-agent-run - success forwards runId, no failure update", async () => {
  reset();
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("multi-agent-run", { runId: "mar-1" })));
  assert.equal(S.runMultiAgentArg, "mar-1");
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'")), false);
});

test("multi-agent-run - throw → failure UPDATE carries error message + runId", async () => {
  reset();
  S.runMultiAgentThrows = true;
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("multi-agent-run", { runId: "mar-2" })));
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'"));
  assert.ok(upd);
  assert.deepEqual(upd!.params, ["multi-agent boom", "mar-2"]);
});

test("multi-agent-run - non-Error throw → failure UPDATE coalesces via String(err)", async () => {
  reset();
  S.runMultiAgentThrows = true;
  S.runMultiAgentThrowValue = "multi string failure";
  const mod = await load();
  await mod.subtaskProcessor(asJob(job("multi-agent-run", { runId: "mar-3" })));
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE multi_agent_runs SET status = 'failed'"));
  assert.ok(upd);
  assert.deepEqual(upd!.params, ["multi string failure", "mar-3"]);
});

// ════════════════════════════════════════════════════════════════════════════
// Subtask execution path - fixtures + branch coverage
// ════════════════════════════════════════════════════════════════════════════

function subtaskRow(over: Partial<SubtaskRowLite> = {}): SubtaskRowLite {
  return {
    id: "st-1",
    task_id: "tk-1",
    key: "step-a",
    description: "do step a",
    assistant_id: null,
    status: "queued",
    depends_on: [],
    ...over,
  };
}
function taskRow(over: Partial<TaskRowLite> = {}): TaskRowLite {
  return {
    id: "tk-1",
    input_message: "user request",
    created_at: new Date(), // ~now → not timed out by default
    plan: null,
    ...over,
  };
}
// Fixed-name job that hits the subtask path (any name not matched above and not
// starting with "scheduled-task:").
const subJob = (data: Record<string, unknown> = { taskId: "tk-1", subtaskId: "st-1" }): FakeJob =>
  job("execute-subtask", data);

test("subtask path - subtask not found throws", async () => {
  reset();
  S.subtask = null;
  const mod = await load();
  await assert.rejects(() => mod.subtaskProcessor(asJob(subJob())), /Subtask st-1 not found/);
});

test("subtask path - task not found throws", async () => {
  reset();
  S.subtask = subtaskRow();
  S.task = null;
  const mod = await load();
  await assert.rejects(() => mod.subtaskProcessor(asJob(subJob())), /Task tk-1 not found/);
});

test("subtask path - task timeout cancels subtasks/task and enqueues analyze-failure", async () => {
  reset();
  process.env.ORCHESTRATOR_TIMEOUT_MS = "1000";
  S.subtask = subtaskRow();
  S.task = taskRow({ created_at: new Date(Date.now() - 60_000) }); // 60s ago → over 1s budget
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  delete process.env.ORCHESTRATOR_TIMEOUT_MS;
  await flush();
  // Three timeout UPDATEs.
  const failSub = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'failed', error_details"));
  assert.ok(failSub);
  assert.match(failSub!.params[0] as string, /Task timed out/);
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'cancelled'")));
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE tasks SET status = 'failed'")));
  // analyze-failure enqueued (fire-and-forget).
  assert.deepEqual(S.queueAdds, [{ name: "analyze-failure", data: { taskId: "tk-1" } }]);
  // executeSubtask never ran.
  assert.equal(S.assembleRan, false);
});

test("subtask path - timeout enqueue rejection is swallowed", async () => {
  reset();
  process.env.ORCHESTRATOR_TIMEOUT_MS = "1";
  S.queueAddRejects = true;
  S.subtask = subtaskRow();
  S.task = taskRow({ created_at: new Date(Date.now() - 60_000) });
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob())); // must not throw
  delete process.env.ORCHESTRATOR_TIMEOUT_MS;
  await flush();
  assert.equal(S.queueAdds.length, 1);
});

test("subtask path - pending approval short-circuits (returns, no execute)", async () => {
  reset();
  S.subtask = subtaskRow();
  S.task = taskRow();
  S.approvals = [{ id: "ap-1", status: "pending" }];
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  // No execute / status mutation past the approval check.
  assert.equal(S.assembleRan, false);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'executing'")), false);
});

test("subtask path - plan approval creates approval, sets awaiting_input, broadcasts + push", async () => {
  reset();
  S.subtask = subtaskRow({ key: "needs-approval", description: "desc-fallback" });
  S.task = taskRow({
    plan: {
      subtasks: [
        { key: "needs-approval", approval: { tier: 2, category: "Filesystem write", reason: "writes to disk" } },
      ],
    },
  });
  S.approvals = []; // no existing approval
  S.approvalId = "ap-created";
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  await flush();
  // subtasks → awaiting_input; tasks → awaiting_input.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'awaiting_input'")));
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE tasks SET status = 'awaiting_input'")));
  // broadcast approval_request with the created approval id + tier + category.
  const ev = S.wsEvents.find((e) => e.type === "approval_request");
  assert.ok(ev);
  assert.equal(ev!.task_id, "tk-1");
  assert.equal(ev!.data.tier, 2);
  assert.equal(ev!.data.category, "Filesystem write");
  assert.equal(ev!.data.summary, "writes to disk");
  assert.equal(ev!.data.approval_id, "ap-created");
  // push notification fired.
  assert.equal(S.pushCalls.length, 1);
  assert.match(S.pushCalls[0].title, /Approval Required/);
  assert.match(S.pushCalls[0].body, /Tier 2/);
  assert.equal(S.pushCalls[0].url, "/tasks/tk-1");
  // executeSubtask did NOT run.
  assert.equal(S.assembleRan, false);
});

test("subtask path - plan approval with empty category/reason falls back to description", async () => {
  reset();
  S.subtask = subtaskRow({ key: "k", description: "the-description" });
  S.task = taskRow({
    plan: { subtasks: [{ key: "k", approval: { tier: 1, category: "", reason: "" } }] },
  });
  S.approvals = [];
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  await flush();
  const ev = S.wsEvents.find((e) => e.type === "approval_request");
  assert.ok(ev);
  // category falls back to reason||"Requires approval"; summary falls back to description.
  assert.equal(ev!.data.category, "Requires approval");
  assert.equal(ev!.data.summary, "the-description");
});

test("subtask path - plan with no matching/approval subtask proceeds to execute", async () => {
  reset();
  S.subtask = subtaskRow({ key: "step-a" });
  S.task = taskRow({
    plan: { subtasks: [{ key: "other-step", approval: { tier: 1, category: "c", reason: "r" } }] },
  });
  S.approvals = [];
  S.readySubtasks = [];
  S.checkComplete = { complete: false, allSucceeded: false };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  // Reached execute (status executing UPDATE issued, no approval created).
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'executing'")));
  assert.equal(S.pushCalls.length, 0);
});

test("subtask path - execute success with explicit assistant_id (loads assistant, completes, enqueues ready)", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: "asst-7", key: "step-a" });
  S.task = taskRow();
  S.assistantById = { id: "asst-7", is_default: false };
  S.executeResult = { output: "the-output-text-that-is-long-enough-to-need-preview", model: "model-x", input_tokens: 100, output_tokens: 200, latency_ms: 555 };
  S.readySubtasks = [{ id: "st-2" }, { id: "st-3" }];
  S.checkComplete = { complete: true, allSucceeded: true };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  // Loaded by id, not default.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT * FROM assistants WHERE id = $1") && c.params[0] === "asst-7"));
  // Completion UPDATE carries result fields.
  const completed = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'completed'"));
  assert.ok(completed);
  assert.deepEqual(completed!.params, ["the-output-text-that-is-long-enough-to-need-preview", "model-x", 100, 200, 555, "st-1"]);
  // Both ready subtasks enqueued via execute-subtask.
  assert.deepEqual(S.queueAdds, [
    { name: "execute-subtask", data: { taskId: "tk-1", subtaskId: "st-2" } },
    { name: "execute-subtask", data: { taskId: "tk-1", subtaskId: "st-3" } },
  ]);
  // complete && allSucceeded → assembleResult ran.
  assert.equal(S.assembleRan, true);
  // started + completed broadcasts.
  assert.ok(S.wsEvents.some((e) => e.type === "subtask_update" && e.data.status === "executing"));
  assert.ok(S.wsEvents.some((e) => e.type === "subtask_update" && e.data.status === "completed"));
});

test("subtask path - execute success with assistant_id NOT found throws → failure handled", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: "missing-asst", key: "step-a" });
  S.task = taskRow();
  S.assistantById = null; // not found
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  // The throw is caught: subtask failed UPDATE + handleSubtaskFailure called.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'failed', error_details")));
  assert.equal(S.handleFailureCalls.length, 1);
  assert.match(S.handleFailureCalls[0].errorMsg, /Assistant missing-asst not found/);
});

test("subtask path - default assistant branch used when assistant_id is null", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null });
  S.task = taskRow();
  S.defaultAssistant = { id: "default-asst", is_default: true };
  S.checkComplete = { complete: false, allSucceeded: false };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT * FROM assistants WHERE is_default = true")));
  // completed and assemble NOT called (complete=false).
  assert.equal(S.assembleRan, false);
});

test("subtask path - complete but not allSucceeded does NOT assemble", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null });
  S.task = taskRow();
  S.defaultAssistant = { id: "d", is_default: true };
  S.checkComplete = { complete: true, allSucceeded: false };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  assert.equal(S.assembleRan, false);
});

test("subtask path - executeSubtask throws (Error) → failed UPDATE + logEvent + handleSubtaskFailure", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null, key: "boom-step" });
  S.task = taskRow();
  S.defaultAssistant = { id: "d", is_default: true };
  S.executeThrows = new Error("exec exploded");
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  const failUpd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'failed', error_details"));
  assert.ok(failUpd);
  assert.match(failUpd!.params[0] as string, /exec exploded/);
  assert.ok(S.logEvents.some((e) => e.level === "error" && e.component === "worker" && /boom-step/.test(e.message)));
  assert.deepEqual(S.handleFailureCalls, [{ key: "boom-step", taskId: "tk-1", errorMsg: "exec exploded" }]);
});

test("subtask path - executeSubtask throws a non-Error (string) → String() coalesce", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null, key: "strthrow" });
  S.task = taskRow();
  S.defaultAssistant = { id: "d", is_default: true };
  S.executeThrows = "raw string failure";
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  assert.deepEqual(S.handleFailureCalls, [{ key: "strthrow", taskId: "tk-1", errorMsg: "raw string failure" }]);
});

test("subtask path - existing non-pending approval still proceeds to execute", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null });
  S.task = taskRow({ plan: { subtasks: [{ key: "step-a", approval: { tier: 1, category: "c", reason: "r" } }] } });
  // existing approval that is resolved (not pending) AND rows.length>0 → skips the
  // create-approval block entirely, proceeds to execute.
  S.approvals = [{ id: "ap-old", status: "approved" }];
  S.defaultAssistant = { id: "d", is_default: true };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob()));
  assert.equal(S.pushCalls.length, 0);
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'executing'")));
});

test("subtask path - plan present but subtasks array missing is tolerated (optional chaining)", async () => {
  reset();
  S.subtask = subtaskRow({ assistant_id: null, key: "step-a" });
  S.task = taskRow({ plan: {} }); // truthy plan, no subtasks → find on undefined guarded by ?.
  S.approvals = [];
  S.defaultAssistant = { id: "d", is_default: true };
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob())); // must not throw
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE subtasks SET status = 'executing'")));
});

test("subtask path - push notification rejection is swallowed (fire-and-forget)", async () => {
  reset();
  S.pushRejects = true;
  S.subtask = subtaskRow({ key: "k", description: "d" });
  S.task = taskRow({ plan: { subtasks: [{ key: "k", approval: { tier: 3, category: "c", reason: "r" } }] } });
  S.approvals = [];
  const mod = await load();
  await mod.subtaskProcessor(asJob(subJob())); // must not throw
  await flush();
  assert.equal(S.pushCalls.length, 1);
});
