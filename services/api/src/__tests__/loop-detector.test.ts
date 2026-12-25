/**
 * v1.4.0 Phase E - loop detector unit tests.
 *
 * Pure tests on lib/agents/loop-detector.ts. No mocks needed for the
 * action / chain / parse / cosine detectors. The semantic detector
 * takes an injected embed function so tests pass deterministic
 * vectors without touching pgvector or LLMs.
 *
 * Locks the contract for all four detectors:
 *   action_loop: same hash within plan item → fires after 2nd occurrence
 *   chain_loop:  N's action signature == N-1's → fires
 *   semantic_loop: pairwise cosine across last 3 thoughts > threshold
 *   parse_loop:  consecutive parse fails ≥ threshold
 * Plus the helpers: actionSignature, normalizedArgShape, errorClass,
 * cosineSimilarity, isParseFailure.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  detectActionLoop, detectChainLoop, detectSemanticLoop,
  detectParseLoop, isParseFailure,
  actionSignature, normalizedArgShape, errorClass, cosineSimilarity,
  extractInnerThought,
} from "../lib/agents/loop-detector.js";
import type { AgentStep, AgentAction } from "../lib/agents/types.js";

function step(p: Partial<AgentStep>): AgentStep {
  return {
    id: p.id ?? "id",
    run_id: p.run_id ?? "run-1",
    step_number: p.step_number ?? 0,
    phase: p.phase ?? "think",
    thought: p.thought ?? null,
    action: p.action ?? null,
    observation: p.observation ?? null,
    plan_diff: p.plan_diff ?? null,
    status: p.status ?? "completed",
    tokens_in: 0, tokens_out: 0, cost_usd: 0,
    duration_ms: null, error: null,
    created_at: new Date().toISOString(),
    // Migration 064 fixture defaults - non-LLM steps default to no
    // model + fallback_used=false. Tests that need specific values
    // override via the partial-step pattern.
    model: p.model ?? null,
    fallback_used: p.fallback_used ?? false,
  };
}

function actStep(n: number, action: AgentAction): AgentStep {
  return step({ step_number: n, phase: "act", action });
}
function observeStep(n: number, observation: string): AgentStep {
  return step({ step_number: n, phase: "observe", observation, status: observation.startsWith("Error:") ? "failed" : "completed" });
}
function thinkStep(n: number, thought: string): AgentStep {
  return step({ step_number: n, phase: "think", thought, status: "completed" });
}

// ── normalizedArgShape ───────────────────────────────────────────────────

test("normalizedArgShape: collapses different string values to same shape", () => {
  assert.equal(normalizedArgShape({ query: "abc" }), normalizedArgShape({ query: "different string" }));
  assert.equal(normalizedArgShape({ query: "x" }), "query=string");
});

test("normalizedArgShape: distinguishes different keys", () => {
  assert.notEqual(normalizedArgShape({ query: "x" }), normalizedArgShape({ url: "x" }));
});

test("normalizedArgShape: distinguishes types", () => {
  assert.notEqual(normalizedArgShape({ count: 5 }), normalizedArgShape({ count: "5" }));
});

test("normalizedArgShape: handles null/undefined/non-object", () => {
  assert.equal(normalizedArgShape(null), "");
  assert.equal(normalizedArgShape(undefined), "");
  assert.equal(normalizedArgShape("scalar"), "string");
});

test("normalizedArgShape: orders keys deterministically", () => {
  const a = normalizedArgShape({ b: 1, a: 2 });
  const b = normalizedArgShape({ a: 2, b: 1 });
  assert.equal(a, b);
});

// ── errorClass ────────────────────────────────────────────────────────────

test("errorClass: returns undefined for non-error observations", () => {
  assert.equal(errorClass("File written: 42 bytes"), undefined);
  assert.equal(errorClass(null), undefined);
  assert.equal(errorClass(""), undefined);
});

test("errorClass: extracts the message tail and lowercases", () => {
  assert.equal(errorClass("Error: Permission denied: tool foo"), "permission denied: tool foo");
});

test("errorClass: caps at 40 chars (UFC long-message case)", () => {
  const long = "Error: Something happened that is much longer than forty characters of detail";
  const ec = errorClass(long);
  assert.ok(ec);
  assert.ok((ec ?? "").length <= 40);
});

// ── actionSignature ───────────────────────────────────────────────────────

test("actionSignature: same tool + same arg shape + same error class → same sig", () => {
  const a: AgentAction = { type: "tool_call", tool: "web_search", args: { query: "abc" } };
  const b: AgentAction = { type: "tool_call", tool: "web_search", args: { query: "different" } };
  assert.equal(actionSignature(a, "permission denied"), actionSignature(b, "permission denied"));
});

test("actionSignature: different error_class → different sig", () => {
  const a: AgentAction = { type: "tool_call", tool: "web_fetch", args: { url: "x" } };
  assert.notEqual(actionSignature(a, "http 404"), actionSignature(a, "permission denied"));
});

test("actionSignature: errClass omitted → tool+shape only (used for chain_loop)", () => {
  const a: AgentAction = { type: "tool_call", tool: "web_fetch", args: { url: "x" } };
  assert.equal(actionSignature(a), "web_fetch|url=string");
});

test("actionSignature: null/missing → 'no-action'", () => {
  assert.equal(actionSignature(null), "no-action");
  assert.equal(actionSignature(undefined), "no-action");
});

// ── detectActionLoop ──────────────────────────────────────────────────────

test("detectActionLoop: same tool + same error twice in plan item → true (UFC pattern)", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_search", args: { query: "UFC events 2024" }, plan_item: "step-1" } as AgentAction),
    observeStep(3, "Error: Permission denied: assistant does not have access to tool 'web_search'"),
    actStep(5, { type: "tool_call", tool: "web_search", args: { query: "UFC fights different" }, plan_item: "step-1" } as AgentAction),
    observeStep(6, "Error: Permission denied: assistant does not have access to tool 'web_search'"),
  ];
  // Wire run_id & step_number sequencing for the observe-pair lookup
  steps[0].run_id = steps[1].run_id = steps[2].run_id = steps[3].run_id = "run-1";
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), true);
});

test("detectActionLoop: different plan items → not a loop", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "x" }, plan_item: "step-1" } as AgentAction),
    observeStep(3, "Error: HTTP 404"),
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "y" }, plan_item: "step-2" } as AgentAction),
    observeStep(6, "Error: HTTP 404"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), false);
  assert.equal(detectActionLoop(steps, "step-2"), false);
});

test("detectActionLoop: two successful calls with same arg shape → NOT a loop (v1.4.1 fix)", () => {
  // Pre-v1.4.1, this returned true ("repeat actions are suspicious").
  // The v1.4.1 buzzword verification proved that wrong: two
  // successful web_fetches on two distinct URLs (or two file_writes
  // for two distinct files) are legitimate progress. The detector
  // now requires an error class to fire - error-loop thrashing is
  // the actual failure mode it's here to catch.
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "file_write", args: { path: "a", content: "x" }, plan_item: "step-1" } as AgentAction),
    observeStep(3, "File written: a (1 byte)"),
    actStep(5, { type: "tool_call", tool: "file_write", args: { path: "b", content: "y" }, plan_item: "step-1" } as AgentAction),
    observeStep(6, "File written: b (1 byte)"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), false);
});

test("detectActionLoop: two successful web_fetches in one plan item → NOT a loop (the buzzword pattern)", () => {
  // The exact pattern from the v1.4.1 live verification: research
  // agent calls web_fetch on URL A, succeeds; then web_fetch on URL
  // B, succeeds. Pre-fix, action_loop fired and blocked the run.
  // Post-fix, both succeed and the agent continues.
  const steps: AgentStep[] = [
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "https://a.example/", source: "search_result", maxBytes: 15000 }, plan_item: "step-1" } as AgentAction),
    observeStep(6, "Long article content from A..."),
    actStep(8, { type: "tool_call", tool: "web_fetch", args: { url: "https://b.example/", source: "search_result", maxBytes: 15000 }, plan_item: "step-1" } as AgentAction),
    observeStep(9, "Long article content from B..."),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), false);
});

test("detectActionLoop: error-followed-by-success in one plan item → NOT a loop", () => {
  // Defensive: agent retries with same tool but different args, first
  // errors, second succeeds. Should NOT loop - first has error class,
  // second has none; signatures don't repeat.
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "https://x.example/", source: "search_result" }, plan_item: "step-1" } as AgentAction),
    observeStep(3, "Error: HTTP 404"),
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "https://y.example/", source: "search_result" }, plan_item: "step-1" } as AgentAction),
    observeStep(6, "Page content..."),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), false);
});

test("detectActionLoop: single occurrence → not a loop", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "x" }, plan_item: "step-1" } as AgentAction),
    observeStep(3, "Error: HTTP 404"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  assert.equal(detectActionLoop(steps, "step-1"), false);
});

test("detectActionLoop: missing planItemKey → no loop", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "x" } } as AgentAction),
  ];
  assert.equal(detectActionLoop(steps, null), false);
  assert.equal(detectActionLoop(steps, undefined), false);
});

// ── detectChainLoop ───────────────────────────────────────────────────────

test("detectChainLoop: same tool + same error class twice in a row → true (v1.4.1 contract)", () => {
  // Same tool, same arg shape, AND both produced the same error class.
  // Real error-loop thrashing across plan items.
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "a" } } as AgentAction),
    observeStep(3, "Error: HTTP 503 service unavailable"),
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "b" } } as AgentAction),
    observeStep(6, "Error: HTTP 503 service unavailable"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectChainLoop(steps), true);
});

test("detectChainLoop: two consecutive SUCCESSFUL same-shape calls → NOT a loop (v1.4.1 fix)", () => {
  // The buzzword pattern, parallel to the action_loop fix. Two
  // sequential web_fetches on distinct URLs, both succeed. Pre-fix,
  // chain_loop fired and blocked the run. Post-fix, both succeed and
  // the agent continues across plan items.
  const steps: AgentStep[] = [
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "https://a.example/", source: "search_result" } } as AgentAction),
    observeStep(6, "Article body for A..."),
    actStep(8, { type: "tool_call", tool: "web_fetch", args: { url: "https://b.example/", source: "search_result" } } as AgentAction),
    observeStep(9, "Article body for B..."),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectChainLoop(steps), false);
});

test("detectChainLoop: error followed by success → NOT a loop", () => {
  // Recovery pattern. First call errors, second call succeeds. Only
  // one signature has an error class; chain_loop should not fire.
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "a" } } as AgentAction),
    observeStep(3, "Error: HTTP 404"),
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "b" } } as AgentAction),
    observeStep(6, "Page content..."),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectChainLoop(steps), false);
});

test("detectChainLoop: same-tool same-error but DIFFERENT error class → NOT a loop", () => {
  // Two errors but they're different. Agent is making progress
  // (different failure modes), not stuck in a loop.
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "a" } } as AgentAction),
    observeStep(3, "Error: HTTP 404 not found"),
    actStep(5, { type: "tool_call", tool: "web_fetch", args: { url: "b" } } as AgentAction),
    observeStep(6, "Error: HTTP 503 service unavailable"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectChainLoop(steps), false);
});

test("detectChainLoop: different tools → false", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "a" } } as AgentAction),
    observeStep(3, "Error: HTTP 503"),
    actStep(5, { type: "tool_call", tool: "file_read", args: { path: "x" } } as AgentAction),
    observeStep(6, "Error: ENOENT"),
  ];
  steps[1].step_number = steps[0].step_number + 1;
  steps[3].step_number = steps[2].step_number + 1;
  assert.equal(detectChainLoop(steps), false);
});

test("detectChainLoop: only one act step → false", () => {
  const steps: AgentStep[] = [
    actStep(2, { type: "tool_call", tool: "web_fetch", args: { url: "a" } } as AgentAction),
  ];
  assert.equal(detectChainLoop(steps), false);
});

// ── cosineSimilarity ──────────────────────────────────────────────────────

test("cosineSimilarity: identical vectors → 1.0", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
});

test("cosineSimilarity: orthogonal → 0", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9);
});

test("cosineSimilarity: empty / mismatched lengths → 0", () => {
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([1, 2], [1, 2, 3]), 0);
});

test("cosineSimilarity: zero vector → 0", () => {
  assert.equal(cosineSimilarity([0, 0, 0], [1, 1, 1]), 0);
});

// ── detectSemanticLoop ────────────────────────────────────────────────────

test("detectSemanticLoop: 3 nearly-identical thoughts → true", async () => {
  const steps: AgentStep[] = [
    thinkStep(1, "I should retry web_search since it should be available"),
    thinkStep(3, "I should retry web_search since it should be available"),
    thinkStep(5, "I should retry web_search since it should be available"),
  ];
  // Mock embed: any string returns the same vector
  const embed = async () => [1, 0, 0];
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), true);
});

test("detectSemanticLoop: orthogonal thoughts → false", async () => {
  const steps: AgentStep[] = [
    thinkStep(1, "alpha"),
    thinkStep(3, "beta"),
    thinkStep(5, "gamma"),
  ];
  const embeds: Record<string, number[]> = {
    alpha: [1, 0, 0], beta: [0, 1, 0], gamma: [0, 0, 1],
  };
  const embed = async (t: string) => embeds[t] ?? null;
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), false);
});

test("detectSemanticLoop: fewer than 3 think blocks → false", async () => {
  const steps: AgentStep[] = [
    thinkStep(1, "x"),
    thinkStep(3, "x"),
  ];
  const embed = async () => [1, 0, 0];
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), false);
});

test("detectSemanticLoop: embed returns null → fail-soft (no loop)", async () => {
  const steps: AgentStep[] = [
    thinkStep(1, "x"), thinkStep(3, "x"), thinkStep(5, "x"),
  ];
  const embed = async () => null;
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), false);
});

test("detectSemanticLoop: only the LAST 3 think blocks count", async () => {
  // 5 thoughts; first 3 are similar, last 3 are not (#3, #4, #5 differ).
  const steps: AgentStep[] = [
    thinkStep(1, "same"), thinkStep(3, "same"), thinkStep(5, "same"),
    thinkStep(7, "different-1"), thinkStep(9, "different-2"),
  ];
  const v: Record<string, number[]> = {
    same: [1, 0, 0],
    "different-1": [0, 1, 0],
    "different-2": [0, 0, 1],
  };
  const embed = async (t: string) => v[t] ?? null;
  // Last 3: "same" (steps 5), "different-1", "different-2" - orthogonal
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), false);
});

// ── extractInnerThought (Phase G fix for the JSON envelope) ──────────────

test("extractInnerThought: plain-text legacy row passes through", () => {
  assert.equal(extractInnerThought("just thinking about it"), "just thinking about it");
});

test("extractInnerThought: valid envelope returns inner thought", () => {
  const wrapped = JSON.stringify({ summary: "doing X", thought: "the actual reasoning" });
  assert.equal(extractInnerThought(wrapped), "the actual reasoning");
});

test("extractInnerThought: malformed JSON falls back to literal string", () => {
  assert.equal(extractInnerThought('{"summary":"unterminated'), '{"summary":"unterminated');
});

test("extractInnerThought: empty / null / undefined → empty string", () => {
  assert.equal(extractInnerThought(""), "");
  assert.equal(extractInnerThought(null), "");
  assert.equal(extractInnerThought(undefined), "");
});

test("extractInnerThought: object with no thought field falls back to literal", () => {
  const wrapped = JSON.stringify({ summary: "only summary" });
  assert.equal(extractInnerThought(wrapped), wrapped);
});

// ── Phase G acceptance: semantic_loop must compare inner content, not envelope ─

test("detectSemanticLoop: identical envelope wrappers + DIFFERENT inner thoughts → not a loop", async () => {
  // Same JSON wrapper structure, but the inner reasoning is genuinely
  // different. The pre-Phase-G code would have embedded the whole
  // envelope and seen the wrappers' similarity, producing a false
  // positive. Post-fix, the embedding only sees the inner text.
  const steps: AgentStep[] = [
    thinkStep(1, JSON.stringify({ summary: "step a", thought: "alpha - investigate first source" })),
    thinkStep(3, JSON.stringify({ summary: "step b", thought: "beta - try a different approach" })),
    thinkStep(5, JSON.stringify({ summary: "step c", thought: "gamma - pivot to a third tactic" })),
  ];
  // Embedding mock: returns distinct vectors per inner text.
  const inner: Record<string, number[]> = {
    "alpha - investigate first source": [1, 0, 0],
    "beta - try a different approach": [0, 1, 0],
    "gamma - pivot to a third tactic": [0, 0, 1],
  };
  let envelopeSeen = false;
  const embed = async (t: string) => {
    if (t.startsWith("{")) envelopeSeen = true; // catch regression - should never see envelope
    return inner[t] ?? null;
  };
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), false);
  assert.equal(envelopeSeen, false, "embedding should receive only the inner thought, not the envelope");
});

test("detectSemanticLoop: identical inner thoughts inside envelopes → IS a loop", async () => {
  // Each step has a different `summary` (would make envelope text
  // diverge slightly) but the inner reasoning is identical. After
  // peeling, the embeds collapse to the same vector. Loop fires.
  const steps: AgentStep[] = [
    thinkStep(1, JSON.stringify({ summary: "search summary 1", thought: "I should retry web_search since it should be available" })),
    thinkStep(3, JSON.stringify({ summary: "search summary 2", thought: "I should retry web_search since it should be available" })),
    thinkStep(5, JSON.stringify({ summary: "search summary 3", thought: "I should retry web_search since it should be available" })),
  ];
  const embed = async (t: string) => {
    // Distinct vector per unique inner text. Should be the SAME vector
    // for all 3 since inner is identical.
    if (t === "I should retry web_search since it should be available") return [1, 0, 0];
    return null;
  };
  assert.equal(await detectSemanticLoop(steps, embed, 0.85), true);
});

// ── parse_loop helpers ────────────────────────────────────────────────────

test("detectParseLoop: counter ≥ threshold → true", () => {
  assert.equal(detectParseLoop(3, 3), true);
  assert.equal(detectParseLoop(4, 3), true);
  assert.equal(detectParseLoop(2, 3), false);
});

test("isParseFailure: matches the planner's parseJson throw shape", () => {
  assert.equal(isParseFailure(new Error("Failed to parse JSON from LLM response (5808 chars)")), true);
  assert.equal(isParseFailure(new Error("network error")), false);
  assert.equal(isParseFailure("Failed to parse JSON foo"), true);
  assert.equal(isParseFailure(null), false);
});

// ─────────────────────────────────────────────────────────────────────────
// v1.5 - Staged semantic_loop response (evaluateSemanticLoop)
// Six cases per the builder prompt. Each test constructs raw embeddings
// + per-run state directly, since evaluateSemanticLoop is pure.
// ─────────────────────────────────────────────────────────────────────────
import {
  evaluateSemanticLoop, hasFreshEvidence, newSemanticLoopState,
  type SemanticLoopConfig,
} from "../lib/agents/loop-detector.js";

const baseCfg: SemanticLoopConfig = {
  enabled: true,
  window: 5,
  warnThreshold: 0.92,
  hardThreshold: 0.97,
  freshEvidenceBypass: true,
  maxNudges: 2,
  maxBlocksFromLoopAlone: 1,
  modelSwapEnabled: true,
};

// 4 dissimilar vectors then 1 similar to step 1. Pairwise max should
// stay below the warn threshold for orthogonal vectors.
function dissimilarThenOneClose(): number[][] {
  return [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
    [0.95, 0.05, 0, 0], // high-ish vs vec 0 only; pairwise others stay 0
  ];
}

// 5 highly similar vectors - pairwise sim > 0.92 across the board
// 5 vectors whose pairwise cosine sits cleanly between warn (0.92)
// and hard (0.97). Each pair = 16/17 ≈ 0.9412 by construction:
// shared direction (4 in dim 0) + a unique 1 in its own orthogonal
// dimension. Mean and max both ≈ 0.9412 - warn band trips, hard
// fast-track stays clear, exercises the Stage 2→3→4 path.
function fiveSimilar(): number[][] {
  return [
    [4, 1, 0, 0, 0, 0],
    [4, 0, 1, 0, 0, 0],
    [4, 0, 0, 1, 0, 0],
    [4, 0, 0, 0, 1, 0],
    [4, 0, 0, 0, 0, 1],
  ];
}

test("(staged-1) window of 5 with 4 dissimilar + 1 fresh → no trigger", () => {
  const state = newSemanticLoopState();
  const ev = evaluateSemanticLoop(dissimilarThenOneClose(), false, state, baseCfg);
  // Single tight pair (vec 4 ≈ vec 0) gives max sim ~0.999 but mean
  // is dragged down by the 9 dissimilar pairs. Warn band uses MEAN
  // by design (consistent reasoning, not single-pair repetition), so
  // the evaluator stays at Stage 0. Don't assert on max here - the
  // load-bearing contract is "no escalation."
  assert.equal(ev.stage, 0);
  assert.equal(ev.action, "none");
  assert.ok(ev.meanSimilarity <= baseCfg.warnThreshold, `expected mean sim ≤ warn, got ${ev.meanSimilarity}`);
});

test("(staged-2) 5 highly similar, no fresh evidence → Stage 2 nudge → 3 steer → 4 swap", () => {
  const state = newSemanticLoopState();

  const ev1 = evaluateSemanticLoop(fiveSimilar(), false, state, baseCfg);
  assert.equal(ev1.stage, 2);
  assert.equal(ev1.action, "nudge");
  // Runner increments nudgesIssued on Stage 2/3 fire - simulate.
  state.nudgesIssued++;
  state.escalationHistory.push({ step: 1, stage: ev1.stage, similarity: ev1.maxSimilarity, threshold: ev1.threshold, freshEvidence: ev1.freshEvidence, action: ev1.action });

  const ev2 = evaluateSemanticLoop(fiveSimilar(), false, state, baseCfg);
  assert.equal(ev2.stage, 3);
  assert.equal(ev2.action, "steer");
  state.nudgesIssued++;
  state.escalationHistory.push({ step: 2, stage: ev2.stage, similarity: ev2.maxSimilarity, threshold: ev2.threshold, freshEvidence: ev2.freshEvidence, action: ev2.action });

  const ev3 = evaluateSemanticLoop(fiveSimilar(), false, state, baseCfg);
  assert.equal(ev3.stage, 4);
  assert.equal(ev3.action, "model_swap");
});

test("(staged-3) tool call in window → Stage 1 silent only, no escalation", () => {
  const state = newSemanticLoopState();
  // Same highly-similar embeddings, but freshEvidence=true (tool call landed).
  const ev = evaluateSemanticLoop(fiveSimilar(), true, state, baseCfg);
  assert.equal(ev.stage, 1);
  assert.equal(ev.action, "silent");
  assert.equal(state.nudgesIssued, 0, "no nudge issued on silent");
});

test("(staged-3b) hasFreshEvidence: tool call in window returns true", () => {
  const steps: AgentStep[] = [
    step({ step_number: 1, phase: "think", thought: "thinking" }),
    step({ step_number: 2, phase: "act", action: { type: "tool_call", tool: "web_search", args: { q: "x" } } as AgentAction }),
    step({ step_number: 3, phase: "observe", observation: "got results" }),
    step({ step_number: 4, phase: "think", thought: "thinking again" }),
  ];
  assert.equal(hasFreshEvidence(steps, 5), true);
});

test("(staged-3c) hasFreshEvidence: window of 5 think-only steps returns false", () => {
  const steps: AgentStep[] = [
    step({ step_number: 1, phase: "think", thought: "a" }),
    step({ step_number: 2, phase: "think", thought: "b" }),
    step({ step_number: 3, phase: "think", thought: "c" }),
    step({ step_number: 4, phase: "think", thought: "d" }),
    step({ step_number: 5, phase: "think", thought: "e" }),
  ];
  assert.equal(hasFreshEvidence(steps, 5), false);
});

test("(staged-4) Stage 4 swap with model_swap disabled → skips to Stage 5 block", () => {
  const cfg: SemanticLoopConfig = { ...baseCfg, modelSwapEnabled: false };
  const state = newSemanticLoopState();
  // Burn the nudge budget.
  state.nudgesIssued = baseCfg.maxNudges;
  const ev = evaluateSemanticLoop(fiveSimilar(), false, state, cfg);
  assert.equal(ev.stage, 5);
  assert.equal(ev.action, "block");
});

test("(staged-4b) hard-threshold fast-track: model swap fires once, then block", () => {
  const veryClose: number[][] = [
    [1, 0, 0], [0.999, 0.001, 0], [0.998, 0.002, 0],
    [0.997, 0.003, 0], [0.996, 0.004, 0],
  ];
  const state = newSemanticLoopState();

  const ev1 = evaluateSemanticLoop(veryClose, false, state, baseCfg);
  assert.equal(ev1.stage, 4, "first hard-threshold hit fires Stage 4 swap");
  assert.equal(ev1.action, "model_swap");
  state.modelSwapsTriggered++;

  // Same hard-threshold input, swap budget exhausted → Stage 5.
  const ev2 = evaluateSemanticLoop(veryClose, false, state, baseCfg);
  assert.equal(ev2.stage, 5);
  assert.equal(ev2.action, "block");
});

test("(staged-5) after Stage 5 block-budget hit, further fires degrade to silent", () => {
  const state = newSemanticLoopState();
  // Pre-seed: one block already happened. maxBlocksFromLoopAlone=1 in baseCfg.
  state.escalationHistory.push({
    step: 5, stage: 5, similarity: 0.99, threshold: 0.97, freshEvidence: false, action: "block",
  });
  state.modelSwapsTriggered = 1;
  const veryClose: number[][] = [
    [1, 0], [0.999, 0.001], [0.998, 0.002], [0.997, 0.003], [0.996, 0.004],
  ];
  const ev = evaluateSemanticLoop(veryClose, false, state, baseCfg);
  assert.equal(ev.action, "silent", "block budget exhausted → degrade to silent");
});

test("(staged-6) newSemanticLoopState resets all counters", () => {
  const fresh = newSemanticLoopState();
  assert.equal(fresh.nudgesIssued, 0);
  assert.equal(fresh.modelSwapsTriggered, 0);
  assert.equal(fresh.lastTriggerStep, null);
  assert.deepEqual(fresh.escalationHistory, []);
});

test("(staged-7) below warn threshold → Stage 0 even with full window", () => {
  const cfg = baseCfg;
  const state = newSemanticLoopState();
  const orthogonal: number[][] = [
    [1, 0, 0, 0, 0],
    [0, 1, 0, 0, 0],
    [0, 0, 1, 0, 0],
    [0, 0, 0, 1, 0],
    [0, 0, 0, 0, 1],
  ];
  const ev = evaluateSemanticLoop(orthogonal, false, state, cfg);
  assert.equal(ev.stage, 0);
  assert.equal(ev.maxSimilarity, 0);
});

test("(staged-8) detector disabled → never fires", () => {
  const cfg: SemanticLoopConfig = { ...baseCfg, enabled: false };
  const state = newSemanticLoopState();
  const ev = evaluateSemanticLoop(fiveSimilar(), false, state, cfg);
  assert.equal(ev.stage, 0);
  assert.equal(ev.reason, "detector disabled");
});

// ─────────────────────────────────────────────────────────────────────────
// v1.5.x - Staged chain_loop response (evaluateChainLoop)
// Mirrors the semantic_loop staged tests. Pure: detector bool in,
// stage decision out. Runner is responsible for advancing state.
// ─────────────────────────────────────────────────────────────────────────
import { evaluateChainLoop, newChainLoopState, type ChainLoopConfig } from "../lib/agents/loop-detector.js";

const baseChainCfg: ChainLoopConfig = {
  enabled: true,
  maxNudges: 2,
  maxBlocksFromLoopAlone: 1,
  modelSwapEnabled: true,
};

test("(chain-1) detector false → no action regardless of state", () => {
  const state = newChainLoopState();
  const ev = evaluateChainLoop(false, state, baseChainCfg);
  assert.equal(ev.stage, 0);
  assert.equal(ev.action, "none");
});

test("(chain-2) first detection → Stage 2 nudge", () => {
  const state = newChainLoopState();
  const ev = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(ev.stage, 2);
  assert.equal(ev.action, "nudge");
});

test("(chain-3) staged escalation: nudge → steer → model_swap → block", () => {
  const state = newChainLoopState();

  const e1 = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(e1.action, "nudge");
  state.nudgesIssued++;
  state.escalationHistory.push({ step: 1, stage: e1.stage, action: e1.action, reason: e1.reason });

  const e2 = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(e2.action, "steer");
  state.nudgesIssued++;
  state.escalationHistory.push({ step: 2, stage: e2.stage, action: e2.action, reason: e2.reason });

  const e3 = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(e3.action, "model_swap");
  state.modelSwapsTriggered++;
  state.escalationHistory.push({ step: 3, stage: e3.stage, action: e3.action, reason: e3.reason });

  const e4 = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(e4.action, "block");
});

test("(chain-4) modelSwapEnabled=false → skips Stage 4, blocks at Stage 5", () => {
  const cfg: ChainLoopConfig = { ...baseChainCfg, modelSwapEnabled: false };
  const state = newChainLoopState();
  state.nudgesIssued = baseChainCfg.maxNudges; // budget burned
  const ev = evaluateChainLoop(true, state, cfg);
  assert.equal(ev.action, "block");
});

test("(chain-5) detector disabled → never fires", () => {
  const cfg: ChainLoopConfig = { ...baseChainCfg, enabled: false };
  const state = newChainLoopState();
  const ev = evaluateChainLoop(true, state, cfg);
  assert.equal(ev.action, "none");
});

test("(chain-6) block-budget exhausted → degrade to none (runaway protection)", () => {
  const state = newChainLoopState();
  state.nudgesIssued = baseChainCfg.maxNudges;
  state.modelSwapsTriggered = 1;
  state.escalationHistory.push({
    step: 5, stage: 5, action: "block", reason: "escalation exhausted",
  });
  const ev = evaluateChainLoop(true, state, baseChainCfg);
  assert.equal(ev.action, "none", "block budget hit → degrade to silent so we never block twice");
});

test("(chain-7) newChainLoopState resets all counters", () => {
  const fresh = newChainLoopState();
  assert.equal(fresh.nudgesIssued, 0);
  assert.equal(fresh.modelSwapsTriggered, 0);
  assert.equal(fresh.lastTriggerStep, null);
  assert.deepEqual(fresh.escalationHistory, []);
});
