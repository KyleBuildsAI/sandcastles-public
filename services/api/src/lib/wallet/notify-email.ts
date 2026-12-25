/**
 * Wallet Guard email alerts. When a wallet crosses a low/critical threshold,
 * fireAlert() calls sendWalletAlertEmail() (best-effort, non-blocking) which
 * emails the address the user set in Settings ("Wallet alert email"). That
 * address lives in the cross-device preferences blob so the backend can read
 * it directly here.
 */
import { query } from "../db.js";
import { sendEmail, mailerConfigured } from "../mailer.js";
import { logEvent } from "../observability/logger.js";

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** The user's configured wallet-alert email, or null if unset/invalid. */
export async function getWalletAlertEmail(): Promise<string | null> {
  const r = await query<{ email: string | null }>(
    `SELECT prefs->>'wallet_alert_email' AS email FROM user_preferences WHERE id = 1`,
  );
  const e = (r.rows[0]?.email ?? "").trim();
  return EMAIL_RE.test(e) ? e : null;
}

/**
 * Email the user about a wallet alert. Returns true if an email was actually
 * sent; false when there's no configured address, the mailer isn't set up, or
 * the send failed (all non-fatal — in-app alerts still fire regardless).
 */
export async function sendWalletAlertEmail(opts: {
  severity: string;
  title: string;
  message: string;
}): Promise<boolean> {
  if (!mailerConfigured()) return false;
  const to = await getWalletAlertEmail();
  if (!to) return false;

  const text = [
    opts.message,
    "",
    `Severity: ${opts.severity.toUpperCase()}`,
    "",
    "Top up the wallet in SandCastles → Wallet Guard to clear this alert.",
    "",
    "— SandCastles Wallet Guard",
  ].join("\n");

  try {
    await sendEmail({ to, subject: `Wallet Guard: ${opts.title}`, text });
    logEvent("info", "wallet", `alert email sent to ${to}`, { metadata: { severity: opts.severity } });
    return true;
  } catch (e) {
    logEvent("warn", "wallet", `alert email failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}
