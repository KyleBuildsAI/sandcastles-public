/**
 * Context tools tests (services/api/src/lib/tools/context.ts).
 *
 * executeContextTool is a pure dispatcher whose only I/O dependency is
 * `query` from lib/db.js. We mock db.js with a closure-driven fake so
 * each test can choose what `user_location` rows come back (or make the
 * query throw), then dynamically import the module with a cache-busting
 * query suffix - copied from wallets-routes.test.ts's startApp - so each
 * import gets a fresh module instance.
 *
 * Coverage targets every branch:
 *   get_current_datetime - explicit valid tz (skips db), stored tz from
 *     db, invalid explicit → env TZ, db throws → env/fallback, default.
 *   get_user_location    - configured row, partial fields, no-row hint,
 *     row-without-city/country hint, db throws (outer catch).
 *   unknown tool name → success:false.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface LocationRow {
  label: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  latitude: string | null;
  longitude: string | null;
  timezone: string;
  updated_at: Date;
}

interface QueryCall {
  sql: string;
  params: unknown[];
}

// Mutable, closure-shared db state - mock.module is single-use per path.
const dbState: {
  calls: QueryCall[];
  // rows returned for the full-column user_location SELECT
  locationRows: LocationRow[];
  // rows returned for the timezone-only user_location SELECT (resolveTimezone)
  timezoneRows: Array<{ timezone: string }>;
  // when true, every query() throws
  throwAll: boolean;
} = {
  calls: [],
  locationRows: [],
  timezoneRows: [],
  throwAll: false,
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      dbState.calls.push({ sql, params });
      if (dbState.throwAll) throw new Error("boom db");
      const normalized = sql.replace(/\s+/g, " ").trim();
      // resolveTimezone: SELECT timezone FROM user_location WHERE id = 1
      if (
        normalized ===
        "SELECT timezone FROM user_location WHERE id = 1"
      ) {
        return { rows: [...dbState.timezoneRows] };
      }
      // get_user_location: full column SELECT
      if (normalized.includes("FROM user_location WHERE id = 1")) {
        return { rows: [...dbState.locationRows] };
      }
      return { rows: [] };
    },
  },
});

type ContextModule = typeof import("../lib/tools/context.js");

async function loadModule(): Promise<ContextModule> {
  return (await import(
    `../lib/tools/context.js?t=${Date.now()}-${Math.random()}`
  )) as ContextModule;
}

function reset(): void {
  dbState.calls = [];
  dbState.locationRows = [];
  dbState.timezoneRows = [];
  dbState.throwAll = false;
  delete process.env.TZ;
}

function makeLocationRow(over: Partial<LocationRow> = {}): LocationRow {
  return {
    label: "Home",
    city: "San Francisco",
    region: "CA",
    country: "USA",
    latitude: "37.77",
    longitude: "-122.42",
    timezone: "America/Los_Angeles",
    updated_at: new Date("2026-05-01T12:00:00.000Z"),
    ...over,
  };
}

// ─── get_current_datetime ───────────────────────────────────────────────────

test("get_current_datetime - explicit valid tz is used and db is NOT queried", async () => {
  reset();
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {
    timezone: "America/New_York",
  });
  assert.equal(out.success, true);
  assert.equal(out.error, undefined);
  const parsed = JSON.parse(out.result) as {
    tz: string;
    iso: string;
    unix: number;
    weekday: string;
    date_human: string;
    time_human: string;
    tz_abbr: string;
  };
  assert.equal(parsed.tz, "America/New_York");
  // explicit-tz path short-circuits resolveTimezone before any query
  assert.equal(dbState.calls.length, 0);
  // shape assertions
  assert.match(parsed.iso, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof parsed.unix, "number");
  assert.ok(parsed.weekday.length > 0);
  assert.ok(parsed.date_human.includes(","));
  assert.ok(parsed.time_human.length > 0);
  assert.ok(parsed.tz_abbr.length > 0);
});

test("get_current_datetime - no explicit tz falls back to stored user_location.timezone", async () => {
  reset();
  dbState.timezoneRows = [{ timezone: "Europe/Paris" }];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { tz: string };
  assert.equal(parsed.tz, "Europe/Paris");
  // resolveTimezone issued exactly the timezone-only query
  assert.equal(dbState.calls.length, 1);
  assert.match(dbState.calls[0].sql, /SELECT timezone FROM user_location/);
});

test("get_current_datetime - invalid explicit tz falls through to env TZ", async () => {
  reset();
  process.env.TZ = "Asia/Tokyo";
  // no stored row → resolveTimezone must reach the env branch
  dbState.timezoneRows = [];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {
    timezone: "Not/AReal_Zone",
  });
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { tz: string };
  assert.equal(parsed.tz, "Asia/Tokyo");
});

test("get_current_datetime - stored tz invalid + invalid env → America/Los_Angeles default", async () => {
  reset();
  process.env.TZ = "Also/Bogus";
  dbState.timezoneRows = [{ timezone: "Bogus/Zone" }];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { tz: string };
  assert.equal(parsed.tz, "America/Los_Angeles");
});

test("get_current_datetime - db throw inside resolveTimezone is soft-swallowed, falls to env TZ", async () => {
  reset();
  process.env.TZ = "Europe/London";
  dbState.throwAll = true;
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {});
  // resolveTimezone catches the db error and continues to env TZ
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { tz: string };
  assert.equal(parsed.tz, "Europe/London");
  assert.equal(dbState.calls.length, 1);
});

test("get_current_datetime - db throw + no env → America/Los_Angeles default", async () => {
  reset();
  dbState.throwAll = true;
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_current_datetime", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { tz: string };
  assert.equal(parsed.tz, "America/Los_Angeles");
});

// ─── get_user_location ──────────────────────────────────────────────────────

test("get_user_location - fully configured row maps every field", async () => {
  reset();
  dbState.locationRows = [makeLocationRow()];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_user_location", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as {
    configured: boolean;
    label: string;
    city: string;
    region: string;
    country: string;
    latitude: number;
    longitude: number;
    timezone: string;
    updated_at: string;
  };
  assert.equal(parsed.configured, true);
  assert.equal(parsed.label, "Home");
  assert.equal(parsed.city, "San Francisco");
  assert.equal(parsed.region, "CA");
  assert.equal(parsed.country, "USA");
  assert.equal(parsed.latitude, 37.77);
  assert.equal(parsed.longitude, -122.42);
  assert.equal(parsed.timezone, "America/Los_Angeles");
  assert.equal(parsed.updated_at, "2026-05-01T12:00:00.000Z");
  // exactly one query (the full-column SELECT)
  assert.equal(dbState.calls.length, 1);
  assert.match(dbState.calls[0].sql, /SELECT label, city, region, country/);
});

test("get_user_location - partial row: null label/region/lat/long are omitted", async () => {
  reset();
  dbState.locationRows = [
    makeLocationRow({
      label: null,
      region: null,
      latitude: null,
      longitude: null,
      // keep country present so it is NOT treated as unconfigured
      city: null,
      country: "France",
      timezone: "Europe/Paris",
    }),
  ];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_user_location", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as Record<string, unknown>;
  assert.equal(parsed.configured, true);
  assert.equal(parsed.country, "France");
  assert.equal(parsed.timezone, "Europe/Paris");
  // omitted fields must be absent (not null)
  assert.equal("label" in parsed, false);
  assert.equal("region" in parsed, false);
  assert.equal("city" in parsed, false);
  assert.equal("latitude" in parsed, false);
  assert.equal("longitude" in parsed, false);
  assert.equal(parsed.updated_at, "2026-05-01T12:00:00.000Z");
});

test("get_user_location - no row → configured:false with settings hint", async () => {
  reset();
  dbState.locationRows = [];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_user_location", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { configured: boolean; hint: string };
  assert.equal(parsed.configured, false);
  assert.match(parsed.hint, /Settings > Context/);
});

test("get_user_location - row present but no city AND no country → hint", async () => {
  reset();
  dbState.locationRows = [
    makeLocationRow({ city: null, country: null }),
  ];
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_user_location", {});
  assert.equal(out.success, true);
  const parsed = JSON.parse(out.result) as { configured: boolean; hint: string };
  assert.equal(parsed.configured, false);
  assert.match(parsed.hint, /Settings > Context/);
});

test("get_user_location - db throw is caught by outer try → success:false with error", async () => {
  reset();
  dbState.throwAll = true;
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_user_location", {});
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.equal(out.error, "boom db");
});

// ─── unknown tool ───────────────────────────────────────────────────────────

test("executeContextTool - unknown tool name → success:false, no db query", async () => {
  reset();
  const mod = await loadModule();
  const out = await mod.executeContextTool("get_something_else", {});
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.match(out.error ?? "", /Unknown context tool: get_something_else/);
  assert.equal(dbState.calls.length, 0);
});
