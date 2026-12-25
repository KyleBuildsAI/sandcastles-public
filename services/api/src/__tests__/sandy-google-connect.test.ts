import { test, mock } from "node:test";
import assert from "node:assert/strict";

process.env.SECRETS_ENC_KEY = "test-encryption-key";
let prefs: Record<string, unknown> = {};
const writes: string[] = [];
mock.module("../lib/db.js", { namedExports: { query: async (sql: string, args: unknown[] = []) => {
  if (sql.startsWith("SELECT prefs->'google_connection'")) return { rows: [{ google: prefs.google_connection ?? null }] };
  if (sql.includes("jsonb_set")) { prefs.google_connection = JSON.parse(args[0] as string); writes.push("set"); return { rows: [] }; }
  if (sql.includes("- 'google_connection'")) { delete prefs.google_connection; writes.push("clear"); return { rows: [] }; }
  throw new Error("unexpected query " + sql);
} } });
let configured = true;
mock.module("../lib/security/account.js", { namedExports: { getSecurityConfig: async () => configured ? { google_client_id: "client-1.apps.googleusercontent.com", google_client_secret: "shh" } : { google_client_id: null, google_client_secret: null } } });
const { issueConnectLink, beginConnect, finishConnect, googleConnectStatus, googleAccessToken, disconnectGoogle, GoogleConnectError, resetGoogleConnectForTest, useConnectOrigin, connectOrigin } = await import("../lib/security/google-connect.js");

test("the callback address comes from the bridge's tailnet name, never from a LAN address or a lookalike", () => {
  assert.equal(connectOrigin(), null);
  useConnectOrigin("https://10.0.0.50");
  useConnectOrigin("https://evil.example/phish");
  useConnectOrigin("http://sandcastles-api.example.ts.net");
  assert.equal(connectOrigin(), null);
  useConnectOrigin("https://sandcastles-api.example.ts.net");
  assert.equal(connectOrigin(), "https://sandcastles-api.example.ts.net");
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function google(calls: string[]) {
  return (async (url: string, init?: RequestInit) => {
    calls.push(String(url).split("?")[0]);
    if (String(url).split("?")[0] === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("grant_type") === "refresh_token") return json({ access_token: "access-1", expires_in: 3600 });
      return json({ refresh_token: "refresh-1", id_token: "id-1", scope: "openid email https://www.googleapis.com/auth/gmail.readonly" });
    }
    if (String(url).startsWith("https://oauth2.googleapis.com/tokeninfo")) return json({ aud: "client-1.apps.googleusercontent.com", email: "owner@gmail.com", iss: "https://accounts.google.com" });
    if (String(url).startsWith("https://oauth2.googleapis.com/revoke")) return json({});
    throw new Error("unexpected fetch " + url);
  }) as typeof fetch;
}

test("a link from Sandy opens Google's consent once, asking for offline Gmail read and calendar access", async () => {
  resetGoogleConnectForTest(); prefs = {};
  const { url } = await issueConnectLink();
  assert.match(url, /^https:\/\/sandcastles-api\.example\.ts\.net\/v1\/auth\/google\/connect\?link=gc_/);
  const link = new URL(url).searchParams.get("link");
  const { url: consent, state } = await beginConnect(link);
  const params = new URL(consent).searchParams;
  assert.equal(params.get("redirect_uri"), "https://sandcastles-api.example.ts.net/v1/auth/google/connect/callback");
  assert.equal(params.get("access_type"), "offline");
  assert.match(params.get("scope")!, /gmail\.readonly/);
  assert.match(params.get("scope")!, /calendar\.events/);
  assert.equal(params.get("state"), state);
  await assert.rejects(beginConnect(link), GoogleConnectError, "single use");
  await assert.rejects(beginConnect("gc_made_up"), GoogleConnectError);
});

test("the callback checks the state against its cookie, stores the refresh token encrypted, and never shows it", async () => {
  resetGoogleConnectForTest(); prefs = {};
  const { url } = await issueConnectLink();
  const { state } = await beginConnect(new URL(url).searchParams.get("link"));
  const calls: string[] = [];
  await assert.rejects(finishConnect("code-1", state, "another-state", google(calls)), GoogleConnectError, "cookie must match");
  const { state: fresh } = await beginConnect(new URL((await issueConnectLink()).url).searchParams.get("link"));
  assert.equal(await finishConnect("code-1", fresh, fresh, google(calls)), "owner@gmail.com");
  const saved = prefs.google_connection as { refresh_token: string; email: string };
  assert.equal(saved.email, "owner@gmail.com");
  assert.notEqual(saved.refresh_token, "refresh-1");
  const status = await googleConnectStatus();
  assert.equal(status.connected, true);
  assert.equal(JSON.stringify(status).includes("refresh"), false);
  await assert.rejects(finishConnect("code-1", fresh, fresh, google(calls)), GoogleConnectError, "a state works once");
});

test("Sandy gets fresh access tokens from the stored refresh token, and disconnecting revokes and forgets it", async () => {
  const calls: string[] = [];
  assert.equal(await googleAccessToken(google(calls)), "access-1");
  assert.equal(await googleAccessToken(google(calls)), "access-1");
  assert.equal(calls.filter(c => c.endsWith("/token")).length, 1, "cached until near expiry");
  await disconnectGoogle(google(calls));
  assert.ok(calls.some(c => c.endsWith("/revoke")));
  assert.equal((await googleConnectStatus()).connected, false);
  assert.equal(await googleAccessToken(google(calls)), null);
});

test("without the OAuth client, Sandy explains the one-time setup instead of a broken link", async () => {
  configured = false;
  const status = await googleConnectStatus();
  assert.equal(status.ready, false);
  await assert.rejects(issueConnectLink(), /one-time setup/);
  configured = true;
});

test("asking to connect Google, or about the calendar, is recognized; writing to the calendar is not read as a question", async () => {
  const { isGoogleConnectRequest, calendarLookup } = await import("../lib/voice/google-voice.js");
  for (const said of ["Connect my Google account", "Sign in with Google", "Can you link my Gmail?", "hook up my calendar"]) assert.equal(isGoogleConnectRequest(said), true, said);
  for (const said of ["What's on Google today?", "Do I have new email?"]) assert.equal(isGoogleConnectRequest(said), false, said);
  const now = new Date("2026-10-29T18:00:00Z");
  assert.deepEqual(calendarLookup("What's on my calendar today?", now), { date: "2026-10-29", days: 1, label: "today" });
  assert.deepEqual(calendarLookup("Do I have any meetings tomorrow?", now), { date: "2026-10-30", days: 1, label: "tomorrow" });
  assert.equal(calendarLookup("What's my schedule this week?", now)?.days, 7);
  assert.equal(calendarLookup("Add a meeting to my calendar tomorrow", now), null);
  assert.equal(calendarLookup("Schedule a job to run tonight", now), null);
});
