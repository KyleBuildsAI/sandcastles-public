/**
 * Status-group helper tests (frontend module verified via Node test harness).
 *
 * The module lives in services/dashboard/src/lib but the helper is a
 * pure ESM file with no React deps, so we re-export it from a tiny
 * shim and run it through the existing Node test runner. Verifies:
 *
 *   - Every spec-listed RUNNING status returns isRunning=true / isPaused=false
 *   - Every spec-listed PAUSED status returns isPaused=true / isRunning=false
 *   - Every spec-listed TERMINAL status returns isTerminal=true,
 *     and neither running nor paused
 *   - Mutually exclusive: no status reports true for two buckets
 *   - lifecycle_phase="blocked" overrides everything (paused=true, running=false)
 *   - Pending is grouped with running (the regression that motivated this module)
 *   - Unknown statuses fall back to NOT-running, NOT-paused, NOT-terminal
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The helper lives in the dashboard package (no API runtime cost).
// Read + dynamically eval the TS source so we don't have to ship a
// tsconfig path mapping just for one shared util.
const here = dirname(fileURLToPath(import.meta.url));
const helperPath = resolve(here, "../../../dashboard/src/lib/agent-status-groups.ts");
const src = readFileSync(helperPath, "utf8");
// Strip TS type annotations + export keywords so the source is plain JS
// the eval'd module can return.
const js = src
  .replace(/:\s*ReadonlySet<string>/g, "")
  .replace(/:\s*StatusInputs\)/g, ")")
  .replace(/export interface StatusInputs[\s\S]*?^}/m, "")
  .replace(/^export\s+/gm, "")
  .replace(/:\s*string\s*\|\s*null\s*\|\s*undefined/g, "")
  .replace(/:\s*string\s*\|\s*null/g, "")
  .replace(/:\s*boolean/g, "")
  .replace(/:\s*string/g, "")
  .replace(/\?:/g, ":");
const factory = new Function(`${js}\nreturn { isRunningStatus, isPausedStatus, isTerminalStatus, RUNNING_STATUSES, PAUSED_STATUSES, TERMINAL_STATUSES };`);
const { isRunningStatus, isPausedStatus, isTerminalStatus } = factory();

const RUNNING = ["running", "active", "executing", "in_progress", "thinking", "tool_running", "resumed", "pending"];
const PAUSED = ["paused", "blocked", "needs_input", "awaiting_user", "awaiting_input", "waiting_for_user", "clarification_needed"];
const TERMINAL = ["completed", "failed", "cancelled", "stopped"];

test("(1) every spec-listed RUNNING status reports isRunning=true and isPaused=false", () => {
  for (const s of RUNNING) {
    assert.equal(isRunningStatus({ status: s }), true, `${s} should be running`);
    assert.equal(isPausedStatus({ status: s }), false, `${s} must not be paused`);
    assert.equal(isTerminalStatus({ status: s }), false, `${s} must not be terminal`);
  }
});

test("(2) every spec-listed PAUSED status reports isPaused=true and isRunning=false", () => {
  for (const s of PAUSED) {
    assert.equal(isPausedStatus({ status: s }), true, `${s} should be paused`);
    assert.equal(isRunningStatus({ status: s }), false, `${s} must not be running`);
    assert.equal(isTerminalStatus({ status: s }), false, `${s} must not be terminal`);
  }
});

test("(3) every spec-listed TERMINAL status reports isTerminal=true and neither running nor paused", () => {
  for (const s of TERMINAL) {
    assert.equal(isTerminalStatus({ status: s }), true, `${s} should be terminal`);
    assert.equal(isRunningStatus({ status: s }), false, `${s} must not be running`);
    assert.equal(isPausedStatus({ status: s }), false, `${s} must not be paused`);
  }
});

test("(4) lifecycle_phase=\"blocked\" overrides status (always paused, never running)", () => {
  for (const s of [...RUNNING, ...PAUSED, ...TERMINAL]) {
    assert.equal(isPausedStatus({ status: s, lifecycle_phase: "blocked" }), true,
      `${s} + blocked phase must report paused`);
    assert.equal(isRunningStatus({ status: s, lifecycle_phase: "blocked" }), false,
      `${s} + blocked phase must not report running`);
  }
});

test("(5) PENDING (the regression case) is grouped with running, not paused", () => {
  // The exact UX bug - pending was treated as not-running by the page
  // but as running by the transformer, so the user saw a "Running"
  // badge with a frozen amber timer. Both must agree now.
  assert.equal(isRunningStatus({ status: "pending" }), true);
  assert.equal(isPausedStatus({ status: "pending" }), false);
  assert.equal(isTerminalStatus({ status: "pending" }), false);
});

test("(6) unknown / null / undefined status reports false for all three buckets", () => {
  for (const s of ["", "weird_state", null, undefined]) {
    assert.equal(isRunningStatus({ status: s as never }), false);
    assert.equal(isPausedStatus({ status: s as never }), false);
    assert.equal(isTerminalStatus({ status: s as never }), false);
  }
});

test("(7) buckets are mutually exclusive across the entire spec vocabulary", () => {
  for (const s of [...RUNNING, ...PAUSED, ...TERMINAL]) {
    const r = isRunningStatus({ status: s });
    const p = isPausedStatus({ status: s });
    const t = isTerminalStatus({ status: s });
    const trueCount = [r, p, t].filter(Boolean).length;
    assert.equal(trueCount, 1, `${s} reports true for ${trueCount} buckets - must be exactly 1`);
  }
});

test("(8) PAUSED 'blocked' status alone (without lifecycle_phase) still reports paused", () => {
  assert.equal(isPausedStatus({ status: "blocked" }), true);
  assert.equal(isRunningStatus({ status: "blocked" }), false);
});
