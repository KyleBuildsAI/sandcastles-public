/**
 * Library tests for services/api/src/lib/kairos/scheduler.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts and skills-lib.test.ts), then calls
 * each exported function directly and asserts return shapes + mocked
 * side-effects + captured processor invocation.
 *
 * MOCKED (all of scheduler.ts's I/O deps):
 *   ../queue.js               → kairosQueue (Queue surface) + createKairosWorker
 *                               (CAPTURES the BullMQ processor at registration
 *                               so the test can invoke it directly with
 *                               synthetic job objects).
 *   ../db.js                  → query (SQL-matching fake).
 *   ./publish.js              → publishAlert / resolveAlert (captured).
 *   ./detectors/index.js      → DETECTORS (swappable synthetic registry).
 *   ../workflows/executor.js  → resumeWorkflow + REAL-shaped ResumeError class
 *                               (we re-declare a compatible class - the source
 *                               does `err instanceof ResumeError`, so the mock
 *                               must export the SAME class object the module
 *                               imports; we therefore export one local class
 *                               and throw instances of it from the mock).
 *   ../workflows/sandbox-sweep.js → sweepOrphanedSandboxes (captured) +
 *                                   WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME const.
 *   ../observability/logger.js → logEvent (captured).
 *
 * Module-load-time side effects: queue.js normally does `new Queue(...)` at
 * import; mocking ../queue.js entirely removes that, so no Redis is touched.
 */
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

// ─── Synthetic detector + job shapes ──────────────────────────────────────────

interface DetectorContextLike {
  publishAlert: (input: unknown) => Promise<void>;
  resolveAlert: (dedupeKey: string) => Promise<number>;
}

interface DetectorLike {
  id: string;
  name: string;
  defaultSeverity: "info" | "warn" | "critical";
  intervalSeconds: number;
  evaluate: (ctx: DetectorContextLike) => Promise<void>;
}

interface JobLike {
  name: string;
}

interface RepeatableJob {
  name: string;
  key: string;
}

interface AddCall {
  name: string;
  data: unknown;
  opts: { repeat?: { every?: number }; removeOnComplete?: boolean; removeOnFail?: boolean };
}

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface State {
  // db.js
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // SELECT last_evaluated_at result keyed by detector_id. undefined → no row;
  // { last_evaluated_at } → present (value may be null or an ISO string).
  stateRowByDetector: Record<string, { last_evaluated_at: string | null } | undefined>;
  // workflow_run_checkpoints rows returned by the timeout-sweep SELECT.
  checkpointRows: Array<{ id: string; run_id: string; checkpoint_node_id: string }>;

  // detectors registry
  detectors: DetectorLike[];

  // publish.js
  publishAlertCalls: unknown[];
  resolveAlertCalls: Array<{ detectorId: string; dedupeKey: string }>;
  // captured ctx objects handed to each detector.evaluate
  capturedCtxs: DetectorContextLike[];

  // executor.js - resumeWorkflow
  resumeCalls: Array<{ runId: string; nodeId: string; resumedBy: string }>;
  // controls what resumeWorkflow does per call (FIFO). undefined → resolve ok.
  resumeBehaviors: Array<"ok" | "resume-not-found" | "resume-conflict" | "other-error" | "non-error-throw">;

  // sandbox-sweep.js
  sweepOrphanedCalls: number;
  sweepOrphanedThrows: boolean;

  // logger.js
  logEvents: Array<{ level: string; component: string; message: string; metadata?: Record<string, unknown> }>;

  // queue.js
  addCalls: AddCall[];
  repeatables: RepeatableJob[];
  removedKeys: string[];
  getRepeatablesThrows: boolean;
  // when true, getRepeatableJobs throws a NON-Error so startKairos's boot-catch
  // `err instanceof Error ? err.message : err` false-branch is exercised.
  getRepeatablesThrowsNonError: boolean;
  // captured worker processor (set when createKairosWorker is called)
  workerProcessor: ((job: JobLike) => Promise<void>) | null;
  createWorkerCalls: number;
}

const S: State = {
  sqlCalls: [],
  stateRowByDetector: {},
  checkpointRows: [],
  detectors: [],
  publishAlertCalls: [],
  resolveAlertCalls: [],
  capturedCtxs: [],
  resumeCalls: [],
  resumeBehaviors: [],
  sweepOrphanedCalls: 0,
  sweepOrphanedThrows: false,
  logEvents: [],
  addCalls: [],
  repeatables: [],
  removedKeys: [],
  getRepeatablesThrows: false,
  getRepeatablesThrowsNonError: false,
  workerProcessor: null,
  createWorkerCalls: 0,
};

function reset(): void {
  S.sqlCalls = [];
  S.stateRowByDetector = {};
  S.checkpointRows = [];
  S.detectors = [];
  S.publishAlertCalls = [];
  S.resolveAlertCalls = [];
  S.capturedCtxs = [];
  S.resumeCalls = [];
  S.resumeBehaviors = [];
  S.sweepOrphanedCalls = 0;
  S.sweepOrphanedThrows = false;
  S.logEvents = [];
  S.addCalls = [];
  S.repeatables = [];
  S.removedKeys = [];
  S.getRepeatablesThrows = false;
  S.getRepeatablesThrowsNonError = false;
  S.workerProcessor = null;
  S.createWorkerCalls = 0;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// When set, the db mock throws on the state-row SELECT for this detector id so
// the scheduler's outer-loop catch (a broken state-row read must not break the
// whole tick) can be exercised. Reset to null after each such test.
let selectThrowDetector: string | null = null;
// When true, that SELECT throws a NON-Error value so the outer-loop catch's
// `err instanceof Error ? err.message : err` false-branch is exercised.
let selectThrowNonError = false;

// ─── ResumeError - local class, exported from the executor mock ───────────────
// The source does `err instanceof ResumeError`. The mock's resumeWorkflow throws
// instances of THIS class, and the mock's namedExports.ResumeError IS this class,
// so the source imports the exact constructor it later tests against. Identity holds.

class ResumeError extends Error {
  code: "not_found" | "conflict";
  constructor(code: "not_found" | "conflict", message: string) {
    super(message);
    this.code = code;
    this.name = "ResumeError";
  }
}

// ─── ../queue.js ──────────────────────────────────────────────────────────────
// Replace the whole module so the module-load `new Queue("sandcastles-kairos")`
// never runs. kairosQueue exposes only the methods scheduler.ts calls.

mock.module("../lib/queue.js", {
  namedExports: {
    kairosQueue: {
      getRepeatableJobs: async (): Promise<RepeatableJob[]> => {
        if (S.getRepeatablesThrowsNonError) throw "redis down (string)";
        if (S.getRepeatablesThrows) throw new Error("redis down");
        return S.repeatables;
      },
      removeRepeatableByKey: async (key: string): Promise<void> => {
        S.removedKeys.push(key);
      },
      add: async (name: string, data: unknown, opts: AddCall["opts"]): Promise<{ id: string }> => {
        S.addCalls.push({ name, data, opts });
        return { id: `job-${S.addCalls.length}` };
      },
    },
    createKairosWorker: (processor: (job: JobLike) => Promise<void>): { close: () => Promise<void> } => {
      S.createWorkerCalls += 1;
      S.workerProcessor = processor;
      return { close: async () => {} };
    },
  },
});

// ─── ../db.js - SQL-matching fake ─────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // evaluateAllDetectors - read state row
      if (s.startsWith("SELECT last_evaluated_at FROM kairos_detector_state")) {
        const detId = params[0] as string;
        if (selectThrowDetector !== null && detId === selectThrowDetector) {
          if (selectThrowNonError) throw "state-row read string blowup";
          throw new Error("state-row read exploded");
        }
        const row = S.stateRowByDetector[detId];
        return { rows: row === undefined ? [] : [row] };
      }
      // evaluateAllDetectors - cold-start INSERT ... ON CONFLICT
      if (s.startsWith("INSERT INTO kairos_detector_state")) {
        return { rows: [] };
      }
      // evaluateAllDetectors - UPDATE ok / error
      if (s.startsWith("UPDATE kairos_detector_state")) {
        return { rows: [] };
      }
      // sweepCheckpointTimeouts - SELECT awaiting rows
      if (s.startsWith("SELECT id, run_id, checkpoint_node_id FROM workflow_run_checkpoints")) {
        return { rows: S.checkpointRows };
      }
      return { rows: [] };
    },
  },
});

// ─── ./publish.js ─────────────────────────────────────────────────────────────

mock.module("../lib/kairos/publish.js", {
  namedExports: {
    publishAlert: async (input: unknown): Promise<void> => {
      S.publishAlertCalls.push(input);
    },
    resolveAlert: async (detectorId: string, dedupeKey: string): Promise<number> => {
      S.resolveAlertCalls.push({ detectorId, dedupeKey });
      return 0;
    },
  },
});

// ─── ./detectors/index.js ─────────────────────────────────────────────────────
// DETECTORS is a const array the scheduler iterates with `for (const det of
// DETECTORS)`. We export a getter-backed array proxy so each test's
// S.detectors is read at iteration time (the scheduler captures the binding
// at import; a fresh cache-busted import re-reads the mock's export object).

mock.module("../lib/kairos/detectors/index.js", {
  namedExports: {
    get DETECTORS(): DetectorLike[] {
      return S.detectors;
    },
  },
});

// ─── ../workflows/executor.js ─────────────────────────────────────────────────

mock.module("../lib/workflows/executor.js", {
  namedExports: {
    ResumeError,
    resumeWorkflow: async (runId: string, nodeId: string, resumedBy: string): Promise<unknown> => {
      S.resumeCalls.push({ runId, nodeId, resumedBy });
      const behavior = S.resumeBehaviors.shift() ?? "ok";
      if (behavior === "resume-not-found") throw new ResumeError("not_found", "Run not found");
      if (behavior === "resume-conflict") throw new ResumeError("conflict", "already resumed");
      if (behavior === "other-error") throw new Error("unexpected resume failure");
      if (behavior === "non-error-throw") throw "string blowup";
      return { ok: true };
    },
  },
});

// ─── ../workflows/sandbox-sweep.js ────────────────────────────────────────────

mock.module("../lib/workflows/sandbox-sweep.js", {
  namedExports: {
    WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME: "workflow-orphaned-sandbox-sweep",
    sweepOrphanedSandboxes: async (): Promise<unknown> => {
      S.sweepOrphanedCalls += 1;
      if (S.sweepOrphanedThrows) throw new Error("sweep boom");
      return { scanned: 0, removed: 0 };
    },
  },
});

// ─── ../observability/logger.js ───────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ): Promise<void> => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SchedulerModule = typeof import("../lib/kairos/scheduler.js");
async function load(): Promise<SchedulerModule> {
  return import(`../lib/kairos/scheduler.js?t=${Date.now()}-${Math.random()}`) as Promise<SchedulerModule>;
}

// ─── Detector factory ─────────────────────────────────────────────────────────

function makeDetector(over: Partial<DetectorLike> = {}): DetectorLike {
  return {
    id: "det-1",
    name: "Detector One",
    defaultSeverity: "warn",
    intervalSeconds: 60,
    evaluate: async () => {},
    ...over,
  };
}

const REPEATABLE_NAME = "kairos-evaluator";
const TIMEOUT_SWEEP_NAME = "workflow-checkpoint-timeout-sweep";
const SANDBOX_SWEEP_NAME = "workflow-orphaned-sandbox-sweep";

beforeEach(() => {
  reset();
});

// ════════════════════════════════════════════════════════════════════════════
// evaluateOnceForTest → evaluateAllDetectors - cold-start grace
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - missing state row → cold-start INSERT, detector NOT evaluated", async () => {
  let evaluated = false;
  S.detectors = [makeDetector({ id: "cold", evaluate: async () => { evaluated = true; } })];
  S.stateRowByDetector = {}; // no row → cold start
  const mod = await load();
  await mod.evaluateOnceForTest();

  assert.equal(evaluated, false, "detector body must not fire on cold start");
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO kairos_detector_state"));
  assert.ok(ins, "cold-start INSERT issued");
  assert.deepEqual(ins!.params, ["cold"]);
  // No UPDATE (neither ok nor error) was issued.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE kairos_detector_state")), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Cadence gate - interval not elapsed → skip
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - interval not yet elapsed → detector skipped (no evaluate, no UPDATE)", async () => {
  let evaluated = false;
  S.detectors = [makeDetector({ id: "fast", intervalSeconds: 3600, evaluate: async () => { evaluated = true; } })];
  // last_evaluated_at = 10s ago, interval = 3600s → skip.
  S.stateRowByDetector = { fast: { last_evaluated_at: new Date(Date.now() - 10_000).toISOString() } };
  const mod = await load();
  await mod.evaluateOnceForTest();

  assert.equal(evaluated, false);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE kairos_detector_state")), false);
  // The SELECT was issued though.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT last_evaluated_at")));
});

// ════════════════════════════════════════════════════════════════════════════
// Happy path - interval elapsed → evaluate runs, UPDATE ok
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - interval elapsed → evaluate runs, UPDATE last_outcome='ok'", async () => {
  let evaluated = false;
  S.detectors = [makeDetector({
    id: "due",
    intervalSeconds: 60,
    evaluate: async () => { evaluated = true; },
  })];
  // last_evaluated_at = 5 min ago → elapsed > interval → run.
  S.stateRowByDetector = { due: { last_evaluated_at: new Date(Date.now() - 300_000).toISOString() } };
  const mod = await load();
  await mod.evaluateOnceForTest();

  assert.equal(evaluated, true);
  const okUpd = S.sqlCalls.find(
    (c) => norm(c.sql).startsWith("UPDATE kairos_detector_state") && norm(c.sql).includes("last_outcome = 'ok'"),
  );
  assert.ok(okUpd, "ok UPDATE issued");
  assert.deepEqual(okUpd!.params, ["due"]);
});

test("evaluateOnceForTest - null last_evaluated_at skips the cadence gate and runs", async () => {
  let evaluated = false;
  S.detectors = [makeDetector({ id: "nullts", evaluate: async () => { evaluated = true; } })];
  // Row present but last_evaluated_at is null → the cadence-gate `if` is false,
  // so the detector evaluates.
  S.stateRowByDetector = { nullts: { last_evaluated_at: null } };
  const mod = await load();
  await mod.evaluateOnceForTest();

  assert.equal(evaluated, true);
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).includes("last_outcome = 'ok'")));
});

// ════════════════════════════════════════════════════════════════════════════
// ctx wiring - publishAlert passthrough + resolveAlert bound to detector id
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - ctx.publishAlert + ctx.resolveAlert(closure) wired to detector id", async () => {
  S.detectors = [makeDetector({
    id: "ctxdet",
    intervalSeconds: 1,
    evaluate: async (ctx) => {
      S.capturedCtxs.push(ctx);
      await ctx.publishAlert({ detectorId: "ctxdet", dedupeKey: "k1", severity: "warn", title: "T" });
      const n = await ctx.resolveAlert("dedupe-xyz");
      assert.equal(n, 0);
    },
  })];
  S.stateRowByDetector = { ctxdet: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() } };
  const mod = await load();
  await mod.evaluateOnceForTest();

  // publishAlert forwarded verbatim.
  assert.equal(S.publishAlertCalls.length, 1);
  assert.deepEqual(S.publishAlertCalls[0], { detectorId: "ctxdet", dedupeKey: "k1", severity: "warn", title: "T" });
  // resolveAlert closure injected the detector id; the dedupe key passed through.
  assert.equal(S.resolveAlertCalls.length, 1);
  assert.deepEqual(S.resolveAlertCalls[0], { detectorId: "ctxdet", dedupeKey: "dedupe-xyz" });
  // ctx exposes exactly the two members.
  assert.equal(typeof S.capturedCtxs[0].publishAlert, "function");
  assert.equal(typeof S.capturedCtxs[0].resolveAlert, "function");
});

// ════════════════════════════════════════════════════════════════════════════
// Detector throws → inner catch → UPDATE error + warn; siblings still run
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - detector throws Error → UPDATE last_outcome='error' with message, siblings continue", async () => {
  let secondRan = false;
  S.detectors = [
    makeDetector({
      id: "boomdet",
      intervalSeconds: 1,
      evaluate: async () => { throw new Error("kapow"); },
    }),
    makeDetector({
      id: "okdet",
      intervalSeconds: 1,
      evaluate: async () => { secondRan = true; },
    }),
  ];
  S.stateRowByDetector = {
    boomdet: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() },
    okdet: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() },
  };
  const mod = await load();
  await mod.evaluateOnceForTest();

  // error UPDATE for the throwing detector carried the message as $2.
  const errUpd = S.sqlCalls.find(
    (c) => norm(c.sql).startsWith("UPDATE kairos_detector_state") && norm(c.sql).includes("last_outcome = 'error'"),
  );
  assert.ok(errUpd, "error UPDATE issued");
  assert.deepEqual(errUpd!.params, ["boomdet", "kapow"]);
  // The second detector still ran (one throwing detector must not stop the rest).
  assert.equal(secondRan, true);
  const okUpd = S.sqlCalls.find(
    (c) =>
      norm(c.sql).startsWith("UPDATE kairos_detector_state") &&
      norm(c.sql).includes("last_outcome = 'ok'") &&
      c.params[0] === "okdet",
  );
  assert.ok(okUpd, "sibling ok UPDATE issued");
});

test("evaluateOnceForTest - detector throws a non-Error value → String(err) recorded", async () => {
  S.detectors = [makeDetector({
    id: "strthrow",
    intervalSeconds: 1,
    evaluate: async () => { throw "raw string failure"; },
  })];
  S.stateRowByDetector = { strthrow: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() } };
  const mod = await load();
  await mod.evaluateOnceForTest();

  const errUpd = S.sqlCalls.find(
    (c) => norm(c.sql).startsWith("UPDATE kairos_detector_state") && norm(c.sql).includes("last_outcome = 'error'"),
  );
  assert.ok(errUpd);
  assert.deepEqual(errUpd!.params, ["strthrow", "raw string failure"]);
});

// ════════════════════════════════════════════════════════════════════════════
// Outer catch - a broken state-row read can't break the whole tick
// ════════════════════════════════════════════════════════════════════════════

test("evaluateOnceForTest - SELECT throws → outer catch swallows, next detector still evaluated", async () => {
  let secondRan = false;
  // First detector's SELECT will throw (we special-case its id in the db mock
  // via a thrown error from a detector-scoped flag baked into the SELECT params).
  // Simpler: make the db query throw on the SELECT for a specific detector by
  // pre-seeding a sentinel that the fake recognizes. We do it through a custom
  // detector id and a one-shot throw flag.
  S.detectors = [
    makeDetector({ id: "throwselect", intervalSeconds: 1, evaluate: async () => {} }),
    makeDetector({ id: "survivor", intervalSeconds: 1, evaluate: async () => { secondRan = true; } }),
  ];
  // survivor has an elapsed row so it evaluates; throwselect triggers the throw.
  S.stateRowByDetector = {
    survivor: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() },
  };
  // Patch: override query for this test to throw on the throwselect SELECT.
  // We accomplish this by monkeypatching through the shared mock: the mock reads
  // S.selectThrowDetector if set.
  selectThrowDetector = "throwselect";
  try {
    const mod = await load();
    await mod.evaluateOnceForTest();
  } finally {
    selectThrowDetector = null;
  }

  // survivor still evaluated despite throwselect's SELECT blowing up.
  assert.equal(secondRan, true);
});

test("evaluateOnceForTest - SELECT throws a non-Error → outer catch still swallows (String(err) path)", async () => {
  let secondRan = false;
  S.detectors = [
    makeDetector({ id: "throwselect2", intervalSeconds: 1, evaluate: async () => {} }),
    makeDetector({ id: "survivor2", intervalSeconds: 1, evaluate: async () => { secondRan = true; } }),
  ];
  S.stateRowByDetector = {
    survivor2: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() },
  };
  selectThrowDetector = "throwselect2";
  selectThrowNonError = true; // exercise the `: err` (non-Error) side of the warn ternary
  try {
    const mod = await load();
    await mod.evaluateOnceForTest();
  } finally {
    selectThrowDetector = null;
    selectThrowNonError = false;
  }
  assert.equal(secondRan, true);
});

// ════════════════════════════════════════════════════════════════════════════
// sweepCheckpointTimeoutsOnceForTest → sweepCheckpointTimeouts
// ════════════════════════════════════════════════════════════════════════════

test("sweepCheckpointTimeoutsOnceForTest - empty result set → no resume calls", async () => {
  S.checkpointRows = [];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  assert.equal(S.resumeCalls.length, 0);
  // The SELECT used the TIMEOUT_SWEEP_LIMIT param (100).
  const sel = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id, run_id, checkpoint_node_id"));
  assert.ok(sel);
  assert.deepEqual(sel!.params, [100]);
});

test("sweepCheckpointTimeoutsOnceForTest - resumes each row with resumed_by='timeout'", async () => {
  S.checkpointRows = [
    { id: "cp1", run_id: "run-a", checkpoint_node_id: "node-a" },
    { id: "cp2", run_id: "run-b", checkpoint_node_id: "node-b" },
  ];
  S.resumeBehaviors = ["ok", "ok"];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  assert.equal(S.resumeCalls.length, 2);
  assert.deepEqual(S.resumeCalls[0], { runId: "run-a", nodeId: "node-a", resumedBy: "timeout" });
  assert.deepEqual(S.resumeCalls[1], { runId: "run-b", nodeId: "node-b", resumedBy: "timeout" });
});

test("sweepCheckpointTimeoutsOnceForTest - ResumeError(not_found) is swallowed, batch continues", async () => {
  S.checkpointRows = [
    { id: "cp1", run_id: "r1", checkpoint_node_id: "n1" },
    { id: "cp2", run_id: "r2", checkpoint_node_id: "n2" },
  ];
  S.resumeBehaviors = ["resume-not-found", "ok"];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  // Both rows attempted; the not_found race was swallowed (no logEvent).
  assert.equal(S.resumeCalls.length, 2);
  assert.equal(S.logEvents.length, 0);
});

test("sweepCheckpointTimeoutsOnceForTest - ResumeError(conflict) is swallowed", async () => {
  S.checkpointRows = [{ id: "cp1", run_id: "r1", checkpoint_node_id: "n1" }];
  S.resumeBehaviors = ["resume-conflict"];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  assert.equal(S.resumeCalls.length, 1);
  assert.equal(S.logEvents.length, 0);
});

test("sweepCheckpointTimeoutsOnceForTest - unexpected Error → warn-logged via logEvent, batch continues", async () => {
  S.checkpointRows = [
    { id: "cp1", run_id: "r1", checkpoint_node_id: "n1" },
    { id: "cp2", run_id: "r2", checkpoint_node_id: "n2" },
  ];
  S.resumeBehaviors = ["other-error", "ok"];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  assert.equal(S.resumeCalls.length, 2);
  const warn = S.logEvents.find((e) => e.level === "warn" && e.component === "gates");
  assert.ok(warn, "warn logEvent issued for unexpected error");
  assert.equal(warn!.message, "timeout-resume failed");
  assert.deepEqual(warn!.metadata, { runId: "r1", checkpointNodeId: "n1", error: "unexpected resume failure" });
});

test("sweepCheckpointTimeoutsOnceForTest - unexpected non-Error throw → String(err) in metadata", async () => {
  S.checkpointRows = [{ id: "cp1", run_id: "r1", checkpoint_node_id: "n1" }];
  S.resumeBehaviors = ["non-error-throw"];
  const mod = await load();
  await mod.sweepCheckpointTimeoutsOnceForTest();
  const warn = S.logEvents.find((e) => e.level === "warn" && e.component === "gates");
  assert.ok(warn);
  assert.equal((warn!.metadata as Record<string, unknown>).error, "string blowup");
});

// ════════════════════════════════════════════════════════════════════════════
// startKairos - registration + idempotence + worker dispatch
// ════════════════════════════════════════════════════════════════════════════

test("startKairos - registers all three repeatables with correct names + intervals, starts one worker", async () => {
  S.repeatables = []; // nothing pre-existing
  const mod = await load();
  await mod.startKairos();

  // Three add() calls, one per job name.
  assert.equal(S.addCalls.length, 3);
  const names = S.addCalls.map((c) => c.name);
  assert.deepEqual(names, [REPEATABLE_NAME, TIMEOUT_SWEEP_NAME, SANDBOX_SWEEP_NAME]);

  // Evaluator + timeout sweep run on the 60s cadence.
  const evalAdd = S.addCalls.find((c) => c.name === REPEATABLE_NAME)!;
  assert.equal(evalAdd.opts.repeat?.every, 60_000);
  assert.equal(evalAdd.opts.removeOnComplete, true);
  assert.equal(evalAdd.opts.removeOnFail, false);
  const sweepAdd = S.addCalls.find((c) => c.name === TIMEOUT_SWEEP_NAME)!;
  assert.equal(sweepAdd.opts.repeat?.every, 60_000);

  // Sandbox sweep defaults to 168h (env unset) → 168*3600*1000 ms.
  const sandboxAdd = S.addCalls.find((c) => c.name === SANDBOX_SWEEP_NAME)!;
  assert.equal(sandboxAdd.opts.repeat?.every, 168 * 60 * 60 * 1000);

  // Exactly one worker registered, and a processor was captured.
  assert.equal(S.createWorkerCalls, 1);
  assert.equal(typeof S.workerProcessor, "function");
  // No stale repeatables to remove (registry was empty).
  assert.deepEqual(S.removedKeys, []);
});

test("startKairos - idempotent in-process: second call is a no-op (workerStarted guard)", async () => {
  const mod = await load();
  await mod.startKairos();
  const addsAfterFirst = S.addCalls.length;
  const workersAfterFirst = S.createWorkerCalls;
  await mod.startKairos(); // guarded by module-level workerStarted
  assert.equal(S.addCalls.length, addsAfterFirst);
  assert.equal(S.createWorkerCalls, workersAfterFirst);
});

test("startKairos - removes prior repeatables matching the three known names, leaves others", async () => {
  S.repeatables = [
    { name: REPEATABLE_NAME, key: "key-eval" },
    { name: TIMEOUT_SWEEP_NAME, key: "key-timeout" },
    { name: SANDBOX_SWEEP_NAME, key: "key-sandbox" },
    { name: "some-other-repeatable", key: "key-other" },
  ];
  const mod = await load();
  await mod.startKairos();
  // The three known repeatables removed; the unrelated one left alone.
  assert.deepEqual(S.removedKeys.sort(), ["key-eval", "key-sandbox", "key-timeout"]);
  assert.equal(S.removedKeys.includes("key-other"), false);
});

test("startKairos - getRepeatableJobs throwing is swallowed; registration still proceeds", async () => {
  S.getRepeatablesThrows = true;
  const mod = await load();
  await mod.startKairos(); // must not throw
  // Registration of all three still happened despite the listing failure.
  assert.equal(S.addCalls.length, 3);
  assert.equal(S.createWorkerCalls, 1);
  // Nothing was removed (listing failed before the loop).
  assert.deepEqual(S.removedKeys, []);
});

test("startKairos - getRepeatableJobs throwing a non-Error is also swallowed (String(err) path)", async () => {
  S.getRepeatablesThrowsNonError = true; // exercise the `: err` (non-Error) side of the boot-catch ternary
  const mod = await load();
  await mod.startKairos(); // must not throw
  assert.equal(S.addCalls.length, 3);
  assert.equal(S.createWorkerCalls, 1);
  assert.deepEqual(S.removedKeys, []);
});

// ════════════════════════════════════════════════════════════════════════════
// Worker processor dispatch - invoke the CAPTURED handler with synthetic jobs
// ════════════════════════════════════════════════════════════════════════════

test("worker processor - evaluator job name → runs evaluateAllDetectors", async () => {
  // One due detector so we can observe the evaluator path firing.
  let evaluated = false;
  S.detectors = [makeDetector({
    id: "wdet",
    intervalSeconds: 1,
    evaluate: async () => { evaluated = true; },
  })];
  S.stateRowByDetector = { wdet: { last_evaluated_at: new Date(Date.now() - 100_000).toISOString() } };
  const mod = await load();
  await mod.startKairos();
  assert.ok(S.workerProcessor);

  await S.workerProcessor!({ name: REPEATABLE_NAME });
  assert.equal(evaluated, true);
});

test("worker processor - timeout-sweep job name → runs sweepCheckpointTimeouts", async () => {
  S.checkpointRows = [{ id: "cp1", run_id: "r1", checkpoint_node_id: "n1" }];
  S.resumeBehaviors = ["ok"];
  const mod = await load();
  await mod.startKairos();
  await S.workerProcessor!({ name: TIMEOUT_SWEEP_NAME });
  assert.equal(S.resumeCalls.length, 1);
  assert.deepEqual(S.resumeCalls[0], { runId: "r1", nodeId: "n1", resumedBy: "timeout" });
});

test("worker processor - sandbox-sweep job name → runs sweepOrphanedSandboxes", async () => {
  const mod = await load();
  await mod.startKairos();
  await S.workerProcessor!({ name: SANDBOX_SWEEP_NAME });
  assert.equal(S.sweepOrphanedCalls, 1);
});

test("worker processor - unknown job name → warns and does nothing else", async () => {
  const mod = await load();
  await mod.startKairos();
  // No detectors/checkpoints configured; an unknown name must hit the final
  // console.warn branch without invoking any sweep.
  await S.workerProcessor!({ name: "totally-unknown-job" });
  assert.equal(S.sweepOrphanedCalls, 0);
  assert.equal(S.resumeCalls.length, 0);
});
