import crypto from "node:crypto";

/**
 * Scoped widget-page tokens.
 *
 * A Tier C widget runs in a null-origin sandboxed iframe: it cannot send the
 * dashboard's cookies or read its JWT, which is exactly the isolation we want,
 * but it also means the page has NO way to persist anything (storage APIs throw
 * on a null origin). These tokens give a served widget page one narrow
 * capability: reading and writing ITS OWN `state.data` blob via the public
 * /v1/widgets/c/:slug/state endpoints. The token is slug-scoped and expiring,
 * signed with the server's JWT_SECRET, and embedded into the page at render
 * time. Leaking it grants nothing beyond what the page itself already is: the
 * ability to mutate that one widget's own state.
 */

// Effectively never (10 years). House rule: nothing in SandCastles expires
// out from under the user - a widget saved to a phone home screen must
// keep loading/saving its state indefinitely, not die after a day. The
// token stays slug-scoped (leak grants only that one widget's own state).
const TOKEN_TTL_SECONDS = 10 * 365 * 24 * 3600;

function signingSecret(): string | null {
  const secret = process.env.JWT_SECRET;
  return typeof secret === "string" && secret.length > 0 ? secret : null;
}

function hmac(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/** Mint a token for a served widget page; null when auth is not configured. */
export function mintWidgetToken(slug: string): string | null {
  const secret = signingSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
  return `${slug}.${exp}.${hmac(`${slug}.${exp}`, secret)}`;
}

/** Verify a token presented to the state endpoints for a specific slug. */
export function verifyWidgetToken(slug: string, token: string): boolean {
  const secret = signingSecret();
  if (!secret || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [tokenSlug, expStr, mac] = parts;
  if (tokenSlug !== slug) return false;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const expected = hmac(`${tokenSlug}.${exp}`, secret);
  if (mac.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(mac, "utf8"), Buffer.from(expected, "utf8"));
  } catch (err) {
    return false;
  }
}
