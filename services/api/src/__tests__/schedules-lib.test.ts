/**
 * Library tests for services/api/src/lib/schedules.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (the `?t=` technique from
 * wallets-routes.test.ts's startApp / skills-lib.test.ts's load), then calls
 * each exported function directly and asserts return shapes + mocked
 * side-effects (SQL issued, queue mutations, dynamic-import sinks).
 *
 * REAL (kept for free coverage of the pure helpers): `cron-parser` - a pure
 * parser. So validateCron / nextOccurrence run against the real engine, both
 * their success and throw/catch branches.
 *
 * MOCKED (all I/O):
 *   ./queue.js                       → taskQueue (getRepeatableJobs / add /
 *                                      removeRepeatableByKey) - mocked so the
 *                                      module-load `new Queue(...)` (which opens
 *                                      a Redis connection) never runs.
 *   ./db.js                          → query (SQL-matching fake)
 *   ./observability/logger.js        → logEvent (captured)
 *   ./messages.js                    → insertMessage (dynamic import inside
 *                                      runScheduledTask)
 *   ./workflows/event-trigger-fire.js → emitProjectEvent (dynamic import)
 *   ../routes/tasks.js               → processPlan (dynamic import; fire-and-forget)
 *   ./workflows/executor.js          → executeWorkflow (dynamic import in the
 *                                      workflow branch)
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Schedule row shape (mirror of the module's exported interface) ───────────

interface ScheduleRow {
  id: string;
  name: string;
  description: string | null;
  cron: string;
  timezone: string;
  prompt: string | null;
  workflow_id: string | null;
  assistant_id: string | null;
  project_id: string | null;
  conversation_id: string | null;
  enabled: boolean;
  last_run_at: Date | null;
  next_run_at: Date | null;
  run_count: number;
  created_at: Date;
  updated_at: Date;
}

interface RepeatableJob {
  name: string;
  key: string;
}

interface InsertMessageCall {
  conversation_id: string;
  role: string;
  content: string;
}

interface EmitEventCall {
  type: string;
  payload: Record<string, unknown>;
}

interface ExecuteWorkflowCall {
  workflowId: string;
  payload: Record<string, unknown>;
  source: string;
}

interface ProcessPlanCall {
  taskId: string;
  prompt: string;
  conversationId: string | null;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  schedules: ScheduleRow[];
  logEvents: Array<{ level: string; component: string; message: string; metadata?: Record<string, unknown> }>;

  // queue mock
  repeatableJobs: RepeatableJob[];
  getRepeatableThrows: boolean;
  removedRepeatableKeys: string[];
  addCalls: Array<{ name: string; data: unknown; opts: Record<string, unknown> }>;
  failAddForName: string | null;

  // db behaviour knobs
  insertedConversationId: string;
  insertedTaskId: string;
  selectEnabledIdsThrows: boolean;

  // dynamic-import sinks
  insertMessageCalls: InsertMessageCall[];
  emitEventCalls: EmitEventCall[];
  emitEventRejects: boolean;
  executeWorkflowCalls: ExecuteWorkflowCall[];
  executeWorkflowResult: { runId: string; status: string };
  processPlanCalls: ProcessPlanCall[];
  processPlanRejects: boolean;
}

const S: State = {
  sqlCalls: [],
  schedules: [],
  logEvents: [],
  repeatableJobs: [],
  getRepeatableThrows: false,
  removedRepeatableKeys: [],
  addCalls: [],
  failAddForName: null,
  insertedConversationId: "conv-new",
  insertedTaskId: "task-new",
  selectEnabledIdsThrows: false,
  insertMessageCalls: [],
  emitEventCalls: [],
  emitEventRejects: false,
  executeWorkflowCalls: [],
  executeWorkflowResult: { runId: "wfrun-1", status: "completed" },
  processPlanCalls: [],
  processPlanRejects: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.schedules = [];
  S.logEvents = [];
  S.repeatableJobs = [];
  S.getRepeatableThrows = false;
  S.removedRepeatableKeys = [];
  S.addCalls = [];
  S.failAddForName = null;
  S.insertedConversationId = "conv-new";
  S.insertedTaskId = "task-new";
  S.selectEnabledIdsThrows = false;
  S.insertMessageCalls = [];
  S.emitEventCalls = [];
  S.emitEventRejects = false;
  S.executeWorkflowCalls = [];
  S.executeWorkflowResult = { runId: "wfrun-1", status: "completed" };
  S.processPlanCalls = [];
  S.processPlanRejects = false;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── queue.js - taskQueue fake ────────────────────────────────────────────────
// Mock the whole module so the module-load-time `new Queue(...)` (Redis socket)
// never executes. Only the three methods the scheduler touches are stubbed.

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      getRepeatableJobs: async (): Promise<RepeatableJob[]> => {
        if (S.getRepeatableThrows) throw new Error("redis down");
        return S.repeatableJobs;
      },
      removeRepeatableByKey: async (key: string): Promise<void> => {
        S.removedRepeatableKeys.push(key);
      },
      add: async (name: string, data: unknown, opts: Record<string, unknown>): Promise<{ id: string }> => {
        S.addCalls.push({ name, data, opts });
        if (S.failAddForName !== null && name === S.failAddForName) {
          throw new Error(`add failed for ${name}`);
        }
        return { id: "job-1" };
      },
    },
    connection: { host: "localhost", port: 6379 },
    createWorker: () => ({}),
    kairosQueue: {},
    createKairosWorker: () => ({}),
  },
});

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // syncSchedule / runScheduledTask: SELECT * FROM schedules WHERE id = $1
      if (s.startsWith("SELECT * FROM schedules WHERE id = $1")) {
        const id = params[0] as string;
        const row = S.schedules.find((x) => x.id === id);
        return { rows: row ? [row] : [] };
      }
      // syncAllSchedules: SELECT id FROM schedules WHERE enabled = true
      if (s.startsWith("SELECT id FROM schedules WHERE enabled = true")) {
        if (S.selectEnabledIdsThrows) throw new Error("select boom");
        return { rows: S.schedules.filter((x) => x.enabled).map((x) => ({ id: x.id })) };
      }
      // runScheduledTask: create conversation
      if (s.startsWith("INSERT INTO conversations")) {
        return { rows: [{ id: S.insertedConversationId }] };
      }
      // runScheduledTask: create task
      if (s.startsWith("INSERT INTO tasks")) {
        return { rows: [{ id: S.insertedTaskId }] };
      }
      // UPDATE schedules ... / UPDATE messages ...
      return { rows: [] };
    },
  },
});

// ─── observability/logger.js - capture ───────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string, options?: { metadata?: Record<string, unknown> }) => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── messages.js - insertMessage (dynamic import target) ──────────────────────

mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (input: InsertMessageCall) => {
      S.insertMessageCalls.push(input);
      return { id: "msg-1", ...input };
    },
  },
});

// ─── workflows/event-trigger-fire.js - emitProjectEvent (dynamic import) ──────

mock.module("../lib/workflows/event-trigger-fire.js", {
  namedExports: {
    emitProjectEvent: async (type: string, payload: Record<string, unknown>) => {
      S.emitEventCalls.push({ type, payload });
      if (S.emitEventRejects) throw new Error("emit boom");
    },
  },
});

// ─── routes/tasks.js - processPlan (dynamic import; fire-and-forget) ──────────

mock.module("../routes/tasks.js", {
  namedExports: {
    processPlan: async (taskId: string, prompt: string, conversationId: string | null) => {
      S.processPlanCalls.push({ taskId, prompt, conversationId });
      if (S.processPlanRejects) throw new Error("plan boom");
    },
  },
});

// ─── workflows/executor.js - executeWorkflow (dynamic import) ─────────────────

mock.module("../lib/workflows/executor.js", {
  namedExports: {
    executeWorkflow: async (workflowId: string, payload: Record<string, unknown>, source: string) => {
      S.executeWorkflowCalls.push({ workflowId, payload, source });
      return S.executeWorkflowResult;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SchedulesModule = typeof import("../lib/schedules.js");
async function load(): Promise<SchedulesModule> {
  return import(`../lib/schedules.js?t=${Date.now()}-${Math.random()}`) as Promise<SchedulesModule>;
}

function makeSchedule(over: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id: "sch-1",
    name: "Nightly",
    description: null,
    cron: "0 9 * * *",
    timezone: "America/Los_Angeles",
    prompt: "summarize the day",
    workflow_id: null,
    assistant_id: null,
    project_id: null,
    conversation_id: null,
    enabled: true,
    last_run_at: null,
    next_run_at: null,
    run_count: 0,
    created_at: new Date("2026-05-01T00:00:00Z"),
    updated_at: new Date("2026-05-01T00:00:00Z"),
    ...over,
  };
}

// Let the fire-and-forget tails (.catch(...) / .then(...)) flush.
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

// ════════════════════════════════════════════════════════════════════════════
// jobNameForSchedule / scheduleIdFromJobName (pure)
// ════════════════════════════════════════════════════════════════════════════

test("jobNameForSchedule - prefixes the schedule id", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.jobNameForSchedule("abc"), "scheduled-task:abc");
});

test("scheduleIdFromJobName - round-trips a prefixed name", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.scheduleIdFromJobName("scheduled-task:xyz"), "xyz");
});

test("scheduleIdFromJobName - non-matching name returns null", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.scheduleIdFromJobName("some-other-job"), null);
});

// ════════════════════════════════════════════════════════════════════════════
// validateCron (REAL cron-parser)
// ════════════════════════════════════════════════════════════════════════════

test("validateCron - valid expression returns null (no error)", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.validateCron("0 9 * * *"), null);
});

test("validateCron - invalid expression returns the error message string", async () => {
  reset();
  const mod = await load();
  const err = mod.validateCron("not a valid cron");
  assert.equal(typeof err, "string");
  assert.ok((err as string).length > 0);
});

test("validateCron - honours a custom timezone argument", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.validateCron("*/5 * * * *", "UTC"), null);
});

// ════════════════════════════════════════════════════════════════════════════
// nextOccurrence (REAL cron-parser)
// ════════════════════════════════════════════════════════════════════════════

test("nextOccurrence - valid cron returns a Date in the future", async () => {
  reset();
  const mod = await load();
  const next = mod.nextOccurrence("0 9 * * *");
  assert.ok(next instanceof Date);
  assert.ok((next as Date).getTime() > Date.now());
});

test("nextOccurrence - invalid cron is swallowed and returns null", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.nextOccurrence("garbage"), null);
});

// ════════════════════════════════════════════════════════════════════════════
// removeRepeatable
// ════════════════════════════════════════════════════════════════════════════

test("removeRepeatable - removes only the job whose name matches the schedule", async () => {
  reset();
  S.repeatableJobs = [
    { name: "scheduled-task:sch-1", key: "key-1" },
    { name: "scheduled-task:other", key: "key-2" },
    { name: "scheduled-task:sch-1", key: "key-3" },
  ];
  const mod = await load();
  await mod.removeRepeatable("sch-1");
  assert.deepEqual(S.removedRepeatableKeys, ["key-1", "key-3"]);
});

test("removeRepeatable - no matching jobs removes nothing", async () => {
  reset();
  S.repeatableJobs = [{ name: "scheduled-task:zzz", key: "k" }];
  const mod = await load();
  await mod.removeRepeatable("sch-1");
  assert.deepEqual(S.removedRepeatableKeys, []);
});

test("removeRepeatable - queue error is swallowed and logged as warn", async () => {
  reset();
  S.getRepeatableThrows = true;
  const mod = await load();
  await mod.removeRepeatable("sch-1"); // must not throw
  const warn = S.logEvents.find((e) => e.level === "warn" && e.component === "scheduler");
  assert.ok(warn);
  assert.match(warn!.message, /Failed to remove repeatable for schedule sch-1/);
  assert.match(warn!.message, /redis down/);
});

// ════════════════════════════════════════════════════════════════════════════
// syncSchedule
// ════════════════════════════════════════════════════════════════════════════

test("syncSchedule - schedule missing from DB → removes repeatable, no add", async () => {
  reset();
  S.repeatableJobs = [{ name: "scheduled-task:gone", key: "kg" }];
  const mod = await load();
  await mod.syncSchedule("gone");
  assert.deepEqual(S.removedRepeatableKeys, ["kg"]);
  assert.equal(S.addCalls.length, 0);
});

test("syncSchedule - disabled schedule → removes existing repeatable, does not re-add", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "sch-1", enabled: false }));
  S.repeatableJobs = [{ name: "scheduled-task:sch-1", key: "ka" }];
  const mod = await load();
  await mod.syncSchedule("sch-1");
  assert.deepEqual(S.removedRepeatableKeys, ["ka"]);
  assert.equal(S.addCalls.length, 0);
  // No next_run_at UPDATE issued for a disabled schedule.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE schedules SET next_run_at")), false);
});

test("syncSchedule - enabled schedule → adds repeatable with cron pattern + tz and updates next_run_at", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "sch-1", cron: "30 8 * * *", timezone: "UTC", enabled: true }));
  const mod = await load();
  await mod.syncSchedule("sch-1");
  assert.equal(S.addCalls.length, 1);
  assert.equal(S.addCalls[0].name, "scheduled-task:sch-1");
  const opts = S.addCalls[0].opts as { repeat: { pattern: string; tz: string }; removeOnComplete: boolean; removeOnFail: boolean };
  assert.equal(opts.repeat.pattern, "30 8 * * *");
  assert.equal(opts.repeat.tz, "UTC");
  assert.equal(opts.removeOnComplete, true);
  assert.equal(opts.removeOnFail, false);
  // next_run_at UPDATE issued with a Date param.
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE schedules SET next_run_at = $1 WHERE id = $2"));
  assert.ok(upd);
  assert.ok(upd!.params[0] instanceof Date);
  assert.equal(upd!.params[1], "sch-1");
});

test("syncSchedule - enabled but invalid cron → adds repeatable but skips next_run_at update", async () => {
  reset();
  // nextOccurrence returns null for an invalid cron, so the UPDATE is skipped.
  S.schedules.push(makeSchedule({ id: "sch-1", cron: "totally invalid", enabled: true }));
  const mod = await load();
  await mod.syncSchedule("sch-1");
  assert.equal(S.addCalls.length, 1);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE schedules SET next_run_at")), false);
});

// ════════════════════════════════════════════════════════════════════════════
// syncAllSchedules
// ════════════════════════════════════════════════════════════════════════════

test("syncAllSchedules - syncs every enabled schedule and logs the count", async () => {
  reset();
  S.schedules.push(
    makeSchedule({ id: "a", enabled: true }),
    makeSchedule({ id: "b", enabled: true }),
    makeSchedule({ id: "c", enabled: false }),
  );
  const mod = await load();
  await mod.syncAllSchedules();
  // Two enabled → two adds.
  assert.equal(S.addCalls.length, 2);
  assert.deepEqual(S.addCalls.map((c) => c.name).sort(), ["scheduled-task:a", "scheduled-task:b"]);
  const info = S.logEvents.find((e) => e.level === "info" && /Synced 2 enabled schedule/.test(e.message));
  assert.ok(info);
});

test("syncAllSchedules - per-schedule failure is caught and logged, others still sync", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "ok", enabled: true }), makeSchedule({ id: "bad", enabled: true }));
  // The queue.add stub throws when the job name encodes the 'bad' schedule, so
  // syncSchedule("bad") rejects and the per-row catch in syncAllSchedules fires.
  S.failAddForName = "scheduled-task:bad";
  const mod = await load();
  await mod.syncAllSchedules();
  // The error for 'bad' was caught and logged at error level.
  assert.ok(S.logEvents.some((e) => e.level === "error" && /syncSchedule failed for bad/.test(e.message)));
  // 'ok' still produced an add.
  assert.ok(S.addCalls.some((c) => c.name === "scheduled-task:ok"));
  // The overall info-count log still fired.
  assert.ok(S.logEvents.some((e) => e.level === "info" && /Synced 2 enabled schedule/.test(e.message)));
});

test("syncAllSchedules - outer query failure is caught and logged at error level", async () => {
  reset();
  // The SELECT-enabled-ids query throws → the outer try/catch logs at error.
  S.selectEnabledIdsThrows = true;
  const mod = await load();
  await mod.syncAllSchedules(); // must not throw
  assert.ok(
    S.logEvents.some(
      (e) => e.level === "error" && /syncAllSchedules failed/.test(e.message) && /select boom/.test(e.message),
    ),
  );
  // No per-schedule sync ran.
  assert.equal(S.addCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// runScheduledTask - guard paths
// ════════════════════════════════════════════════════════════════════════════

test("runScheduledTask - missing schedule throws 'Schedule not found' and warns", async () => {
  reset();
  const mod = await load();
  await assert.rejects(() => mod.runScheduledTask("ghost"), /Schedule not found/);
  assert.ok(S.logEvents.some((e) => e.level === "warn" && /missing schedule ghost/.test(e.message)));
});

test("runScheduledTask - disabled schedule throws 'Schedule disabled' and logs info", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "off", enabled: false }));
  const mod = await load();
  await assert.rejects(() => mod.runScheduledTask("off"), /Schedule disabled/);
  assert.ok(S.logEvents.some((e) => e.level === "info" && /Skipping fire for disabled schedule off/.test(e.message)));
});

test("runScheduledTask - neither workflow_id nor prompt throws 'Schedule has no target'", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "empty", workflow_id: null, prompt: null, enabled: true }));
  const mod = await load();
  await assert.rejects(() => mod.runScheduledTask("empty"), /Schedule has no target/);
  assert.ok(S.logEvents.some((e) => e.level === "error" && /neither workflow_id nor prompt/.test(e.message)));
});

// ════════════════════════════════════════════════════════════════════════════
// runScheduledTask - prompt path (creates conversation, message, task)
// ════════════════════════════════════════════════════════════════════════════

test("runScheduledTask - prompt path, no conversation: creates conv + message + task, auto fire updates next_run_at", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "p1", prompt: "hello world", conversation_id: null, enabled: true, run_count: 4, cron: "0 9 * * *" }));
  S.insertedConversationId = "conv-AAA";
  S.insertedTaskId = "task-AAA";
  const mod = await load();
  const taskId = await mod.runScheduledTask("p1"); // isManual defaults to false
  assert.equal(taskId, "task-AAA");

  // A conversation was created (no conversation_id on the schedule).
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO conversations")));
  // The new conversation id was written back onto the schedule.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE schedules SET conversation_id = $1 WHERE id = $2") && c.params[0] === "conv-AAA"));

  // insertMessage recorded the user prompt against the new conversation.
  assert.equal(S.insertMessageCalls.length, 1);
  assert.deepEqual(S.insertMessageCalls[0], { conversation_id: "conv-AAA", role: "user", content: "hello world" });

  // Task insert carried prompt + scheduleId + assistant/project ids.
  const taskIns = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO tasks"));
  assert.ok(taskIns);
  assert.equal(taskIns!.params[0], "hello world");
  assert.equal(taskIns!.params[1], "p1");

  // Message link UPDATE issued.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE messages SET task_id = $1")));

  // Auto fire → next_run_at recomputed in the schedule UPDATE (4 params incl. $1 = next).
  const schedUpd = S.sqlCalls.find((c) => norm(c.sql).includes("next_run_at = $1") && norm(c.sql).includes("run_count = run_count + 1"));
  assert.ok(schedUpd);
  assert.ok(schedUpd!.params[0] instanceof Date);

  // logEvent info: schedule fired, with run_count incremented (4 + 1 = 5).
  const fired = S.logEvents.find((e) => e.level === "info" && /Schedule fired: Nightly/.test(e.message));
  assert.ok(fired);
  assert.equal((fired!.metadata as { run_count: number }).run_count, 5);

  // emitProjectEvent + processPlan fired (fire-and-forget).
  await flush();
  assert.equal(S.emitEventCalls.length, 1);
  assert.equal(S.emitEventCalls[0].type, "schedule_fired");
  assert.equal(S.emitEventCalls[0].payload.is_manual, false);
  assert.equal(S.processPlanCalls.length, 1);
  assert.deepEqual(S.processPlanCalls[0], { taskId: "task-AAA", prompt: "hello world", conversationId: "conv-AAA" });
});

test("runScheduledTask - prompt path with existing conversation_id reuses it (no INSERT INTO conversations)", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "p2", prompt: "use me", conversation_id: "conv-existing", enabled: true }));
  const mod = await load();
  await mod.runScheduledTask("p2", false);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO conversations")), false);
  assert.equal(S.insertMessageCalls[0].conversation_id, "conv-existing");
  await flush();
  assert.equal(S.processPlanCalls[0].conversationId, "conv-existing");
});

test("runScheduledTask - manual fire bumps run_count but does NOT recompute next_run_at", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "p3", prompt: "manual run", conversation_id: "c", enabled: true }));
  const mod = await load();
  await mod.runScheduledTask("p3", true); // isManual = true
  // The manual UPDATE does not set next_run_at.
  const manualUpd = S.sqlCalls.find(
    (c) => norm(c.sql).includes("run_count = run_count + 1") && norm(c.sql).startsWith("UPDATE schedules"),
  );
  assert.ok(manualUpd);
  assert.equal(norm(manualUpd!.sql).includes("next_run_at = $1"), false);
  await flush();
  assert.equal(S.emitEventCalls[0].payload.is_manual, true);
});

test("runScheduledTask - processPlan rejection is swallowed and logged (fire-and-forget)", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "p4", prompt: "boom", conversation_id: "c", enabled: true }));
  S.processPlanRejects = true;
  const mod = await load();
  const taskId = await mod.runScheduledTask("p4"); // resolves regardless of the async plan failure
  assert.equal(typeof taskId, "string");
  await flush();
  assert.ok(S.logEvents.some((e) => e.level === "error" && /processPlan failed for scheduled task/.test(e.message)));
});

test("runScheduledTask - emitProjectEvent rejection is swallowed (does not reject runScheduledTask)", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "p5", prompt: "x", conversation_id: "c", enabled: true }));
  S.emitEventRejects = true;
  const mod = await load();
  await mod.runScheduledTask("p5"); // must not throw despite emit rejecting
  await flush();
  // processPlan still ran (emit failure is independent / swallowed).
  assert.equal(S.processPlanCalls.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// runScheduledTask - workflow branch (runScheduledWorkflow)
// ════════════════════════════════════════════════════════════════════════════

test("runScheduledTask - workflow_id set → runs workflow, returns runId, auto recomputes next_run_at", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "wf1", workflow_id: "wf-abc", prompt: null, enabled: true, run_count: 1, cron: "0 9 * * *" }));
  S.executeWorkflowResult = { runId: "run-XYZ", status: "completed" };
  const mod = await load();
  const runId = await mod.runScheduledTask("wf1"); // auto
  assert.equal(runId, "run-XYZ");

  // executeWorkflow invoked with the workflow id, schedule_id payload, and "cron" source.
  assert.equal(S.executeWorkflowCalls.length, 1);
  assert.equal(S.executeWorkflowCalls[0].workflowId, "wf-abc");
  assert.deepEqual(S.executeWorkflowCalls[0].payload, { schedule_id: "wf1" });
  assert.equal(S.executeWorkflowCalls[0].source, "cron");

  // Auto fire updated next_run_at within the schedule UPDATE.
  const upd = S.sqlCalls.find((c) => norm(c.sql).includes("next_run_at = $1") && norm(c.sql).includes("run_count = run_count + 1"));
  assert.ok(upd);
  assert.ok(upd!.params[0] instanceof Date);

  // No prompt path side-effects (no conversation/message/task insert).
  assert.equal(S.insertMessageCalls.length, 0);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO tasks")), false);

  // info log + project event for the workflow fire.
  assert.ok(S.logEvents.some((e) => e.level === "info" && /Schedule fired \(workflow\): Nightly/.test(e.message)));
  await flush();
  assert.equal(S.emitEventCalls.length, 1);
  assert.equal(S.emitEventCalls[0].payload.workflow_run_id, "run-XYZ");
  assert.equal(S.emitEventCalls[0].payload.is_manual, false);
});

test("runScheduledTask - workflow_id set + manual → run_count bumped, next_run_at NOT recomputed", async () => {
  reset();
  S.schedules.push(makeSchedule({ id: "wf2", workflow_id: "wf-m", prompt: null, enabled: true }));
  const mod = await load();
  await mod.runScheduledTask("wf2", true); // manual
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE schedules") && norm(c.sql).includes("run_count = run_count + 1"));
  assert.ok(upd);
  assert.equal(norm(upd!.sql).includes("next_run_at = $1"), false);
  await flush();
  assert.equal(S.emitEventCalls[0].payload.is_manual, true);
});

test("runScheduledTask - workflow branch takes precedence over a present prompt", async () => {
  reset();
  // Both workflow_id and prompt are set; the workflow branch wins (checked first).
  S.schedules.push(makeSchedule({ id: "wf3", workflow_id: "wf-pref", prompt: "ignored prompt", enabled: true }));
  const mod = await load();
  const runId = await mod.runScheduledTask("wf3");
  assert.equal(runId, S.executeWorkflowResult.runId);
  assert.equal(S.executeWorkflowCalls.length, 1);
  // The prompt path never ran.
  assert.equal(S.insertMessageCalls.length, 0);
  assert.equal(S.processPlanCalls.length, 0);
});
