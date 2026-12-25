/**
 * Harness router-recommendation lookup (opt-in).
 *
 * Reads accepted rows from `router_recommendations` and exposes them
 * by task_type. The router only consults this helper when both:
 *   1. HARNESS_ROUTER_RECOMMENDATIONS_ENABLED=true at process start, AND
 *   2. The caller passed `taskType` on the RoutingContext.
 *
 * Either condition off → existing routing is unchanged. This double
 * gate is deliberate: even with the env flag flipped on, callers still
 * have to actively pass a taskType for harness recs to apply, which
 * keeps the blast radius scoped to the chat surfaces we explicitly
 * wire up over time.
 *
 * Cache: 60 second TTL. Accepted recommendations don't churn - the
 * operator accepts manually from the UI - so a fresh read on every
 * resolveModel() call would be wasted database load.
 */
import { query } from "./db.js";

export interface AcceptedRecommendation {
  task_type: string;
  winning_model: string;
  fallback_model: string | null;
  cheap_model: string | null;
  proposed_rule: unknown;
  reason: string | null;
  decided_at: string | null;
  created_at: string;
}

const CACHE_TTL_MS = 60_000;

let cache: Map<string, AcceptedRecommendation> | null = null;
let lastFetch = 0;

export function isHarnessRouterEnabled(): boolean {
  return (process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED ?? "false").toLowerCase() === "true";
}

/**
 * Force a cache refresh. Called from the accept/reject handler so a
 * brand-new acceptance becomes live within one request, instead of
 * waiting for the TTL to expire.
 */
export function clearHarnessRecommendationCache(): void {
  cache = null;
  lastFetch = 0;
}

async function refresh(): Promise<Map<string, AcceptedRecommendation>> {
  const now = Date.now();
  if (cache && (now - lastFetch) < CACHE_TTL_MS) return cache;

  // ORDER BY decided_at DESC ensures the most-recent acceptance wins
  // when an operator changes their mind by accepting a new rec for
  // the same task_type without explicitly rejecting the old one.
  const rows = await query<AcceptedRecommendation>(
    `SELECT DISTINCT ON (task_type)
            task_type, winning_model, fallback_model, cheap_model,
            proposed_rule, reason, decided_at, created_at
     FROM router_recommendations
     WHERE status = 'accepted'
     ORDER BY task_type, decided_at DESC NULLS LAST, created_at DESC`
  );

  const next = new Map<string, AcceptedRecommendation>();
  for (const row of rows.rows) next.set(row.task_type, row);
  cache = next;
  lastFetch = now;
  return cache;
}

/**
 * Returns the accepted recommendation for a task_type, or null if
 * none exists, the env flag is off, or the lookup throws.
 *
 * Errors are swallowed and converted to null so a transient DB issue
 * never breaks live routing - the caller will fall through to the
 * existing rule engine.
 */
export async function getAcceptedRecommendation(
  taskType: string
): Promise<{ rec: AcceptedRecommendation | null; error?: string }> {
  if (!isHarnessRouterEnabled()) return { rec: null };
  if (!taskType) return { rec: null };

  try {
    const map = await refresh();
    return { rec: map.get(taskType) ?? null };
  } catch (err) {
    return { rec: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Used by the /v1/harness/router-config endpoint so the UI can render
 * a "Live: yes/no" badge per accepted row. Counts the cache rather
 * than re-querying every render.
 */
export async function getAcceptedRecommendationsSummary(): Promise<{
  enabled: boolean;
  accepted_count: number;
  task_types: string[];
}> {
  const enabled = isHarnessRouterEnabled();
  try {
    const map = await refresh();
    return {
      enabled,
      accepted_count: map.size,
      task_types: Array.from(map.keys()),
    };
  } catch {
    return { enabled, accepted_count: 0, task_types: [] };
  }
}
