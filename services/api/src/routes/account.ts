/**
 * Account & Security routes (all PROTECTED - mounted after authMiddleware):
 *   - GET  /v1/account/security          sanitized security state (no secrets)
 *   - POST /v1/account/2fa/setup         begin TOTP enrollment (pending secret)
 *   - POST /v1/account/2fa/enable        verify code, turn on 2FA, return recovery codes
 *   - POST /v1/account/2fa/disable       re-auth with PIN, clear 2FA
 *   - POST /v1/account/2fa/recovery-codes re-auth with PIN, regenerate codes
 *   - GET  /v1/account/sso               SSO config view + redirect URI to register
 *   - PUT  /v1/account/sso               save Google OAuth config (secret write-only)
 *
 * The public Google OAuth start/callback live in routes/auth.ts (before the
 * auth middleware) so an unauthenticated browser can complete sign-in.
 */
import { Router, type Request } from "express";
import bcrypt from "bcryptjs";
import { query } from "../lib/db.js";
import { verifyPin } from "../lib/approval.js";
import { logEvent } from "../lib/observability/logger.js";
import { getSecurityConfig, getSecurityState } from "../lib/security/account.js";
import { generateTotpSecret, otpauthUri, verifyTotp, generateRecoveryCodes } from "../lib/security/totp.js";
import { encryptSecret } from "../lib/security/secret-crypto.js";
import { bumpSessionEpoch } from "../lib/auth.js";

const router = Router();

// GET /v1/account/security - sanitized state (no secrets)
router.get("/v1/account/security", async (_req, res) => {
  try {
    res.json(await getSecurityState());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/account/logout-all - revoke every outstanding session on all devices
// by moving the session epoch forward. The caller is logged out too (must
// re-authenticate), which is the point: kill a lost or stolen device.
router.post("/v1/account/logout-all", async (_req, res) => {
  try {
    const epoch = await bumpSessionEpoch();
    res.clearCookie("sandcastles_token", { path: "/" });
    res.json({ ok: true, session_epoch: epoch });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── 2FA (TOTP) ───────────────────────────────────────────────────────────────

// POST /v1/account/2fa/setup - begin enrollment: generate a pending secret.
router.post("/v1/account/2fa/setup", async (_req, res) => {
  try {
    const c = await getSecurityConfig();
    if (c.totp_enabled) {
      res.status(400).json({ error: "2FA is already enabled. Disable it first to re-enroll." });
      return;
    }
    const secret = generateTotpSecret();
    await query(
      "UPDATE security_config SET totp_secret = $1, totp_pending = TRUE, totp_enabled = FALSE, updated_at = NOW() WHERE id = 1",
      [encryptSecret(secret)],
    );
    const p = await query<{ email: string | null; username: string }>(
      "SELECT email, username FROM user_profile WHERE id = 1",
    );
    const account = p.rows[0]?.email || p.rows[0]?.username || "admin";
    res.json({ secret, otpauth_uri: otpauthUri(secret, account) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/account/2fa/enable { code } - verify pending secret, enable 2FA,
// return one-time recovery codes (shown once).
router.post("/v1/account/2fa/enable", async (req, res) => {
  const { code } = req.body as { code?: unknown };
  if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
    res.status(400).json({ error: "code must be 6 digits" });
    return;
  }
  try {
    const c = await getSecurityConfig();
    if (c.totp_enabled) {
      res.status(400).json({ error: "2FA already enabled" });
      return;
    }
    if (!c.totp_pending || !c.totp_secret) {
      res.status(400).json({ error: "no pending enrollment; call /setup first" });
      return;
    }
    if (!verifyTotp(c.totp_secret, code.trim())) {
      res.status(401).json({ error: "Invalid code. Check your authenticator clock and try again." });
      return;
    }
    const plain = generateRecoveryCodes(10);
    const hashes = await Promise.all(plain.map((p) => bcrypt.hash(p, 10)));
    await query(
      "UPDATE security_config SET totp_enabled = TRUE, totp_pending = FALSE, recovery_codes = $1::jsonb, updated_at = NOW() WHERE id = 1",
      [JSON.stringify(hashes)],
    );
    logEvent("info", "auth", "2FA enabled");
    res.json({ enabled: true, recovery_codes: plain });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/account/2fa/disable { pin } - re-auth with PIN, then clear 2FA.
router.post("/v1/account/2fa/disable", async (req, res) => {
  const { pin } = req.body as { pin?: unknown };
  if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) {
    res.status(400).json({ error: "pin must be 4-6 digits" });
    return;
  }
  try {
    if (!(await verifyPin(pin))) {
      res.status(401).json({ error: "Invalid PIN" });
      return;
    }
    await query(
      "UPDATE security_config SET totp_secret = NULL, totp_enabled = FALSE, totp_pending = FALSE, recovery_codes = '[]'::jsonb, updated_at = NOW() WHERE id = 1",
    );
    logEvent("info", "auth", "2FA disabled");
    res.json({ enabled: false });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/account/2fa/recovery-codes { pin } - regenerate (requires 2FA on).
router.post("/v1/account/2fa/recovery-codes", async (req, res) => {
  const { pin } = req.body as { pin?: unknown };
  if (typeof pin !== "string" || !/^\d{4,6}$/.test(pin)) {
    res.status(400).json({ error: "pin must be 4-6 digits" });
    return;
  }
  try {
    if (!(await verifyPin(pin))) {
      res.status(401).json({ error: "Invalid PIN" });
      return;
    }
    const c = await getSecurityConfig();
    if (!c.totp_enabled) {
      res.status(400).json({ error: "2FA is not enabled" });
      return;
    }
    const plain = generateRecoveryCodes(10);
    const hashes = await Promise.all(plain.map((p) => bcrypt.hash(p, 10)));
    await query(
      "UPDATE security_config SET recovery_codes = $1::jsonb, updated_at = NOW() WHERE id = 1",
      [JSON.stringify(hashes)],
    );
    res.json({ recovery_codes: plain });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── SSO (Google OAuth) config ────────────────────────────────────────────────

function originFromReq(req: Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "localhost";
  return `${proto}://${host}`;
}

// GET /v1/account/sso - config view (no secret) + the redirect URI to register.
router.get("/v1/account/sso", async (req, res) => {
  try {
    const s = await getSecurityState();
    res.json({ ...s, redirect_uri: `${originFromReq(req)}/v1/auth/google/callback` });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/account/sso - save config. client_secret is write-only: only updated
// when a non-empty value is provided, so the UI never has to echo it back.
router.put("/v1/account/sso", async (req, res) => {
  const body = req.body as {
    google_oauth_enabled?: unknown;
    google_client_id?: unknown;
    google_client_secret?: unknown;
    google_allowed_emails?: unknown;
  };

  const sets: string[] = [];
  const args: unknown[] = [];
  const push = (col: string, val: unknown, cast = "") => {
    sets.push(`${col} = $${sets.length + 1}${cast}`);
    args.push(val);
  };

  if (body.google_client_id !== undefined) {
    if (body.google_client_id !== null && typeof body.google_client_id !== "string") {
      res.status(400).json({ error: "google_client_id must be a string" });
      return;
    }
    push("google_client_id", body.google_client_id ? String(body.google_client_id).trim() : null);
  }
  if (body.google_client_secret !== undefined && body.google_client_secret !== "") {
    if (typeof body.google_client_secret !== "string") {
      res.status(400).json({ error: "google_client_secret must be a string" });
      return;
    }
    push("google_client_secret", encryptSecret(String(body.google_client_secret).trim()));
  }
  let emailsLen: number | null = null;
  if (body.google_allowed_emails !== undefined) {
    if (!Array.isArray(body.google_allowed_emails) || body.google_allowed_emails.some((e) => typeof e !== "string")) {
      res.status(400).json({ error: "google_allowed_emails must be a string array" });
      return;
    }
    const emails = (body.google_allowed_emails as string[]).map((e) => e.trim().toLowerCase()).filter(Boolean);
    emailsLen = emails.length;
    push("google_allowed_emails", JSON.stringify(emails), "::jsonb");
  }

  if (body.google_oauth_enabled !== undefined) {
    const enable = body.google_oauth_enabled === true;
    if (enable) {
      const c = await getSecurityConfig();
      const willHaveId = body.google_client_id !== undefined ? !!body.google_client_id : !!c.google_client_id;
      const willHaveSecret =
        (typeof body.google_client_secret === "string" && body.google_client_secret !== "") || !!c.google_client_secret;
      const willHaveEmails = emailsLen !== null ? emailsLen > 0 : (c.google_allowed_emails?.length ?? 0) > 0;
      if (!willHaveId || !willHaveSecret || !willHaveEmails) {
        res.status(400).json({ error: "Configure client id, client secret, and at least one allowed email before enabling." });
        return;
      }
    }
    push("google_oauth_enabled", enable);
  }

  if (sets.length === 0) {
    res.status(400).json({ error: "no fields provided" });
    return;
  }
  sets.push("updated_at = NOW()");

  try {
    await query(`UPDATE security_config SET ${sets.join(", ")} WHERE id = 1`, args);
    const s = await getSecurityState();
    res.json({ ...s, redirect_uri: `${originFromReq(req)}/v1/auth/google/callback` });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
