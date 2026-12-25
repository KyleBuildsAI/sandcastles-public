import jwt, { type SignOptions } from "jsonwebtoken";
import type { Request, Response, NextFunction } from "express";
import { query } from "./db.js";
import { config } from "./config/env.js";
import { childLogger } from "./observability/pino-logger.js";

const authLog = childLogger({ component: "auth" });

// Validated at startup (min 32 chars) in production; empty only under the
// test-runtime lenient parse, where the existing setup-mode branch applies.
const JWT_SECRET = config.JWT_SECRET || undefined;
// Sessions never expire by default (owner's decision, 2026-07-11): this is
// a single-user box on a private LAN/tailnet, and time-based expiry only
// produced surprise "Session expired" dead-ends on devices. Security is
// covered by the session-epoch kill switch instead - "log out all devices"
// and any PIN/2FA change instantly invalidate every outstanding token.
// Set JWT_EXPIRY to a duration ("24h", "7d") to reinstate expiry via env.
const JWT_EXPIRY = config.JWT_EXPIRY;

let authEnabled = false;

// HARDENED (auth-hardening): authentication is ALWAYS required. The old
// optional-PIN toggle (security_config.auth_required, migration 097) let an
// operator open the whole API to the LAN; that bypass is gone so the stack is
// safe to deploy beyond a trusted network. Tailscale (or any network layer)
// is additive, never a substitute. isAuthRequired() is kept because every WS
// gateway gates on it - it now always returns true.
export async function loadAuthRequired(): Promise<void> {
  try {
    const r = await query<{ auth_required: boolean }>("SELECT auth_required FROM security_config WHERE id = 1");
    if (r.rows[0]?.auth_required === false) {
      authLog.warn("security_config.auth_required=false is DEPRECATED and ignored: authentication is always enforced now");
    }
  } catch { /* flag is ignored either way */ }
}

/** The auth-off toggle is retired: always required. Kept for callers. */
export async function setAuthRequired(_required: boolean): Promise<void> {
  throw new Error("The auth-off toggle has been removed: authentication is always required");
}

/** Always true (kept because authMiddleware + all WS gateways call it). */
export function isAuthRequired(): boolean {
  return true;
}

export function signToken(): string {
  if (!JWT_SECRET) throw new Error("JWT_SECRET not configured");
  // "never" = sign without an exp claim; revocation still works via the
  // session epoch (tokens issued before an epoch bump are rejected).
  const opts: SignOptions = JWT_EXPIRY === "never"
    ? {}
    : { expiresIn: JWT_EXPIRY as unknown as SignOptions["expiresIn"] };
  return jwt.sign(
    { user: "admin", iat: Math.floor(Date.now() / 1000) },
    JWT_SECRET,
    opts
  );
}

// In-memory session epoch (unix seconds). Any token whose iat predates it is
// revoked. Cached so verifyToken stays synchronous; loaded at startup and
// updated in-process whenever it is bumped.
let sessionEpoch = 0;

export async function loadSessionEpoch(): Promise<void> {
  try {
    const r = await query<{ session_epoch: string }>("SELECT session_epoch FROM security_config WHERE id = 1");
    sessionEpoch = parseInt(r.rows[0]?.session_epoch ?? "0", 10) || 0;
  } catch {
    sessionEpoch = 0;
  }
}

/** Invalidate every outstanding token by moving the epoch to now. Returns the
 *  new epoch. Called on "log out all devices" and on PIN / 2FA changes. */
export async function bumpSessionEpoch(): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  await query("UPDATE security_config SET session_epoch = $1 WHERE id = 1", [now]);
  sessionEpoch = now;
  return now;
}

export function verifyToken(token: string): { user: string; exp?: number; iat?: number } {
  if (!JWT_SECRET) throw new Error("JWT_SECRET not configured");
  // Pin the algorithm to HS256 to block alg-confusion (e.g. "none"/RS256) tricks.
  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as { user: string; exp?: number; iat?: number };
  if (sessionEpoch > 0 && typeof decoded.iat === "number" && decoded.iat < sessionEpoch) {
    throw new Error("token revoked");
  }
  return decoded;
}

export function isAuthEnabled(): boolean {
  return authEnabled;
}

/**
 * The explicit public allowlist - the ONLY paths reachable without auth.
 * Everything else default-DENIES. Each entry has a reason:
 *   /health, /healthz            liveness probes
 *   /v1/auth/login|logout|status|sso-status|setup-password|google/*
 *                                the login surface itself
 *   /v1/config/pin               first-run setup (guarded: overwrite-safe
 *                                rotation lives behind current-PIN proof)
 *   /v1/cert                     CA cert download for HTTPS trust bootstrap
 *   /v1/webhooks                 per-hook MANDATORY shared secret (403 without)
 *   /v1/widgets/c                Tier C widget HTML for null-origin sandboxed
 *                                iframes, which cannot send credentials
 */
const PUBLIC_PATHS = [
  "/health", "/healthz",
  "/v1/auth/login", "/v1/auth/logout", "/v1/auth/status", "/v1/auth/sso-status",
  "/v1/auth/setup-password", "/v1/auth/google", "/v1/auth/rotate-pin",
  "/v1/config/pin", "/v1/cert", "/v1/webhooks", "/v1/widgets/c",
];

export function isPublicPath(method: string, path: string): boolean {
  if (PUBLIC_PATHS.some((p) => path === p || path.startsWith(p + "/"))) return true;
  // GET /v1/files/:id/serve feeds <img> tags inside null-origin sandboxed
  // iframes (Sandy artifacts), which cannot send credentials. GET-only,
  // UUID-gated here and again at the route.
  return method === "GET" && /^\/v1\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/serve$/i.test(path);
}

export type AuthVia = "cookie" | "bearer" | "api-key";

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (isPublicPath(req.method, req.path)) {
    next();
    return;
  }

  // H1: When auth is not enabled (no JWT_SECRET, no PIN - initial setup),
  // restrict to only the public setup endpoints above. Default-deny.
  if (!authEnabled) {
    res.status(503).json({ error: "System not configured. Set a PIN first via POST /v1/config/pin" });
    return;
  }

  // Programmatic access: X-API-Key (hashed at rest, revocable). Checked first
  // so agents never depend on cookie/JWT semantics.
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.length > 0) {
    import("./security/api-keys.js")
      .then(({ verifyApiKey }) => verifyApiKey(apiKey))
      .then((ok) => {
        if (ok) {
          res.locals.authVia = "api-key" satisfies AuthVia;
          next();
        } else {
          res.status(401).json({ error: "Invalid API key" });
        }
      })
      .catch(() => res.status(401).json({ error: "Invalid API key" }));
    return;
  }

  // C5: httpOnly cookie first (dashboard), then Bearer header (CLI/agents).
  const cookieToken = (req as unknown as { cookies?: Record<string, string> }).cookies?.sandcastles_token;
  const authHeader = req.headers.authorization;
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const token = cookieToken ?? bearer;

  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    verifyToken(token);
    res.locals.authVia = (cookieToken ? "cookie" : "bearer") satisfies AuthVia;
    next();
  } catch {
    // fire-and-forget
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

/**
 * CSRF protection for cookie-authenticated state changes (double defense on
 * top of SameSite=Strict): any non-GET/HEAD/OPTIONS request whose auth came
 * from the session COOKIE must carry an Origin (or Referer) header whose host
 * matches the request Host. Bearer- and API-key-authenticated requests are
 * exempt - those credentials cannot be attached by a cross-site attacker.
 * Mount immediately after authMiddleware.
 */
export function csrfMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (res.locals.authVia !== "cookie") { next(); return; }
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") { next(); return; }

  const source = (req.headers.origin as string | undefined)
    ?? (req.headers.referer as string | undefined);
  if (!source) {
    res.status(403).json({ error: "Cross-site request blocked (missing Origin)" });
    return;
  }
  try {
    const srcHost = new URL(source).host;
    // Host of this request as the browser saw it (Caddy forwards Host).
    const reqHost = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "";
    if (srcHost !== reqHost) {
      authLog.warn({ srcHost, reqHost, path: req.path }, "CSRF check failed: origin/host mismatch");
      res.status(403).json({ error: "Cross-site request blocked" });
      return;
    }
  } catch {
    res.status(403).json({ error: "Cross-site request blocked (bad Origin)" });
    return;
  }
  next();
}

// --- Login rate limiting (in-memory) ---
const loginAttempts = new Map<string, { count: number; firstAttempt: number; blockedUntil: number }>();
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 60000;   // 1 minute window
const LOCKOUT_MS = 300000; // 5 minute lockout

export function checkRateLimit(ip: string): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  const entry = loginAttempts.get(ip);

  if (!entry) return { allowed: true };

  // Currently locked out?
  if (entry.blockedUntil > now) {
    return { allowed: false, retryAfter: Math.ceil((entry.blockedUntil - now) / 1000) };
  }

  // Window expired? Reset.
  if (now - entry.firstAttempt > WINDOW_MS && entry.blockedUntil <= now) {
    loginAttempts.delete(ip);
    return { allowed: true };
  }

  return { allowed: true };
}

export function recordLoginAttempt(ip: string, success: boolean): void {
  if (success) {
    loginAttempts.delete(ip);
    return;
  }
  const now = Date.now();
  const entry = loginAttempts.get(ip) ?? { count: 0, firstAttempt: now, blockedUntil: 0 };

  // If window expired, start fresh
  if (now - entry.firstAttempt > WINDOW_MS && entry.blockedUntil <= now) {
    entry.count = 0;
    entry.firstAttempt = now;
  }

  entry.count++;
  if (entry.count >= MAX_ATTEMPTS) {
    entry.blockedUntil = now + LOCKOUT_MS;
  }
  loginAttempts.set(ip, entry);
}

// H5: Prune expired entries every 5 minutes to prevent unbounded Map growth.
// unref(): this housekeeping timer must never keep the process (or a test
// runner that imported this module) alive on its own.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of loginAttempts) {
    if (entry.blockedUntil < now && now - entry.firstAttempt > WINDOW_MS) {
      loginAttempts.delete(ip);
    }
  }
}, 5 * 60 * 1000).unref();

export async function checkAuthState(): Promise<boolean> {
  if (JWT_SECRET) {
    authEnabled = true;
    authLog.info("Auth enabled (JWT)");
    return true;
  }

  // No JWT_SECRET - check if a PIN exists
  try {
    const result = await query<{ count: string }>(
      "SELECT COUNT(*) as count FROM approval_config"
    );
    const pinExists = parseInt(result.rows[0].count, 10) > 0;

    if (pinExists) {
      authLog.fatal("PIN is configured but JWT_SECRET is missing. Set JWT_SECRET in .env.");
      return false;
    }

    // No PIN, no JWT_SECRET - initial setup mode
    authEnabled = false;
    authLog.warn("No PIN configured. Auth disabled. Set a PIN with POST /v1/config/pin then set JWT_SECRET and restart.");
    return true;
  } catch (err) {
    // DB not ready yet - allow startup, check again later
    authLog.error({ err }, "Could not check auth state (DB not ready)");
    return true;
  }
}
