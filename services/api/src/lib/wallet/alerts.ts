/**
 * Wallet Guard - alert generation + dedup.
 *
 * Triggers (per the spec):
 *   - Wallet drops below warning / low / critical threshold
 *   - Wallet projected to hit $0 within 3 days
 *   - Spend mismatch ≥ 5%
 *   - Provider has missing pricing data (separate caller, future)
 *   - Provider cost sync fails (separate caller, future)
 *   - Wallet manually updated (caller emits 'info' on PATCH)
 *
 * Dedup: every alert carries an alert_key. The "fire if and only if
 * this key hasn't fired in the last 6 hours" pattern keeps the bell
 * from spamming on every cost_log insert (the math runs every time
 * the wallet detail is fetched).
 */

import { query } from "../db.js";
import type { WalletState, WalletStatus } from "./math.js";

export type AlertSeverity = "info" | "warning" | "low" | "critical" | "error";

const DEDUP_WINDOW_HOURS = 6;

interface Wallet {
  id: string;
  provider_name: string;
  account_label: string;
}

/**
 * Insert a wallet alert if no alert with the same key has fired in
 * the last DEDUP_WINDOW_HOURS. Returns the new alert id, or null
 * when deduped.
 */
export async function fireAlert(opts: {
  walletId: string | null;
  severity: AlertSeverity;
  title: string;
  message: string;
  alertKey: string;
}): Promise<string | null> {
  const dup = await query<{ id: string }>(
    `SELECT id FROM wallet_alerts
      WHERE alert_key = $1
        AND created_at > NOW() - ($2::text || ' hours')::interval
      ORDER BY created_at DESC LIMIT 1`,
    [opts.alertKey, String(DEDUP_WINDOW_HOURS)],
  );
  if (dup.rows.length > 0) return null;
  const inserted = await query<{ id: string }>(
    `INSERT INTO wallet_alerts (wallet_id, severity, title, message, alert_key)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [opts.walletId, opts.severity, opts.title, opts.message, opts.alertKey],
  );
  const alertId = inserted.rows[0].id;
  const { emitProjectEvent } = await import("../workflows/event-trigger-fire.js");
  emitProjectEvent("wallet_alert", {
    alert_id: alertId,
    wallet_id: opts.walletId,
    severity: opts.severity,
    title: opts.title,
    message: opts.message,
    alert_key: opts.alertKey,
  }).catch(() => undefined);

  // Email the user on low/critical thresholds (best-effort, non-blocking). The
  // dedup guard above means this only fires on a genuinely new alert, so no
  // email spam on every cost_log insert.
  if (opts.severity === "low" || opts.severity === "critical") {
    import("./notify-email.js")
      .then((m) => m.sendWalletAlertEmail({ severity: opts.severity, title: opts.title, message: opts.message }))
      .catch(() => undefined);
  }
  return alertId;
}

/**
 * Evaluate a wallet's state and fire any threshold/runway/mismatch
 * alerts that haven't fired recently. Idempotent - safe to call on
 * every list/detail fetch. Returns the count of alerts created.
 */
export async function evaluateWalletAlerts(wallet: Wallet, state: WalletState): Promise<number> {
  let fired = 0;
  const label = `${wallet.account_label} (${wallet.provider_name})`;

  // Threshold band ladder. Each band gets its own dedup key so a
  // wallet that crosses warning → low → critical fires three
  // distinct alerts, not one rolling notification.
  const tier: WalletStatus = state.status;
  if (tier === "critical") {
    const id = await fireAlert({
      walletId: wallet.id, severity: "critical",
      title: `Wallet critical: ${label}`,
      message: `$${state.effective_remaining_usd.toFixed(2)} remaining. Add funds soon - auto-pause may halt new tasks for this provider.`,
      alertKey: `wallet:${wallet.id}:critical`,
    });
    if (id) fired++;
  } else if (tier === "low") {
    const id = await fireAlert({
      walletId: wallet.id, severity: "low",
      title: `Wallet low: ${label}`,
      message: `$${state.effective_remaining_usd.toFixed(2)} remaining. Top up before it hits critical.`,
      alertKey: `wallet:${wallet.id}:low`,
    });
    if (id) fired++;
  } else if (tier === "warning") {
    const id = await fireAlert({
      walletId: wallet.id, severity: "warning",
      title: `Wallet warning: ${label}`,
      message: `$${state.effective_remaining_usd.toFixed(2)} remaining.`,
      alertKey: `wallet:${wallet.id}:warning`,
    });
    if (id) fired++;
  }

  // Runway projection - fire even when status is healthy if burn
  // rate puts the wallet at $0 within 3 days. Captures sudden spikes.
  if (state.runway_days !== null && state.runway_days >= 0 && state.runway_days <= 3 && tier !== "critical") {
    const id = await fireAlert({
      walletId: wallet.id, severity: "warning",
      title: `Runway short: ${label}`,
      message: `At current burn ($${(state.effective_remaining_usd / Math.max(state.runway_days, 0.1)).toFixed(2)}/day), this wallet hits $0 in ${state.runway_days.toFixed(1)} days.`,
      alertKey: `wallet:${wallet.id}:runway-3d`,
    });
    if (id) fired++;
  }

  // Reconciliation mismatch ≥ 5% - fire once per 6h.
  if (state.reconciliation_hint && state.cost_mismatch_pct !== null && state.cost_mismatch_pct >= 0.05) {
    const id = await fireAlert({
      walletId: wallet.id, severity: "warning",
      title: `Spend mismatch: ${label}`,
      message: state.reconciliation_hint,
      alertKey: `reconcile:${wallet.id}:mismatch`,
    });
    if (id) fired++;
  }

  return fired;
}

/** Mark a single alert read. Returns the row or null when not found. */
export async function markAlertRead(alertId: string): Promise<{ id: string; is_read: boolean } | null> {
  const r = await query<{ id: string; is_read: boolean }>(
    `UPDATE wallet_alerts SET is_read = true WHERE id = $1 RETURNING id, is_read`,
    [alertId],
  );
  return r.rows[0] ?? null;
}

export async function markAllAlertsRead(): Promise<number> {
  const r = await query(`UPDATE wallet_alerts SET is_read = true WHERE is_read = false`);
  return (r as { rowCount?: number }).rowCount ?? 0;
}

/** Remove all read alerts (the UI's "clear" action). */
export async function clearReadAlerts(): Promise<number> {
  const r = await query(`DELETE FROM wallet_alerts WHERE is_read = true`);
  return (r as { rowCount?: number }).rowCount ?? 0;
}

export async function unreadAlertCount(): Promise<number> {
  const r = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM wallet_alerts WHERE is_read = false`);
  return parseInt(r.rows[0]?.count ?? "0", 10);
}
