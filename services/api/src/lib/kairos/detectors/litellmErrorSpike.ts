/**
 * Detector: litellm-error-spike.
 *
 * Fires when any model's error rate exceeds ERROR_RATE_THRESHOLD over
 * the last WINDOW_MINUTES, given at least MIN_CALLS in the window.
 * Severity warns above the threshold; escalates to critical at 50%.
 *
 * Reads cost_log post-PR #55 (status='success'|'error', error_class,
 * error_message). Aggregates per model_name. Sample errors carry the
 * top 3 distinct error_messages so the alert body shows what actually
 * broke without forcing a Loki / log-stream lookup.
 *
 * Cooldown is platform-level: dedupeWindowSeconds=3600 means a second
 * firing within 60 min just bumps occurrence_count and the sink fan-out
 * doesn't re-trigger. Outside the window, the alert resolves and a
 * fresh one fires (if the spike persists).
 *
 * No recovery resolveAlert path: error rates are continuous-valued. If
 * the rate drops below threshold, the next evaluator pass simply
 * doesn't publish; the active alert ages out via the dedup window.
 * Adding an explicit resolveAlert here would race the dedup TTL -
 * defer until a real recovery semantic surfaces (e.g., "rate <
 * threshold for full window" as a gating condition).
 *
 * TODO(brain): tune volume thresholds - at deploy time (2026-05-10)
 *   cost_log was at ~6 calls/24h, well below the level where these
 *   defaults can fire under natural conditions. Re-tune after 2 weeks
 *   of accumulated traffic.
 */

import { query } from "../../db.js";
import { loadDetectorConfig } from "../config.js";
import type { Detector } from "../types.js";

// Loaded from kairos_detector_config; fallback to const if row absent.
// Reset-to-default = DELETE the row; loadDetectorConfig handles the
// fallback. Verification scripts also import DEFAULT_CONFIG to assert
// seed-row equality against the live constants.
//
// 50% critical-rate cutoff is inline in the severity ternary below
// (not a config knob this round). Same config row will host both
// warn + critical bounds when that becomes a knob.
export const DEFAULT_CONFIG = {
  window_minutes: 60,
  min_calls: 5,
  error_rate_threshold: 20,
} as const;

interface SpikeRow {
  model_name: string;
  total_calls: number;
  error_count: number;
  error_rate_pct: string; // numeric → string in pg driver
  sample_errors: string[] | null;
  first_error_at: string | null;
  last_error_at: string | null;
}

export const detector: Detector = {
  id: "litellm-error-spike",
  name: "LiteLLM model error rate spiked",
  defaultSeverity: "warn",
  intervalSeconds: 60,

  async evaluate(ctx) {
    // Per-evaluate config read. Hot reload: a config edit takes effect
    // on the next tick (60s cadence) with no API restart. Missing rows
    // fall back to DEFAULT_CONFIG.
    const config = await loadDetectorConfig(detector.id, DEFAULT_CONFIG);
    const { window_minutes, min_calls, error_rate_threshold } = config;

    // TODO(brain): revisit grouping when error_class enrichment lands -
    //   today error_class is uniformly 'Error' (no custom error classes
    //   in the codebase as of PR #55). Per-model grouping is the right
    //   call until rate_limit / context_length / auth / network
    //   distinctions get wired into err.constructor.name.
    const rows = await query<SpikeRow>(
      `SELECT
          cl.model_name,
          COUNT(*)::int AS total_calls,
          COUNT(*) FILTER (WHERE cl.status = 'error')::int AS error_count,
          ROUND(
            100.0 * COUNT(*) FILTER (WHERE cl.status = 'error')
            / NULLIF(COUNT(*), 0),
            2
          ) AS error_rate_pct,
          (
            SELECT array_agg(em ORDER BY em)
              FROM (
                SELECT DISTINCT LEFT(error_message, 200) AS em
                  FROM cost_log inner_cl
                 WHERE inner_cl.model_name = cl.model_name
                   AND inner_cl.status = 'error'
                   AND inner_cl.created_at >= NOW() - ($1 || ' minutes')::interval
                   AND inner_cl.error_message IS NOT NULL
                 LIMIT 3
              ) sub
          ) AS sample_errors,
          MIN(cl.created_at) FILTER (WHERE cl.status = 'error') AS first_error_at,
          MAX(cl.created_at) FILTER (WHERE cl.status = 'error') AS last_error_at
       FROM cost_log cl
      WHERE cl.created_at >= NOW() - ($1 || ' minutes')::interval
      GROUP BY cl.model_name
      HAVING COUNT(*) >= $2
         AND COUNT(*) FILTER (WHERE cl.status = 'error') > 0
         AND 100.0 * COUNT(*) FILTER (WHERE cl.status = 'error')
             / NULLIF(COUNT(*), 0) >= $3`,
      [window_minutes.toString(), min_calls, error_rate_threshold],
    );
    // Re-throw on query failure: a SQL error here is a system-health
    // signal that belongs in the scheduler's outer try/catch + the
    // detector state row's last_error column, NOT swallowed silently.
    // The scheduler wraps each detector.evaluate() call accordingly.

    for (const r of rows.rows) {
      const rate = Number(r.error_rate_pct);
      // 50% inline severity escalation. When the threshold moves to
      // the config table this becomes a derived field on the same row
      // as ERROR_RATE_THRESHOLD.
      const severity: "warn" | "critical" = rate >= 50 ? "critical" : "warn";

      const samples = r.sample_errors ?? [];
      const sampleBlock = samples.length > 0
        ? `\n\nSample errors:\n${samples.map((s) => `• ${s}`).join("\n")}`
        : "";

      await ctx.publishAlert({
        detectorId: detector.id,
        dedupeKey: `${detector.id}:${r.model_name}`,
        severity,
        title: `Model ${r.model_name} error rate ${rate}% over last ${window_minutes} min`,
        body: `${r.error_count} errors in ${r.total_calls} calls.${sampleBlock}`,
        context: {
          model: r.model_name,
          errorRate: rate,
          totalCalls: r.total_calls,
          errorCount: r.error_count,
          windowMinutes: window_minutes,
          sampleErrors: samples,
          firstSeen: r.first_error_at,
          lastSeen: r.last_error_at,
        },
        // 60-min cooldown via platform dedup. Within the window: bump
        // occurrence_count, sinks don't re-fire. Outside: resolve old
        // + fresh insert + sinks fire. No in-memory cooldown map.
        dedupeWindowSeconds: 3600,
      });
    }
  },
};
