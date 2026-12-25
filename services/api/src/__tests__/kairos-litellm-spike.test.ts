/**
 * Library tests for the KAIROS detector
 * services/api/src/lib/kairos/detectors/litellmErrorSpike.ts.
 *
 * NOT a route - the module exports a `detector` object whose `evaluate(ctx)`
 * method does the work, plus a `DEFAULT_CONFIG` constant. The harness mocks
 * the only I/O dependency (`../lib/db.js`, transitively used by both the
 * detector's spike query AND the REAL `loadDetectorConfig` it calls) BEFORE a
 * cache-busting dynamic import (the `?t=` technique from
 * wallets-routes.test.ts / skills-lib.test.ts), then drives `evaluate` with a
 * synthetic DetectorContext whose `publishAlert` / `resolveAlert` are mock.fn
 * sinks we assert against.
 *
 * REAL (kept for free coverage): the pure severity / sample-block / body
 * formatting inside evaluate(), and `loadDetectorConfig` from config.js (a
 * pure transform over the mocked query result). MOCKED: ../lib/db.js (a
 * SQL-matching in-memory fake that serves the config-load SELECT and the
 * spike-aggregation SELECT, and can be made to throw to exercise the
 * re-throw-on-query-failure path).
 *
 * Determinism: evaluate() awaits every publishAlert (sequential for-loop), so
 * by the time `await detector.evaluate(ctx)` resolves all sinks have been
 * called. No timers, no fire-and-forget - assertions run after a fully
 * settled await. Confirmed stable across repeated runs.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Row shapes mirroring the detector's private SpikeRow + config rows ───────

interface SpikeRow {
  model_name: string;
  total_calls: number;
  error_count: number;
  error_rate_pct: string; // numeric → string in the pg driver
  sample_errors: string[] | null;
  first_error_at: string | null;
  last_error_at: string | null;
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
  // Rows returned by the spike-aggregation SELECT.
  spikeRows: SpikeRow[];
  // When true, the spike-aggregation SELECT throws (re-throw path).
  throwOnSpikeQuery: boolean;
  // When true, the config SELECT throws (surfaces before the spike query).
  throwOnConfigQuery: boolean;
}

const S: State = {
  sqlCalls: [],
  configRows: [],
  spikeRows: [],
  throwOnSpikeQuery: false,
  throwOnConfigQuery: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.configRows = [];
  S.spikeRows = [];
  S.throwOnSpikeQuery = false;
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
      // The detector's spike-aggregation SELECT (selects cl.model_name first).
      if (s.startsWith("SELECT cl.model_name") || s.includes("FROM cost_log cl")) {
        if (S.throwOnSpikeQuery) throw new Error("spike query boom");
        return { rows: S.spikeRows };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type DetectorModule = typeof import("../lib/kairos/detectors/litellmErrorSpike.js");
async function load(): Promise<DetectorModule> {
  return import(
    `../lib/kairos/detectors/litellmErrorSpike.js?t=${Date.now()}-${Math.random()}`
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

function spikeRow(over: Partial<SpikeRow> = {}): SpikeRow {
  return {
    model_name: "gpt-4o",
    total_calls: 10,
    error_count: 3,
    error_rate_pct: "30.00",
    sample_errors: ["boom one", "boom two"],
    first_error_at: "2026-05-28T00:00:00Z",
    last_error_at: "2026-05-28T00:05:00Z",
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// Exported constant + detector metadata
// ════════════════════════════════════════════════════════════════════════════

test("DEFAULT_CONFIG holds the documented spike defaults", async () => {
  reset();
  const mod = await load();
  assert.deepEqual(mod.DEFAULT_CONFIG, {
    window_minutes: 60,
    min_calls: 5,
    error_rate_threshold: 20,
  });
});

test("detector metadata: id, name, defaultSeverity, intervalSeconds", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.detector.id, "litellm-error-spike");
  assert.equal(mod.detector.name, "LiteLLM model error rate spiked");
  assert.equal(mod.detector.defaultSeverity, "warn");
  assert.equal(mod.detector.intervalSeconds, 60);
  assert.equal(typeof mod.detector.evaluate, "function");
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - no rows → no alerts (empty branch)
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - no spike rows publishes nothing", async () => {
  reset();
  S.spikeRows = [];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 0);
  assert.equal(ctx.publishAlert.mock.callCount(), 0);
  // resolveAlert is never used by this detector.
  assert.equal(ctx.resolveAlert.mock.callCount(), 0);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - happy path with DEFAULT_CONFIG (no config rows)
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - single warn-level spike publishes a fully-shaped alert (defaults)", async () => {
  reset();
  S.configRows = []; // → DEFAULT_CONFIG → window_minutes 60
  S.spikeRows = [
    spikeRow({
      model_name: "gpt-4o",
      total_calls: 20,
      error_count: 6,
      error_rate_pct: "30.00",
      sample_errors: ["timeout", "429 rate limit"],
      first_error_at: "2026-05-28T01:00:00Z",
      last_error_at: "2026-05-28T01:09:00Z",
    }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);

  assert.equal(publishCalls.length, 1);
  const a = publishCalls[0];
  assert.equal(a.detectorId, "litellm-error-spike");
  assert.equal(a.dedupeKey, "litellm-error-spike:gpt-4o");
  assert.equal(a.severity, "warn"); // 30 < 50
  assert.equal(a.title, "Model gpt-4o error rate 30% over last 60 min");
  assert.equal(
    a.body,
    "6 errors in 20 calls.\n\nSample errors:\n• timeout\n• 429 rate limit",
  );
  assert.equal(a.dedupeWindowSeconds, 3600);
  // context object faithfully reflects the row.
  assert.deepEqual(a.context, {
    model: "gpt-4o",
    errorRate: 30,
    totalCalls: 20,
    errorCount: 6,
    windowMinutes: 60,
    sampleErrors: ["timeout", "429 rate limit"],
    firstSeen: "2026-05-28T01:00:00Z",
    lastSeen: "2026-05-28T01:09:00Z",
  });

  // The spike query received the default config params: [window.toString(), min_calls, threshold].
  const spikeCall = S.sqlCalls.find((c) => norm(c.sql).includes("FROM cost_log cl"));
  assert.ok(spikeCall);
  assert.deepEqual(spikeCall!.params, ["60", 5, 20]);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - severity escalation at exactly 50% and above (critical)
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - rate exactly 50% escalates to critical", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "claude-x", error_rate_pct: "50.00", error_count: 5, total_calls: 10 })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].severity, "critical");
  assert.equal(publishCalls[0].title, "Model claude-x error rate 50% over last 60 min");
});

test("evaluate - rate above 50% is critical", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "m", error_rate_pct: "87.50", error_count: 7, total_calls: 8 })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].severity, "critical");
  // Number("87.50") → 87.5 flows verbatim into the title + context.
  assert.equal(publishCalls[0].title, "Model m error rate 87.5% over last 60 min");
  assert.equal((publishCalls[0].context as { errorRate: number }).errorRate, 87.5);
});

test("evaluate - rate just below 50% stays warn", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "edge", error_rate_pct: "49.99" })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].severity, "warn");
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - sample-block branches: empty array AND null sample_errors
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - empty sample_errors array → body has no Sample block", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "nosamp", error_count: 2, total_calls: 9, sample_errors: [] })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].body, "2 errors in 9 calls.");
  assert.deepEqual((publishCalls[0].context as { sampleErrors: string[] }).sampleErrors, []);
});

test("evaluate - null sample_errors coalesces to [] (no Sample block)", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "nullsamp", error_count: 1, total_calls: 6, sample_errors: null })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].body, "1 errors in 6 calls.");
  assert.deepEqual((publishCalls[0].context as { sampleErrors: string[] }).sampleErrors, []);
});

test("evaluate - single sample error renders one bullet", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "one", error_count: 4, total_calls: 12, sample_errors: ["only error"] })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls[0].body, "4 errors in 12 calls.\n\nSample errors:\n• only error");
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - multiple rows → one alert each, per-model dedupe keys
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - multiple model rows each publish their own alert", async () => {
  reset();
  S.spikeRows = [
    spikeRow({ model_name: "a", error_rate_pct: "25.00", error_count: 5, total_calls: 20, sample_errors: ["a-err"] }),
    spikeRow({ model_name: "b", error_rate_pct: "60.00", error_count: 6, total_calls: 10, sample_errors: null }),
  ];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);
  assert.equal(publishCalls.length, 2);
  assert.deepEqual(publishCalls.map((c) => c.dedupeKey), [
    "litellm-error-spike:a",
    "litellm-error-spike:b",
  ]);
  assert.deepEqual(publishCalls.map((c) => c.severity), ["warn", "critical"]);
  assert.equal(ctx.publishAlert.mock.callCount(), 2);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - config-row override (loadDetectorConfig REAL path) changes params
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - config rows override defaults and flow into query params + title", async () => {
  reset();
  S.configRows = [
    { key: "window_minutes", value: 30, data_type: "integer" },
    { key: "min_calls", value: 2, data_type: "integer" },
    { key: "error_rate_threshold", value: 10, data_type: "integer" },
    // Unknown key is ignored by loadDetectorConfig.
    { key: "bogus", value: 99, data_type: "integer" },
  ];
  S.spikeRows = [spikeRow({ model_name: "ov", error_rate_pct: "15.00", error_count: 3, total_calls: 20 })];
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await mod.detector.evaluate(ctx);

  // The config SELECT was issued with the detector id.
  const cfgCall = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT key, value, data_type"));
  assert.ok(cfgCall);
  assert.deepEqual(cfgCall!.params, ["litellm-error-spike"]);

  // The spike query carried the OVERRIDDEN config values.
  const spikeCall = S.sqlCalls.find((c) => norm(c.sql).includes("FROM cost_log cl"));
  assert.deepEqual(spikeCall!.params, ["30", 2, 10]);

  // Title + context reflect the overridden window (30, not the default 60).
  assert.equal(publishCalls[0].title, "Model ov error rate 15% over last 30 min");
  assert.equal((publishCalls[0].context as { windowMinutes: number }).windowMinutes, 30);
});

// ════════════════════════════════════════════════════════════════════════════
// evaluate - error/throw paths: re-throw on query failure (NOT swallowed)
// ════════════════════════════════════════════════════════════════════════════

test("evaluate - spike query failure re-throws (system-health signal, not swallowed)", async () => {
  reset();
  S.throwOnSpikeQuery = true;
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await assert.rejects(() => mod.detector.evaluate(ctx), /spike query boom/);
  // No alert was published before the throw.
  assert.equal(publishCalls.length, 0);
});

test("evaluate - config query failure propagates (before the spike query runs)", async () => {
  reset();
  S.throwOnConfigQuery = true;
  const mod = await load();
  const { ctx, publishCalls } = makeCtx();
  await assert.rejects(() => mod.detector.evaluate(ctx), /config query boom/);
  // The spike query never ran.
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("FROM cost_log cl")), false);
  assert.equal(publishCalls.length, 0);
});

test("evaluate - a publishAlert rejection propagates out of the loop", async () => {
  reset();
  S.spikeRows = [spikeRow({ model_name: "x" })];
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
