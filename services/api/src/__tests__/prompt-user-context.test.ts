/**
 * Library tests for services/api/src/lib/prompt/user-context.ts.
 *
 * Not a route - this is the one-line user-context block renderer injected
 * into assistant system prompts. The module's ONLY I/O dependency is
 * `query` from ../db.js, which we mock with an in-memory SQL-matching fake
 * BEFORE a cache-busting dynamic import (the `?t=` template-literal technique
 * from wallets-routes.test.ts's startApp / skills-lib.test.ts's load).
 *
 * The sole export is `renderUserContextBlock`. Its private helpers
 * (getContextToggles, getLocation, formatDatetime, formatLocation) are
 * pure/internal and exercised transitively through it. We drive every branch:
 *   - toggles: row present / absent (defaults) / query throws (swallow → off)
 *   - location: query throws (null) / null row / empty row / city+region /
 *     city+country / city only / country only
 *   - datetime formatting with a pinned `now` + explicit timezone
 *   - verbosity 'detailed' (stubbed to minimal) vs 'minimal'
 *   - early-return empty string when both toggles are off
 *   - defensive empty-segments return (datetime off, location requested but blank)
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the db.js mock ────────────────────────────

interface ProfileRow {
  context_inject_datetime: boolean;
  context_inject_location: boolean;
  context_verbosity: string;
}

interface LocationRow {
  city: string | null;
  region: string | null;
  country: string | null;
  timezone: string;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // null → no row returned (rows: [])
  profileRow: ProfileRow | null;
  locationRow: LocationRow | null;
  profileThrows: boolean;
  locationThrows: boolean;
}

const S: State = {
  sqlCalls: [],
  profileRow: null,
  locationRow: null,
  profileThrows: false,
  locationThrows: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.profileRow = null;
  S.locationRow = null;
  S.profileThrows = false;
  S.locationThrows = false;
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

      // getContextToggles
      if (s.startsWith("SELECT context_inject_datetime")) {
        if (S.profileThrows) throw new Error("profile boom");
        return { rows: S.profileRow ? [S.profileRow] : [] };
      }
      // getLocation
      if (s.startsWith("SELECT city, region, country, timezone FROM user_location")) {
        if (S.locationThrows) throw new Error("location boom");
        return { rows: S.locationRow ? [S.locationRow] : [] };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type UserContextModule = typeof import("../lib/prompt/user-context.js");
async function load(): Promise<UserContextModule> {
  return import(`../lib/prompt/user-context.js?t=${Date.now()}-${Math.random()}`) as Promise<UserContextModule>;
}

function profile(over: Partial<ProfileRow> = {}): ProfileRow {
  return {
    context_inject_datetime: true,
    context_inject_location: true,
    context_verbosity: "minimal",
    ...over,
  };
}

function location(over: Partial<LocationRow> = {}): LocationRow {
  return {
    city: "San Francisco",
    region: "CA",
    country: "USA",
    timezone: "America/Los_Angeles",
    ...over,
  };
}

// A fixed instant so datetime formatting is deterministic per timezone.
// 2026-05-05T21:32:00Z → in America/Los_Angeles (PDT, UTC-7) = 2:32 PM PDT, Tue May 5 2026.
const PINNED = new Date("2026-05-05T21:32:00Z");

// ─── both toggles off → empty string (early return, no segments built) ────────

test("renderUserContextBlock - both toggles off returns empty string", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: false, context_inject_location: false });
  S.locationRow = location();
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.equal(out, "");
  // both queries still fired in parallel (Promise.all) before the early return
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT context_inject_datetime")));
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT city, region, country, timezone")));
});

// ─── datetime-only path ────────────────────────────────────────────────────

test("renderUserContextBlock - datetime only, location toggle off", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: false });
  S.locationRow = location();
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /^<user_context>.*<\/user_context>$/);
  // formatted from PINNED in the location's timezone (America/Los_Angeles → PDT)
  assert.match(out, /Tue May 5 2026/);
  assert.match(out, /2:32/);
  assert.match(out, /PM/);
  assert.match(out, /PDT/);
  // location not appended
  assert.equal(out.includes("San Francisco"), false);
});

test("renderUserContextBlock - datetime honors location.timezone (New York → EDT)", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: false });
  S.locationRow = location({ timezone: "America/New_York" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  // 21:32Z in EDT (UTC-4) = 5:32 PM EDT
  assert.match(out, /5:32/);
  assert.match(out, /EDT/);
});

test("renderUserContextBlock - datetime falls back to America/Los_Angeles when location null", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: false });
  S.locationRow = null; // getLocation returns null → tz fallback used
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /PDT/);
  assert.match(out, /Tue May 5 2026/);
});

test("renderUserContextBlock - datetime defaults now to new Date() when opts omitted", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: false });
  S.locationRow = location();
  const mod = await load();
  const out = await mod.renderUserContextBlock(); // no opts → uses real now()
  assert.match(out, /^<user_context>.*<\/user_context>$/);
  // a year segment is always present
  assert.match(out, /\b20\d{2}\b/);
});

// ─── location formatting branches ────────────────────────────────────────────

test("renderUserContextBlock - city + region → 'City, Region'", async () => {
  reset();
  S.profileRow = profile();
  S.locationRow = location({ city: "San Francisco", region: "CA", country: "USA" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /San Francisco, CA<\/user_context>$/);
});

test("renderUserContextBlock - city + country (region null) → 'City, Country'", async () => {
  reset();
  S.profileRow = profile();
  S.locationRow = location({ city: "Toronto", region: null, country: "Canada" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /Toronto, Canada<\/user_context>$/);
});

test("renderUserContextBlock - city only (region & country null) → 'City'", async () => {
  reset();
  S.profileRow = profile();
  S.locationRow = location({ city: "Atlantis", region: null, country: null });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /, Atlantis<\/user_context>$/);
});

test("renderUserContextBlock - country only (no city) → 'Country'", async () => {
  reset();
  S.profileRow = profile();
  S.locationRow = location({ city: null, region: null, country: "Japan" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /, Japan<\/user_context>$/);
});

test("renderUserContextBlock - location toggle on but row null → location omitted", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: true });
  S.locationRow = null;
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  // datetime present, no trailing location
  assert.match(out, /^<user_context>Tue May 5 2026/);
  assert.equal(out.includes("San Francisco"), false);
});

test("renderUserContextBlock - location toggle on but row has neither city nor country → omitted", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: true });
  // city and country both null → the (city || country) guard is false
  S.locationRow = location({ city: null, region: "Nowhere", country: null });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /^<user_context>Tue May 5 2026/);
  assert.equal(out.includes("Nowhere"), false);
});

// ─── defensive empty-segments return (segments.length === 0 after build) ──────

test("renderUserContextBlock - datetime off + location requested-but-blank → empty string", async () => {
  reset();
  // injectLocation true keeps us past the first early-return, but with datetime
  // off and a blank location row, no segment is pushed → final empty return.
  S.profileRow = profile({ context_inject_datetime: false, context_inject_location: true });
  S.locationRow = location({ city: null, region: null, country: null });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.equal(out, "");
});

// ─── toggle defaults & error swallowing ───────────────────────────────────────

test("renderUserContextBlock - no profile row → defaults to both-on (datetime + location)", async () => {
  reset();
  S.profileRow = null; // getContextToggles default: { inject*: true, verbosity: minimal }
  S.locationRow = location({ city: "Seattle", region: "WA", country: "USA" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /^<user_context>Tue May 5 2026/);
  assert.match(out, /Seattle, WA<\/user_context>$/);
});

test("renderUserContextBlock - profile query throws → toggles default off → empty string", async () => {
  reset();
  S.profileThrows = true; // getContextToggles catch → both false
  S.locationRow = location();
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.equal(out, "");
});

test("renderUserContextBlock - location query throws → null location, datetime still rendered", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: true });
  S.locationThrows = true; // getLocation catch → null
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  // location null → omitted; datetime uses the LA fallback tz
  assert.match(out, /^<user_context>Tue May 5 2026/);
  assert.match(out, /PDT<\/user_context>$/);
});

test("renderUserContextBlock - verbosity 'detailed' is read but still renders minimal format", async () => {
  reset();
  S.profileRow = profile({
    context_inject_datetime: true,
    context_inject_location: true,
    context_verbosity: "detailed",
  });
  S.locationRow = location({ city: "Austin", region: "TX", country: "USA" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  // detailed is stubbed to the minimal formatter → identical single-line shape
  assert.match(out, /^<user_context>Tue May 5 2026.*Austin, TX<\/user_context>$/);
});

test("renderUserContextBlock - unknown verbosity string coerces to minimal", async () => {
  reset();
  S.profileRow = profile({ context_verbosity: "verbose-unknown" });
  S.locationRow = location({ city: "Denver", region: "CO", country: "USA" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  assert.match(out, /Denver, CO<\/user_context>$/);
});

// ─── full happy path: datetime + location joined with ", " ────────────────────

test("renderUserContextBlock - full block: datetime, City, Region", async () => {
  reset();
  S.profileRow = profile({ context_inject_datetime: true, context_inject_location: true });
  S.locationRow = location({ city: "San Francisco", region: "CA", country: "USA" });
  const mod = await load();
  const out = await mod.renderUserContextBlock({ now: PINNED });
  // exact end-to-end shape: <user_context>DATETIME, City, Region</user_context>
  assert.match(out, /^<user_context>Tue May 5 2026, 2:32 PM PDT, San Francisco, CA<\/user_context>$/);
});
