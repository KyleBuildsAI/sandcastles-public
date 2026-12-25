/**
 * Detector: workflow-failure-streak.
 *
 * Fires when any workflow has THRESHOLD_N consecutive `failed` runs
 * in a row (most recent backwards). Severity escalates to `critical`
 * once the streak reaches CRITICAL_SEVERITY_AT.
 *
 * Cheap path: most recent run is `succeeded` → call ctx.resolveAlert
 * to mark any active alert resolved (passive expiry leaves stale
 * alerts active for up to an hour, which is wrong UX when the
 * underlying workflow has already recovered).
 *
 * The streak counts CONSECUTIVE failures from the most recent run.
 * Mixed history like `[failed, cancelled, failed, failed]` has a
 * streak of 1 - `cancelled` is a deliberate stop, not a failure,
 * and it breaks the streak. Likewise a `running` run (incomplete)
 * isn't yet a failure, so we only consider rows with completed_at
 * IS NOT NULL.
 *
 * Single CTE query fetches the last 5 runs per workflow (window
 * function + array_agg) so all the data needed for streak detection
 * + severity escalation comes back in one round trip - avoids the
 * N+1 trap. Workflow name is JOINed in the same query so the alert
 * title doesn't need a per-workflow follow-up SELECT.
 */
import { query } from "../../db.js";
import { loadDetectorConfig } from "../config.js";
import type { Detector } from "../types.js";

// Loaded from kairos_detector_config; fallback to const if row absent.
// Reset-to-default = DELETE the row; loadDetectorConfig handles the
// fallback. Verification scripts also import DEFAULT_CONFIG to assert
// seed-row equality against the live constants.
export const DEFAULT_CONFIG = {
  threshold_n: 3,
  lookback_hours: 24,
  critical_severity_at: 5,
} as const;

interface RunRow {
  id: string;
  status: string;
  error_message: string | null;
}

interface WorkflowSummary {
  workflow_id: string;
  workflow_name: string;
  runs: RunRow[];
}

export const detector: Detector = {
  id: "workflow-failure-streak",
  name: "Workflow failed N runs in a row",
  defaultSeverity: "warn",
  intervalSeconds: 60,

  async evaluate(ctx) {
    // Per-evaluate config read. Hot reload: a config edit takes effect
    // on the next tick (60s cadence) with no API restart. Missing rows
    // fall back to DEFAULT_CONFIG. Microseconds per lookup at 6 rows +
    // indexed PK; no cache needed.
    const config = await loadDetectorConfig(detector.id, DEFAULT_CONFIG);
    const { threshold_n, lookback_hours, critical_severity_at } = config;

    // CTE: rank each workflow's runs by completed_at DESC, take top 5,
    // aggregate into a JSONB array per workflow, JOIN workflow name.
    // The LIMIT inside the CTE caps the per-workflow run scan; the
    // outer FILTER on lookback caps which workflows we consider at all.
    const rows = await query<WorkflowSummary>(
      `WITH ranked AS (
         SELECT r.workflow_id, r.id, r.status, r.error_message, r.completed_at,
                ROW_NUMBER() OVER (PARTITION BY r.workflow_id ORDER BY r.completed_at DESC) AS rn
           FROM workflow_runs r
          WHERE r.completed_at IS NOT NULL
            AND r.completed_at >= NOW() - ($1 || ' hours')::interval
       )
       SELECT r.workflow_id,
              w.name AS workflow_name,
              array_agg(jsonb_build_object(
                'id', r.id,
                'status', r.status,
                'error_message', r.error_message
              ) ORDER BY r.rn) AS runs
         FROM ranked r
         JOIN workflows w ON w.id = r.workflow_id
        WHERE r.rn <= $2
        GROUP BY r.workflow_id, w.name`,
      [lookback_hours.toString(), Math.max(threshold_n, critical_severity_at)],
    );

    for (const wf of rows.rows) {
      const dedupeKey = `workflow-failure-streak:${wf.workflow_id}`;
      const runs = wf.runs;
      if (!runs || runs.length === 0) continue;

      // Cheap-path recovery: most recent run succeeded. Resolve any
      // active alert so the dashboard reflects current state.
      if (runs[0].status === "succeeded") {
        await ctx.resolveAlert(dedupeKey);
        continue;
      }

      // Count consecutive `failed` from the top. `cancelled` /
      // `running` / any non-failed status breaks the streak.
      let streak = 0;
      for (const r of runs) {
        if (r.status === "failed") streak++;
        else break;
      }

      if (streak < threshold_n) continue;

      const severity: "warn" | "critical" = streak >= critical_severity_at ? "critical" : "warn";
      const lastError = runs[0].error_message;
      const failedRunIds = runs.slice(0, streak).map((r) => r.id);

      await ctx.publishAlert({
        detectorId: detector.id,
        dedupeKey,
        severity,
        title: `Workflow ${wf.workflow_name} failed ${streak} runs in a row`,
        body: lastError ? `Most recent error: ${lastError}` : undefined,
        context: {
          workflowId: wf.workflow_id,
          workflowName: wf.workflow_name,
          streakLength: streak,
          runIds: failedRunIds,
          lastError,
        },
      });

      // TODO(brain): severity escalation when streak grows past
      //   CRITICAL_SEVERITY_AT after a warn alert is already active.
      //   publishAlert dedup keeps the existing severity for the same
      //   dedupeKey within the dedup window (default 1h) - so a 3→5
      //   escalation has up to 1h of delay before the warn expires
      //   and a fresh critical fires. Acceptable for v1; tighten by
      //   resolving + re-publishing on severity change if it bites.
    }
  },
};
