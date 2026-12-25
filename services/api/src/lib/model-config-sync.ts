/**
 * Reconcile model_registry against LiteLLM's actual /v1/models list.
 *
 * The bug this exists to prevent:
 *   model_registry has 100+ rows; config/litellm/config.yaml only
 *   defines a subset. Any row whose litellm_model isn't in the
 *   gateway gets a 400 "Invalid model name passed in model=…" the
 *   instant a run picks it. The pre-run validateModelForExecution
 *   guard only rejects health_status='failed' - rows that have
 *   never been health-checked (most of them) slip through.
 *
 * This sweep does a single GET /v1/models against LiteLLM, computes
 * the set difference (registry rows whose litellm_model is missing
 * from the gateway), and marks them health_status='failed' with
 * category='not_in_litellm_config'. The guard then rejects them on
 * the next selection.
 *
 * Cheap: one network call regardless of registry size. Idempotent.
 * Safe: never marks a model 'working' (only marks ghosts 'failed').
 * If the model later shows up in LiteLLM, a real health check will
 * flip it back to 'working' through the existing testModelHealth
 * path - this sweep doesn't touch already-healthy or already-failed
 * rows for any other reason.
 */

import { query } from "./db.js";
import { logEvent } from "./observability/logger.js";

const LITELLM_URL = process.env.LITELLM_URL ?? "http://localhost:4000";
const LITELLM_API_KEY = process.env.LITELLM_API_KEY ?? "";

export interface ConfigSyncResult {
  litellm_models_seen: number;
  registry_rows_checked: number;
  marked_failed: number;
  marked_failed_models: string[];
  /** Already-failed rows that this sweep would also flag - surfaced
   *  for diagnostics but not re-marked (idempotent semantics). */
  already_failed: number;
  duration_ms: number;
}

/**
 * Fetch the model id list LiteLLM is actually serving. Returns an
 * empty Set on transport failure so callers can fail-soft (don't
 * mass-disable the registry just because LiteLLM had a hiccup).
 */
async function fetchLitellmModels(): Promise<Set<string>> {
  try {
    const resp = await fetch(`${LITELLM_URL}/v1/models`, {
      method: "GET",
      headers: { "Authorization": `Bearer ${LITELLM_API_KEY}` },
    });
    if (!resp.ok) {
      logEvent("warn", "model-sync", `LiteLLM /v1/models returned ${resp.status}; skipping sync`, {
        metadata: { status: resp.status },
      });
      return new Set();
    }
    const body = await resp.json() as { data?: Array<{ id?: string }> };
    const ids = new Set<string>();
    for (const m of body.data ?? []) {
      if (typeof m.id === "string" && m.id.length > 0) ids.add(m.id);
    }
    return ids;
  } catch (err) {
    logEvent("warn", "model-sync", `LiteLLM /v1/models fetch failed: ${err instanceof Error ? err.message : String(err)}`, {});
    return new Set();
  }
}

export async function syncRegistryWithLiteLLMConfig(): Promise<ConfigSyncResult> {
  const start = Date.now();
  const litellmIds = await fetchLitellmModels();

  // Empty set = transport failure (logged above). Return zero-effect
  // result rather than mass-marking the entire registry as failed.
  if (litellmIds.size === 0) {
    return {
      litellm_models_seen: 0,
      registry_rows_checked: 0,
      marked_failed: 0,
      marked_failed_models: [],
      already_failed: 0,
      duration_ms: Date.now() - start,
    };
  }

  const rows = await query<{ name: string; litellm_model: string; health_status: string | null }>(
    `SELECT name, litellm_model, health_status
       FROM model_registry
      WHERE enabled = true`,
  );

  // Wildcard config entries (model_name: "openrouter/*") are returned
  // literally by LiteLLM /v1/models - the endpoint doesn't enumerate
  // every concrete model the wildcard covers. Treat any "<prefix>/*"
  // id as a prefix matcher so e.g. registry row litellm_model
  // "openrouter/google/gemini-3.1-pro-preview" is covered by the
  // "openrouter/*" wildcard at request time.
  const wildcardPrefixes: string[] = [];
  for (const id of litellmIds) {
    if (id.endsWith("/*")) wildcardPrefixes.push(id.slice(0, -1));
  }
  const coveredByLiteLLM = (litellmModel: string): boolean => {
    if (litellmIds.has(litellmModel)) return true;
    for (const p of wildcardPrefixes) {
      if (litellmModel.startsWith(p)) return true;
    }
    return false;
  };

  const ghosts: Array<{ name: string; litellm_model: string }> = [];
  let alreadyFailed = 0;
  for (const r of rows.rows) {
    if (coveredByLiteLLM(r.litellm_model)) continue;
    if (r.health_status === "failed") { alreadyFailed++; continue; }
    ghosts.push(r);
  }

  if (ghosts.length > 0) {
    const names = ghosts.map((g) => g.name);
    // Disable AND mark failed. The previous sweep only marked them
    // failed but left enabled=true, so they kept polluting selection
    // dropdowns and "86 failed" badges. Disabling at the construction
    // layer keeps the dropdowns clean while preserving the row +
    // usage stats + favorited flag for restore-when-fixed.
    await query(
      `UPDATE model_registry
          SET enabled = false,
              health_status = 'failed',
              health_error_category = 'invalid_model_name',
              health_error_message = 'Not present in LiteLLM /v1/models - registry row is a ghost. Add to config/litellm/config.yaml or remove from registry.',
              updated_at = NOW()
        WHERE name = ANY($1::text[])`,
      [names],
    );
    logEvent("warn", "model-sync", `Disabled ${ghosts.length} ghost models`, {
      metadata: { models: names, sample_litellm_model: ghosts[0].litellm_model },
    });
  } else {
    logEvent("info", "model-sync", `Registry in sync with LiteLLM (${rows.rows.length} enabled rows, ${litellmIds.size} LiteLLM models)`, {});
  }

  // Adjacent diagnostic: if any enabled OpenRouter row exists but
  // OPENROUTER_API_KEY isn't set in the env LiteLLM sees, every or-*
  // call returns "No cookie auth credentials found" (OpenRouter falls
  // back to cookie auth when no Bearer token is present). Surface this
  // loud at boot so it doesn't show up as 25 mysterious auth_failed
  // rows in the UI - it's one missing env var.
  if (!process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY.length === 0) {
    const orRows = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM model_registry WHERE enabled = true AND provider = 'openrouter'`,
    );
    const orCount = parseInt(orRows.rows[0]?.count ?? "0", 10);
    if (orCount > 0) {
      logEvent("warn", "model-sync", `OPENROUTER_API_KEY not set - ${orCount} enabled OpenRouter row(s) will fail authentication. Add the key to .env.`, {
        metadata: { event: "missing_openrouter_key", or_rows_enabled: orCount },
      });
    }
  }

  return {
    litellm_models_seen: litellmIds.size,
    registry_rows_checked: rows.rows.length,
    marked_failed: ghosts.length,
    marked_failed_models: ghosts.map((g) => g.name),
    already_failed: alreadyFailed,
    duration_ms: Date.now() - start,
  };
}
