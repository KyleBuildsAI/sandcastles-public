/**
 * Library tests for the KAIROS detector
 * services/api/src/lib/kairos/detectors/workflowFailureStreak.ts.
 *
 * NOT a route - the module exports a `detector` object whose `evaluate(ctx)`
 * method does the work, plus a `DEFAULT_CONFIG` constant. The detector's only
 * I/O dependency is `../../db.js` (→ `../lib/db.js` from this test file),
 * which is used BOTH by the workflow-streak CTE query AND transitively by the
 * REAL `loadDetectorConfig` it calls from `../config.js`. We mock db.js with a
 * SQL-matching in-memory fake BEFORE a cache-busting dynamic import (the `?t=`
 * technique from wallets-routes.test.ts / skills-lib.test.ts /
 * kairos-litellm-spike.test.ts), then drive `evaluate` with a synthetic
 * DetectorContext whose `publishAlert` / `resolveAlert` are mock.fn sinks we
 * assert against.
 *
 * REAL (kept for free coverage): the pure streak-count / severity /
 * title+body+context formatting inside evaluate(), and `loadDetectorConfig`
 * from config.js (a pure transform over the mocked query result).
 * MOCKED: ../lib/db.js (a SQL-matching in-memory fake that serves the
 * config-load SELECT and the workflow-streak SELECT, and can be made to throw
 * to exercise the propagation paths).
 *
 * Determinism: evaluate() awaits every publishAlert / resolveAlert (sequential
 * for-loop), so by the time `await detector.evaluate(ctx)` resolves all sinks
 * have been called. No timers, no fire-and-forget - assertions run after a
 * fully settled await. Confirmed stable across repeated runs.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Row shapes mirroring the detector's private RunRow + WorkflowSummary ─────

interface RunRow {
  id: string;
  status: string;
  error_message: string | null;
}

interface WorkflowSummary {
  workflow_id: string;
  workflow_name: string;
  runs: RunRow[];
}

interface ConfigRow {
  key: string;
  value: unknown;
  data_type: string;
}

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface State {
  sqlCalls: SqlCall[];
  // Rows returned by the kairos_detector_config SELECT (consumed by the REAL
  // loadDetectorConfig). Empty → detector falls back to DEFAULT_CONFIG.
  configRows: ConfigRow[];
  // Rows returned by the workflow-streak CTE SELECT.
  workflowRows: WorkflowSummary[];
  // When true, the workflow-streak SELECT throws (propagation path).
  throwOnStreakQuery: boolean;
  // When true, the config SELECT throws (surfaces before the streak query).
  throwOnConfigQuery: boolean;
}

const S: State = {
  sqlCalls: [],
  configRows: [],
  workflowRows: [],
  throwOnStreakQuery: false,
  throwOnConfigQuery: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.configRows = [];
  S.workflowRows = [];
  S.throwOnStreakQuery = false;
  S.throwOnConfigQuery = false;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake serving BOTH queries ───────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // loadDetectorConfig's SELECT (config.ts).
      if (s.startsWith("SELECT key, value, data_type")) {
        if (S.throwOnConfigQuery) throw new Error("config query boom");
        return { rows: S.configRows };
      }
      // The detector's workflow-streak CTE SELECT.
      if (s.startsWith("WITH ranked AS") || s.includes("FROM workflow_runs r")) {
        if (S.throwOnStreakQuery) throw new Error("streak query boom");
        return { rows: S.workflowRows };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type DetectorModule = typeof import("../lib/kairos/detectors/workflowFailureStreak.js");
async function load(): Promise<DetectorModule> {
  return import(
    `../lib/kairos/detectors/workflowFailureStreak.js?t=${Date.now()}-${Math.random()}`
  ) as Promise<DetectorModule>;
}

// ─── Synthetic DetectorContext with mock.fn sinks ─────────────────────────────

interface PublishInput {
  detectorId: string;
  dedupeKey: string;
  severity: "info" | "warn" | "critical";
  title: string;
  body?: string;
  context?: unknown;
  dedupeWindowSeconds?: number;
}

type PublishFn = ReturnType<typeof mock.fn<(input: PublishInput) => Promise<void>>>;
type ResolveFn = ReturnType<typeof mock.fn<(dedupeKey: string) => Promise<number>>>;

function makeCtx(): {
  ctx: {
    publishAlert: PublishFn;
    resolveAlert: ResolveFn;
  };
  publishCalls: PublishInput[];
  resolveCalls: string[];
} {
  const publishCalls: PublishInput[] = [];
  const resolveCalls: string[] = [];
  const publishAlert: PublishFn = mock.fn(async (input: PublishInput): Promise<void> => {
    publishCalls.push(input);
  });
  const resolveAlert: ResolveFn = mock.fn(async (dedupeKey: string): Promise<number> => {
    resolveCalls.push(dedupeKey);
    return 0;
  });
  return { ctx: { publishAlert, resolveAlert }, publishCalls, resolveCalls };
}

function runRow(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1",
    status: "failed",
    error_message: null,
    ...over,
  };
}

function wf(over: Partial<WorkflowSummary> = {}): WorkflowSummary {
  return {
    workflow_id: "wf-1",
    workflow_name: "Nightly Backup",
    runs: [],
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// Exported constant + detector metadata
// ════════════════════════════════════════════════════════════════════════════

test("DEFAULT_CONFIG holds the documented streak defaults", async () => {
  reset();
  const mod = await load();
  assert.deepEqual(mod.DEFAULT_CONFIG, {
    threshold_n: 3,
    lookback_hours: 24,
    critical_severity_at: 5,
  });
});

test("detector metadata: id, name, defaultSeverity, intervalSeconds", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.detector.id, "workflow-failure-streak");
  assert.equal(mod.detector.name, "Workflow failed N runs in a row");
  assert.equal(mod.detector.defaultSeverity, "warn");
  assert.equal(mod.detector.intervalSeconds, 60);
  assert.equal(typeof mod.detector.evaluate, "function");
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - default config params flow into the streak query
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - no config rows → DEFAULT_CONFIG params on the streak query", async () => {
  reset();
  S.configRows = []; // → DEFAULT_CONFIG
  S.workflowRows = [];
  const mod = await load();
  const { ctx } = makeCtx();
  await mod.detector.evaluate(ctx);

  // config SELECT issued with the detector id.
  const cfgCall = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT key, value, data_type"));
  assert.ok(cfgCall);
  assert.deepEqual(cfgCall!.params, ["workflow-failure-streak"]);

  // streak query carried [lookback_hours.toString(), max(threshold_n, critical_severity_at)]
  // = ["24", max(3, 5) = 5].
  const streakCall = S.sqlCalls.find((c) => norm(c.sql).includes("FROM workflow_runs r"));
  assert.ok(streakCall);
  assert.deepEqual(streakCall!.params, ["24", 5]);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - empty result set / empty-or-null runs → nothing happens
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - no workflow rows publishes nothing and resolves nothing", async () => {
  reset();
  S.workflowRows = [];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(resolveCalls.length, 0);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  assert.equal(ctx.resolveAlert.mock.callCount(), 0);
});

test("evaluate - empty runs array is skipped (continue)", async () => {
  reset();
  S.workflowRows = [wf({ workflow_id: "wf-empty", runs: [] })];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(resolveCalls.length, 0);
});

test("evaluate - null runs is skipped (continue)", async () => {
  reset();
  // The pg array_agg could in principle yield null; the detector guards
  // `if (!runs || runs.length === 0) continue;`.
  S.workflowRows = [wf({ workflow_id: "wf-null", runs: null as unknown as RunRow[] })];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(resolveCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - cheap-path recovery: most recent run succeeded → resolveAlert
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - most recent run succeeded → resolveAlert with the dedupe key, no publish", async () => {
  reset();
  S.workflowRows = [
    wf({
      workflow_id: "wf-ok",
      runs: [
        runRow({ id: "r0", status: "succeeded" }),
        runRow({ id: "r1", status: "failed" }),
        runRow({ id: "r2", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.deepEqual(resolveCalls, ["workflow-failure-streak:wf-ok"]);
  assert.equal(ctx.resolveAlert.mock.callCount(), 1);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - streak below threshold → continue (no publish, no resolve)
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - streak below threshold_n publishes nothing", async () => {
  reset();
  // Default threshold_n = 3. Two failures only → streak 2 < 3.
  S.workflowRows = [
    wf({
      workflow_id: "wf-two",
      runs: [runRow({ id: "r0", status: "failed" }), runRow({ id: "r1", status: "failed" })],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(resolveCalls.length, 0);
});

test("evaluate - a non-failed, non-succeeded most-recent status (running) breaks the streak below threshold", async () => {
  reset();
  // Most recent is `running` (incomplete) → not succeeded (no resolve), streak
  // count breaks immediately at the first row → streak 0 < threshold.
  S.workflowRows = [
    wf({
      workflow_id: "wf-running",
      runs: [
        runRow({ id: "r0", status: "running" }),
        runRow({ id: "r1", status: "failed" }),
        runRow({ id: "r2", status: "failed" }),
        runRow({ id: "r3", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(resolveCalls.length, 0);
});

test("evaluate - cancelled at the top of the run list breaks the streak (streak 0)", async () => {
  reset();
  S.workflowRows = [
    wf({
      workflow_id: "wf-cancel-top",
      runs: [
        runRow({ id: "r0", status: "cancelled" }),
        runRow({ id: "r1", status: "failed" }),
        runRow({ id: "r2", status: "failed" }),
        runRow({ id: "r3", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
});

test("evaluate - cancelled mid-history breaks the streak before reaching threshold", async () => {
  reset();
  // [failed, cancelled, failed, failed] → streak counts only the leading
  // failed (1) then breaks on cancelled. 1 < 3 → no alert (matches the
  // documented mixed-history example).
  S.workflowRows = [
    wf({
      workflow_id: "wf-mixed",
      runs: [
        runRow({ id: "r0", status: "failed" }),
        runRow({ id: "r1", status: "cancelled" }),
        runRow({ id: "r2", status: "failed" }),
        runRow({ id: "r3", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - streak at threshold → warn alert, body present + absent
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - exactly threshold_n failures → warn alert with full shape + body", async () => {
  reset();
  // 3 consecutive failures = threshold_n (3), 3 < critical_severity_at (5) → warn.
  S.workflowRows = [
    wf({
      workflow_id: "wf-3",
      workflow_name: "ETL Pipeline",
      runs: [
        runRow({ id: "a", status: "failed", error_message: "connection refused" }),
        runRow({ id: "b", status: "failed", error_message: "older error" }),
        runRow({ id: "c", status: "failed", error_message: null }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);

  assert.equal(resolveCalls.length, 0);
  assert.equal(publishCalls.length, 1);
  const a = publishCalls[0];
  assert.equal(a.detectorId, "workflow-failure-streak");
  assert.equal(a.dedupeKey, "workflow-failure-streak:wf-3");
  assert.equal(a.severity, "warn");
  assert.equal(a.title, "Workflow ETL Pipeline failed 3 runs in a row");
  // body derives from runs[0].error_message (the most recent error).
  assert.equal(a.body, "Most recent error: connection refused");
  assert.deepEqual(a.context, {
    workflowId: "wf-3",
    workflowName: "ETL Pipeline",
    streakLength: 3,
    runIds: ["a", "b", "c"],
    lastError: "connection refused",
  });
  // No dedupeWindowSeconds set by this detector → undefined.
  assert.equal(a.dedupeWindowSeconds, undefined);
});

test("evaluate - null most-recent error_message → body omitted (undefined), lastError null in context", async () => {
  reset();
  S.workflowRows = [
    wf({
      workflow_id: "wf-noerr",
      workflow_name: "Sync Job",
      runs: [
        runRow({ id: "a", status: "failed", error_message: null }),
        runRow({ id: "b", status: "failed", error_message: "x" }),
        runRow({ id: "c", status: "failed", error_message: "y" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].body, undefined);
  assert.equal((publishCalls[0].context as { lastError: string | null }).lastError, null);
});

test("evaluate - streak runs longer than threshold but trailing non-failed rows excluded from runIds", async () => {
  reset();
  // 4 leading failures then a cancelled. threshold 3, critical 5 → streak 4 → warn.
  // runIds = first `streak` (4) failed run ids; the trailing cancelled is excluded.
  S.workflowRows = [
    wf({
      workflow_id: "wf-4",
      workflow_name: "Indexer",
      runs: [
        runRow({ id: "f0", status: "failed", error_message: "boom" }),
        runRow({ id: "f1", status: "failed" }),
        runRow({ id: "f2", status: "failed" }),
        runRow({ id: "f3", status: "failed" }),
        runRow({ id: "c4", status: "cancelled" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 1);
  const a = publishCalls[0];
  assert.equal(a.severity, "warn"); // 4 < 5
  assert.equal(a.title, "Workflow Indexer failed 4 runs in a row");
  assert.deepEqual((a.context as { runIds: string[] }).runIds, ["f0", "f1", "f2", "f3"]);
  assert.equal((a.context as { streakLength: number }).streakLength, 4);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - severity escalation at critical_severity_at
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - streak exactly critical_severity_at → critical", async () => {
  reset();
  // 5 consecutive failures = critical_severity_at (5) → critical.
  S.workflowRows = [
    wf({
      workflow_id: "wf-5",
      workflow_name: "Critical Flow",
      runs: [
        runRow({ id: "f0", status: "failed", error_message: "fatal" }),
        runRow({ id: "f1", status: "failed" }),
        runRow({ id: "f2", status: "failed" }),
        runRow({ id: "f3", status: "failed" }),
        runRow({ id: "f4", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].severity, "critical");
  assert.equal(publishCalls[0].title, "Workflow Critical Flow failed 5 runs in a row");
  assert.equal((publishCalls[0].context as { streakLength: number }).streakLength, 5);
});

test("evaluate - streak above critical_severity_at stays critical", async () => {
  reset();
  // Six failures; max(threshold 3, critical 5) = 5 → the CTE LIMIT is 5, so the
  // streak query would only return up to 5 rows. But because the test fake
  // returns whatever we give it, supply 6 to exercise the `> critical` branch
  // explicitly: 6 >= 5 → critical.
  S.workflowRows = [
    wf({
      workflow_id: "wf-6",
      workflow_name: "Big Streak",
      runs: [
        runRow({ id: "f0", status: "failed" }),
        runRow({ id: "f1", status: "failed" }),
        runRow({ id: "f2", status: "failed" }),
        runRow({ id: "f3", status: "failed" }),
        runRow({ id: "f4", status: "failed" }),
        runRow({ id: "f5", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].severity, "critical");
  assert.equal((publishCalls[0].context as { streakLength: number }).streakLength, 6);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - config-row override (REAL loadDetectorConfig path) changes behavior
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - config rows override defaults: lower threshold fires a 2-run streak", async () => {
  reset();
  S.configRows = [
    { key: "threshold_n", value: 2, data_type: "integer" },
    { key: "lookback_hours", value: 12, data_type: "integer" },
    { key: "critical_severity_at", value: 4, data_type: "integer" },
    // Unknown key ignored by loadDetectorConfig.
    { key: "bogus", value: 99, data_type: "integer" },
  ];
  S.workflowRows = [
    wf({
      workflow_id: "wf-ov",
      workflow_name: "Overridden",
      runs: [runRow({ id: "a", status: "failed", error_message: "e" }), runRow({ id: "b", status: "failed" })],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);

  // streak query carried OVERRIDDEN params: ["12", max(2, 4) = 4].
  const streakCall = S.sqlCalls.find((c) => norm(c.sql).includes("FROM workflow_runs r"));
  assert.deepEqual(streakCall!.params, ["12", 4]);

  // streak 2 >= threshold 2, 2 < critical 4 → warn alert fires.
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].severity, "warn");
  assert.equal(publishCalls[0].title, "Workflow Overridden failed 2 runs in a row");
});

test("evaluate - config override where critical_severity_at < threshold_n: query LIMIT uses the larger (threshold)", async () => {
  reset();
  // critical 1 < threshold 3 → Math.max(3, 1) = 3 in the LIMIT param.
  S.configRows = [
    { key: "threshold_n", value: 3, data_type: "integer" },
    { key: "critical_severity_at", value: 1, data_type: "integer" },
  ];
  S.workflowRows = [
    wf({
      workflow_id: "wf-cfg2",
      workflow_name: "Inverted",
      runs: [
        runRow({ id: "a", status: "failed" }),
        runRow({ id: "b", status: "failed" }),
        runRow({ id: "c", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  const streakCall = S.sqlCalls.find((c) => norm(c.sql).includes("FROM workflow_runs r"));
  assert.deepEqual(streakCall!.params, ["24", 3]); // lookback default 24, limit max(3,1)=3
  // streak 3 >= threshold 3 AND 3 >= critical 1 → critical.
  assert.equal(publishCalls[0].severity, "critical");
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - multiple workflows in one pass: mixed outcomes
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - multiple workflows: one recovers (resolve), one warns, one critical", async () => {
  reset();
  S.workflowRows = [
    // recovered → resolveAlert
    wf({
      workflow_id: "wf-recovered",
      workflow_name: "Recovered",
      runs: [runRow({ id: "s0", status: "succeeded" }), runRow({ id: "s1", status: "failed" })],
    }),
    // 3 failures → warn
    wf({
      workflow_id: "wf-warn",
      workflow_name: "Warner",
      runs: [
        runRow({ id: "w0", status: "failed", error_message: "warn-err" }),
        runRow({ id: "w1", status: "failed" }),
        runRow({ id: "w2", status: "failed" }),
      ],
    }),
    // 5 failures → critical
    wf({
      workflow_id: "wf-crit",
      workflow_name: "Criticizer",
      runs: [
        runRow({ id: "c0", status: "failed" }),
        runRow({ id: "c1", status: "failed" }),
        runRow({ id: "c2", status: "failed" }),
        runRow({ id: "c3", status: "failed" }),
        runRow({ id: "c4", status: "failed" }),
      ],
    }),
    // below threshold → nothing
    wf({
      workflow_id: "wf-quiet",
      workflow_name: "Quiet",
      runs: [runRow({ id: "q0", status: "failed" })],
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls, resolveCalls } = makeCtx();
  await mod.detector.evaluate(ctx);

  assert.deepEqual(resolveCalls, ["workflow-failure-streak:wf-recovered"]);
  assert.equal(publishCalls.length, 2);
  assert.deepEqual(publishCalls.map((p) => p.dedupeKey), [
    "workflow-failure-streak:wf-warn",
    "workflow-failure-streak:wf-crit",
  ]);
  assert.deepEqual(publishCalls.map((p) => p.severity), ["warn", "critical"]);
  assert.equal(ctx.publishAlert.mock.callCount(), 2);
  assert.equal(ctx.resolveAlert.mock.callCount(), 1);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - error/throw propagation paths
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - streak query failure propagates (not swallowed)", async () => {
  reset();
  S.throwOnStreakQuery = true;
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await assert.rejects(() => mod.detector.evaluate(ctx), /streak query boom/);
  assert.equal(publishCalls.length, 0);
});

test("evaluate - config query failure propagates before the streak query runs", async () => {
  reset();
  S.throwOnConfigQuery = true;
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await assert.rejects(() => mod.detector.evaluate(ctx), /config query boom/);
  // The streak query never ran.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("FROM workflow_runs r")), false);
  assert.equal(publishCalls.length, 0);
});

test("evaluate - a publishAlert rejection propagates out of the loop", async () => {
  reset();
  S.workflowRows = [
    wf({
      workflow_id: "wf-pub",
      workflow_name: "Pub",
      runs: [
        runRow({ id: "a", status: "failed" }),
        runRow({ id: "b", status: "failed" }),
        runRow({ id: "c", status: "failed" }),
      ],
    }),
  ];
  const mod = await load();
  const publishCalls: PublishInput[] = [];
  const ctx = {
    publishAlert: mock.fn(async (input: PublishInput): Promise<void> => {
      publishCalls.push(input);
      throw new Error("sink fan-out failed");
    }),
    resolveAlert: mock.fn(async (): Promise<number> => 0),
  };
  await assert.rejects(() => mod.detector.evaluate(ctx), /sink fan-out failed/);
  assert.equal(publishCalls.length, 1);
});

test("evaluate - a resolveAlert rejection propagates out of the recovery branch", async () => {
  reset();
  S.workflowRows = [
    wf({
      workflow_id: "wf-res",
      workflow_name: "Res",
      runs: [runRow({ id: "s0", status: "succeeded" })],
    }),
  ];
  const mod = await load();
  const ctx = {
    publishAlert: mock.fn(async (): Promise<void> => {}),
    resolveAlert: mock.fn(async (): Promise<number> => {
      throw new Error("resolve failed");
    }),
  };
  await assert.rejects(() => mod.detector.evaluate(ctx), /resolve failed/);
});
