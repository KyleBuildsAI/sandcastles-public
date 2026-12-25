/**
 * Account security state - the single-row `security_config` (migration 110):
 * 2FA (TOTP) enrollment + recovery codes, and Google OAuth SSO configuration.
 *
 * SECRETS NEVER LEAVE THE SERVER. `getSecurityState()` returns a sanitized view
 * for the dashboard; raw `totp_secret` / `google_client_secret` / recovery-code
 * hashes are only ever read by the login + enrollment paths in this module.
 */
import bcrypt from "bcryptjs";
import { query } from "../db.js";
import { verifyTotp } from "./totp.js";
import { decryptSecret } from "./secret-crypto.js";

export interface SecurityConfigRow {
  id: number;
  totp_secret: string | null;
  totp_enabled: boolean;
  totp_pending: boolean;
  recovery_codes: string[];
  google_oauth_enabled: boolean;
  google_client_id: string | null;
  google_client_secret: string | null;
  google_allowed_emails: string[];
  updated_at: string;
}

/** Load the singleton row, re-seeding defensively if it is somehow missing. */
export async function getSecurityConfig(): Promise<SecurityConfigRow> {
  let row: SecurityConfigRow | undefined;
  const r = await query<SecurityConfigRow>("SELECT * FROM security_config WHERE id = 1");
  if (r.rows[0]) {
    row = r.rows[0];
  } else {
    await query("INSERT INTO security_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    const r2 = await query<SecurityConfigRow>("SELECT * FROM security_config WHERE id = 1");
    row = r2.rows[0];
  }
  // Secrets are stored encrypted at rest; hand callers the plaintext.
  row.totp_secret = decryptSecret(row.totp_secret);
  row.google_client_secret = decryptSecret(row.google_client_secret);
  return row;
}

/** Client-safe security state - contains NO secrets. */
export interface SecurityState {
  totp_enabled: boolean;
  totp_pending: boolean;
  recovery_codes_remaining: number;
  google_oauth_enabled: boolean;
  google_oauth_configured: boolean; // has both client id and secret
  google_client_id: string | null; // public OAuth client id is safe to show
  google_allowed_emails: string[];
}

export async function getSecurityState(): Promise<SecurityState> {
  const c = await getSecurityConfig();
  const recovery = Array.isArray(c.recovery_codes) ? c.recovery_codes : [];
  return {
    totp_enabled: c.totp_enabled,
    totp_pending: c.totp_pending,
    recovery_codes_remaining: recovery.length,
    google_oauth_enabled: c.google_oauth_enabled,
    google_oauth_configured: !!(c.google_client_id && c.google_client_secret),
    google_client_id: c.google_client_id,
    google_allowed_emails: Array.isArray(c.google_allowed_emails) ? c.google_allowed_emails : [],
  };
}

/** Login gate: is TOTP active (enabled AND a secret is present)? */
export async function isTotpEnabled(): Promise<boolean> {
  const c = await getSecurityConfig();
  return c.totp_enabled && !!c.totp_secret;
}

/**
 * Verify a login second factor: a current TOTP code OR a one-time recovery
 * code (consumed on match). Returns true when 2FA is OFF (nothing to check).
 */
export async function verifySecondFactor(code: string): Promise<boolean> {
  const c = await getSecurityConfig();
  if (!c.totp_enabled || !c.totp_secret) return true;

  const cleaned = code.replace(/\s+/g, "");
  if (/^\d{6}$/.test(cleaned) && verifyTotp(c.totp_secret, cleaned)) return true;

  // Recovery code: bcrypt-compare against each stored hash; consume on match.
  const hashes = Array.isArray(c.recovery_codes) ? c.recovery_codes : [];
  for (let i = 0; i < hashes.length; i++) {
    if (await bcrypt.compare(cleaned, hashes[i])) {
      const remaining = hashes.filter((_, idx) => idx !== i);
      await query(
        "UPDATE security_config SET recovery_codes = $1::jsonb, updated_at = NOW() WHERE id = 1",
        [JSON.stringify(remaining)],
      );
      return true;
    }
  }
  return false;
}
