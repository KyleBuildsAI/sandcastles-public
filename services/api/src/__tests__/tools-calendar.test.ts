/**
 * Calendar tool library tests (services/api/src/lib/tools/calendar.ts).
 *
 * This is a LIBRARY module, not a route: there is no Express router. The
 * harness mocks the two I/O dependencies the module imports at load time -
 * `@googleapis/calendar` (calendar_v3.Calendar class for events.list/insert/
 * patch/delete, plus auth.GoogleAuth) and `node:fs` (existsSync, used by the
 * lazy getClient() singleton to decide whether the service account key file
 * exists) - then dynamically imports the module with a unique cache-busting
 * query suffix (same technique as wallets-routes.test.ts's startApp / the
 * email tool test's loadModule) so EACH test gets a fresh module instance.
 *
 * Why fresh imports matter here: calendar.ts reads
 * GOOGLE_SERVICE_ACCOUNT_PATH / GOOGLE_CALENDAR_ID from process.env at MODULE
 * LOAD time (top-level const) AND memoizes the built Calendar client in a
 * module-level `calendarClient` singleton. A cache-busting import is the only
 * way to (a) re-read env and (b) reset the singleton between tests so we can
 * drive both the "configured" and "not configured" getClient() branches.
 *
 * Only `executeCalendarTool` is exported; the per-tool handlers
 * (listEvents / createEvent / updateEvent / deleteEvent) are private and are
 * exercised through executeCalendarTool's switch. executeCalendarTool wraps
 * everything in try/catch and returns `Calendar error: <msg>` on throw - so
 * the "not configured" path surfaces as a returned string, not a rejection.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ── Shared mutable fixtures driven per test ──────────────────────────────────

interface EventStart {
  dateTime?: string | null;
  date?: string | null;
}

interface CalEvent {
  id?: string | null;
  summary?: string | null;
  location?: string | null;
  htmlLink?: string | null;
  start?: EventStart;
  end?: EventStart;
}

interface ListArgs {
  calendarId?: string;
  timeMin?: string;
  timeMax?: string;
  maxResults?: number;
  singleEvents?: boolean;
  orderBy?: string;
}

interface InsertArgs {
  calendarId?: string;
  requestBody?: Record<string, unknown>;
}

interface PatchArgs {
  calendarId?: string;
  eventId?: string;
  requestBody?: Record<string, unknown>;
}

interface DeleteArgs {
  calendarId?: string;
  eventId?: string;
}

interface GapiState {
  // existsSync answer for the configured/unconfigured branch
  fileExists: boolean;
  // events.list outcome
  listItems: CalEvent[];
  listThrows: boolean;
  // events.insert outcome
  insertResult: CalEvent;
  insertThrows: boolean;
  // events.patch outcome
  patchResult: CalEvent;
  patchThrows: boolean;
  // events.delete outcome
  deleteThrows: boolean;
  // call recorders
  authConfigs: unknown[];
  calendarOptions: unknown[];
  listArgs: ListArgs[];
  insertArgs: InsertArgs[];
  patchArgs: PatchArgs[];
  deleteArgs: DeleteArgs[];
}

const gapi: GapiState = {
  fileExists: true,
  listItems: [],
  listThrows: false,
  insertResult: {},
  insertThrows: false,
  patchResult: {},
  patchThrows: false,
  deleteThrows: false,
  authConfigs: [],
  calendarOptions: [],
  listArgs: [],
  insertArgs: [],
  patchArgs: [],
  deleteArgs: [],
};

function resetState(): void {
  gapi.fileExists = true;
  gapi.listItems = [];
  gapi.listThrows = false;
  gapi.insertResult = {};
  gapi.insertThrows = false;
  gapi.patchResult = {};
  gapi.patchThrows = false;
  gapi.deleteThrows = false;
  gapi.authConfigs = [];
  gapi.calendarOptions = [];
  gapi.listArgs = [];
  gapi.insertArgs = [];
  gapi.patchArgs = [];
  gapi.deleteArgs = [];
}

// ── Mock node:fs: only existsSync is consumed by the module ───────────────────

mock.module("node:fs", {
  namedExports: {
    existsSync: (_p: string): boolean => gapi.fileExists,
  },
});

// The owner's own Google sign-in is not connected in these tests, so the service-account path is the one exercised.
mock.module("../lib/security/google-connect.js", {
  namedExports: { googleUserCredentials: async () => null, connectionGeneration: () => 0 },
});

// ── Mock @googleapis/calendar ────────────────────────────────────────────────
// The module imports { calendar_v3, auth as gauth }. It does:
//   new gauth.GoogleAuth({ keyFile, scopes })
//   new calendar_v3.Calendar({ auth })  → client.events.{list,insert,patch,delete}

class FakeGoogleAuth {
  constructor(config: unknown) {
    gapi.authConfigs.push(config);
  }
}

const events = {
  async list(args: ListArgs): Promise<{ data: { items: CalEvent[] } }> {
    gapi.listArgs.push(args);
    if (gapi.listThrows) throw new Error("list boom");
    return { data: { items: gapi.listItems } };
  },
  async insert(args: InsertArgs): Promise<{ data: CalEvent }> {
    gapi.insertArgs.push(args);
    if (gapi.insertThrows) throw new Error("insert boom");
    return { data: gapi.insertResult };
  },
  async patch(args: PatchArgs): Promise<{ data: CalEvent }> {
    gapi.patchArgs.push(args);
    if (gapi.patchThrows) throw new Error("patch boom");
    return { data: gapi.patchResult };
  },
  async delete(args: DeleteArgs): Promise<{ data: unknown }> {
    gapi.deleteArgs.push(args);
    if (gapi.deleteThrows) throw new Error("delete boom");
    return { data: {} };
  },
};

class FakeCalendar {
  events = events;
  constructor(opts: unknown) {
    gapi.calendarOptions.push(opts);
  }
}

mock.module("@googleapis/calendar", {
  namedExports: {
    auth: { GoogleAuth: FakeGoogleAuth },
    calendar_v3: { Calendar: FakeCalendar },
  },
});

// ── Dynamic import helper: fresh module each call (cache-busting suffix) ───────

interface CalendarModule {
  executeCalendarTool(toolName: string, input: Record<string, unknown>): Promise<string>;
}

/**
 * configured=true sets GOOGLE_SERVICE_ACCOUNT_PATH so the top-level const is
 * truthy; combined with gapi.fileExists=true, getClient() builds a client.
 * configured=false clears it so getClient() throws "not configured".
 * calendarId optionally overrides GOOGLE_CALENDAR_ID (default "primary").
 */
async function loadModule(
  configured: boolean,
  calendarId?: string,
): Promise<CalendarModule> {
  if (configured) {
    process.env.GOOGLE_SERVICE_ACCOUNT_PATH = "/config/google/service-account.json";
  } else {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_PATH;
  }
  if (calendarId === undefined) {
    delete process.env.GOOGLE_CALENDAR_ID;
  } else {
    process.env.GOOGLE_CALENDAR_ID = calendarId;
  }
  const mod = (await import(
    `../lib/tools/calendar.js?t=${Date.now()}-${Math.random()}`
  )) as unknown as CalendarModule;
  return mod;
}

// ── executeCalendarTool: dispatch + config guard + catch wrapper ──────────────

test("(1) unknown tool name → 'Unknown calendar tool' (config still required, throws first)", async () => {
  resetState();
  // getClient() is NOT called by the default branch, so even unconfigured it
  // returns the unknown-tool string.
  const mod = await loadModule(false);
  const out = await mod.executeCalendarTool("calendar_does_not_exist", {});
  assert.equal(out, "Unknown calendar tool: calendar_does_not_exist");
});

test("(2) not configured (no path) → caught as 'Calendar error: ...not configured...'", async () => {
  resetState();
  const mod = await loadModule(false);
  const out = await mod.executeCalendarTool("calendar_list_events", {});
  assert.ok(
    out.startsWith("Calendar error: Google Calendar not configured"),
    `got: ${out}`,
  );
  // getClient threw before any events.list attempt
  assert.equal(gapi.listArgs.length, 0);
});

test("(3) configured path but key file missing → 'Calendar error: ...not configured...'", async () => {
  resetState();
  gapi.fileExists = false; // existsSync → false
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_list_events", {});
  assert.ok(
    out.startsWith("Calendar error: Google Calendar not configured"),
    `got: ${out}`,
  );
  assert.equal(gapi.listArgs.length, 0);
});

test("(4) dependency throw is swallowed into 'Calendar error: <msg>'", async () => {
  resetState();
  gapi.listThrows = true;
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_list_events", {});
  assert.equal(out, "Calendar error: list boom");
  assert.equal(gapi.listArgs.length, 1);
});

// ── listEvents (via calendar_list_events) ─────────────────────────────────────

test("(5) calendar_list_events: empty result → 'No events found.'", async () => {
  resetState();
  gapi.listItems = [];
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_list_events", { date: "2026-06-01" });
  assert.equal(out, "No events found.");
  // built auth + client lazily; default maxResults 20, calendar "primary"
  assert.equal(gapi.authConfigs.length, 1);
  assert.deepEqual(gapi.authConfigs[0], {
    keyFile: "/config/google/service-account.json",
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
  const a = gapi.listArgs[0];
  assert.equal(a.calendarId, "primary");
  assert.equal(a.maxResults, 20);
  assert.equal(a.singleEvents, true);
  assert.equal(a.orderBy, "startTime");
  // date "2026-06-01" → timeMin at local midnight; +1 day window (default days)
  assert.equal(
    new Date(a.timeMax ?? "").getTime() - new Date(a.timeMin ?? "").getTime(),
    86400000,
  );
});

test("(6) calendar_list_events: honors days + max_results + GOOGLE_CALENDAR_ID", async () => {
  resetState();
  gapi.listItems = [];
  const mod = await loadModule(true, "team@group.calendar.google.com");
  await mod.executeCalendarTool("calendar_list_events", {
    date: "2026-06-01",
    days: 3,
    max_results: 5,
  });
  const a = gapi.listArgs[0];
  assert.equal(a.calendarId, "team@group.calendar.google.com");
  assert.equal(a.maxResults, 5);
  // 3-day window
  assert.equal(
    new Date(a.timeMax ?? "").getTime() - new Date(a.timeMin ?? "").getTime(),
    3 * 86400000,
  );
});

test("(7) calendar_list_events: formats a fully-specified event line", async () => {
  resetState();
  gapi.listItems = [
    {
      id: "ev1",
      summary: "Standup",
      location: "Zoom",
      start: { dateTime: "2026-06-01T09:00:00Z" },
      end: { dateTime: "2026-06-01T09:30:00Z" },
    },
  ];
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_list_events", { date: "2026-06-01" });
  assert.equal(
    out,
    "- Standup | 2026-06-01T09:00:00Z → 2026-06-01T09:30:00Z | Zoom [id: ev1]",
  );
});

test("(8) calendar_list_events: all-day event uses start.date; fallbacks for missing fields", async () => {
  resetState();
  gapi.listItems = [
    // all-day event: start.date only, no dateTime; no location; has id, no summary
    { id: "allday", start: { date: "2026-06-02" }, end: { date: "2026-06-03" } },
    // fully missing start/end → "unknown" start, "" end; no id, no summary, no location
    {},
  ];
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_list_events", { date: "2026-06-02" });
  const lines = out.split("\n");
  assert.equal(lines[0], "- (no title) | 2026-06-02 → 2026-06-03 [id: allday]");
  assert.equal(lines[1], "- (no title) | unknown → ");
});

test("(9) calendar_list_events: defaults date to today + days to 1 when omitted", async () => {
  resetState();
  gapi.listItems = [];
  const mod = await loadModule(true);
  await mod.executeCalendarTool("calendar_list_events", {});
  const a = gapi.listArgs[0];
  // window is exactly one day even with defaulted date
  assert.equal(
    new Date(a.timeMax ?? "").getTime() - new Date(a.timeMin ?? "").getTime(),
    86400000,
  );
});

// ── createEvent (via calendar_create_event) ───────────────────────────────────

test("(10) calendar_create_event: missing required fields → validation error", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_create_event", {
    summary: "X",
    start: "2026-06-01T09:00:00Z",
    // end missing
  });
  assert.equal(out, "Error: summary, start, and end are required.");
  assert.equal(gapi.insertArgs.length, 0);
});

test("(11) calendar_create_event: success → confirmation with htmlLink, forwards body", async () => {
  resetState();
  gapi.insertResult = { summary: "Lunch", htmlLink: "https://cal/lunch", id: "id-1" };
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_create_event", {
    summary: "Lunch",
    start: "2026-06-01T12:00:00Z",
    end: "2026-06-01T13:00:00Z",
    description: "with Bob",
    location: "Cafe",
  });
  assert.equal(out, 'Event created: "Lunch" (https://cal/lunch)');
  assert.equal(gapi.insertArgs.length, 1);
  const body = gapi.insertArgs[0].requestBody as Record<string, unknown>;
  assert.equal(body.summary, "Lunch");
  assert.equal(body.description, "with Bob");
  assert.equal(body.location, "Cafe");
  assert.deepEqual(body.start, { dateTime: "2026-06-01T12:00:00Z" });
  assert.deepEqual(body.end, { dateTime: "2026-06-01T13:00:00Z" });
});

test("(12) calendar_create_event: no htmlLink → falls back to id in confirmation", async () => {
  resetState();
  gapi.insertResult = { summary: "Solo", id: "id-2" }; // no htmlLink
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_create_event", {
    summary: "Solo",
    start: "2026-06-01T12:00:00Z",
    end: "2026-06-01T13:00:00Z",
  });
  assert.equal(out, 'Event created: "Solo" (id-2)');
});

test("(13) calendar_create_event: insert throws → 'Calendar error: insert boom'", async () => {
  resetState();
  gapi.insertThrows = true;
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_create_event", {
    summary: "S",
    start: "2026-06-01T12:00:00Z",
    end: "2026-06-01T13:00:00Z",
  });
  assert.equal(out, "Calendar error: insert boom");
});

// ── updateEvent (via calendar_update_event) ───────────────────────────────────

test("(14) calendar_update_event: missing event_id → validation error", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_update_event", { summary: "X" });
  assert.equal(out, "Error: event_id is required.");
  assert.equal(gapi.patchArgs.length, 0);
});

test("(15) calendar_update_event: patches every provided field → confirmation", async () => {
  resetState();
  gapi.patchResult = { summary: "Renamed" };
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_update_event", {
    event_id: "ev9",
    summary: "Renamed",
    description: "new desc",
    location: "Room 2",
    start: "2026-06-01T10:00:00Z",
    end: "2026-06-01T11:00:00Z",
  });
  assert.equal(out, 'Event updated: "Renamed"');
  const p = gapi.patchArgs[0];
  assert.equal(p.eventId, "ev9");
  assert.equal(p.calendarId, "primary");
  const body = p.requestBody as Record<string, unknown>;
  assert.equal(body.summary, "Renamed");
  assert.equal(body.description, "new desc");
  assert.equal(body.location, "Room 2");
  assert.deepEqual(body.start, { dateTime: "2026-06-01T10:00:00Z" });
  assert.deepEqual(body.end, { dateTime: "2026-06-01T11:00:00Z" });
});

test("(16) calendar_update_event: only event_id → empty patch body", async () => {
  resetState();
  gapi.patchResult = { summary: "Unchanged" };
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_update_event", { event_id: "ev10" });
  assert.equal(out, 'Event updated: "Unchanged"');
  const body = gapi.patchArgs[0].requestBody as Record<string, unknown>;
  assert.deepEqual(body, {});
});

// ── deleteEvent (via calendar_delete_event) ───────────────────────────────────

test("(17) calendar_delete_event: missing event_id → validation error", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_delete_event", {});
  assert.equal(out, "Error: event_id is required.");
  assert.equal(gapi.deleteArgs.length, 0);
});

test("(18) calendar_delete_event: success → confirmation; forwards calendarId + eventId", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_delete_event", { event_id: "ev11" });
  assert.equal(out, "Event deleted: ev11");
  assert.equal(gapi.deleteArgs.length, 1);
  assert.equal(gapi.deleteArgs[0].calendarId, "primary");
  assert.equal(gapi.deleteArgs[0].eventId, "ev11");
});

test("(19) calendar_delete_event: delete throws → 'Calendar error: delete boom'", async () => {
  resetState();
  gapi.deleteThrows = true;
  const mod = await loadModule(true);
  const out = await mod.executeCalendarTool("calendar_delete_event", { event_id: "ev12" });
  assert.equal(out, "Calendar error: delete boom");
});

// ── client memoization: getClient builds auth/client only once per module ─────

test("(20) getClient memoizes: two calls on one module build auth+client once", async () => {
  resetState();
  gapi.listItems = [];
  const mod = await loadModule(true);
  await mod.executeCalendarTool("calendar_list_events", { date: "2026-06-01" });
  await mod.executeCalendarTool("calendar_list_events", { date: "2026-06-02" });
  assert.equal(gapi.authConfigs.length, 1, "GoogleAuth constructed once");
  assert.equal(gapi.calendarOptions.length, 1, "Calendar constructed once");
  assert.equal(gapi.listArgs.length, 2, "but both list calls ran");
});
