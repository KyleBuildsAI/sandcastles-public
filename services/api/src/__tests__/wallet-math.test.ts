/**
 * Wallet Guard - pure-math unit tests. No DB, no network. Covers
 * every threshold band, runway projection, reconciliation mismatch,
 * and missing-data edge cases.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeWalletState, walletStatus, projectedToBeEmptyWithin,
  type WalletInputs,
} from "../lib/wallet/math.js";

const baseThresholds = {
  warning_threshold_usd: 10,
  low_threshold_usd: 5,
  critical_threshold_usd: 1,
};

function w(overrides: Partial<WalletInputs> = {}): WalletInputs {
  return {
    starting_balance_usd: 50,
    total_topups_usd: 0,
    estimated_spend_usd: 0,
    provider_reported_spend_usd: null,
    avg_daily_spend_7d_usd: null,
    ...baseThresholds,
    ...overrides,
  };
}

test("(1) starting balance + topups - estimated spend = estimated_remaining", () => {
  const s = computeWalletState(w({ starting_balance_usd: 100, total_topups_usd: 25, estimated_spend_usd: 30 }));
  assert.equal(s.estimated_remaining_usd, 95);
  assert.equal(s.effective_remaining_usd, 95); // no provider data → falls back
  assert.equal(s.status, "healthy");
});

test("(2) provider-reported spend overrides estimated for confirmed_remaining", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 50, estimated_spend_usd: 6.20, provider_reported_spend_usd: 6.41,
  }));
  assert.equal(s.confirmed_remaining_usd, 50 - 6.41);
  assert.equal(s.effective_remaining_usd, 50 - 6.41);
});

test("(3) status thresholds: healthy / warning / low / critical", () => {
  assert.equal(walletStatus(20, baseThresholds), "healthy");
  assert.equal(walletStatus(10, baseThresholds), "warning");
  assert.equal(walletStatus(5, baseThresholds), "low");
  assert.equal(walletStatus(1, baseThresholds), "critical");
  assert.equal(walletStatus(0.5, baseThresholds), "critical");
  assert.equal(walletStatus(-3, baseThresholds), "critical");
});

test("(4) status: critical wins ties at the boundary", () => {
  // remaining = critical_threshold → critical (≤ comparison).
  assert.equal(walletStatus(1, { warning_threshold_usd: 10, low_threshold_usd: 5, critical_threshold_usd: 1 }), "critical");
});

test("(5) status: NaN remaining → unknown (fail-soft)", () => {
  assert.equal(walletStatus(NaN, baseThresholds), "unknown");
});

test("(6) reconciliation: ≥5% mismatch generates a hint", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 50, estimated_spend_usd: 5.0, provider_reported_spend_usd: 6.0,
  }));
  assert.notEqual(s.cost_mismatch_usd, null);
  assert.ok((s.cost_mismatch_pct ?? 0) >= 0.05);
  assert.ok(s.reconciliation_hint, "expected mismatch hint");
  assert.match(s.reconciliation_hint!, /under-estimated|over-estimated/);
});

test("(7) reconciliation: <5% mismatch produces no hint", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 50, estimated_spend_usd: 5.00, provider_reported_spend_usd: 5.10,
  }));
  assert.equal(s.reconciliation_hint, null, "small drift should not trigger hint");
});

test("(8) reconciliation: provider reports 0 + Sandcastles reports 0 → no hint", () => {
  const s = computeWalletState(w({ estimated_spend_usd: 0, provider_reported_spend_usd: 0 }));
  assert.equal(s.cost_mismatch_pct, 0);
  assert.equal(s.reconciliation_hint, null);
});

test("(9) reconciliation: provider missing → mismatch fields null, no hint", () => {
  const s = computeWalletState(w({ estimated_spend_usd: 6.5, provider_reported_spend_usd: null }));
  assert.equal(s.cost_mismatch_usd, null);
  assert.equal(s.cost_mismatch_pct, null);
  assert.equal(s.reconciliation_hint, null);
});

test("(10) runway_days = remaining / avg_daily", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 30, estimated_spend_usd: 10, avg_daily_spend_7d_usd: 4,
  }));
  // 20 / 4 = 5 days
  assert.equal(s.runway_days, 5);
});

test("(11) runway_days = null when avg_daily missing or zero", () => {
  const s1 = computeWalletState(w({ avg_daily_spend_7d_usd: null }));
  const s2 = computeWalletState(w({ avg_daily_spend_7d_usd: 0 }));
  assert.equal(s1.runway_days, null);
  assert.equal(s2.runway_days, null);
});

test("(12) projectedToBeEmptyWithin: triggers at ≤ withinDays", () => {
  const state1 = computeWalletState(w({
    starting_balance_usd: 6, estimated_spend_usd: 0, avg_daily_spend_7d_usd: 3,
  }));
  // runway = 6/3 = 2 days → projected within 3 days is true
  assert.equal(projectedToBeEmptyWithin(state1, 3), true);

  const state2 = computeWalletState(w({
    starting_balance_usd: 100, estimated_spend_usd: 0, avg_daily_spend_7d_usd: 1,
  }));
  // runway = 100 days → not within 3 days
  assert.equal(projectedToBeEmptyWithin(state2, 3), false);
});

test("(13) projectedToBeEmptyWithin: negative runway (already in the red) → true", () => {
  const state = computeWalletState(w({
    starting_balance_usd: 5, estimated_spend_usd: 10, avg_daily_spend_7d_usd: 1,
  }));
  assert.ok((state.runway_days ?? 0) < 0);
  assert.equal(projectedToBeEmptyWithin(state, 3), true);
});

test("(14) topups: stack additively on starting balance", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 20, total_topups_usd: 30, estimated_spend_usd: 5,
  }));
  // 20 + 30 - 5 = 45
  assert.equal(s.estimated_remaining_usd, 45);
});

test("(15) negative remaining: status critical, runway negative", () => {
  const s = computeWalletState(w({
    starting_balance_usd: 5, estimated_spend_usd: 12, avg_daily_spend_7d_usd: 2,
  }));
  assert.equal(s.estimated_remaining_usd, -7);
  assert.equal(s.status, "critical");
  assert.ok((s.runway_days ?? 0) < 0);
});
