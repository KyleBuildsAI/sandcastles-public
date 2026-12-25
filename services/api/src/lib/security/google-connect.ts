/**
 * "Sign in with Google" to connect the owner's own Gmail and Google Calendar to Sandy.
 * Authorization-code flow with offline access, using the same OAuth client as Google SSO (security_config). Sandy hands
 * out a single-use link (10 minutes); the browser goes to Google, comes back to the callback here, and the refresh token
 * is stored encrypted in user_preferences. Scopes: read Gmail, and calendar events (adding one still asks the owner first).
 * Tokens are never logged or returned by any route.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { query } from "../db.js";
import { getSecurityConfig } from "./account.js";
import { decryptSecret, encryptSecret } from "./secret-crypto.js";

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const TOKENINFO_ENDPOINT = "https://oauth2.googleapis.com/tokeninfo";
const REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_CONNECT_SCOPES = [
  "openid", "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.events",
];
export const CALLBACK_PATH = "/v1/auth/google/connect/callback";
export const START_PATH = "/v1/auth/google/connect";
const LINK_MS = 10 * 60 * 1000;

export class GoogleConnectError extends Error {}
interface StoredConnection { email: string; scopes: string[]; refresh_token: string; connected_at: string }

/** Google only redirects to a real https host name, so the callback uses the tailnet name, not the LAN address:
 * GOOGLE_CONNECT_ORIGIN when set, otherwise the address Sandy's bridge reports (its SANDCASTLES_UI_URL). */
const ORIGIN = /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i;
let reportedOrigin: string | null = null;
export function connectOrigin(): string | null {
  const configured = (process.env.GOOGLE_CONNECT_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return ORIGIN.test(configured) ? configured : reportedOrigin;
}
export function useConnectOrigin(origin: unknown): void {
  if (typeof origin === "string" && ORIGIN.test(origin)) reportedOrigin = origin.toLowerCase();
}
export function redirectUri(): string | null {
  const origin = connectOrigin();
  return origin ? origin + CALLBACK_PATH : null;
}
function cloudProject(): string | null {
  try { return (JSON.parse(readFileSync(process.env.GOOGLE_SERVICE_ACCOUNT_PATH ?? "", "utf8")) as { project_id?: string }).project_id ?? null; }
  catch { return null; }
}

async function client(): Promise<{ id: string; secret: string } | null> {
  const c = await getSecurityConfig();
  return c.google_client_id && c.google_client_secret ? { id: c.google_client_id, secret: c.google_client_secret } : null;
}
async function stored(execute: typeof query = query): Promise<StoredConnection | null> {
  const row = await execute<{ google: StoredConnection | null }>("SELECT prefs->'google_connection' AS google FROM user_preferences WHERE id=1");
  const value = row.rows[0]?.google;
  return value && value.refresh_token && value.email ? value : null;
}
async function store(value: StoredConnection | null, execute: typeof query = query): Promise<void> {
  if (value) await execute("UPDATE user_preferences SET prefs = jsonb_set(coalesce(prefs,'{}'::jsonb), '{google_connection}', $1::jsonb) WHERE id=1", [JSON.stringify(value)]);
  else await execute("UPDATE user_preferences SET prefs = coalesce(prefs,'{}'::jsonb) - 'google_connection' WHERE id=1");
  tokenCache = null;
  generation++;
}

/** Safe to show anywhere: no tokens, no secrets. */
export async function googleConnectStatus() {
  const [ready, connection] = await Promise.all([client(), stored()]);
  const project = cloudProject();
  return {
    ready: !!ready && !!connectOrigin(),
    client_configured: !!ready,
    connected: !!connection,
    email: connection?.email ?? null,
    scopes: connection?.scopes ?? [],
    connected_at: connection?.connected_at ?? null,
    redirect_uri: redirectUri(),
    setup_url: "https://console.cloud.google.com/apis/credentials" + (project ? "?project=" + encodeURIComponent(project) : ""),
  };
}

// Single-use links and OAuth states, held in memory: a restart only means asking for a fresh link.
const links = new Map<string, number>();
const states = new Map<string, number>();
function sweep(map: Map<string, number>) { const now = Date.now(); for (const [key, until] of map) if (until < now) map.delete(key); }

export async function issueConnectLink(): Promise<{ url: string; expires_in: number }> {
  const origin = connectOrigin();
  if (!origin || !(await client())) throw new GoogleConnectError("Google sign-in needs a one-time setup first: an OAuth client in Google Cloud, saved in SandCastles' Account page.");
  sweep(links);
  const link = "gc_" + randomBytes(24).toString("base64url");
  links.set(link, Date.now() + LINK_MS);
  return { url: origin + START_PATH + "?link=" + encodeURIComponent(link), expires_in: LINK_MS / 1000 };
}

/** Spends a link and returns where to send the browser, plus the state to bind to its cookie. */
export async function beginConnect(link: unknown): Promise<{ url: string; state: string }> {
  sweep(links);
  if (typeof link !== "string" || !links.has(link)) throw new GoogleConnectError("That sign-in link has expired or was already used. Ask Sandy for a new one.");
  links.delete(link);
  const c = await client(), uri = redirectUri();
  if (!c || !uri) throw new GoogleConnectError("Google sign-in is not set up yet.");
  sweep(states);
  const state = randomBytes(24).toString("base64url");
  states.set(state, Date.now() + LINK_MS);
  const params = new URLSearchParams({ client_id: c.id, redirect_uri: uri, response_type: "code", scope: GOOGLE_CONNECT_SCOPES.join(" "),
    state, access_type: "offline", prompt: "consent", include_granted_scopes: "true" });
  return { url: AUTH_ENDPOINT + "?" + params.toString(), state };
}

/** Finishes the flow: checks the state, trades the code for tokens and stores the refresh token. Returns the account. */
export async function finishConnect(code: unknown, state: unknown, cookieState: unknown, fetcher: typeof fetch = fetch): Promise<string> {
  sweep(states);
  if (typeof state !== "string" || state !== cookieState || !states.has(state)) throw new GoogleConnectError("The sign-in could not be verified. Ask Sandy for a new link and try again.");
  states.delete(state);
  if (typeof code !== "string" || !code) throw new GoogleConnectError("Google didn't finish the sign-in.");
  const c = await client(), uri = redirectUri();
  if (!c || !uri) throw new GoogleConnectError("Google sign-in is not set up yet.");
  const response = await fetcher(TOKEN_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: c.id, client_secret: c.secret, redirect_uri: uri, grant_type: "authorization_code" }).toString() });
  if (!response.ok) throw new GoogleConnectError("Google didn't accept the sign-in (" + response.status + "). Try again.");
  const tokens = await response.json() as { refresh_token?: string; id_token?: string; scope?: string };
  if (!tokens.refresh_token) throw new GoogleConnectError("Google didn't grant ongoing access. Remove Sandy's access in your Google account settings, then sign in again.");
  if (!tokens.id_token) throw new GoogleConnectError("Google didn't say which account signed in.");
  const info = await fetcher(TOKENINFO_ENDPOINT + "?id_token=" + encodeURIComponent(tokens.id_token));
  const claims = info.ok ? await info.json() as { aud?: string; email?: string; iss?: string } : {};
  if (claims.aud !== c.id || !claims.email || !/^(?:https:\/\/)?accounts\.google\.com$/.test(claims.iss ?? "")) throw new GoogleConnectError("Google's answer could not be verified.");
  const scopes = (tokens.scope ?? "").split(" ").filter(Boolean);
  await store({ email: claims.email, scopes, refresh_token: encryptSecret(tokens.refresh_token)!, connected_at: new Date().toISOString() });
  return claims.email;
}

export async function disconnectGoogle(fetcher: typeof fetch = fetch): Promise<void> {
  const connection = await stored();
  if (!connection) return;
  const token = decryptSecret(connection.refresh_token);
  // Revoking is best effort: the stored token is removed either way.
  if (token) await fetcher(REVOKE_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }).toString() }).catch(() => null);
  await store(null);
}

let tokenCache: { token: string; until: number } | null = null;
let generation = 0;
/** Changes whenever the connection does, so cached API clients know to rebuild. */
export function connectionGeneration(): number { return generation; }

/** The connected account's OAuth credentials for Google's client libraries, or null when not connected. */
export async function googleUserCredentials(): Promise<{ clientId: string; clientSecret: string; refreshToken: string; email: string } | null> {
  const [c, connection] = await Promise.all([client(), stored()]);
  const refreshToken = connection ? decryptSecret(connection.refresh_token) : null;
  return c && connection && refreshToken ? { clientId: c.id, clientSecret: c.secret, refreshToken, email: connection.email } : null;
}

/** A current access token for the connected account (refreshed as needed), or null when not connected. */
export async function googleAccessToken(fetcher: typeof fetch = fetch): Promise<string | null> {
  if (tokenCache && tokenCache.until > Date.now() + 60000) return tokenCache.token;
  const creds = await googleUserCredentials();
  if (!creds) return null;
  const response = await fetcher(TOKEN_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, refresh_token: creds.refreshToken, grant_type: "refresh_token" }).toString() });
  if (!response.ok) throw new GoogleConnectError(response.status === 400 ? "Google access was revoked or expired. Sign in with Google again." : "Google is unavailable right now.");
  const body = await response.json() as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new GoogleConnectError("Google is unavailable right now.");
  tokenCache = { token: body.access_token, until: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return body.access_token;
}

/** Test seam: forget links, states and cached tokens. */
export function resetGoogleConnectForTest(): void { links.clear(); states.clear(); tokenCache = null; }
