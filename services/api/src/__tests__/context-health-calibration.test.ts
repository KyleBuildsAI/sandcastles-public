/**
 * Cost-estimator tests for the context-health calibration probe.
 *
 * The actual probe makes real LLM calls (it has to - that's the
 * benchmark) so it lives behind the cost-acknowledgment gate and we
 * don't unit-test it here. The estimator is pure arithmetic on token
 * counts and per-million prices, so it's the right surface to lock
 * down: a regression that under-counts cost would silently bypass
 * the cost-tolerance check at the API layer.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateCost } from "../lib/context-health-calibration.js";

test("cost estimate: zero trials → zero cost", () => {
  const r = estimateCost({
    testSizeLow: 4_000,
    testSizeHigh: 64_000,
    trialsPerSize: 0,
    inputCostPerMillion: 15,
    outputCostPerMillion: 75,
  });
  assert.equal(r.estimated_cost_usd, 0);
});

test("cost estimate: input cost dominates at typical sizes", () => {
  // 3 trials at 4K + 3 trials at 64K = 204K input tokens
  // outputs are ~50 tokens × 6 trials = 300 tokens - negligible
  const r = estimateCost({
    testSizeLow: 4_000,
    testSizeHigh: 64_000,
    trialsPerSize: 3,
    inputCostPerMillion: 15,
    outputCostPerMillion: 75,
  });
  assert.equal(r.estimated_input_tokens, 204_000);
  assert.equal(r.estimated_output_tokens, 300);
  // Input cost: 204_000 / 1_000_000 * 15 = 3.06
  // Output cost: 300 / 1_000_000 * 75 = 0.0225
  // Total ≈ 3.0825 → rounds to 3.0825 (4dp)
  assert.equal(r.estimated_cost_usd, 3.0825);
});

test("cost estimate: free model → zero cost", () => {
  const r = estimateCost({
    testSizeLow: 4_000,
    testSizeHigh: 64_000,
    trialsPerSize: 3,
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
  });
  assert.equal(r.estimated_cost_usd, 0);
});

test("cost estimate: scales linearly with trial count", () => {
  const args = {
    testSizeLow: 4_000,
    testSizeHigh: 64_000,
    inputCostPerMillion: 15,
    outputCostPerMillion: 75,
  };
  const a = estimateCost({ ...args, trialsPerSize: 3 });
  const b = estimateCost({ ...args, trialsPerSize: 6 });
  // Doubling trials should ~double the cost (small float drift OK)
  assert.ok(Math.abs(b.estimated_cost_usd / a.estimated_cost_usd - 2) < 0.001);
});

test("cost estimate: scales linearly with size sum", () => {
  const args = {
    trialsPerSize: 3,
    inputCostPerMillion: 15,
    outputCostPerMillion: 0,
  };
  const a = estimateCost({ ...args, testSizeLow: 1_000, testSizeHigh: 9_000 });
  const b = estimateCost({ ...args, testSizeLow: 2_000, testSizeHigh: 18_000 });
  // Doubling both sizes doubles the input tokens, and with output cost
  // zero the total cost doubles exactly.
  assert.equal(b.estimated_cost_usd, a.estimated_cost_usd * 2);
});
