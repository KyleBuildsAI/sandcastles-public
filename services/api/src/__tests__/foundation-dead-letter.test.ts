/**
 * Testing foundation - dead-letter final-failure decision.
 *
 * isFinalFailure (lib/dead-letter.ts) decides whether a BullMQ `failed` event
 * represents a PERMANENT failure that should be dead-lettered, versus an
 * intermediate attempt BullMQ will retry. Getting this wrong either loses
 * failures (never dead-letter) or dead-letters jobs that are about to be
 * retried (noise + premature task-fail). Pure logic; the db/logger imports in
 * the module are not exercised here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { isFinalFailure } from "../lib/dead-letter.js";

// Minimal BullMQ Job shape the function reads.
function job(attemptsMade: number, attempts: number): Parameters<typeof isFinalFailure>[0] {
  return { attemptsMade, opts: { attempts } } as unknown as Parameters<typeof isFinalFailure>[0];
}

test("isFinalFailure: retries exhausted (attemptsMade >= attempts) is final", () => {
  assert.equal(isFinalFailure(job(3, 3), new Error("boom")), true);
  assert.equal(isFinalFailure(job(4, 3), new Error("boom")), true);
});

test("isFinalFailure: an attempt with retries remaining is NOT final", () => {
  assert.equal(isFinalFailure(job(1, 3), new Error("boom")), false);
  assert.equal(isFinalFailure(job(2, 3), new Error("boom")), false);
});

test("isFinalFailure: a stalled failure is final even below the attempt limit", () => {
  // BullMQ moves a job to failed with a 'stalled' reason once it stalls past
  // maxStalledCount; attemptsMade may still be below attempts.
  assert.equal(isFinalFailure(job(1, 3), new Error("job stalled more than allowable limit")), true);
});

test("isFinalFailure: default attempts of 1 means the first failure is final", () => {
  const j = { attemptsMade: 1, opts: {} } as unknown as Parameters<typeof isFinalFailure>[0];
  assert.equal(isFinalFailure(j, new Error("boom")), true);
});

test("isFinalFailure: missing job is not final", () => {
  assert.equal(isFinalFailure(undefined, new Error("boom")), false);
});
