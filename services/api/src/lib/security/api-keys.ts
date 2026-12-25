/**
 * API keys - programmatic/agent access to the API.
 *
 * Format: `sck_` + 40 hex chars (160 bits of entropy). Only the sha256 of the
 * full key is stored; the plaintext is returned exactly once at creation.
 * sha256 (not bcrypt) is deliberate: these are high-entropy random strings,
 * not human passwords, so brute-force resistance comes from entropy and the
 * lookup must be fast enough to sit on every request.
 *
 * Verification is cached in-process for a short window so the middleware does
 * not hit Postgres on every request; revocation therefore takes effect within
 * CACHE_TTL_MS at worst.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { query } from "../db.js";
import { childLogger } from "../observability/pino-logger.js";

const log = childLogger({ component: "api-keys" });

export const API_KEY_PREFIX = "sck_";
const CACHE_TTL_MS = 30_000;

export interface ApiKeyRow {
  id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function looksLikeApiKey(value: string): boolean {
  return /^sck_[0-9a-f]{40}$/.test(value);
}

/** Generate a new key. Returns the PLAINTEXT once; only the hash persists. */
export async function createApiKey(name: string): Promise<{ row: ApiKeyRow; plaintext: string }> {
  const plaintext = API_KEY_PREFIX + randomBytes(20).toString("hex");
  const keyHash = hashApiKey(plaintext);
  const r = await query<ApiKeyRow>(
    `INSERT INTO api_keys (name, key_hash, key_prefix)
     VALUES ($1, $2, $3)
     RETURNING id, name, key_prefix, created_at, last_used_at, revoked_at`,
    [name, keyHash, plaintext.slice(0, 12)],
  );
  log.info({ apiKeyId: r.rows[0].id, name }, "api key created");
  return { row: r.rows[0], plaintext };
}

export async function listApiKeys(): Promise<ApiKeyRow[]> {
  const r = await query<ApiKeyRow>(
    "SELECT id, name, key_prefix, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC",
  );
  return r.rows;
}

export async function revokeApiKey(id: string): Promise<boolean> {
  const r = await query(
    "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id",
    [id],
  );
  if (r.rows.length > 0) {
    verifyCache.clear(); // revocation must not linger in the cache
    log.info({ apiKeyId: id }, "api key revoked");
    return true;
  }
  return false;
}

// hash -> { valid, until } verification cache.
const verifyCache = new Map<string, { valid: boolean; id: string | null; until: number }>();
let lastUsedWrites = new Map<string, number>();

/** Constant-time-ish verify: hash the presented key, look it up. */
export async function verifyApiKey(presented: string): Promise<boolean> {
  if (!looksLikeApiKey(presented)) return false;
  const keyHash = hashApiKey(presented);

  const cached = verifyCache.get(keyHash);
  if (cached && cached.until > Date.now()) {
    if (cached.valid && cached.id) touchLastUsed(cached.id);
    return cached.valid;
  }

  const r = await query<{ id: string; key_hash: string }>(
    "SELECT id, key_hash FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL",
    [keyHash],
  );
  // timingSafeEqual on the stored hash: cheap defense against any exotic
  // comparison-timing signal in the driver/index path.
  const row = r.rows[0];
  const valid = !!row && timingSafeEqual(Buffer.from(row.key_hash, "hex"), Buffer.from(keyHash, "hex"));
  verifyCache.set(keyHash, { valid, id: row?.id ?? null, until: Date.now() + CACHE_TTL_MS });
  if (valid && row) touchLastUsed(row.id);
  return valid;
}

/** Throttled last_used_at updates (at most once/min per key). Fire-and-forget. */
function touchLastUsed(id: string): void {
  const now = Date.now();
  const last = lastUsedWrites.get(id) ?? 0;
  if (now - last < 60_000) return;
  lastUsedWrites.set(id, now);
  if (lastUsedWrites.size > 1000) lastUsedWrites = new Map([...lastUsedWrites].slice(-500));
  query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [id]).catch(() => { /* advisory */ });
}

/** Test seam. */
export const _testing = { verifyCache };
