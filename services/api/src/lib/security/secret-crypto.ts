/**
 * Application-level encryption for secrets stored in Postgres (2FA TOTP secret,
 * Google OAuth client secret). Protects against a DB-only leak (SQL injection
 * dump, a stolen DB backup, replication) where the filesystem/.env is NOT also
 * compromised - defense in depth on top of bcrypt for the PIN/recovery codes.
 *
 * AES-256-GCM. The key is derived (scrypt) from SECRETS_ENC_KEY, falling back to
 * JWT_SECRET so existing deployments get encryption with no new config. Values
 * are stored as `enc:v1:<iv>:<tag>:<ciphertext>` (all base64). decryptSecret()
 * passes through anything WITHOUT that prefix, so legacy plaintext rows keep
 * working until they are next written (transparent migration).
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const PREFIX = "enc:v1:";
const KEY_SOURCE = process.env.SECRETS_ENC_KEY || process.env.JWT_SECRET || "";
const KEY: Buffer | null = KEY_SOURCE
  ? scryptSync(KEY_SOURCE, "sandcastles-secret-enc-v1", 32)
  : null;

/** Encrypt a secret for storage. No-ops on null/empty or when no key is set. */
export function encryptSecret(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined || plain === "") return null;
  if (!KEY) return plain; // misconfiguration: store as-is rather than lose the value
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(":");
}

/** Decrypt a stored secret. Passes through legacy plaintext and null. */
export function decryptSecret(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (!value.startsWith(PREFIX)) return value; // legacy plaintext or already-plain
  if (!KEY) return value;
  const [iv, tag, ct] = value.slice(PREFIX.length).split(":");
  const decipher = createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64")), decipher.final()]).toString("utf8");
}

/** True when the stored value is in the encrypted envelope format. */
export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(PREFIX);
}
