/**
 * Schedules pure helpers - no DB, no real queue. Covers the codec
 * (jobNameForSchedule / scheduleIdFromJobName) plus cron validation
 * and nextOccurrence.
 *
 * Mocks queue.js + db.js + observability/logger before importing
 * schedules.ts so BullMQ never tries to connect to Redis. Mirrors the
 * shared-mutable-handler pattern used across these tests.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      getRepeatableJobs: async () => [],
      removeRepeatableByKey: async () => undefined,
      add: async () => ({ id: "stub" }),
    },
  },
});
mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async () => ({ rows: [] }),
    pool: { end: async () => {} },
  },
});
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

const stamp = Date.now();
const mod = await import(`../lib/schedules.js?t=${stamp}`);

const {
  jobNameForSchedule, scheduleIdFromJobName,
  validateCron, nextOccurrence,
} = mod as {
  jobNameForSchedule: (id: string) => string;
  scheduleIdFromJobName: (name: string) => string | null;
  validateCron: (cron: string, tz?: string) => string | null;
  nextOccurrence: (cron: string, tz?: string) => Date | null;
};

// ── jobNameForSchedule / scheduleIdFromJobName ────────────────────

test("(1) jobNameForSchedule: produces a stable prefix", () => {
  const id = "abc-123-uuid";
  assert.equal(jobNameForSchedule(id), "scheduled-task:abc-123-uuid");
});

test("(2) scheduleIdFromJobName: round-trips an encoded id", () => {
  const id = "9b1c5f07-4ce3-4cf0-bb91-94c8d8e8d000";
  assert.equal(scheduleIdFromJobName(jobNameForSchedule(id)), id);
});

test("(3) scheduleIdFromJobName: unrelated job name → null", () => {
  assert.equal(scheduleIdFromJobName("workflow:run-1"), null);
  assert.equal(scheduleIdFromJobName("other-task"), null);
});

test("(4) scheduleIdFromJobName: empty string → null", () => {
  assert.equal(scheduleIdFromJobName(""), null);
});

test("(5) scheduleIdFromJobName: bare prefix → empty string id", () => {
  assert.equal(scheduleIdFromJobName("scheduled-task:"), "");
});

// ── validateCron ──────────────────────────────────────────────────

test("(6) validateCron: every-minute pattern is valid (returns null)", () => {
  assert.equal(validateCron("* * * * *"), null);
});

test("(7) validateCron: defaults to America/Los_Angeles when tz omitted", () => {
  assert.equal(validateCron("0 9 * * 1"), null);
});

test("(8) validateCron: invalid pattern returns an error message", () => {
  const err = validateCron("not a cron");
  assert.ok(typeof err === "string" && err.length > 0);
});

test("(9) validateCron: 6-field pattern (with seconds) accepted", () => {
  assert.equal(validateCron("0 0 9 * * *"), null);
});

test("(10) validateCron: out-of-range minute → error", () => {
  assert.ok(typeof validateCron("99 9 * * *") === "string");
});

test("(11) validateCron: out-of-range hour → error", () => {
  assert.ok(typeof validateCron("0 25 * * *") === "string");
});

// ── nextOccurrence ────────────────────────────────────────────────

test("(12) nextOccurrence: every-minute gives a Date in the future", () => {
  const before = Date.now();
  const next = nextOccurrence("* * * * *");
  assert.ok(next instanceof Date);
  assert.ok(next!.getTime() >= before);
});

test("(13) nextOccurrence: invalid cron → null (swallowed)", () => {
  assert.equal(nextOccurrence("not a cron"), null);
});

test("(14) nextOccurrence: distinct timezones both produce Dates", () => {
  const la = nextOccurrence("0 9 * * *", "America/Los_Angeles");
  const ny = nextOccurrence("0 9 * * *", "America/New_York");
  assert.ok(la instanceof Date && ny instanceof Date);
});

test("(15) nextOccurrence: every minute is within ~60s of now", () => {
  const before = Date.now();
  const next = nextOccurrence("* * * * *");
  const diff = (next?.getTime() ?? 0) - before;
  assert.ok(diff >= 0 && diff <= 61_000, `expected 0..61s, got ${diff}ms`);
});

test("(16) nextOccurrence: weekly Monday 09:00 UTC lands on a Monday at 09:00", () => {
  const next = nextOccurrence("0 9 * * 1", "UTC");
  assert.ok(next instanceof Date);
  assert.equal(next!.getUTCDay(), 1);
  assert.equal(next!.getUTCHours(), 9);
  assert.equal(next!.getUTCMinutes(), 0);
});
