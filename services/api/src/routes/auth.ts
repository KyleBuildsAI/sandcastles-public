import { Router, type Request } from "express";
import { randomBytes } from "node:crypto";
import { signToken, verifyToken, checkRateLimit, recordLoginAttempt, isAuthEnabled, isAuthRequired } from "../lib/auth.js";
import { verifyPin, setPin } from "../lib/approval.js";
import { isPasswordConfigured, verifyAdminPassword, setAdminPassword } from "../lib/security/admin-password.js";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";
import { getSecurityConfig, isTotpEnabled, verifySecondFactor } from "../lib/security/account.js";
import { buildAuthUrl, exchangeCodeForIdentity, isEmailAllowed } from "../lib/security/google-oauth.js";
import { beginConnect, finishConnect, GoogleConnectError, START_PATH, CALLBACK_PATH } from "../lib/security/google-connect.js";
import type { LoginRequest } from "../types/index.js";

const router = Router();

// Reconstruct the externally-facing origin from forwarded headers (Caddy sets
// X-Forwarded-Proto / X-Forwarded-Host), used to build the OAuth redirect URI.
function originFromReq(req: Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
  const host = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "localhost";
  return `${proto}://${host}`;
}

// Cosmetic only (echoed as expires_in in the login response) - the actual
// signing lives in lib/auth.signToken. Keep the default in sync: "never".
const JWT_EXPIRY = process.env.JWT_EXPIRY ?? "never";

// POST /v1/auth/login - public (no auth required).
//
// Local credential provider: prefers the admin PASSWORD (bcrypt,
// lib/security/admin-password.ts). While no password is set, the legacy
// numeric PIN is accepted for backward compatibility. Once a password
// exists, PIN login is refused - the PIN's remaining job is tier-3
// approval confirmation. Google SSO lives below as a second provider;
// further OAuth providers slot in the same way.
router.post("/v1/auth/login", async (req, res) => {
  const body = req.body as LoginRequest & { password?: unknown };
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";

  const password = typeof body.password === "string" ? body.password : null;
  const pin = typeof body.pin === "string" ? body.pin : null;
  if (!password && !pin) {
    res.status(400).json({ error: "password (or legacy pin) is required" });
    return;
  }

  // Rate limit check
  const rateCheck = checkRateLimit(ip);
  if (!rateCheck.allowed) {
    logEvent("warn", "auth", "Login rate limit triggered", { metadata: { ip } });
    res.status(429).json({ error: "Too many login attempts", retry_after: rateCheck.retryAfter });
    return;
  }

  const passwordConfigured = await isPasswordConfigured();

  let valid = false;
  if (passwordConfigured) {
    // Password mode: the password is the only accepted login credential.
    // A digits-only value submitted in the password field is still checked
    // against the password hash (harmless), but the PIN no longer opens a
    // session on its own.
    valid = password !== null && (await verifyAdminPassword(password));
  } else {
    // Legacy PIN mode (no password set yet). Accept the credential from
    // either field so older clients that POST {pin} keep working.
    const candidate = pin ?? password ?? "";
    if (!/^\d{4,6}$/.test(candidate)) {
      res.status(400).json({ error: "PIN must be 4-6 digits (or set an admin password first)" });
      return;
    }
    const configResult = await query<{ count: string }>(
      "SELECT COUNT(*) as count FROM approval_config"
    );
    if (parseInt(configResult.rows[0].count, 10) === 0) {
      res.status(503).json({ error: "No credential configured. Set one with POST /v1/auth/setup-password (or POST /v1/config/pin)" });
      return;
    }
    valid = await verifyPin(candidate);
  }

  if (!valid) {
    recordLoginAttempt(ip, false);
    logEvent("warn", "auth", "Login failed: invalid credential", { metadata: { ip } });
    res.status(401).json({ error: passwordConfigured ? "Invalid password" : "Invalid PIN" });
    return;
  }

  // 2FA gate: when TOTP is enabled, a valid second factor (TOTP or a one-time
  // recovery code) is required before a session is issued. The PIN was already
  // verified above, so signalling "totp_required" here leaks nothing to anyone
  // who does not already know the PIN.
  if (await isTotpEnabled()) {
    const codeRaw = (req.body as { code?: unknown }).code;
    const code = typeof codeRaw === "string" ? codeRaw.trim() : "";
    if (!code) {
      res.json({ totp_required: true });
      return;
    }
    if (!(await verifySecondFactor(code))) {
      recordLoginAttempt(ip, false);
      logEvent("warn", "auth", "Login failed: invalid 2FA code", { metadata: { ip } });
      res.status(401).json({ error: "Invalid 2FA code" });
      return;
    }
  }

  // Success
  recordLoginAttempt(ip, true);

  // Sign JWT and set httpOnly cookie (C5). Also return the token in the
  // JSON body so CLI/API clients can use Bearer auth. The dashboard will
  // rely on the cookie; the CLI reads the JSON token.
  try {
    const token = signToken();
    logEvent("info", "auth", "Login successful", { metadata: { ip } });
    res.cookie("sandcastles_token", token, {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      // 400 days = the browser-enforced ceiling for cookie lifetime -
      // effectively "never" (house rule: no session expiry, ever).
      maxAge: 400 * 24 * 60 * 60 * 1000,
      path: "/",
    });
    res.json({ token, expires_in: JWT_EXPIRY });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// POST /v1/auth/logout - clear the httpOnly cookie (C5)
router.post("/v1/auth/logout", (_req, res) => {
  res.clearCookie("sandcastles_token", { path: "/" });
  res.json({ ok: true });
});

// POST /v1/auth/rotate-pin - public (gated by current PIN, not by JWT).
//
// Emergency rotation path. The existing POST /v1/config/pin (in
// routes/approvals.ts) is whitelisted from auth middleware to solve the
// chicken-and-egg of initial setup, but it overwrites whatever PIN
// exists without proving the caller knows the current one - so it's
// unsafe to use for rotation when a PIN is already set. This endpoint
// requires the current PIN before it accepts a new one.
//
// Rate limited the same way as /v1/auth/login (the IP-keyed limiter
// in lib/auth.ts). Failed attempts count against the login budget.
router.post("/v1/auth/rotate-pin", async (req, res) => {
  const { current_pin, new_pin } = req.body as { current_pin?: unknown; new_pin?: unknown };
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";

  if (typeof current_pin !== "string" || !/^\d{4,6}$/.test(current_pin)) {
    res.status(400).json({ error: "current_pin must be 4-6 digits" });
    return;
  }
  if (typeof new_pin !== "string" || !/^\d{4,6}$/.test(new_pin)) {
    res.status(400).json({ error: "new_pin must be 4-6 digits" });
    return;
  }
  if (current_pin === new_pin) {
    res.status(400).json({ error: "new_pin must differ from current_pin" });
    return;
  }

  // Same rate-limit budget as login. A successful rotation does NOT
  // reset the budget - keep that conservative.
  const rateCheck = checkRateLimit(ip);
  if (!rateCheck.allowed) {
    logEvent("warn", "auth", "PIN rotation rate limit triggered", { metadata: { ip } });
    res.status(429).json({ error: "Too many auth attempts", retry_after: rateCheck.retryAfter });
    return;
  }

  // Caller must prove knowledge of the current PIN.
  const valid = await verifyPin(current_pin);
  if (!valid) {
    recordLoginAttempt(ip, false);
    logEvent("warn", "auth", "PIN rotation failed: invalid current_pin", { metadata: { ip } });
    res.status(401).json({ error: "Invalid current PIN" });
    return;
  }

  try {
    await setPin(new_pin);
    recordLoginAttempt(ip, true);
    logEvent("info", "auth", "PIN rotated successfully", { metadata: { ip } });
    res.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// ── Google OAuth SSO (public - these are mounted before authMiddleware) ──────

// GET /v1/auth/sso-status - whether the dashboard should show the Google button.
router.get("/v1/auth/sso-status", async (_req, res) => {
  try {
    const c = await getSecurityConfig();
    res.json({ google_enabled: !!(c.google_oauth_enabled && c.google_client_id && c.google_client_secret) });
  } catch {
    res.json({ google_enabled: false });
  }
});

// GET /v1/auth/google/start - redirect the browser to Google's consent screen.
router.get("/v1/auth/google/start", async (req, res) => {
  try {
    const c = await getSecurityConfig();
    if (!c.google_oauth_enabled || !c.google_client_id || !c.google_client_secret) {
      res.status(503).json({ error: "Google SSO is not configured" });
      return;
    }
    const state = randomBytes(16).toString("hex");
    // CSRF: bind the OAuth state to a short-lived httpOnly cookie. sameSite=lax
    // so it survives the top-level redirect back from Google.
    res.cookie("g_oauth_state", state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 10 * 60 * 1000, path: "/" });
    res.redirect(buildAuthUrl(c.google_client_id, `${originFromReq(req)}/v1/auth/google/callback`, state));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/auth/google/callback - exchange the code, allowlist-check the verified
// email, then issue the same JWT session cookie as a PIN login.
router.get("/v1/auth/google/callback", async (req, res) => {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const cookieState = (req as unknown as { cookies?: Record<string, string> }).cookies?.g_oauth_state;
  res.clearCookie("g_oauth_state", { path: "/" });
  const fail = (reason: string) => res.redirect("/login?sso_error=" + encodeURIComponent(reason));
  try {
    if (!code) return fail("missing code");
    if (!state || !cookieState || state !== cookieState) return fail("state mismatch");
    const c = await getSecurityConfig();
    if (!c.google_oauth_enabled || !c.google_client_id || !c.google_client_secret) return fail("SSO not configured");

    const identity = await exchangeCodeForIdentity(
      code, c.google_client_id, c.google_client_secret, `${originFromReq(req)}/v1/auth/google/callback`,
    );
    if (!identity.email_verified) return fail("email not verified");
    if (!(await isEmailAllowed(identity.email))) {
      logEvent("warn", "auth", "Google SSO denied: email not allowed", { metadata: { email: identity.email } });
      return fail("account not allowed");
    }

    const token = signToken();
    res.cookie("sandcastles_token", token, { httpOnly: true, secure: true, sameSite: "strict", maxAge: 400 * 24 * 60 * 60 * 1000, path: "/" });
    logEvent("info", "auth", "Google SSO login successful", { metadata: { email: identity.email } });
    res.redirect("/");
  } catch (err) {
    logEvent("warn", "auth", "Google SSO callback error", { metadata: { error: err instanceof Error ? err.message : String(err) } });
    return fail("sign-in failed");
  }
});

// ── Connect Google data for Sandy (public; a single-use link from Sandy is the credential) ──────

// A small page the owner sees after signing in, in Sandy's colors. Nothing in it comes from Google but the address.
function connectPage(title: string, body: string): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0b0b;color:#f2f2f2;font:16px/1.5 system-ui,sans-serif}main{max-width:26rem;padding:24px}h1{font-size:1.4rem;color:#c0ff04;margin:0 0 .5rem}p{color:#cfcfcf}</style></head>
<body><main><h1>${escape(title)}</h1><p>${escape(body)}</p></main></body></html>`;
}
const CONNECT_COOKIE = "g_connect_state";

// GET /v1/auth/google/connect?link=... - spends Sandy's link and sends the browser to Google's consent screen.
router.get(START_PATH, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { url, state } = await beginConnect(req.query.link);
    res.cookie(CONNECT_COOKIE, state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 10 * 60 * 1000, path: START_PATH });
    res.redirect(url);
  } catch (err) {
    res.status(400).type("html").send(connectPage("Couldn't start Google sign-in", err instanceof GoogleConnectError ? err.message : "Something went wrong. Ask Sandy for a new link."));
  }
});

// GET /v1/auth/google/connect/callback - Google returns here; the refresh token is stored encrypted.
router.get(CALLBACK_PATH, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const cookieState = (req as unknown as { cookies?: Record<string, string> }).cookies?.[CONNECT_COOKIE];
  res.clearCookie(CONNECT_COOKIE, { path: START_PATH });
  if (typeof req.query.error === "string") {
    res.status(400).type("html").send(connectPage("Google wasn't connected", "The sign-in was cancelled. Ask Sandy for a new link whenever you're ready."));
    return;
  }
  try {
    const email = await finishConnect(req.query.code, req.query.state, cookieState);
    logEvent("info", "auth", "Google data connected for Sandy");
    res.type("html").send(connectPage("Google connected", `Sandy can now read ${email}'s Gmail and see its calendar. You can close this tab and go back to Sandy.`));
  } catch (err) {
    logEvent("warn", "auth", "Google connect failed", { metadata: { reason: err instanceof GoogleConnectError ? err.message : "unexpected" } });
    res.status(400).type("html").send(connectPage("Google wasn't connected", err instanceof GoogleConnectError ? err.message : "Something went wrong. Ask Sandy for a new link."));
  }
});

// POST /v1/auth/verify - protected (requires auth middleware)
router.post("/v1/auth/verify", (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    res.status(401).json({ error: "No token provided" });
    return;
  }

  try {
    const decoded = verifyToken(authHeader.slice(7));
    // exp-less tokens are the norm now (sessions never expire).
    const expiresAt = decoded.exp ? new Date(decoded.exp * 1000).toISOString() : "never";
    res.json({ valid: true, expires_at: expiresAt });
  } catch {
    // fire-and-forget
    res.status(401).json({ error: "Invalid or expired token" });
  }
});

// Public: login-surface metadata. authRequired is ALWAYS true now (the
// auth-off toggle is retired); password_configured tells the login screen
// whether to render a password field or the legacy PIN pad.
router.get("/v1/auth/status", async (_req, res) => {
  let passwordConfigured = false;
  try { passwordConfigured = await isPasswordConfigured(); } catch { /* default false */ }
  res.json({
    authEnabled: isAuthEnabled(),
    authRequired: isAuthRequired(),
    password_configured: passwordConfigured,
  });
});

// POST /v1/auth/setup-password - set or rotate the admin password.
//
// First-run wizard path: while NO credential exists at all (no password, no
// PIN), this is open so a fresh deployment can bootstrap - exactly like the
// existing /v1/config/pin bootstrap. Once any credential exists, callers
// must prove it: a valid session (cookie/Bearer processed by authMiddleware
// is not available here since this path is public, so we demand the current
// credential in the body).
router.post("/v1/auth/setup-password", async (req, res) => {
  const body = req.body as { password?: unknown; current_password?: unknown; current_pin?: unknown };
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  const newPassword = typeof body.password === "string" ? body.password : "";

  const rateCheck = checkRateLimit(ip);
  if (!rateCheck.allowed) {
    res.status(429).json({ error: "Too many auth attempts", retry_after: rateCheck.retryAfter });
    return;
  }

  try {
    const passwordConfigured = await isPasswordConfigured();
    const pinCount = await query<{ count: string }>("SELECT COUNT(*) as count FROM approval_config");
    const pinConfigured = parseInt(pinCount.rows[0].count, 10) > 0;

    if (passwordConfigured || pinConfigured) {
      // Rotation: prove the current credential.
      const currentPassword = typeof body.current_password === "string" ? body.current_password : "";
      const currentPin = typeof body.current_pin === "string" ? body.current_pin : "";
      let proven = false;
      if (passwordConfigured && currentPassword) proven = await verifyAdminPassword(currentPassword);
      else if (!passwordConfigured && currentPin) proven = await verifyPin(currentPin);
      if (!proven) {
        recordLoginAttempt(ip, false);
        res.status(401).json({ error: passwordConfigured ? "current_password is wrong or missing" : "current_pin is wrong or missing" });
        return;
      }
    }

    await setAdminPassword(newPassword);
    recordLoginAttempt(ip, true);
    logEvent("info", "auth", "Admin password set", { metadata: { ip } });
    res.json({ ok: true, password_configured: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// The auth-off toggle is retired: authentication is always required so the
// stack is safe beyond a trusted LAN. 410 Gone tells old dashboards clearly.
router.post("/v1/config/auth-required", (_req, res) => {
  res.status(410).json({ error: "The auth-off toggle has been removed: authentication is always required now" });
});

export default router;
