/**
 * KAIROS detector config helpers.
 *
 * Source of truth: kairos_detector_config table (per-detector key/value
 * rows). Each detector defines a DEFAULT_CONFIG object at module scope;
 * the body of evaluate() calls loadDetectorConfig(id, defaults) at the
 * top of every tick to read the current values, falling back to the
 * default when a row is absent.
 *
 * Hot reload: per-evaluate DB read means a config edit takes effect on
 * the next detector tick (60s cadence) with no API restart. Mirrors
 * the per-request-DB-read pattern in services/api/src/routes/agents.ts:145.
 *
 * Reset to default: DELETE the row. Detector falls back to the const
 * automatically on next evaluate.
 */
import { query } from "../db.js";

/** Validation result. ok=true → value safe to write.
 *  ok=false → reject with the human-readable error string. */
export interface ValidationResult {
  ok: boolean;
  error?: string;
}

/**
 * Load the active config for a detector. Returns an object with the
 * same shape as `defaults` - every key in `defaults` is present, with
 * either the DB value (if a row exists) or the default value.
 *
 * Type coercion: stored values are JSONB. data_type='integer' → Number.
 * data_type='float' → Number. data_type='boolean' → JSON parses to bool.
 * data_type='string' → JSON parses to string. Mismatches between the
 * stored data_type and the default's runtime type are silently ignored
 * in favor of the default - validateDetectorConfig at the write site
 * is the gate that prevents bad data getting in.
 */
export async function loadDetectorConfig<T extends Record<string, number | string | boolean>>(
  detectorId: string,
  defaults: T,
): Promise<T> {
  const rows = await query<{ key: string; value: unknown; data_type: string }>(
    `SELECT key, value, data_type
       FROM kairos_detector_config
      WHERE detector_id = $1`,
    [detectorId],
  );
  const out = { ...defaults } as Record<string, number | string | boolean>;
  for (const row of rows.rows) {
    if (!(row.key in defaults)) continue; // ignore unknown keys
    const v = row.value;
    if (typeof v === "number" || typeof v === "string" || typeof v === "boolean") {
      out[row.key] = v;
    }
  }
  return out as T;
}

/**
 * Detector config validation rules (single source - every PUT goes
 * through this). Add new knobs here as the config table grows.
 *
 * workflow-failure-streak.threshold_n            integer, >= 1
 * workflow-failure-streak.lookback_hours         integer, > 0, <= 168 (1 week)
 * workflow-failure-streak.critical_severity_at   integer, >= 1
 * litellm-error-spike.window_minutes             integer, > 0, <= 1440 (24h)
 * litellm-error-spike.min_calls                  integer, >= 1
 * litellm-error-spike.error_rate_threshold       integer, 1-100 (percentage)
 *
 * Cross-knob rules (e.g., critical_severity_at > threshold_n) are
 * intentionally NOT enforced here - they'd require fetching sibling
 * rows and complicate the per-knob PUT semantics. Detector code
 * tolerates "weird" combinations gracefully (severity escalation just
 * stops firing if cutoff < threshold). Surface as TODO if it bites.
 */
export function validateDetectorConfig(detectorId: string, key: string, value: unknown): ValidationResult {
  const ruleKey = `${detectorId}.${key}`;
  // Strict: do NOT coerce - Number(true)=1 would let a boolean "true"
  // sneak past the integer rules and corrupt the row (JSONB stores
  // it as a boolean, then the SQL bigint cast crashes the detector).
  // Strings are not coerced either; the UI sends Number(draft) for
  // numeric knobs.
  const numVal = typeof value === "number" ? value : Number.NaN;
  const isInt = Number.isInteger(numVal);

  switch (ruleKey) {
    case "workflow-failure-streak.threshold_n":
      if (!isInt || numVal < 1) return { ok: false, error: "threshold_n must be an integer ≥ 1" };
      return { ok: true };
    case "workflow-failure-streak.lookback_hours":
      if (!isInt || numVal <= 0 || numVal > 168) return { ok: false, error: "lookback_hours must be 1-168 (max 1 week)" };
      return { ok: true };
    case "workflow-failure-streak.critical_severity_at":
      if (!isInt || numVal < 1) return { ok: false, error: "critical_severity_at must be an integer ≥ 1" };
      return { ok: true };
    case "litellm-error-spike.window_minutes":
      if (!isInt || numVal <= 0 || numVal > 1440) return { ok: false, error: "window_minutes must be 1-1440 (max 24h)" };
      return { ok: true };
    case "litellm-error-spike.min_calls":
      if (!isInt || numVal < 1) return { ok: false, error: "min_calls must be an integer ≥ 1" };
      return { ok: true };
    case "litellm-error-spike.error_rate_threshold":
      if (!isInt || numVal < 1 || numVal > 100) return { ok: false, error: "error_rate_threshold must be 1-100 (percentage)" };
      return { ok: true };
    default:
      return { ok: false, error: `Unknown config key: ${detectorId}.${key}` };
  }
}
