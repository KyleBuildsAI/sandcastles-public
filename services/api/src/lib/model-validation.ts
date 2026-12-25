/**
 * Pre-execution model validation guard.
 *
 * Single funnel called by every entry point that starts a billable run
 * (Agents POST runs, Chat completion start, Wizard craft-prompt, the
 * Workflow / Drawing / Schedule generators). Catches three classes of
 * problem BEFORE the run is enqueued:
 *
 *   1. Unknown model     - name not in model_registry
 *   2. Disabled model    - registry row exists but enabled=false
 *   3. Failed health     - last health check returned `failed`
 *
 * Returns a structured outcome rather than throwing so the caller can
 * decide whether to surface a friendly 400 (preferred) or fall through
 * to a different model (some callers may want this when an explicit
 * override was passed but a tier-based default would still work).
 *
 * `allowFailedHealth` is an escape hatch for the "Test this model now"
 * action and for operators who genuinely want to retry a failed model
 * - never default to true.
 */

import { query } from "./db.js";

export type ValidationOutcome =
  | { ok: true; name: string; provider: string; litellm_model: string }
  | { ok: false; reason: "unknown" | "disabled" | "health_failed"; message: string; details?: Record<string, unknown> };

export async function validateModelForExecution(
  modelName: string,
  opts: { allowFailedHealth?: boolean } = {},
): Promise<ValidationOutcome> {
  const result = await query<{
    name: string;
    provider: string;
    litellm_model: string;
    enabled: boolean;
    health_status: string | null;
    health_error_category: string | null;
    health_error_message: string | null;
  }>(
    `SELECT name, provider, litellm_model, enabled,
            health_status, health_error_category, health_error_message
       FROM model_registry WHERE name = $1`,
    [modelName],
  );

  if (result.rows.length === 0) {
    return {
      ok: false,
      reason: "unknown",
      message: `Model '${modelName}' is not in the registry. Open Models to see available choices.`,
    };
  }

  const row = result.rows[0];
  if (!row.enabled) {
    return {
      ok: false,
      reason: "disabled",
      message: `${modelName} is disabled. Enable it in Models or pick another model.`,
    };
  }

  if (!opts.allowFailedHealth && row.health_status === "failed") {
    const cat = row.health_error_category ?? "unknown_error";
    return {
      ok: false,
      reason: "health_failed",
      message: `${modelName} failed its last connection test (${cat.replace(/_/g, " ")}). Retest in Models or pick a working model.`,
      details: {
        category: row.health_error_category,
        error: row.health_error_message,
      },
    };
  }

  return { ok: true, name: row.name, provider: row.provider, litellm_model: row.litellm_model };
}
