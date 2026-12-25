/**
 * Contracts + validateBody tests — the Phase-0 safety net for the new
 * contracts package. Pure unit tests (no DB, no network): schemas must
 * accept/reject exactly what the API and dashboard rely on, and the
 * middleware must replace req.body with the PARSED value (defaults applied,
 * unknown keys stripped).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { CuratorScanRequest, CuratorApplyRequest, CuratorConfigUpdate } from "../contracts/curator.js";
import { ScheduleCreateRequest, GenerateFromPromptRequest } from "../contracts/schedules.js";
import { validateBody } from "../lib/validate.js";

const UUID = "123e4567-e89b-42d3-a456-426614174000";

// ── Curator schemas ─────────────────────────────────────────────────────────

test("CuratorScanRequest: defaults apply=false, accepts apply=true, strips unknowns", () => {
  const empty = CuratorScanRequest.parse({});
  assert.equal(empty.apply, false);
  const on = CuratorScanRequest.parse({ apply: true, junk: "x" });
  assert.equal(on.apply, true);
  assert.ok(!("junk" in on));
});

test("CuratorApplyRequest: requires valid UUIDs", () => {
  assert.ok(CuratorApplyRequest.safeParse({ conversation_id: UUID, project_id: UUID }).success);
  assert.ok(!CuratorApplyRequest.safeParse({ conversation_id: "nope", project_id: UUID }).success);
  assert.ok(!CuratorApplyRequest.safeParse({ conversation_id: UUID }).success);
});

test("CuratorApplyRequest: confidence bounded 0..1", () => {
  assert.ok(CuratorApplyRequest.safeParse({ conversation_id: UUID, project_id: UUID, confidence: 0.9 }).success);
  assert.ok(!CuratorApplyRequest.safeParse({ conversation_id: UUID, project_id: UUID, confidence: 1.5 }).success);
});

test("CuratorConfigUpdate: rejects empty body, bounds threshold and interval", () => {
  assert.ok(!CuratorConfigUpdate.safeParse({}).success);
  assert.ok(CuratorConfigUpdate.safeParse({ enabled: true }).success);
  assert.ok(CuratorConfigUpdate.safeParse({ confidence_threshold: 0.9, interval_hours: 6 }).success);
  assert.ok(!CuratorConfigUpdate.safeParse({ confidence_threshold: 2 }).success);
  assert.ok(!CuratorConfigUpdate.safeParse({ interval_hours: 0 }).success);
  assert.ok(!CuratorConfigUpdate.safeParse({ interval_hours: 6.5 }).success);
});

// ── Schedule schemas ────────────────────────────────────────────────────────

test("ScheduleCreateRequest: minimal valid body, enabled defaults true", () => {
  const parsed = ScheduleCreateRequest.parse({ name: "n", cron: "0 8 * * *", timezone: "America/Los_Angeles", prompt: "do it" });
  assert.equal(parsed.enabled, true);
  assert.ok(!ScheduleCreateRequest.safeParse({ name: "", cron: "0 8 * * *", timezone: "x" }).success);
});

test("GenerateFromPromptRequest: requires a description", () => {
  assert.ok(GenerateFromPromptRequest.safeParse({ description: "every day at 8am do x" }).success);
  assert.ok(!GenerateFromPromptRequest.safeParse({}).success);
});

// ── validateBody middleware ─────────────────────────────────────────────────

interface FakeRes {
  statusCode: number | null;
  body: unknown;
  status(code: number): FakeRes;
  json(payload: unknown): void;
}

function makeRes(): FakeRes {
  return {
    statusCode: null,
    body: null,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; },
  };
}

test("validateBody: passes parsed body through and calls next", () => {
  const mw = validateBody(CuratorScanRequest);
  const req = { body: { apply: true, junk: 1 } } as unknown as Parameters<typeof mw>[0];
  const res = makeRes() as unknown as Parameters<typeof mw>[1];
  let nextCalled = false;
  mw(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual((req as unknown as { body: unknown }).body, { apply: true });
});

test("validateBody: 400s with field detail on invalid body, does not call next", () => {
  const mw = validateBody(CuratorApplyRequest);
  const req = { body: { conversation_id: "bad" } } as unknown as Parameters<typeof mw>[0];
  const res = makeRes();
  let nextCalled = false;
  mw(req, res as unknown as Parameters<typeof mw>[1], () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 400);
  assert.match(String((res.body as { error: string }).error), /conversation_id/);
});

test("validateBody: treats missing body as empty object (schema decides)", () => {
  const mw = validateBody(CuratorScanRequest);
  const req = { body: undefined } as unknown as Parameters<typeof mw>[0];
  const res = makeRes() as unknown as Parameters<typeof mw>[1];
  let nextCalled = false;
  mw(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual((req as unknown as { body: unknown }).body, { apply: false });
});
