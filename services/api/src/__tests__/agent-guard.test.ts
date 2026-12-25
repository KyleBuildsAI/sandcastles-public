/**
 * v1.4.2 - agent-guard tests.
 *
 * Pure unit coverage of effectiveCaps + checkGuards. The runner-side
 * routing of guard.blockedReason → setTaskBlocked is validated live in
 * Phase 3 verification (separate from this file's scope).
 *
 * What this file locks:
 *   1. effectiveCaps combines base + extension for steps, cost, AND
 *      duration - the v1.4.2 addition.
 *   2. effectiveCaps with NULL max_duration_seconds returns NULL (legacy
 *      rows have no cap).
 *   3. checkGuards trips duration_cap when elapsed >= max_duration_seconds.
 *   4. checkGuards trips duration_cap based on the EFFECTIVE cap
 *      (base + extension), not the base alone - so a Continue extension
 *      successfully restores forward progress.
 *   5. checkGuards does NOT trip duration_cap when run.started_at is null
 *      (run hasn't started; clock hasn't started either).
 *   6. checkGuards does NOT trip duration_cap when max_duration_seconds
 *      is null (legacy / no-cap path).
 *   7. checkGuards emits an "approaching cap" warning at 80%.
 *   8. The 5-minute lower bound and 4-hour upper bound are not enforced
 *      here - that's the route-layer's job. checkGuards trusts whatever
 *      the DB row says.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { checkGuards, effectiveCaps } from "../lib/agents/agent-guard.js";
import type { AgentRun, AgentDefinition } from "../lib/agents/types.js";

// ── Fixture helpers ──────────────────────────────────────────────────

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "agent-fixture",
    name: "fixture",
    slug: "fixture",
    description: null,
    system_prompt: "",
    goal_template: null,
    assistant_id: "general",
    model: null,
    max_iterations: 50,
    max_cost_usd: 5,
    timeout_minutes: 60,
    tools: [],
    config: {},
    is_template: false,
    enabled: true,
    created_at: "2026-05-02T00:00:00Z",
    updated_at: "2026-05-02T00:00:00Z",
    ...overrides,
  };
}

function makeRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: "run-fixture",
    agent_id: "agent-fixture",
    task_id: null,
    goal: "test",
    status: "running",
    current_step: 0,
    total_steps: 0,
    plan: null,
    result: null,
    error: null,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    context: {},
    max_duration_seconds: 3600,
    // Migration 061: per-run override of agent.max_iterations / agent.max_cost_usd.
    // NULL = "use agent default", which is the default for legacy and most
    // dialog-driven runs that don't customize.
    max_iterations: null,
    max_cost_usd: null,
    started_at: new Date().toISOString(),
    paused_at: null,
    completed_at: null,
    // Migration 062 - pause-aware active-elapsed accounting.
    total_paused_seconds: 0,
    created_at: "2026-05-02T00:00:00Z",
    updated_at: "2026-05-02T00:00:00Z",
    ...overrides,
  } as AgentRun & { total_paused_seconds: number };
}

// ── 1. effectiveCaps combines base + extensions ──────────────────────

test("(1) effectiveCaps adds extend_steps / extend_cost / extend_duration_seconds", () => {
  const agent = makeAgent({ max_iterations: 50, max_cost_usd: 5 });
  const run = makeRun({
    max_duration_seconds: 1800,
    context: { extend_steps: 10, extend_cost: 2, extend_duration_seconds: 600 },
  });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 60);
  assert.equal(caps.maxCost, 7);
  assert.equal(caps.maxDurationSeconds, 2400);
});

test("(1b) effectiveCaps returns base values when no extensions are recorded", () => {
  const agent = makeAgent();
  const run = makeRun({ max_duration_seconds: 3600, context: {} });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 50);
  assert.equal(caps.maxCost, 5);
  assert.equal(caps.maxDurationSeconds, 3600);
});

// ── 2. NULL base = no cap ────────────────────────────────────────────

test("(2) effectiveCaps returns NULL maxDurationSeconds when run.max_duration_seconds is null", () => {
  const run = makeRun({ max_duration_seconds: null, context: { extend_duration_seconds: 999 } });
  const caps = effectiveCaps(run, makeAgent());
  assert.equal(caps.maxDurationSeconds, null,
    "Legacy rows with NULL base must stay NULL even when extension is recorded - extension on top of 'no cap' is meaningless.");
});

// ── 3. checkGuards trips duration_cap at threshold ───────────────────

test("(3) checkGuards trips duration_cap when elapsed >= max_duration_seconds", () => {
  const startedTwoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const run = makeRun({ max_duration_seconds: 3600, started_at: startedTwoHoursAgo });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, false);
  assert.equal(guard.blockedReason, "duration_cap");
  assert.match(guard.reason ?? "", /60 minutes/);
  assert.equal(guard.askUser, undefined,
    "duration_cap is a Blocked path, not the askUser/awaiting_input path - they must not collide.");
  assert.ok(guard.blockedMetadata, "duration_cap should attach metadata for the BlockedReport");
  assert.equal((guard.blockedMetadata as { max_duration_seconds: number }).max_duration_seconds, 3600);
});

// ── 4. Effective cap includes extension ──────────────────────────────

test("(4) checkGuards uses effective cap (base + extension), not base alone", () => {
  // Started 65 minutes ago; base cap 60 minutes (would trip); extension
  // adds 30 minutes → effective 90 minutes → still under cap.
  const started65MinAgo = new Date(Date.now() - 65 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: started65MinAgo,
    context: { extend_duration_seconds: 1800 },
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true,
    "After a Continue extension the run must be allowed to make forward progress until the new effective cap.");
});

test("(4b) checkGuards still trips when elapsed exceeds even the extended cap", () => {
  // Started 100 minutes ago; base 60 + extension 30 = 90 effective; trip.
  const started100MinAgo = new Date(Date.now() - 100 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: started100MinAgo,
    context: { extend_duration_seconds: 1800 },
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, false);
  assert.equal(guard.blockedReason, "duration_cap");
  assert.match(guard.reason ?? "", /90 minutes/,
    "Reason should reference the EFFECTIVE cap (90 min), not the base cap (60 min).");
});

// ── 5. No started_at → no duration check ─────────────────────────────

test("(5) checkGuards does not check duration when run.started_at is null", () => {
  const run = makeRun({ max_duration_seconds: 60, started_at: null });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true);
  assert.equal(guard.blockedReason, undefined);
});

// ── 6. NULL cap → no duration check ──────────────────────────────────

test("(6) checkGuards does not trip duration_cap when run.max_duration_seconds is null", () => {
  const startedAgesAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const run = makeRun({ max_duration_seconds: null, started_at: startedAgesAgo });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true,
    "Legacy rows with NULL max_duration_seconds must bypass the duration check entirely.");
});

// ── 7. Approaching-cap warning at 80% ────────────────────────────────

test("(7) checkGuards emits approaching warning between 80% and 100% of the cap", () => {
  // Started 50 min ago, cap 60 min → 83% elapsed → warning, still allowed.
  const started50MinAgo = new Date(Date.now() - 50 * 60 * 1000).toISOString();
  const run = makeRun({ max_duration_seconds: 3600, started_at: started50MinAgo });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true);
  assert.match(guard.warning ?? "", /minutes of active runtime remaining/);
});

// ── 9. Active-elapsed (pause-aware) duration cap (v1.5) ──────────────

test("(9) duration cap uses ACTIVE elapsed, not wall-clock - long pause does NOT trip", () => {
  // Started 2 hours ago wall-clock, but 119 of those minutes were
  // paused. Active runtime = 1 minute. Cap = 60 minutes. Must NOT trip.
  const startedTwoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: startedTwoHoursAgo,
    total_paused_seconds: 119 * 60, // 119 minutes paused
    status: "running",
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true,
    "1 minute of active runtime under a 60-minute cap must not trip duration_cap (regression: pre-v1.5 wall-clock guard).");
  assert.equal(guard.blockedReason, undefined);
});

test("(9b) duration cap trips when ACTIVE elapsed crosses the cap", () => {
  // Started 90 minutes ago, paused 10 minutes → 80 active minutes.
  // Cap 60 → trip.
  const started90MinAgo = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: started90MinAgo,
    total_paused_seconds: 10 * 60,
    status: "running",
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, false);
  assert.equal(guard.blockedReason, "duration_cap");
  assert.match(guard.reason ?? "", /active runtime limit/, "copy must say 'active runtime limit', not 'wall-clock budget'");
});

test("(9c) when paused, the guard freezes elapsed at paused_at (does not tick during pause)", () => {
  // Started 2 hours ago, paused 90 minutes ago, has not yet recorded
  // total_paused_seconds (only stamped on resume per migration 062).
  // Active = paused_at - started_at = 30 minutes. Cap = 60 → no trip.
  const startedTwoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const pausedNinetyMinAgo = new Date(Date.now() - 90 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: startedTwoHoursAgo,
    paused_at: pausedNinetyMinAgo,
    status: "awaiting_input",
    total_paused_seconds: 0,
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true,
    "Paused run with 30 min active under a 60 min cap must not trip - paused_at freezes the active counter.");
});

test("(9d) reproduces the reported bug - 1m 29s active under 1h cap should not trip", () => {
  // The exact scenario from the bug report.
  const started65MinAgo = new Date(Date.now() - 65 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,           // 60 minutes
    started_at: started65MinAgo,
    total_paused_seconds: (65 * 60) - 89, // active = 89 seconds
    status: "running",
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true,
    "Run with 1m29s active runtime under a 60-min cap must NOT trip duration_cap.");
});

test("(9e) approaching warning copy uses the new active-runtime phrasing", () => {
  const started50MinAgo = new Date(Date.now() - 50 * 60 * 1000).toISOString();
  const run = makeRun({
    max_duration_seconds: 3600,
    started_at: started50MinAgo,
    total_paused_seconds: 0,
    status: "running",
  });
  const guard = checkGuards(run, makeAgent());
  assert.equal(guard.allowed, true);
  assert.match(guard.warning ?? "", /active runtime/);
});

// ── 8. Migration 061: per-run override beats agent default ───────────

test("(8) effectiveCaps uses run.max_iterations when set, ignoring agent default", () => {
  const agent = makeAgent({ max_iterations: 50, max_cost_usd: 5 });
  const run = makeRun({ max_iterations: 3, max_cost_usd: null });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 3, "per-run override (3) must win over agent default (50)");
  assert.equal(caps.maxCost, 5, "max_cost falls back to agent default when run override is null");
});

test("(8b) effectiveCaps uses run.max_cost_usd when set, ignoring agent default", () => {
  const agent = makeAgent({ max_iterations: 50, max_cost_usd: 5 });
  const run = makeRun({ max_iterations: null, max_cost_usd: 0.25 });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 50);
  assert.equal(caps.maxCost, 0.25, "per-run override ($0.25) must win over agent default ($5)");
});

test("(8c) effectiveCaps falls back to agent defaults when both run overrides are null", () => {
  const agent = makeAgent({ max_iterations: 42, max_cost_usd: 7.5 });
  const run = makeRun({ max_iterations: null, max_cost_usd: null });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 42);
  assert.equal(caps.maxCost, 7.5);
});

test("(8d) extend_steps stacks on top of per-run override, NOT agent default", () => {
  // User started run with max=3 (override). Hit cap, clicked Continue
  // (+10 steps). Effective cap should be 3+10=13, not 50+10=60.
  const agent = makeAgent({ max_iterations: 50, max_cost_usd: 5 });
  const run = makeRun({
    max_iterations: 3,
    max_cost_usd: 0.25,
    context: { extend_steps: 10, extend_cost: 0.5 },
  });
  const caps = effectiveCaps(run, agent);
  assert.equal(caps.maxIter, 13, "extension stacks on the override base, not the agent default");
  assert.equal(caps.maxCost, 0.75);
});

test("(8e) checkGuards trips on per-run step override at the user's chosen low limit", () => {
  // User set max_iterations=3 via dialog. Run reaches step 3 → askUser pause.
  const agent = makeAgent({ max_iterations: 50 });
  const run = makeRun({ max_iterations: 3, current_step: 3 });
  const guard = checkGuards(run, agent);
  assert.equal(guard.allowed, false);
  assert.equal(guard.askUser, true);
  assert.match(guard.reason ?? "", /Reached 3 steps/, "Stop reason must reference the user's chosen cap (3), not the agent default (50)");
});

test("(8f) checkGuards trips on per-run cost override at the user's chosen low limit", () => {
  // User set max_cost_usd=0.25 via dialog. Run accumulated $0.25 cost.
  const agent = makeAgent({ max_cost_usd: 5 });
  const run = makeRun({ max_cost_usd: 0.25, cost_usd: 0.25 });
  const guard = checkGuards(run, agent);
  assert.equal(guard.allowed, false);
  assert.equal(guard.askUser, true);
  assert.match(guard.reason ?? "", /\$0\.25/, "Stop reason must reference the user's chosen cap ($0.25), not the agent default ($5)");
});

// ── 8. Step / cost paths still use askUser, not blockedReason ────────

test("(8) checkGuards step-cap path keeps the existing askUser shape (regression guard)", () => {
  const run = makeRun({ current_step: 50 }); // base maxIter=50 from agent fixture
  const guard = checkGuards(run, makeAgent({ max_iterations: 50 }));
  assert.equal(guard.allowed, false);
  assert.equal(guard.askUser, true);
  assert.equal(guard.blockedReason, undefined,
    "Step cap continues to use the awaiting_input/Continue path - not the new Blocked path.");
});

test("(8b) checkGuards cost-cap path keeps the existing askUser shape", () => {
  const run = makeRun({ cost_usd: 5 });
  const guard = checkGuards(run, makeAgent({ max_cost_usd: 5 }));
  assert.equal(guard.allowed, false);
  assert.equal(guard.askUser, true);
  assert.equal(guard.blockedReason, undefined);
});
