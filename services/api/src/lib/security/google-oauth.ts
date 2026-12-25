/**
 * Google OAuth 2.0 SSO - authorization-code flow implemented with plain fetch
 * (no google-auth-library). Single-user model: a Google account may sign in
 * only when its verified email is on the allowlist in security_config. On
 * success the caller issues the same JWT session cookie as a PIN login.
 */
import { getSecurityConfig } from "./account.js";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_TOKENINFO_ENDPOINT = "https://oauth2.googleapis.com/tokeninfo";

export function buildAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    access_type: "online",
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export interface GoogleIdentity {
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
}

/**
 * Exchange an auth code for tokens, then validate the id_token via Google's
 * tokeninfo endpoint (Google checks the signature server-side). Re-checks the
 * audience and issuer for defense in depth. Returns the verified identity or
 * throws.
 */
export async function exchangeCodeForIdentity(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
): Promise<GoogleIdentity> {
  const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });
  if (!tokenRes.ok) {
    const t = await tokenRes.text().catch(() => "");
    throw new Error(`token exchange failed (${tokenRes.status}): ${t.slice(0, 200)}`);
  }
  const tokens = (await tokenRes.json()) as { id_token?: string };
  if (!tokens.id_token) throw new Error("no id_token in token response");

  const infoRes = await fetch(
    `${GOOGLE_TOKENINFO_ENDPOINT}?id_token=${encodeURIComponent(tokens.id_token)}`,
  );
  if (!infoRes.ok) throw new Error(`id_token validation failed (${infoRes.status})`);
  const claims = (await infoRes.json()) as {
    aud?: string;
    email?: string;
    email_verified?: string | boolean;
    name?: string;
    picture?: string;
    iss?: string;
  };

  if (claims.aud !== clientId) throw new Error("id_token audience mismatch");
  if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") {
    throw new Error("id_token issuer mismatch");
  }
  if (!claims.email) throw new Error("id_token has no email");
  const verified = claims.email_verified === true || claims.email_verified === "true";
  return {
    email: claims.email.toLowerCase(),
    email_verified: verified,
    name: claims.name,
    picture: claims.picture,
  };
}

/** Is this verified email permitted to sign in? */
export async function isEmailAllowed(email: string): Promise<boolean> {
  const c = await getSecurityConfig();
  const allowed = Array.isArray(c.google_allowed_emails) ? c.google_allowed_emails : [];
  return allowed.map((e) => e.toLowerCase()).includes(email.toLowerCase());
}
