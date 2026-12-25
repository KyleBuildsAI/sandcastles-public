/**
 * Wallet Guard - REST surface.
 *
 * Routes:
 *   GET    /v1/wallets                       list with computed state
 *   GET    /v1/wallets/:id                   single wallet detail
 *   POST   /v1/wallets                       create
 *   PATCH  /v1/wallets/:id                   update label / thresholds / flags
 *   DELETE /v1/wallets/:id                   delete (cascades topups + alerts)
 *   POST   /v1/wallets/:id/topups            add a top-up
 *   GET    /v1/wallets/:id/topups            list top-ups
 *   POST   /v1/wallets/:id/snapshots         push a provider-reported cost snapshot
 *   POST   /v1/wallets/:id/reconcile         re-evaluate alerts on demand
 *   GET    /v1/wallet-alerts?unread=true     list alerts (most recent first)
 *   PATCH  /v1/wallet-alerts/:id/read        mark single alert read
 *   POST   /v1/wallet-alerts/mark-all-read   mark all unread
 *   POST   /v1/wallet-alerts/clear           delete read alerts
 */

import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { computeWalletState, type WalletInputs } from "../lib/wallet/math.js";
import {
  evaluateWalletAlerts, markAlertRead, markAllAlertsRead,
  clearReadAlerts, unreadAlertCount,
} from "../lib/wallet/alerts.js";

const router = Router();

interface WalletRow {
  id: string;
  provider_name: string;
  account_label: string;
  starting_balance_usd: string;
  warning_threshold_usd: string;
  low_threshold_usd: string;
  critical_threshold_usd: string;
  auto_pause_enabled: boolean;
  is_active: boolean;
  last_synced_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Fetch wallet inputs from cost_log + topups + snapshots, run the
 *  pure math, and run alert evaluation. Reused by GET list + detail
 *  + reconcile endpoints. */
async function buildWalletState(w: WalletRow) {
  const provider = w.provider_name;

  const topupSum = await query<{ total: string | null }>(
    `SELECT COALESCE(SUM(amount_usd), 0)::text AS total FROM api_wallet_topups WHERE wallet_id = $1`,
    [w.id],
  );
  const total_topups_usd = parseFloat(topupSum.rows[0]?.total ?? "0");

  // cost_log uses model_provider; the user enters provider_name as
  // the canonical key. Match case-insensitively to absorb common
  // variants ("OpenAI" / "openai" / "open_ai").
  const spend = await query<{ total: string | null; daily7: string | null }>(
    `SELECT
       COALESCE(SUM(cost_usd), 0)::text AS total,
       COALESCE(
         (SELECT SUM(cost_usd) / 7.0 FROM cost_log
            WHERE status = 'success'
              AND LOWER(model_provider) = LOWER($1)
              AND created_at > NOW() - INTERVAL '7 days'),
         0
       )::text AS daily7
     FROM cost_log WHERE status = 'success' AND LOWER(model_provider) = LOWER($1)`,
    [provider],
  );
  const estimated_spend_usd = parseFloat(spend.rows[0]?.total ?? "0");
  const avg_daily_raw = parseFloat(spend.rows[0]?.daily7 ?? "0");
  const avg_daily_spend_7d_usd = avg_daily_raw > 0 ? avg_daily_raw : null;

  // Most recent provider snapshot (any source). null when none.
  const snap = await query<{ provider_reported_cost_usd: string; period_end: Date; source: string }>(
    `SELECT provider_reported_cost_usd, period_end, source
       FROM provider_cost_snapshots
      WHERE LOWER(provider_name) = LOWER($1)
      ORDER BY period_end DESC LIMIT 1`,
    [provider],
  );
  const provider_reported_spend_usd = snap.rows[0]
    ? parseFloat(snap.rows[0].provider_reported_cost_usd)
    : null;

  const inputs: WalletInputs = {
    starting_balance_usd: parseFloat(w.starting_balance_usd),
    total_topups_usd,
    estimated_spend_usd,
    provider_reported_spend_usd,
    avg_daily_spend_7d_usd,
    warning_threshold_usd: parseFloat(w.warning_threshold_usd),
    low_threshold_usd: parseFloat(w.low_threshold_usd),
    critical_threshold_usd: parseFloat(w.critical_threshold_usd),
  };
  const state = computeWalletState(inputs);

  // Fire alerts (idempotent - dedup window in alerts.ts protects
  // against spam on every list/detail fetch).
  await evaluateWalletAlerts(
    { id: w.id, provider_name: w.provider_name, account_label: w.account_label },
    state,
  ).catch(() => { /* alert generation is best-effort */ });

  return {
    id: w.id,
    provider_name: w.provider_name,
    account_label: w.account_label,
    starting_balance_usd: parseFloat(w.starting_balance_usd),
    warning_threshold_usd: parseFloat(w.warning_threshold_usd),
    low_threshold_usd: parseFloat(w.low_threshold_usd),
    critical_threshold_usd: parseFloat(w.critical_threshold_usd),
    auto_pause_enabled: w.auto_pause_enabled,
    is_active: w.is_active,
    last_synced_at: w.last_synced_at,
    total_topups_usd,
    estimated_spend_usd,
    provider_reported_spend_usd,
    provider_snapshot_period_end: snap.rows[0]?.period_end ?? null,
    provider_snapshot_source: snap.rows[0]?.source ?? null,
    avg_daily_spend_7d_usd,
    state,
  };
}

router.get("/v1/wallets", async (_req, res) => {
  try {
    const rows = await query<WalletRow>(`SELECT * FROM api_wallets ORDER BY is_active DESC, provider_name, account_label`);
    const wallets = await Promise.all(rows.rows.map(buildWalletState));
    const unread = await unreadAlertCount();
    res.json({ wallets, unread_alert_count: unread });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/wallets/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  try {
    const r = await query<WalletRow>(`SELECT * FROM api_wallets WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Wallet not found" }); return; }
    const wallet = await buildWalletState(r.rows[0]);
    const topups = await query(`SELECT id, amount_usd, note, created_at FROM api_wallet_topups WHERE wallet_id = $1 ORDER BY created_at DESC`, [req.params.id]);
    const snapshots = await query(`SELECT id, period_start, period_end, provider_reported_cost_usd, source, created_at FROM provider_cost_snapshots WHERE LOWER(provider_name) = LOWER($1) ORDER BY period_end DESC LIMIT 20`, [r.rows[0].provider_name]);
    res.json({ wallet, topups: topups.rows, snapshots: snapshots.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallets", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const provider_name = typeof body.provider_name === "string" ? body.provider_name.trim() : "";
  const account_label = typeof body.account_label === "string" ? body.account_label.trim() : "";
  if (!provider_name || provider_name.length > 80) { res.status(400).json({ error: "provider_name 1-80 chars required" }); return; }
  if (!account_label || account_label.length > 120) { res.status(400).json({ error: "account_label 1-120 chars required" }); return; }
  const num = (k: string, fallback: number, min = 0): number => {
    const v = body[k];
    if (typeof v === "number" && isFinite(v) && v >= min) return v;
    if (typeof v === "string" && !isNaN(parseFloat(v))) return parseFloat(v);
    return fallback;
  };
  const starting = num("starting_balance_usd", 0);
  const warn = num("warning_threshold_usd", 10);
  const low = num("low_threshold_usd", 5);
  const crit = num("critical_threshold_usd", 1);
  if (!(warn >= low && low >= crit && crit >= 0)) {
    res.status(400).json({ error: "thresholds must satisfy critical ≤ low ≤ warning" });
    return;
  }
  const auto_pause = body.auto_pause_enabled === true;
  try {
    const r = await query<WalletRow>(
      `INSERT INTO api_wallets (provider_name, account_label, starting_balance_usd,
                                warning_threshold_usd, low_threshold_usd, critical_threshold_usd,
                                auto_pause_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [provider_name, account_label, starting, warn, low, crit, auto_pause],
    );
    const wallet = await buildWalletState(r.rows[0]);
    res.status(201).json({ wallet });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.includes("api_wallets_provider_name_account_label_key") ? 409 : 500;
    res.status(code).json({ error: msg });
  }
});

router.patch("/v1/wallets/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sets: string[] = []; const params: unknown[] = []; let p = 1;
  const setField = (col: string, val: unknown) => { sets.push(`${col} = $${p++}`); params.push(val); };
  if (typeof body.account_label === "string" && body.account_label.trim().length > 0 && body.account_label.length <= 120) setField("account_label", body.account_label.trim());
  if (typeof body.starting_balance_usd === "number") setField("starting_balance_usd", body.starting_balance_usd);
  if (typeof body.warning_threshold_usd === "number") setField("warning_threshold_usd", body.warning_threshold_usd);
  if (typeof body.low_threshold_usd === "number") setField("low_threshold_usd", body.low_threshold_usd);
  if (typeof body.critical_threshold_usd === "number") setField("critical_threshold_usd", body.critical_threshold_usd);
  if (typeof body.auto_pause_enabled === "boolean") setField("auto_pause_enabled", body.auto_pause_enabled);
  if (typeof body.is_active === "boolean") setField("is_active", body.is_active);
  if (sets.length === 0) { res.status(400).json({ error: "no updatable fields supplied" }); return; }
  sets.push(`updated_at = NOW()`); params.push(req.params.id);
  try {
    const r = await query<WalletRow>(`UPDATE api_wallets SET ${sets.join(", ")} WHERE id = $${p} RETURNING *`, params);
    if (r.rows.length === 0) { res.status(404).json({ error: "Wallet not found" }); return; }
    const wallet = await buildWalletState(r.rows[0]);
    res.json({ wallet });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/wallets/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  try {
    const r = await query(`DELETE FROM api_wallets WHERE id = $1`, [req.params.id]);
    if ((r as { rowCount?: number }).rowCount === 0) { res.status(404).json({ error: "Wallet not found" }); return; }
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallets/:id/topups", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  const body = (req.body ?? {}) as { amount_usd?: unknown; note?: unknown };
  const amount = typeof body.amount_usd === "number" ? body.amount_usd : NaN;
  if (!isFinite(amount) || amount <= 0) { res.status(400).json({ error: "amount_usd must be > 0" }); return; }
  const note = typeof body.note === "string" ? body.note.slice(0, 500) : null;
  try {
    const r = await query<{ id: string; amount_usd: string; note: string | null; created_at: Date }>(
      `INSERT INTO api_wallet_topups (wallet_id, amount_usd, note) VALUES ($1, $2, $3) RETURNING *`,
      [req.params.id, amount, note],
    );
    res.status(201).json({ topup: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/wallets/:id/topups", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  try {
    const r = await query(`SELECT id, amount_usd, note, created_at FROM api_wallet_topups WHERE wallet_id = $1 ORDER BY created_at DESC`, [req.params.id]);
    res.json({ topups: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallets/:id/snapshots", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const cost = typeof body.provider_reported_cost_usd === "number" ? body.provider_reported_cost_usd : NaN;
  const periodStart = typeof body.period_start === "string" ? body.period_start : null;
  const periodEnd = typeof body.period_end === "string" ? body.period_end : null;
  if (!isFinite(cost) || cost < 0) { res.status(400).json({ error: "provider_reported_cost_usd ≥ 0 required" }); return; }
  if (!periodStart || !periodEnd) { res.status(400).json({ error: "period_start and period_end ISO timestamps required" }); return; }
  const source = (typeof body.source === "string" && ["manual", "api", "webhook"].includes(body.source)) ? body.source : "manual";
  try {
    const w = await query<{ provider_name: string }>(`SELECT provider_name FROM api_wallets WHERE id = $1`, [req.params.id]);
    if (w.rows.length === 0) { res.status(404).json({ error: "Wallet not found" }); return; }
    const r = await query(
      `INSERT INTO provider_cost_snapshots (provider_name, period_start, period_end, provider_reported_cost_usd, source)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, period_start, period_end, provider_reported_cost_usd, source, created_at`,
      [w.rows[0].provider_name, periodStart, periodEnd, cost, source],
    );
    await query(`UPDATE api_wallets SET last_synced_at = NOW(), updated_at = NOW() WHERE id = $1`, [req.params.id]);
    res.status(201).json({ snapshot: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallets/:id/reconcile", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid wallet id" }); return; }
  try {
    const r = await query<WalletRow>(`SELECT * FROM api_wallets WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Wallet not found" }); return; }
    const wallet = await buildWalletState(r.rows[0]);
    res.json({ wallet });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Alert routes ───────────────────────────────────────────────────────────

router.get("/v1/wallet-alerts", async (req, res) => {
  const unreadOnly = req.query.unread === "true";
  const limit = Math.min(parseInt((req.query.limit as string) ?? "100", 10), 500);
  try {
    const where = unreadOnly ? "WHERE is_read = false" : "";
    const r = await query(
      `SELECT a.id, a.wallet_id, a.severity, a.title, a.message, a.is_read, a.created_at,
              w.provider_name, w.account_label
         FROM wallet_alerts a
         LEFT JOIN api_wallets w ON w.id = a.wallet_id
         ${where}
        ORDER BY a.created_at DESC LIMIT $1`,
      [limit],
    );
    res.json({ alerts: r.rows, unread_count: await unreadAlertCount() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.patch("/v1/wallet-alerts/:id/read", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid alert id" }); return; }
  try {
    const r = await markAlertRead(req.params.id);
    if (!r) { res.status(404).json({ error: "Alert not found" }); return; }
    res.json({ alert: r });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallet-alerts/mark-all-read", async (_req, res) => {
  try {
    const count = await markAllAlertsRead();
    res.json({ marked: count });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/wallet-alerts/clear", async (_req, res) => {
  try {
    const count = await clearReadAlerts();
    res.json({ cleared: count });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/wallets/notify-test - send a test low-balance email to the address
// configured in Settings, so the user can verify email alerts before a wallet
// actually runs low.
router.post("/v1/wallets/notify-test", async (_req, res) => {
  try {
    const { getWalletAlertEmail, sendWalletAlertEmail } = await import("../lib/wallet/notify-email.js");
    const to = await getWalletAlertEmail();
    if (!to) {
      res.status(400).json({ error: "No wallet alert email is set. Add one in Settings first." });
      return;
    }
    const sent = await sendWalletAlertEmail({
      severity: "low",
      title: "Test alert",
      message: "This is a test from SandCastles Wallet Guard. If you received this, low-balance email alerts are working.",
    });
    if (sent) res.json({ ok: true, sent_to: to });
    else res.status(500).json({ error: "Email couldn't be sent. Check the server's GMAIL_ADDRESS / GMAIL_APP_PASSWORD configuration." });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
