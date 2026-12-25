/**
 * Self-contained TOTP (RFC 6238) + HOTP (RFC 4226) using only node:crypto -
 * no external dependency. Powers the account 2FA flow: enroll -> verify -> gate
 * login. Compatible with Google Authenticator, Authy, 1Password, etc.
 *
 * Secrets are base32 (RFC 4648) so they round-trip through otpauth:// URIs.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// RFC 4648 base32 alphabet. otpauth:// secrets are unpadded.
const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += B32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a new base32 TOTP secret (default 20 bytes = 160 bits, per RFC 4226). */
export function generateTotpSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

/** HOTP(secret, counter) → zero-padded, `digits`-length numeric string. */
function hotp(secret: Buffer, counter: number, digits: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (code % 10 ** digits).toString().padStart(digits, "0");
}

/** TOTP code for a given moment (default now); 30s step, 6 digits. */
export function totpCode(secretB32: string, atMs: number = Date.now(), step = 30, digits = 6): string {
  const counter = Math.floor(atMs / 1000 / step);
  return hotp(base32Decode(secretB32), counter, digits);
}

/**
 * Verify a user-supplied 6-digit code against the secret, allowing ±`window`
 * steps for clock skew. Per-candidate compare is constant-time.
 */
export function verifyTotp(
  secretB32: string,
  code: string,
  atMs: number = Date.now(),
  window = 1,
  step = 30,
  digits = 6,
): boolean {
  const cleaned = code.replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${digits}}$`).test(cleaned)) return false;
  let secret: Buffer;
  try {
    secret = base32Decode(secretB32);
  } catch {
    return false;
  }
  const counter = Math.floor(atMs / 1000 / step);
  const supplied = Buffer.from(cleaned);
  for (let w = -window; w <= window; w++) {
    const candidate = Buffer.from(hotp(secret, counter + w, digits));
    if (candidate.length === supplied.length && timingSafeEqual(candidate, supplied)) {
      return true;
    }
  }
  return false;
}

/** otpauth:// URI for authenticator apps. */
export function otpauthUri(secretB32: string, account: string, issuer = "SandCastles"): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: secretB32,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * One-time recovery codes (shown once at enrollment). Returns plaintext codes
 * formatted `xxxxx-xxxxx`; the caller hashes them with bcrypt before storage.
 */
export function generateRecoveryCodes(count = 10): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = randomBytes(5).toString("hex"); // 10 hex chars
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}
