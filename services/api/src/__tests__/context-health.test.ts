/**
 * Unit tests for computeContextHealth. Boundary-focused: thresholds
 * are inclusive on the lower bound of the next zone, so 25.0% is
 * yellow, not green.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeContextHealth,
  computeConversationHealth,
  computeToolDensity,
  computeSelfCorrection,
  computeDrift,
  DEFAULT_THRESHOLDS,
} from "../lib/context-health.js";

test("zero tokens → green at 0%", () => {
  const r = computeContextHealth({ tokensUsed: 0, contextWindow: 200_000 });
  assert.equal(r.state, "green");
  assert.equal(r.percentUsed, 0);
});

test("just below the green threshold (24.9%) → green", () => {
  const r = computeContextHealth({ tokensUsed: 24_900, contextWindow: 100_000 });
  assert.equal(r.state, "green");
});

test("exactly at the green threshold (25.0%) → yellow", () => {
  const r = computeContextHealth({ tokensUsed: 25_000, contextWindow: 100_000 });
  assert.equal(r.state, "yellow");
});

test("just below the yellow threshold (59.9%) → yellow", () => {
  const r = computeContextHealth({ tokensUsed: 59_900, contextWindow: 100_000 });
  assert.equal(r.state, "yellow");
});

test("exactly at the yellow threshold (60.0%) → red", () => {
  const r = computeContextHealth({ tokensUsed: 60_000, contextWindow: 100_000 });
  assert.equal(r.state, "red");
});

test("tokens exceeding window → percentUsed clamped to 100, state red", () => {
  const r = computeContextHealth({ tokensUsed: 500_000, contextWindow: 100_000 });
  assert.equal(r.percentUsed, 100);
  assert.equal(r.state, "red");
});

test("same percentage on small and large windows → identical state", () => {
  const small = computeContextHealth({ tokensUsed: 50_000, contextWindow: 100_000 });
  const large = computeContextHealth({ tokensUsed: 500_000, contextWindow: 1_000_000 });
  assert.equal(small.state, large.state);
  assert.equal(small.percentUsed, large.percentUsed);
});

test("override raises green threshold so 30% becomes green", () => {
  const r = computeContextHealth({
    tokensUsed: 30_000,
    contextWindow: 100_000,
    overrides: { green: 50 },
  });
  assert.equal(r.state, "green");
});

test("partial overrides only replace named thresholds", () => {
  const r = computeContextHealth({
    tokensUsed: 30_000,
    contextWindow: 100_000,
    overrides: { yellow: 90 },
  });
  assert.equal(r.thresholds.green, DEFAULT_THRESHOLDS.green);
  assert.equal(r.thresholds.yellow, 90);
  assert.equal(r.thresholds.red, DEFAULT_THRESHOLDS.red);
});

test("zero or negative context window does not divide by zero", () => {
  const r = computeContextHealth({ tokensUsed: 100, contextWindow: 0 });
  assert.ok(Number.isFinite(r.percentUsed));
  assert.ok(r.contextWindow >= 1);
});

test("negative tokens are clamped to zero", () => {
  const r = computeContextHealth({ tokensUsed: -100, contextWindow: 1_000 });
  assert.equal(r.tokensUsed, 0);
  assert.equal(r.state, "green");
});

test("percentUsed rounds to 1 decimal", () => {
  // 33333 / 100000 = 33.333% → 33.3
  const r = computeContextHealth({ tokensUsed: 33_333, contextWindow: 100_000 });
  assert.equal(r.percentUsed, 33.3);
});

test("returned thresholds reflect defaults when no overrides given", () => {
  const r = computeContextHealth({ tokensUsed: 0, contextWindow: 1_000 });
  assert.deepEqual(r.thresholds, DEFAULT_THRESHOLDS);
});

// ───────────────────────── tool-density signal ──────────────────────────

test("tool density: empty messages → green at 0%", () => {
  const r = computeToolDensity([]);
  assert.equal(r.state, "green");
  assert.equal(r.value, 0);
  assert.equal(r.details?.n_total, 0);
});

test("tool density: no code blocks → green", () => {
  const r = computeToolDensity([
    { role: "assistant", content: "hello" },
    { role: "assistant", content: "world" },
  ]);
  assert.equal(r.state, "green");
  assert.equal(r.value, 0);
});

test("tool density: every assistant turn has a code block → red", () => {
  const r = computeToolDensity([
    { role: "assistant", content: "```\nfoo\n```" },
    { role: "assistant", content: "```\nbar\n```" },
  ]);
  assert.equal(r.state, "red");
  assert.equal(r.value, 100);
});

test("tool density: ignores user messages", () => {
  const r = computeToolDensity([
    { role: "user", content: "```full of code```" },
    { role: "assistant", content: "no code here" },
  ]);
  assert.equal(r.state, "green");
  assert.equal(r.details?.n_total, 1);
});

test("tool density: real tool_call_count beats the heuristic", () => {
  // The content has no code fence; the heuristic alone would say
  // "no tools used". The real count overrides that.
  const r = computeToolDensity([
    { role: "assistant", content: "I called the weather API.", tool_call_count: 1 },
    { role: "assistant", content: "Done.", tool_call_count: 0 },
  ]);
  assert.equal(r.details?.n_with_tools, 1);
  assert.equal(r.value, 50);
});

test("tool density: explicit zero count beats a code-block fence", () => {
  // Pre-column rows fall back to the heuristic, but a recorded zero
  // is trusted - a code sample isn't tool output.
  const r = computeToolDensity([
    { role: "assistant", content: "Here's a snippet:\n```\nx = 1\n```", tool_call_count: 0 },
  ]);
  assert.equal(r.details?.n_with_tools, 0);
});

test("tool density: missing count → falls back to heuristic", () => {
  // Pre-migration rows have no count; the heuristic should still
  // flag them as tool-output candidates.
  const r = computeToolDensity([
    { role: "assistant", content: "```\noutput\n```" },
  ]);
  assert.equal(r.details?.n_with_tools, 1);
  assert.equal(r.value, 100);
});

// ────────────────────── self-correction signal ──────────────────────────

test("self-correction: clean assistant turns → green at 0%", () => {
  const r = computeSelfCorrection([
    { role: "assistant", content: "Yes." },
    { role: "assistant", content: "Got it." },
  ]);
  assert.equal(r.state, "green");
  assert.equal(r.value, 0);
});

test("self-correction: 'wait, actually' counts once", () => {
  const r = computeSelfCorrection([
    { role: "assistant", content: "Wait, actually that's not right." },
    { role: "assistant", content: "Confirmed." },
  ]);
  assert.equal(r.value, 50);
  assert.equal(r.state, "red");
});

test("self-correction: case-insensitive matching", () => {
  const r = computeSelfCorrection([
    { role: "assistant", content: "CORRECTION: it's the other one." },
  ]);
  assert.equal(r.details?.n_corrections, 1);
});

test("self-correction: multiple patterns in one message count once", () => {
  const r = computeSelfCorrection([
    { role: "assistant", content: "Wait, actually I was wrong about that." },
  ]);
  assert.equal(r.details?.n_corrections, 1);
});

// ────────────────────── conversation health roll-up ─────────────────────

test("conversation health: tokens green + signals green → green overall", () => {
  const r = computeConversationHealth({
    tokensUsed: 1_000,
    contextWindow: 100_000,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
  });
  assert.equal(r.state, "green");
  assert.equal(r.dominant_signal, "tokens");
});

test("conversation health: tokens green but tool-density red → red overall, dominant_signal = tool_density", () => {
  const r = computeConversationHealth({
    tokensUsed: 1_000,
    contextWindow: 100_000,
    messages: [
      { role: "assistant", content: "```\noutput\n```" },
      { role: "assistant", content: "```\nmore output\n```" },
    ],
  });
  assert.equal(r.signals.tokens.state, "green");
  assert.equal(r.signals.tool_density.state, "red");
  assert.equal(r.state, "red");
  assert.equal(r.dominant_signal, "tool_density");
});

test("conversation health: drift is null when fewer than two user turns", () => {
  // Drift requires at least two user messages to compare. A
  // conversation with only one user turn has no drift to measure.
  const r = computeConversationHealth({
    tokensUsed: 1_000,
    contextWindow: 100_000,
    messages: [
      { role: "user", content: "first question" },
      { role: "assistant", content: "answer" },
    ],
  });
  assert.equal(r.signals.drift, null);
});

// ───────────────────────── drift signal ────────────────────────────

test("drift: identical user turns → 0%, green", () => {
  const r = computeDrift([
    { role: "user", content: "How do I install nginx?" },
    { role: "user", content: "How do I install nginx?" },
  ]);
  assert.ok(r);
  assert.equal(r!.value, 0);
  assert.equal(r!.state, "green");
});

test("drift: completely different topics → ~100%, red", () => {
  const r = computeDrift([
    { role: "user", content: "Python typing best practices for generic functions" },
    { role: "user", content: "Sourdough bread starter feeding schedule weekly" },
  ]);
  assert.ok(r);
  assert.ok(r!.value > 80);
  assert.equal(r!.state, "red");
});

test("drift: stopwords don't mask the actual content shift", () => {
  // The two messages share "the / a / is / for" - pure stopwords.
  // Without stopword filtering this would look like ~50% similarity.
  const r = computeDrift([
    { role: "user", content: "Is the python dictionary mutable for hashing?" },
    { role: "user", content: "Is a baseball bat regulated for length?" },
  ]);
  assert.ok(r);
  assert.ok(r!.value > 80);
});

test("drift: returns null when only one user turn exists", () => {
  const r = computeDrift([
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
  ]);
  assert.equal(r, null);
});

test("drift: ignores assistant content - only user turns drive it", () => {
  const r = computeDrift([
    { role: "user", content: "kubernetes pod scheduling" },
    { role: "assistant", content: "totally unrelated assistant content about cooking" },
    { role: "user", content: "kubernetes pod scheduling continued" },
  ]);
  assert.ok(r);
  // The two user turns share most words, so drift is low.
  assert.ok(r!.value < 50);
});

test("conversation health: drift can be the dominant signal", () => {
  const r = computeConversationHealth({
    tokensUsed: 1_000,
    contextWindow: 100_000,
    messages: [
      { role: "user", content: "fixing a python typing error in this generic function" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "what is the best chocolate chip cookie recipe please" },
    ],
  });
  assert.equal(r.signals.drift?.state, "red");
  assert.equal(r.dominant_signal, "drift");
});

test("conversation health: tokens red wins over green signals", () => {
  const r = computeConversationHealth({
    tokensUsed: 80_000,
    contextWindow: 100_000,
    messages: [{ role: "assistant", content: "ok" }],
  });
  assert.equal(r.state, "red");
  assert.equal(r.dominant_signal, "tokens");
});

test("conversation health: empty conversation → all green", () => {
  const r = computeConversationHealth({
    tokensUsed: 0,
    contextWindow: 100_000,
    messages: [],
  });
  assert.equal(r.state, "green");
  assert.equal(r.signals.tokens.state, "green");
  assert.equal(r.signals.tool_density.state, "green");
  assert.equal(r.signals.self_correction.state, "green");
});
