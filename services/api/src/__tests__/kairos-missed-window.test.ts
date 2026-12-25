/**
 * Library tests for
 * services/api/src/lib/kairos/detectors/scheduledWorkflowMissedWindow.ts.
 *
 * Not a route - the module exports a single `detector` object whose
 * `evaluate(ctx)` method does all the work. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * template-literal technique from wallets-routes.test.ts's startApp), then
 * invokes `detector.evaluate` with a fake `DetectorContext` and asserts
 * the publishAlert side-effect, its arguments, and the SQL the detector
 * issued via the mocked db.query.
 *
 * MOCKED: ../../db.js (query - SQL-matching fake), cron-parser (default
 * export with a controllable parseExpression). Everything else
 * (Date math, dedupe-key formatting) is the REAL module logic.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { DetectorContext } from "../lib/kairos/types.js";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface ScheduleRow {
  schedule_id: string;
  schedule_name: string;
  cron: string;
  timezone: string;
  workflow_id: string;
  workflow_name: string;
  last_run_at: string | null;
}

interface PublishedAlert {
  detectorId: string;
  dedupeKey: string;
  severity: string;
  title: string;
  body?: string;
  context?: unknown;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  scheduleRows: ScheduleRow[];
  // workflow_runs scan result, keyed by workflow_id → number of rows to return
  runsByWorkflow: Record<string, number>;
  // cron behaviour: maps a cron string → prev-fire Date, or "throw"
  cronPrev: Record<string, Date | "throw">;
  published: PublishedAlert[];
  resolveCalls: string[];
}

const S: State = {
  sqlCalls: [],
  scheduleRows: [],
  runsByWorkflow: {},
  cronPrev: {},
  published: [],
  resolveCalls: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.scheduleRows = [];
  S.runsByWorkflow = {};
  S.cronPrev = {};
  S.published = [];
  S.resolveCalls = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── ../../db.js - SQL-matching fake ──────────────────────────────────────────
// The detector lives at lib/kairos/detectors/*, so its `../../db.js` resolves
// to lib/db.js - the SAME module specifier other tests mock as ../lib/db.js.

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // Schedule scan (the JOIN query at the top of evaluate).
      if (s.startsWith("SELECT s.id")) {
        return { rows: S.scheduleRows };
      }
      // Authoritative workflow_runs scan.
      if (s.startsWith("SELECT id FROM workflow_runs")) {
        const wid = params[0] as string;
        const n = S.runsByWorkflow[wid] ?? 0;
        const rows = Array.from({ length: n }, (_unused, i) => ({ id: `run-${wid}-${i}` }));
        return { rows };
      }
      return { rows: [] };
    },
  },
});

// ─── cron-parser - controllable parseExpression ───────────────────────────────
// Source does: `import cronParser from "cron-parser"; const { parseExpression }
// = cronParser;` → it consumes the DEFAULT export. The fake's parseExpression
// returns an iterator whose prev() yields a stubbed Date (or throws for a
// "broken cron" string).

interface FakeIterator {
  prev: () => { toDate: () => Date };
}

function makeParseExpression(): (expr: string, _opts?: unknown) => FakeIterator {
  return (expr: string): FakeIterator => {
    const prev = S.cronPrev[expr];
    if (prev === undefined || prev === "throw") {
      throw new Error(`bad cron: ${expr}`);
    }
    return {
      prev: () => ({ toDate: () => prev }),
    };
  };
}

mock.module("cron-parser", {
  defaultExport: { parseExpression: makeParseExpression() },
  namedExports: { parseExpression: makeParseExpression() },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type DetectorModule = typeof import("../lib/kairos/detectors/scheduledWorkflowMissedWindow.js");
async function load(): Promise<DetectorModule> {
  return import(
    `../lib/kairos/detectors/scheduledWorkflowMissedWindow.js?t=${Date.now()}-${Math.random()}`
  ) as Promise<DetectorModule>;
}

// ─── Fake DetectorContext ─────────────────────────────────────────────────────

interface FakeCtx {
  publishAlert: ReturnType<typeof mock.fn>;
  resolveAlert: ReturnType<typeof mock.fn>;
  ctx: DetectorContext;
}

function makeCtx(): FakeCtx {
  const publishAlert = mock.fn(async (input: PublishedAlert) => {
    S.published.push(input);
  });
  const resolveAlert = mock.fn(async (dedupeKey: string) => {
    S.resolveCalls.push(dedupeKey);
    return 0;
  });
  const ctx = { publishAlert, resolveAlert } as unknown as DetectorContext;
  return { publishAlert, resolveAlert, ctx };
}

function scheduleRow(over: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    schedule_id: "sched-1",
    schedule_name: "Nightly Backup",
    cron: "0 2 * * *",
    timezone: "America/Los_Angeles",
    workflow_id: "wf-1",
    workflow_name: "Backup Workflow",
    last_run_at: null,
    ...over,
  };
}

const NOW = Date.now();
// A fire that is well past tolerance (TOLERANCE_SECONDS = 120s).
const STALE_FIRE = new Date(NOW - 3600 * 1000); // one hour ago
// A fire that is within tolerance (only 30s ago).
const RECENT_FIRE = new Date(NOW - 30 * 1000);

// ─── detector metadata ────────────────────────────────────────────────────────

test("detector - exports the expected metadata shape", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.detector.id, "scheduled-workflow-missed-window");
  assert.equal(mod.detector.name, "Scheduled workflow missed its window");
  assert.equal(mod.detector.defaultSeverity, "warn");
  assert.equal(mod.detector.intervalSeconds, 60);
  assert.equal(typeof mod.detector.evaluate, "function");
});

// ─── empty schedule set ───────────────────────────────────────────────────────

test("evaluate - no schedules → no scan, no alert", async () => {
  reset();
  S.scheduleRows = [];
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // Only the schedule scan was issued; no workflow_runs scan.
  assert.equal(S.sqlCalls.length, 1);
  assert.ok(norm(S.sqlCalls[0].sql).startsWith("SELECT s.id"));
  // The schedule query is parameterless.
  assert.deepEqual(S.sqlCalls[0].params, []);
});

// ─── bad cron string → skipped silently ───────────────────────────────────────

test("evaluate - unparseable cron is skipped silently (no alert, no runs scan)", async () => {
  reset();
  S.scheduleRows = [scheduleRow({ cron: "this is not cron", workflow_id: "wf-bad" })];
  S.cronPrev["this is not cron"] = "throw";
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // No workflow_runs scan was reached.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs")), false);
});

// ─── within tolerance → continue ──────────────────────────────────────────────

test("evaluate - fire within tolerance window → no alert", async () => {
  reset();
  S.scheduleRows = [scheduleRow({ cron: "recent", workflow_id: "wf-recent" })];
  S.cronPrev["recent"] = RECENT_FIRE;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs")), false);
});

// ─── cheap path: last_run_at covers the fire → continue ───────────────────────

test("evaluate - cheap path: last_run_at >= fire - jitter → no alert, no runs scan", async () => {
  reset();
  // last_run_at is exactly at the fire moment, well inside the jitter window.
  S.scheduleRows = [
    scheduleRow({
      cron: "stale",
      workflow_id: "wf-cheap",
      last_run_at: STALE_FIRE.toISOString(),
    }),
  ];
  S.cronPrev["stale"] = STALE_FIRE;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // The cheap path short-circuits before the workflow_runs scan.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs")), false);
});

test("evaluate - cheap path: last_run_at within jitter (slightly before fire) → no alert", async () => {
  reset();
  // 30s before the fire - JITTER_SECONDS is 60, so this still counts as covered.
  const justBefore = new Date(STALE_FIRE.getTime() - 30 * 1000);
  S.scheduleRows = [
    scheduleRow({
      cron: "jit",
      workflow_id: "wf-jit",
      last_run_at: justBefore.toISOString(),
    }),
  ];
  S.cronPrev["jit"] = STALE_FIRE;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs")), false);
});

// ─── authoritative path: runs row found → continue ────────────────────────────

test("evaluate - last_run_at stale but workflow_runs has a matching row → no alert", async () => {
  reset();
  // last_run_at far before the fire (outside jitter) → cheap path fails →
  // authoritative scan runs, and it finds a row → continue.
  const longAgo = new Date(STALE_FIRE.getTime() - 10 * 3600 * 1000);
  S.scheduleRows = [
    scheduleRow({
      cron: "auth",
      workflow_id: "wf-auth",
      last_run_at: longAgo.toISOString(),
    }),
  ];
  S.cronPrev["auth"] = STALE_FIRE;
  S.runsByWorkflow["wf-auth"] = 1; // a run exists in the window
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // The authoritative scan was issued with the right params.
  const scan = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs"));
  assert.ok(scan);
  assert.equal(scan!.params[0], "wf-auth");
  // started_at lower bound = fire - jitter, as an ISO string.
  const expectedLowerBound = new Date(STALE_FIRE.getTime() - 60 * 1000).toISOString();
  assert.equal(scan!.params[1], expectedLowerBound);
});

// ─── missed: last_run_at NULL, no runs → alert (body says "never") ────────────

test("evaluate - missed window with last_run_at NULL → publishAlert (body: never)", async () => {
  reset();
  S.scheduleRows = [
    scheduleRow({
      schedule_id: "sched-null",
      schedule_name: "Hourly Sync",
      cron: "missnull",
      timezone: "UTC",
      workflow_id: "wf-null",
      workflow_name: "Sync Workflow",
      last_run_at: null,
    }),
  ];
  S.cronPrev["missnull"] = STALE_FIRE;
  S.runsByWorkflow["wf-null"] = 0; // no runs found
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);

  assert.equal(ctx.publishAlert.mock.callCount(), 1);
  const alert = S.published[0];
  assert.equal(alert.detectorId, "scheduled-workflow-missed-window");
  assert.equal(alert.severity, "warn");
  assert.equal(alert.dedupeKey, `wf-null:${STALE_FIRE.toISOString()}`);
  assert.equal(alert.title, "Scheduled workflow missed its window: Sync Workflow");
  assert.match(alert.body ?? "", /Schedule "Hourly Sync"/);
  assert.match(alert.body ?? "", /cron: missnull/);
  assert.match(alert.body ?? "", /Last successful run: never\./);
  const context = alert.context as Record<string, unknown>;
  assert.equal(context.schedule_id, "sched-null");
  assert.equal(context.workflow_id, "wf-null");
  assert.equal(context.cron, "missnull");
  assert.equal(context.timezone, "UTC");
  assert.equal(context.should_have_fired_at, STALE_FIRE.toISOString());
  assert.equal(context.last_run_at, null);
});

// ─── missed: last_run_at stale (outside jitter), no runs → alert ──────────────

test("evaluate - missed window with stale last_run_at → publishAlert (body shows ISO)", async () => {
  reset();
  const longAgo = new Date(STALE_FIRE.getTime() - 5 * 3600 * 1000);
  S.scheduleRows = [
    scheduleRow({
      cron: "missstale",
      workflow_id: "wf-stale",
      last_run_at: longAgo.toISOString(),
    }),
  ];
  S.cronPrev["missstale"] = STALE_FIRE;
  S.runsByWorkflow["wf-stale"] = 0;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);

  assert.equal(ctx.publishAlert.mock.callCount(), 1);
  const alert = S.published[0];
  assert.equal(alert.dedupeKey, `wf-stale:${STALE_FIRE.toISOString()}`);
  assert.match(alert.body ?? "", new RegExp(`Last successful run: ${longAgo.toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  const context = alert.context as Record<string, unknown>;
  assert.equal(context.last_run_at, longAgo.toISOString());
});

// ─── mixed batch: one missed, one healthy, one bad cron ───────────────────────

test("evaluate - mixed rows: only the genuinely missed schedule alerts", async () => {
  reset();
  S.scheduleRows = [
    // healthy: cheap path covers it
    scheduleRow({
      schedule_id: "h",
      cron: "healthy",
      workflow_id: "wf-healthy",
      last_run_at: STALE_FIRE.toISOString(),
    }),
    // bad cron: skipped
    scheduleRow({ schedule_id: "b", cron: "broken", workflow_id: "wf-broken" }),
    // missed: alerts
    scheduleRow({
      schedule_id: "m",
      schedule_name: "Missed One",
      cron: "missed",
      workflow_id: "wf-missed",
      workflow_name: "Missed WF",
      last_run_at: null,
    }),
    // within tolerance: skipped
    scheduleRow({ schedule_id: "r", cron: "recentish", workflow_id: "wf-recentish" }),
  ];
  S.cronPrev["healthy"] = STALE_FIRE;
  S.cronPrev["broken"] = "throw";
  S.cronPrev["missed"] = STALE_FIRE;
  S.cronPrev["recentish"] = RECENT_FIRE;
  S.runsByWorkflow["wf-missed"] = 0;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);

  assert.equal(ctx.publishAlert.mock.callCount(), 1);
  assert.equal(S.published[0].dedupeKey, `wf-missed:${STALE_FIRE.toISOString()}`);
  assert.equal(S.published[0].title, "Scheduled workflow missed its window: Missed WF");
  // Only one workflow_runs scan (for wf-missed); the cheap-path/bad-cron/recent
  // rows never reached it.
  const scans = S.sqlCalls.filter((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs"));
  assert.equal(scans.length, 1);
  assert.equal(scans[0].params[0], "wf-missed");
});

// ─── two missed schedules → two distinct alerts ───────────────────────────────

test("evaluate - two missed schedules emit two alerts with distinct dedupe keys", async () => {
  reset();
  const fireA = new Date(NOW - 2 * 3600 * 1000);
  const fireB = new Date(NOW - 4 * 3600 * 1000);
  S.scheduleRows = [
    scheduleRow({ cron: "cA", workflow_id: "wfA", last_run_at: null }),
    scheduleRow({ cron: "cB", workflow_id: "wfB", last_run_at: null }),
  ];
  S.cronPrev["cA"] = fireA;
  S.cronPrev["cB"] = fireB;
  S.runsByWorkflow["wfA"] = 0;
  S.runsByWorkflow["wfB"] = 0;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);

  assert.equal(ctx.publishAlert.mock.callCount(), 2);
  const keys = S.published.map((p) => p.dedupeKey).sort();
  assert.deepEqual(
    keys,
    [`wfA:${fireA.toISOString()}`, `wfB:${fireB.toISOString()}`].sort(),
  );
});

// ─── ageS exactly at the tolerance boundary → continue ────────────────────────

test("evaluate - fire age just inside the tolerance boundary is not yet missed", async () => {
  reset();
  // Inside TOLERANCE_SECONDS (120): a fire ~100s in the past → ageS <= 120 →
  // continue. Computed from a fresh Date.now() so elapsed test time can't push
  // it across the boundary (the assertion is on the <= branch, not a knife-edge).
  const boundaryFire = new Date(Date.now() - 100 * 1000);
  S.scheduleRows = [scheduleRow({ cron: "boundary", workflow_id: "wf-boundary" })];
  S.cronPrev["boundary"] = boundaryFire;
  const mod = await load();
  const ctx = makeCtx();
  await mod.detector.evaluate(ctx.ctx);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // Confirms the cheap/authoritative scan was never reached.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM workflow_runs")), false);
});
