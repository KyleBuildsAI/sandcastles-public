/**
 * v1.4.0 Phase A.6 - soft-timeout primitive tests.
 *
 * Pure tests on lib/agents/timeout.ts (no module mocks needed). The
 * setTaskBlocked-via-stall coverage lives in lifecycle-helper.test.ts
 * (which already runs under --experimental-test-module-mocks).
 *
 * What this file locks:
 *   1. withPhaseTimeout returns inner result on prompt success
 *   2. withPhaseTimeout rejects with StallTimeoutError when inner stalls
 *   3. StallTimeoutError carries phase + timeoutMs and the canonical
 *      "stalled in phase X for Yms" message
 *   4. The timer is cleared on success - no orphan-timer hang
 *   5. Per-tool override env vars take precedence over the default
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withPhaseTimeout, StallTimeoutError,
  thinkTimeoutMs, toolTimeoutMs, replanTimeoutMs,
} from "../lib/agents/timeout.js";

test("withPhaseTimeout resolves with the inner result when inner finishes in time", async () => {
  const result = await withPhaseTimeout("test", 1000, async () => {
    await new Promise((r) => setTimeout(r, 5));
    return "ok";
  });
  assert.equal(result, "ok");
});

test("withPhaseTimeout rejects with StallTimeoutError when inner never resolves", async () => {
  let caught: unknown = null;
  try {
    await withPhaseTimeout("think", 50, () => new Promise(() => {
      // Never resolves - simulates a hung chatCompletion call.
    }));
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof StallTimeoutError, `expected StallTimeoutError, got ${caught}`);
  if (caught instanceof StallTimeoutError) {
    assert.equal(caught.phase, "think");
    assert.equal(caught.timeoutMs, 50);
    assert.equal(caught.message, "stalled in phase think for 50ms");
    assert.equal(caught.name, "StallTimeoutError");
  }
});

test("StallTimeoutError preserves phase string verbatim (e.g. 'act:web_fetch')", async () => {
  let err: StallTimeoutError | null = null;
  try {
    await withPhaseTimeout("act:web_fetch", 30, () => new Promise(() => {}));
  } catch (e) {
    err = e as StallTimeoutError;
  }
  assert.ok(err);
  if (!err) return;
  assert.equal(err.phase, "act:web_fetch");
  assert.equal(err.message, "stalled in phase act:web_fetch for 30ms");
});

test("withPhaseTimeout cleans up the timer on inner success - no orphan hang", async () => {
  // If we didn't clear the timer on success, this test would block
  // for the timeout duration before the test runner exits. Implicit
  // assertion: the test completes promptly.
  const start = Date.now();
  const result = await withPhaseTimeout("test", 60_000, async () => "fast");
  const elapsed = Date.now() - start;
  assert.equal(result, "fast");
  assert.ok(elapsed < 1000, `expected prompt return, took ${elapsed}ms`);
});

// ── Env-driven configuration ──────────────────────────────────────────────

test("thinkTimeoutMs falls back to default when env var unset", () => {
  const prev = process.env.AGENT_TIMEOUTS_THINK_MS;
  delete process.env.AGENT_TIMEOUTS_THINK_MS;
  assert.equal(thinkTimeoutMs(), 90_000);
  if (prev !== undefined) process.env.AGENT_TIMEOUTS_THINK_MS = prev;
});

test("thinkTimeoutMs reads AGENT_TIMEOUTS_THINK_MS when set", () => {
  const prev = process.env.AGENT_TIMEOUTS_THINK_MS;
  process.env.AGENT_TIMEOUTS_THINK_MS = "12345";
  assert.equal(thinkTimeoutMs(), 12345);
  if (prev !== undefined) process.env.AGENT_TIMEOUTS_THINK_MS = prev;
  else delete process.env.AGENT_TIMEOUTS_THINK_MS;
});

test("replanTimeoutMs reads AGENT_TIMEOUTS_REPLAN_MS when set", () => {
  const prev = process.env.AGENT_TIMEOUTS_REPLAN_MS;
  process.env.AGENT_TIMEOUTS_REPLAN_MS = "67890";
  assert.equal(replanTimeoutMs(), 67890);
  if (prev !== undefined) process.env.AGENT_TIMEOUTS_REPLAN_MS = prev;
  else delete process.env.AGENT_TIMEOUTS_REPLAN_MS;
});

test("toolTimeoutMs uses per-tool override when set, falls back to default otherwise", () => {
  const prevTool = process.env.AGENT_TIMEOUTS_TOOL_MS;
  const prevWebFetch = process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH;

  process.env.AGENT_TIMEOUTS_TOOL_MS = "30000";
  process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH = "60000";
  assert.equal(toolTimeoutMs("web_fetch"), 60000);   // override wins
  assert.equal(toolTimeoutMs("file_read"), 30000);   // falls through to default

  if (prevTool !== undefined) process.env.AGENT_TIMEOUTS_TOOL_MS = prevTool;
  else delete process.env.AGENT_TIMEOUTS_TOOL_MS;
  if (prevWebFetch !== undefined) process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH = prevWebFetch;
  else delete process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH;
});

test("toolTimeoutMs ignores invalid override (NaN / 0 / negative) and falls through", () => {
  const prevTool = process.env.AGENT_TIMEOUTS_TOOL_MS;
  const prevWebFetch = process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH;

  process.env.AGENT_TIMEOUTS_TOOL_MS = "30000";
  for (const bad of ["abc", "0", "-5", ""]) {
    process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH = bad;
    assert.equal(toolTimeoutMs("web_fetch"), 30000, `bad=${JSON.stringify(bad)}`);
  }

  if (prevTool !== undefined) process.env.AGENT_TIMEOUTS_TOOL_MS = prevTool;
  else delete process.env.AGENT_TIMEOUTS_TOOL_MS;
  if (prevWebFetch !== undefined) process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH = prevWebFetch;
  else delete process.env.AGENT_TIMEOUTS_PER_TOOL_MS_WEB_FETCH;
});
