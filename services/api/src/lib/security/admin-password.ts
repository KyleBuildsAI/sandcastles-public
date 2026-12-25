/**
 * Single-admin password (bcrypt at rest).
 *
 * The dashboard/API login secret. Sources, in precedence order:
 *   1. ADMIN_PASSWORD_HASH env (bcrypt hash; lets operators bake the
 *      credential at deploy time without touching the DB)
 *   2. security_config.admin_password_hash (set via the first-run wizard or
 *      POST /v1/auth/setup-password)
 *
 * When a password is set, login REQUIRES it; the legacy numeric PIN then only
 * serves tier-3 approval confirmation. When no password is set, PIN login
 * remains accepted so existing deployments keep working until the operator
 * upgrades.
 *
 * This module is one provider of the pluggable login surface (see
 * routes/auth.ts): local-password today, google-oauth already implemented,
 * further OAuth providers slot in beside them without touching the session
 * machinery (signToken / cookie issuance).
 */
import bcrypt from "bcryptjs";
import { query } from "../db.js";
import { config } from "../config/env.js";
import { childLogger } from "../observability/pino-logger.js";

const log = childLogger({ component: "auth" });

const MIN_PASSWORD_LENGTH = 10;
const BCRYPT_COST = 12;

let cachedDbHash: string | null | undefined; // undefined = not loaded yet

async function dbHash(): Promise<string | null> {
  if (cachedDbHash !== undefined) return cachedDbHash;
  try {
    const r = await query<{ admin_password_hash: string | null }>(
      "SELECT admin_password_hash FROM security_config WHERE id = 1",
    );
    cachedDbHash = r.rows[0]?.admin_password_hash ?? null;
  } catch {
    cachedDbHash = null;
  }
  return cachedDbHash;
}

/** The active bcrypt hash, env winning over DB. Null = no password set. */
export async function getAdminPasswordHash(): Promise<string | null> {
  const envHash = process.env.ADMIN_PASSWORD_HASH;
  if (envHash && /^\$2[aby]\$/.test(envHash)) return envHash;
  return dbHash();
}

export async function isPasswordConfigured(): Promise<boolean> {
  return (await getAdminPasswordHash()) !== null;
}

export async function verifyAdminPassword(password: string): Promise<boolean> {
  const hash = await getAdminPasswordHash();
  if (!hash) return false;
  return bcrypt.compare(password, hash);
}

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (/^\d+$/.test(password)) {
    return "password must not be digits-only (that is a PIN, not a password)";
  }
  return null;
}

/** Persist a new admin password (bcrypt cost 12). Clears the cache. */
export async function setAdminPassword(password: string): Promise<void> {
  const problem = validatePasswordStrength(password);
  if (problem) throw new Error(problem);
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  await query("UPDATE security_config SET admin_password_hash = $1, updated_at = now() WHERE id = 1", [hash]);
  cachedDbHash = hash;
  log.info("admin password set/rotated");
}

/** Test seam. */
export function _resetPasswordCache(): void {
  cachedDbHash = undefined;
}
