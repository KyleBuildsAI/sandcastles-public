/**
 * Library tests for services/api/src/lib/workflows/schedule-sync.ts.
 *
 * Not a route - there is no Express router. Every I/O dependency is mocked
 * BEFORE a cache-busting dynamic import (mirrors the `?t=` technique from
 * wallets-routes.test.ts's startApp and skills-lib.test.ts's load), then the
 * sole export `syncSchedulesForWorkflow` is called directly and assertions
 * cover return shape + mocked side-effects (SQL issued, syncSchedule calls,
 * logEvent calls).
 *
 * The module's direct deps are all local modules, so they are mocked directly:
 *   ../db.js                    → query (SQL-matching fake over an in-memory store)
 *   ../schedules.js             → validateCron / nextOccurrence / syncSchedule
 *   ../observability/logger.js  → logEvent (captured)
 *
 * The private findScheduledTrigger is exercised indirectly through every
 * branch (non-array nodes, non-trigger type, non-schedule mode, empty cron,
 * invalid cron skipped, valid cron with default + custom timezone).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface WorkflowRow {
  id: string;
  name: string;
  nodes: unknown;
  enabled: boolean;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  workflows: WorkflowRow[];
  // schedule rows keyed implicitly by workflow_id
  schedules: Array<{ id: string; workflow_id: string }>;
  nextInsertId: string;
  syncScheduleCalls: string[];
  // when set, validateCron returns this (error string) for every input
  validateCronError: string | null;
  // captured validateCron invocations
  validateCronCalls: Array<{ cron: string; tz: string }>;
  // captured nextOccurrence invocations
  nextOccurrenceCalls: Array<{ cron: string; tz: string }>;
  nextOccurrenceValue: Date | null;
  logEvents: Array<{ level: string; component: string; message: string }>;
}

const S: State = {
  sqlCalls: [],
  workflows: [],
  schedules: [],
  nextInsertId: "sched-new",
  syncScheduleCalls: [],
  validateCronError: null,
  validateCronCalls: [],
  nextOccurrenceCalls: [],
  nextOccurrenceValue: new Date("2026-06-01T00:00:00Z"),
  logEvents: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.workflows = [];
  S.schedules = [];
  S.nextInsertId = "sched-new";
  S.syncScheduleCalls = [];
  S.validateCronError = null;
  S.validateCronCalls = [];
  S.nextOccurrenceCalls = [];
  S.nextOccurrenceValue = new Date("2026-06-01T00:00:00Z");
  S.logEvents = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // syncSchedulesForWorkflow: load workflow
      if (s.startsWith("SELECT id, name, nodes, enabled FROM workflows WHERE id = $1")) {
        const id = params[0] as string;
        const wf = S.workflows.find((w) => w.id === id);
        return { rows: wf ? [wf] : [] };
      }
      // existing schedule lookup
      if (s.startsWith("SELECT id FROM schedules WHERE workflow_id = $1")) {
        const wid = params[0] as string;
        return { rows: S.schedules.filter((x) => x.workflow_id === wid).map((x) => ({ id: x.id })) };
      }
      // DELETE schedules by workflow id (workflow-not-found branch)
      if (s.startsWith("DELETE FROM schedules WHERE workflow_id = $1")) {
        const wid = params[0] as string;
        const before = S.schedules.length;
        S.schedules = S.schedules.filter((x) => x.workflow_id !== wid);
        return { rows: [], rowCount: before - S.schedules.length };
      }
      // DELETE schedule by id (no-longer-cron-triggered branch)
      if (s.startsWith("DELETE FROM schedules WHERE id = $1")) {
        const id = params[0] as string;
        const before = S.schedules.length;
        S.schedules = S.schedules.filter((x) => x.id !== id);
        return { rows: [], rowCount: before - S.schedules.length };
      }
      // INSERT new schedule
      if (s.startsWith("INSERT INTO schedules (")) {
        const wid = params[4] as string;
        S.schedules.push({ id: S.nextInsertId, workflow_id: wid });
        return { rows: [{ id: S.nextInsertId }] };
      }
      // UPDATE schedule
      if (s.startsWith("UPDATE schedules")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── schedules.js ─────────────────────────────────────────────────────────────

mock.module("../lib/schedules.js", {
  namedExports: {
    validateCron: (cron: string, tz: string): string | null => {
      S.validateCronCalls.push({ cron, tz });
      return S.validateCronError;
    },
    nextOccurrence: (cron: string, tz: string): Date | null => {
      S.nextOccurrenceCalls.push({ cron, tz });
      return S.nextOccurrenceValue;
    },
    syncSchedule: async (scheduleId: string): Promise<void> => {
      S.syncScheduleCalls.push(scheduleId);
    },
  },
});

// ─── observability/logger.js ──────────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string): void => {
      S.logEvents.push({ level, component, message });
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SyncModule = typeof import("../lib/workflows/schedule-sync.js");
async function load(): Promise<SyncModule> {
  return import(`../lib/workflows/schedule-sync.js?t=${Date.now()}-${Math.random()}`) as Promise<SyncModule>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function triggerNode(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "n1",
    type: "trigger",
    data: { mode: "schedule", schedule: "0 9 * * *", ...over },
  };
}

// ── Workflow not found ────────────────────────────────────────────────────────

test("syncSchedulesForWorkflow - workflow missing deletes any schedules + returns deleted/null", async () => {
  reset();
  S.schedules.push({ id: "orphan", workflow_id: "wf-1" });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-1");
  assert.deepEqual(res, { action: "deleted", scheduleId: null });
  // DELETE FROM schedules WHERE workflow_id was issued
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("DELETE FROM schedules WHERE workflow_id = $1") && c.params[0] === "wf-1"));
  assert.equal(S.schedules.length, 0);
  // no syncSchedule, no log for this branch
  assert.deepEqual(S.syncScheduleCalls, []);
});

// ── No trigger, no existing schedule → noop ───────────────────────────────────

test("syncSchedulesForWorkflow - enabled workflow with no scheduled trigger + no existing → noop", async () => {
  reset();
  // node is a trigger but in 'manual' mode → not a scheduled trigger
  S.workflows.push({ id: "wf-2", name: "W2", enabled: true, nodes: [triggerNode({ mode: "manual" })] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-2");
  assert.deepEqual(res, { action: "noop", scheduleId: null });
  assert.deepEqual(S.syncScheduleCalls, []);
  // no DELETE/INSERT/UPDATE issued
  assert.equal(S.sqlCalls.some((c) => /^(DELETE|INSERT|UPDATE)/.test(norm(c.sql))), false);
});

test("syncSchedulesForWorkflow - disabled workflow forces trigger=null (noop when no existing)", async () => {
  reset();
  // even though it has a valid scheduled trigger, enabled=false short-circuits to null
  S.workflows.push({ id: "wf-dis", name: "Dis", enabled: false, nodes: [triggerNode()] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-dis");
  assert.deepEqual(res, { action: "noop", scheduleId: null });
  // findScheduledTrigger never ran → validateCron not called
  assert.deepEqual(S.validateCronCalls, []);
});

// ── No trigger, existing schedule → deleted ───────────────────────────────────

test("syncSchedulesForWorkflow - no trigger but existing schedule → deletes, syncs, logs, returns deleted/id", async () => {
  reset();
  S.workflows.push({ id: "wf-3", name: "W3", enabled: true, nodes: [] });
  S.schedules.push({ id: "sch-3", workflow_id: "wf-3" });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-3");
  assert.deepEqual(res, { action: "deleted", scheduleId: "sch-3" });
  // DELETE FROM schedules WHERE id = $1 issued with the schedule id
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("DELETE FROM schedules WHERE id = $1") && c.params[0] === "sch-3"));
  assert.deepEqual(S.syncScheduleCalls, ["sch-3"]);
  assert.ok(S.logEvents.some((e) => e.level === "info" && e.component === "scheduler" && /Removed schedule sch-3/.test(e.message)));
});

// ── Trigger, no existing schedule → created ───────────────────────────────────

test("syncSchedulesForWorkflow - valid trigger + no existing → INSERT, sync, log, returns created/new id", async () => {
  reset();
  S.nextInsertId = "sch-created";
  S.workflows.push({ id: "wf-4", name: "Nightly", enabled: true, nodes: [triggerNode({ schedule: "0 3 * * *" })] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-4");
  assert.deepEqual(res, { action: "created", scheduleId: "sch-created" });
  // nextOccurrence consulted with the cron + default tz
  assert.deepEqual(S.nextOccurrenceCalls, [{ cron: "0 3 * * *", tz: "America/Los_Angeles" }]);
  // INSERT issued with the expected positional params
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO schedules ("));
  assert.ok(ins);
  assert.equal(ins!.params[0], "Workflow: Nightly");
  assert.equal(ins!.params[1], "Auto-managed by workflow Nightly");
  assert.equal(ins!.params[2], "0 3 * * *");
  assert.equal(ins!.params[3], "America/Los_Angeles");
  assert.equal(ins!.params[4], "wf-4");
  assert.equal(ins!.params[5], S.nextOccurrenceValue);
  assert.deepEqual(S.syncScheduleCalls, ["sch-created"]);
  assert.ok(S.logEvents.some((e) => /Created schedule sch-created/.test(e.message)));
});

test("syncSchedulesForWorkflow - custom timezone from schedule_builder is honored", async () => {
  reset();
  S.workflows.push({
    id: "wf-tz",
    name: "TZ",
    enabled: true,
    nodes: [triggerNode({ schedule: "  15 8 * * 1  ", schedule_builder: { timezone: "Europe/Paris" } })],
  });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-tz");
  assert.equal(res.action, "created");
  // cron was trimmed; tz came from schedule_builder
  assert.deepEqual(S.validateCronCalls, [{ cron: "15 8 * * 1", tz: "Europe/Paris" }]);
  assert.deepEqual(S.nextOccurrenceCalls, [{ cron: "15 8 * * 1", tz: "Europe/Paris" }]);
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO schedules ("));
  assert.equal(ins!.params[2], "15 8 * * 1");
  assert.equal(ins!.params[3], "Europe/Paris");
});

// ── Trigger, existing schedule → updated ──────────────────────────────────────

test("syncSchedulesForWorkflow - valid trigger + existing schedule → UPDATE, sync, log, returns updated/id", async () => {
  reset();
  S.workflows.push({ id: "wf-5", name: "Weekly", enabled: true, nodes: [triggerNode({ schedule: "0 0 * * 0" })] });
  S.schedules.push({ id: "sch-5", workflow_id: "wf-5" });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-5");
  assert.deepEqual(res, { action: "updated", scheduleId: "sch-5" });
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE schedules"));
  assert.ok(upd);
  assert.equal(upd!.params[0], "Workflow: Weekly");
  assert.equal(upd!.params[1], "0 0 * * 0");
  assert.equal(upd!.params[2], "America/Los_Angeles");
  assert.equal(upd!.params[3], S.nextOccurrenceValue);
  assert.equal(upd!.params[4], "sch-5");
  assert.deepEqual(S.syncScheduleCalls, ["sch-5"]);
  assert.ok(S.logEvents.some((e) => /Updated schedule sch-5/.test(e.message)));
  // no INSERT in the update path
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO schedules (")), false);
});

// ── findScheduledTrigger branch coverage (via the public entry) ───────────────

test("findScheduledTrigger - non-array nodes yields no trigger (noop)", async () => {
  reset();
  S.workflows.push({ id: "wf-na", name: "NA", enabled: true, nodes: { not: "an array" } });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-na");
  assert.equal(res.action, "noop");
  assert.deepEqual(S.validateCronCalls, []);
});

test("findScheduledTrigger - non-trigger node types are skipped", async () => {
  reset();
  S.workflows.push({
    id: "wf-skip",
    name: "Skip",
    enabled: true,
    nodes: [{ id: "a", type: "action", data: { mode: "schedule", schedule: "0 1 * * *" } }],
  });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-skip");
  assert.equal(res.action, "noop");
  // never reached validateCron because the node was not a trigger
  assert.deepEqual(S.validateCronCalls, []);
});

test("findScheduledTrigger - trigger node with missing data is skipped (mode undefined)", async () => {
  reset();
  S.workflows.push({ id: "wf-nd", name: "ND", enabled: true, nodes: [{ id: "a", type: "trigger" }] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-nd");
  assert.equal(res.action, "noop");
  assert.deepEqual(S.validateCronCalls, []);
});

test("findScheduledTrigger - empty/whitespace cron is skipped", async () => {
  reset();
  S.workflows.push({ id: "wf-empty", name: "E", enabled: true, nodes: [triggerNode({ schedule: "   " })] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-empty");
  assert.equal(res.action, "noop");
  // trimmed to "" → never validated
  assert.deepEqual(S.validateCronCalls, []);
});

test("findScheduledTrigger - non-string schedule is treated as empty and skipped", async () => {
  reset();
  S.workflows.push({ id: "wf-num", name: "N", enabled: true, nodes: [triggerNode({ schedule: 12345 })] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-num");
  assert.equal(res.action, "noop");
  assert.deepEqual(S.validateCronCalls, []);
});

test("findScheduledTrigger - invalid cron (validateCron returns error string) is skipped", async () => {
  reset();
  S.validateCronError = "bad cron expression";
  S.workflows.push({ id: "wf-bad", name: "Bad", enabled: true, nodes: [triggerNode({ schedule: "not-cron" })] });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-bad");
  assert.equal(res.action, "noop");
  // validateCron WAS consulted but its truthy error meant the trigger was skipped
  assert.deepEqual(S.validateCronCalls, [{ cron: "not-cron", tz: "America/Los_Angeles" }]);
  // nextOccurrence never reached
  assert.deepEqual(S.nextOccurrenceCalls, []);
});

test("findScheduledTrigger - first valid scheduled trigger wins after skipping earlier nodes", async () => {
  reset();
  S.workflows.push({
    id: "wf-multi",
    name: "Multi",
    enabled: true,
    nodes: [
      { id: "x", type: "action", data: {} },
      triggerNode({ mode: "manual", schedule: "0 5 * * *" }),
      triggerNode({ schedule: "30 6 * * *" }),
    ],
  });
  const mod = await load();
  const res = await mod.syncSchedulesForWorkflow("wf-multi");
  assert.equal(res.action, "created");
  // only the last (valid scheduled) trigger reached validateCron
  assert.deepEqual(S.validateCronCalls, [{ cron: "30 6 * * *", tz: "America/Los_Angeles" }]);
});
