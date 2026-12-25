/**
 * Testing foundation - schedule helpers (lib/schedules.ts).
 *
 * The BullMQ job name is the only link between a repeatable job and its
 * schedules row: jobNameForSchedule / scheduleIdFromJobName must stay a
 * perfect round-trip or fired schedules silently stop resolving. validateCron
 * and nextOccurrence gate what users can save from the Loops/Schedules UI.
 *
 * Mocks queue/db/logger imports (module side effects only); the helpers
 * themselves are pure.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: { add: async () => undefined, getRepeatableJobs: async () => [], removeRepeatableByKey: async () => undefined, getJob: async () => null },
    syncRepeatableCron: async () => undefined,
    createWorker: () => ({}),
    kairosQueue: { add: async () => undefined },
    createKairosWorker: () => ({}),
    connection: {},
  },
});

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: { query: async () => ({ rows: [] }) },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: async () => undefined },
});

const { jobNameForSchedule, scheduleIdFromJobName, validateCron, nextOccurrence } =
  await import("../lib/schedules.js");

// ── job-name round trip ────────────────────────────────────────────────────

test("jobNameForSchedule / scheduleIdFromJobName: perfect round trip", () => {
  const id = "3f1a2b3c-4d5e-6f70-8192-a3b4c5d6e7f8";
  const jobName = jobNameForSchedule(id);
  assert.equal(jobName, `scheduled-task:${id}`);
  assert.equal(scheduleIdFromJobName(jobName), id);
});

test("scheduleIdFromJobName: rejects job names from other job families", () => {
  assert.equal(scheduleIdFromJobName("backup-db"), null);
  assert.equal(scheduleIdFromJobName("execute-subtask"), null);
  assert.equal(scheduleIdFromJobName(""), null);
});

test("scheduleIdFromJobName: prefix must match exactly, not merely appear", () => {
  assert.equal(scheduleIdFromJobName("x-scheduled-task:abc"), null);
});

// ── cron validation ────────────────────────────────────────────────────────

test("validateCron: accepts standard five-field expressions", () => {
  assert.equal(validateCron("0 9 * * *"), null);
  assert.equal(validateCron("*/15 * * * 1-5"), null);
});

test("validateCron: returns an error message for garbage", () => {
  const err = validateCron("not a cron");
  assert.equal(typeof err, "string");
  assert.ok((err as string).length > 0);
});

test("validateCron: rejects out-of-range fields", () => {
  const err = validateCron("61 * * * *");
  assert.equal(typeof err, "string");
});

// ── next occurrence ────────────────────────────────────────────────────────

test("nextOccurrence: returns a future Date for a valid expression", () => {
  const next = nextOccurrence("*/5 * * * *");
  assert.ok(next instanceof Date);
  assert.ok((next as Date).getTime() > Date.now());
});

test("nextOccurrence: returns null instead of throwing for invalid input", () => {
  assert.equal(nextOccurrence("banana"), null);
});
