/**
 * Testing foundation - auth hardening primitives.
 *
 * Covers the pure decision logic the default-deny surface rests on:
 *   - isPublicPath: the explicit allowlist (everything else 401s)
 *   - isAuthRequired: hardwired true (the LAN-open bypass is gone)
 *   - api-key format + hashing (sha256 at rest, sck_ prefix)
 *   - admin password strength gate (no digit-only "passwords")
 *
 * db/logger are mocked; no Postgres, no network.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: { query: async () => ({ rows: [] }) },
});
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: async () => undefined },
});

const { isPublicPath, isAuthRequired } = await import("../lib/auth.js");
const { hashApiKey, looksLikeApiKey, API_KEY_PREFIX } = await import("../lib/security/api-keys.js");
const { validatePasswordStrength } = await import("../lib/security/admin-password.js");

// ── isPublicPath (the whole default-deny surface) ──────────────────────────

test("isPublicPath: the login surface and health probes are public", () => {
  for (const p of [
    "/health", "/healthz", "/v1/auth/login", "/v1/auth/logout", "/v1/auth/status",
    "/v1/auth/setup-password", "/v1/auth/google/start", "/v1/auth/google/callback",
    "/v1/config/pin", "/v1/cert", "/v1/widgets/c/some-widget",
  ]) {
    assert.equal(isPublicPath("GET", p), true, p);
  }
});

test("isPublicPath: webhooks are public at the router (secret enforced inside)", () => {
  assert.equal(isPublicPath("POST", "/v1/webhooks/my-hook"), true);
});

test("isPublicPath: everything else is NOT public", () => {
  for (const p of [
    "/v1/tasks", "/v1/chat", "/v1/dead-letter", "/v1/api-keys", "/v1/models",
    "/v1/skills", "/v1/memory", "/v1/wallets", "/v1/agents", "/v1/settings",
    "/v1/authx", "/v1/auth-lookalike", "/healthzz",
  ]) {
    assert.equal(isPublicPath("GET", p), false, p);
    assert.equal(isPublicPath("POST", p), false, p);
  }
});

test("isPublicPath: prefix matching cannot be abused by lookalikes", () => {
  assert.equal(isPublicPath("GET", "/v1/certx"), false);
  assert.equal(isPublicPath("GET", "/v1/widgets/candidates"), false);
  assert.equal(isPublicPath("GET", "/v1/webhooksx"), false);
});

test("isPublicPath: sandboxed file serve is GET-only and UUID-gated", () => {
  const uuid = "12345678-90ab-cdef-1234-567890abcdef";
  assert.equal(isPublicPath("GET", `/v1/files/${uuid}/serve`), true);
  assert.equal(isPublicPath("POST", `/v1/files/${uuid}/serve`), false);
  assert.equal(isPublicPath("GET", "/v1/files/not-a-uuid/serve"), false);
  assert.equal(isPublicPath("GET", `/v1/files/${uuid}/content`), false);
});

test("isAuthRequired: always true (the auth-off bypass is removed)", () => {
  assert.equal(isAuthRequired(), true);
});

// ── API keys ────────────────────────────────────────────────────────────────

test("api keys: format is sck_ + 40 hex and nothing else", () => {
  assert.equal(looksLikeApiKey(API_KEY_PREFIX + "a".repeat(40)), true);
  assert.equal(looksLikeApiKey(API_KEY_PREFIX + "A".repeat(40)), false); // hex is lowercase
  assert.equal(looksLikeApiKey(API_KEY_PREFIX + "a".repeat(39)), false);
  assert.equal(looksLikeApiKey("sk-" + "a".repeat(40)), false);
  assert.equal(looksLikeApiKey(""), false);
});

test("api keys: sha256 hashing is deterministic and never stores plaintext", () => {
  const key = API_KEY_PREFIX + "0123456789abcdef0123456789abcdef01234567";
  const h1 = hashApiKey(key);
  const h2 = hashApiKey(key);
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.notEqual(h1.includes(key), true);
  assert.notEqual(hashApiKey(key + "x"), h1);
});

// ── Admin password strength ─────────────────────────────────────────────────

test("password strength: rejects short and digit-only secrets", () => {
  assert.ok(validatePasswordStrength("short"));
  assert.ok(validatePasswordStrength("123456789012"), "digits-only is a PIN, not a password");
  assert.equal(validatePasswordStrength("correct-horse-battery"), null);
  assert.equal(validatePasswordStrength("Abcdefgh1!"), null);
});
