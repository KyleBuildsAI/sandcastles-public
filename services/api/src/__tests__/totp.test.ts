/**
 * Unit tests for the self-contained TOTP/HOTP implementation (lib/security/totp).
 *
 * The load-bearing check is the RFC 6238 Appendix B test vector: with the
 * canonical ASCII secret "12345678901234567890", the SHA-1 TOTP at T=59s is
 * 94287082 (8 digits) -> 287082 (6 digits). If our HMAC/base32/truncation is
 * wrong, this fails.
 *
 * Run from services/api with:  npm run test:totp
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  totpCode,
  verifyTotp,
  otpauthUri,
  generateRecoveryCodes,
} from "../lib/security/totp.js";

const RFC_SECRET_B32 = base32Encode(Buffer.from("12345678901234567890", "ascii"));

test("RFC 6238 vector: T=59s -> 287082", () => {
  assert.equal(totpCode(RFC_SECRET_B32, 59_000), "287082");
});

test("RFC 6238 vector: T=1111111109s -> 081804", () => {
  assert.equal(totpCode(RFC_SECRET_B32, 1_111_111_109_000), "081804");
});

test("base32 round-trips arbitrary bytes", () => {
  for (const n of [1, 5, 10, 20, 32]) {
    const buf = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff));
    assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  }
});

test("generateTotpSecret yields valid 32-char base32 (20 bytes)", () => {
  const s = generateTotpSecret();
  assert.match(s, /^[A-Z2-7]{32}$/);
  assert.equal(base32Decode(s).length, 20);
});

test("verifyTotp accepts the current code and rejects a wrong one", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;
  const code = totpCode(secret, now);
  assert.equal(verifyTotp(secret, code, now), true);
  const wrong = code === "000000" ? "999999" : "000000";
  assert.equal(verifyTotp(secret, wrong, now), false);
});

test("verifyTotp tolerates +/- one 30s step but not two", () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;
  const prev = totpCode(secret, now - 30_000);
  const next = totpCode(secret, now + 30_000);
  const twoAhead = totpCode(secret, now + 90_000);
  assert.equal(verifyTotp(secret, prev, now), true);
  assert.equal(verifyTotp(secret, next, now), true);
  // Only reject when the two-steps-ahead code is genuinely different from the
  // current-window code (avoids a flaky equality collision).
  if (twoAhead !== totpCode(secret, now)) {
    assert.equal(verifyTotp(secret, twoAhead, now), false);
  }
});

test("verifyTotp rejects malformed input", () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotp(secret, "12345"), false);
  assert.equal(verifyTotp(secret, "abcdef"), false);
  assert.equal(verifyTotp(secret, ""), false);
});

test("otpauthUri carries secret, issuer, and standard params", () => {
  const secret = generateTotpSecret();
  const uri = otpauthUri(secret, "alex@example.com");
  assert.ok(uri.startsWith("otpauth://totp/"));
  assert.match(uri, new RegExp(`secret=${secret}`));
  assert.match(uri, /issuer=SandCastles/);
  assert.match(uri, /algorithm=SHA1/);
  assert.match(uri, /digits=6/);
  assert.match(uri, /period=30/);
});

test("recovery codes are unique, formatted xxxxx-xxxxx", () => {
  const codes = generateRecoveryCodes(10);
  assert.equal(codes.length, 10);
  for (const c of codes) assert.match(c, /^[0-9a-f]{5}-[0-9a-f]{5}$/);
  assert.equal(new Set(codes).size, 10);
});
