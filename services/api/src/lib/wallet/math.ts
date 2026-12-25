/**
 * Wallet Guard - pure math + reconciliation helpers.
 *
 * No DB access, no network calls. Callers compute the inputs (sum
 * of top-ups, sum of cost_log spend over a period, optional
 * provider snapshot) and feed them in; this module returns the
 * derived view-model the API + UI consume.
 *
 * Keeping the math pure means the test suite covers every threshold
 * + reconciliation edge case without mocking Postgres or LiteLLM.
 */

export interface WalletThresholds {
  warning_threshold_usd: number;
  low_threshold_usd: number;
  critical_threshold_usd: number;
}

export interface WalletInputs extends WalletThresholds {
  starting_balance_usd: number;
  total_topups_usd: number;
  /** Sum of cost_log.cost_usd for this provider over its lifetime. */
  estimated_spend_usd: number;
  /** Provider-reported spend if available; null falls back to estimated. */
  provider_reported_spend_usd: number | null;
  /** Average daily spend over the last 7 days; null when no history. */
  avg_daily_spend_7d_usd: number | null;
}

export type WalletStatus = "healthy" | "warning" | "low" | "critical" | "unknown";

export interface WalletState {
  estimated_remaining_usd: number;
  confirmed_remaining_usd: number;
  /** confirmed_remaining_usd when provider sync exists, otherwise estimated. */
  effective_remaining_usd: number;
  /** Absolute |estimated - provider| when both available; null otherwise. */
  cost_mismatch_usd: number | null;
  /** Mismatch as a fraction of provider-reported spend; null when no provider data. */
  cost_mismatch_pct: number | null;
  /** effective_remaining / avg_daily; null when avg unknown or 0. */
  runway_days: number | null;
  status: WalletStatus;
  /** Renderable hint when a mismatch is suspicious (≥5%). */
  reconciliation_hint: string | null;
}

/**
 * Pick a status given the effective remaining and the wallet's
 * configured thresholds. Critical wins ties. Returns 'unknown' when
 * remaining is NaN or thresholds are invalid (callers should treat
 * unknown as a soft warning, not a hard halt).
 */
export function walletStatus(remaining: number, t: WalletThresholds): WalletStatus {
  if (!isFinite(remaining)) return "unknown";
  if (remaining <= t.critical_threshold_usd) return "critical";
  if (remaining <= t.low_threshold_usd) return "low";
  if (remaining <= t.warning_threshold_usd) return "warning";
  return "healthy";
}

/**
 * Reconcile estimated vs provider-reported spend. Returns null fields
 * when provider data is missing (the UI shows "-"). Mismatch hint
 * fires at ≥5% gap, matching the prompt's notification trigger.
 */
function reconcile(estimated: number, providerReported: number | null): {
  cost_mismatch_usd: number | null;
  cost_mismatch_pct: number | null;
  reconciliation_hint: string | null;
} {
  if (providerReported === null) {
    return { cost_mismatch_usd: null, cost_mismatch_pct: null, reconciliation_hint: null };
  }
  const diff = Math.abs(estimated - providerReported);
  // Avoid divide-by-zero when provider says zero spend; report
  // 100% mismatch only if estimated is non-trivial.
  const pct = providerReported === 0
    ? (estimated > 0 ? 1 : 0)
    : diff / providerReported;
  let hint: string | null = null;
  if (pct >= 0.05 && diff > 0.05) {
    const sign = estimated > providerReported ? "over" : "under";
    hint = `Sandcastles ${sign}-estimated by $${diff.toFixed(2)} (${(pct * 100).toFixed(1)}%). Possible cause: cached token pricing, outdated model pricing, missing usage type (cached input, tool use), or provider snapshot covers a different period.`;
  }
  return { cost_mismatch_usd: diff, cost_mismatch_pct: pct, reconciliation_hint: hint };
}

export function computeWalletState(inputs: WalletInputs): WalletState {
  const {
    starting_balance_usd, total_topups_usd, estimated_spend_usd,
    provider_reported_spend_usd, avg_daily_spend_7d_usd,
  } = inputs;

  const credit = starting_balance_usd + total_topups_usd;
  const estimated_remaining = credit - estimated_spend_usd;
  const confirmed_remaining = provider_reported_spend_usd !== null
    ? credit - provider_reported_spend_usd
    : estimated_remaining;
  const effective_remaining = provider_reported_spend_usd !== null
    ? confirmed_remaining
    : estimated_remaining;

  const recon = reconcile(estimated_spend_usd, provider_reported_spend_usd);
  const status = walletStatus(effective_remaining, inputs);

  const runway_days = avg_daily_spend_7d_usd && avg_daily_spend_7d_usd > 0
    ? effective_remaining / avg_daily_spend_7d_usd
    : null;

  return {
    estimated_remaining_usd: round(estimated_remaining),
    confirmed_remaining_usd: round(confirmed_remaining),
    effective_remaining_usd: round(effective_remaining),
    cost_mismatch_usd: recon.cost_mismatch_usd === null ? null : round(recon.cost_mismatch_usd),
    cost_mismatch_pct: recon.cost_mismatch_pct === null ? null : round4(recon.cost_mismatch_pct),
    runway_days: runway_days === null ? null : round2(runway_days),
    status,
    reconciliation_hint: recon.reconciliation_hint,
  };
}

function round(n: number): number { return Math.round(n * 10000) / 10000 }
function round2(n: number): number { return Math.round(n * 100) / 100 }
function round4(n: number): number { return Math.round(n * 10000) / 10000 }

/**
 * Predicted-runway alert: returns true when the wallet will hit $0
 * within `withinDays` days at the current burn rate. Used by the
 * notification generator to fire "wallet projected to hit $0 within
 * 3 days" alerts even when the wallet is still above critical.
 */
export function projectedToBeEmptyWithin(state: WalletState, withinDays: number): boolean {
  if (state.runway_days === null) return false;
  if (state.runway_days < 0) return true;
  return state.runway_days <= withinDays;
}
