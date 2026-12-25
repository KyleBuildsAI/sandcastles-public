/**
 * Unit tests for at-rest secret encryption (lib/security/secret-crypto).
 * Run from services/api with:  npm run test:secret-crypto
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// Pin a key BEFORE importing the module (the derived key is read at load time).
process.env.SECRETS_ENC_KEY = "unit-test-secret-encryption-key-do-not-use-in-prod";
const { encryptSecret, decryptSecret, isEncrypted } = await import("../lib/security/secret-crypto.js");

test("round-trips a secret through encrypt/decrypt", () => {
  const plain = "JBSWY3DPEHPK3PXP-some-base32-or-oauth-secret";
  const enc = encryptSecret(plain);
  assert.ok(enc && enc.startsWith("enc:v1:"), "ciphertext carries the envelope prefix");
  assert.notEqual(enc, plain);
  assert.equal(decryptSecret(enc), plain);
});

test("ciphertext is non-deterministic (random IV) but both decrypt", () => {
  const a = encryptSecret("same-secret");
  const b = encryptSecret("same-secret");
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), "same-secret");
  assert.equal(decryptSecret(b), "same-secret");
});

test("legacy plaintext passes through decrypt unchanged", () => {
  assert.equal(decryptSecret("legacy-plaintext-secret"), "legacy-plaintext-secret");
  assert.equal(isEncrypted("legacy-plaintext-secret"), false);
});

test("null/empty are handled", () => {
  assert.equal(encryptSecret(null), null);
  assert.equal(encryptSecret(""), null);
  assert.equal(decryptSecret(null), null);
});

test("tampered ciphertext fails the GCM auth tag", () => {
  const enc = encryptSecret("tamper-me")!;
  const parts = enc.slice("enc:v1:".length).split(":");
  // Flip a byte in the ciphertext segment.
  const ctBuf = Buffer.from(parts[2], "base64");
  ctBuf[0] = ctBuf[0] ^ 0xff;
  const tampered = "enc:v1:" + [parts[0], parts[1], ctBuf.toString("base64")].join(":");
  assert.throws(() => decryptSecret(tampered));
});

test("isEncrypted detects the envelope", () => {
  assert.equal(isEncrypted(encryptSecret("x")), true);
  assert.equal(isEncrypted(null), false);
});
