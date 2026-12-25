/**
 * publishAlert - central entry point for every detector firing.
 *
 * Dedup contract: an alert with the same (detector_id, dedupe_key)
 * within the dedupe window coalesces into the existing row. Sinks
 * fire once on the FIRST occurrence; subsequent dedupe-window hits
 * just bump occurrence_count + last_seen_at and stay quiet.
 *
 * The partial unique index on (detector_id, dedupe_key) WHERE
 * resolved_at IS NULL enforces "at most one ACTIVE alert per key,"
 * so the SELECT-then-INSERT race is safe: if two scheduler ticks
 * try to publish the same alert in quick succession, the second
 * INSERT hits the unique constraint and we fall through to the
 * UPDATE branch on retry.
 *
 * Outside the dedupe window: the prior row is marked resolved_at,
 * which lifts it from the partial unique index, then a fresh row
 * + sink fan-out fires.
 */
import { query } from "../db.js";
import { dispatchToSink } from "./sinks/index.js";
import type { AlertRow, AlertSeverity, PublishAlertInput } from "./types.js";

const DEFAULT_DEDUPE_WINDOW_S = 3600;

export async function publishAlert(input: PublishAlertInput): Promise<void> {
  const dedupeWindowMs = (input.dedupeWindowSeconds ?? DEFAULT_DEDUPE_WINDOW_S) * 1000;

  // Look for an existing ACTIVE alert (resolved_at IS NULL) for this
  // detector + key. The partial unique index guarantees at most one.
  const existing = await query<AlertRow>(
    `SELECT * FROM alerts
       WHERE detector_id = $1 AND dedupe_key = $2 AND resolved_at IS NULL
       LIMIT 1`,
    [input.detectorId, input.dedupeKey],
  );

  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const sinceLastSeenMs = Date.now() - new Date(row.last_seen_at).getTime();
    if (sinceLastSeenMs <= dedupeWindowMs) {
      // Within window: bump counter + timestamp, do NOT re-fire sinks.
      await query(
        `UPDATE alerts
            SET occurrence_count = occurrence_count + 1,
                last_seen_at = NOW()
          WHERE id = $1`,
        [row.id],
      );
      return;
    }
    // Outside window: resolve the stale row, fall through to fresh insert.
    await query(`UPDATE alerts SET resolved_at = NOW() WHERE id = $1`, [row.id]);
  }

  // Fresh insert. Sinks fire once.
  const inserted = await query<AlertRow>(
    `INSERT INTO alerts (detector_id, dedupe_key, severity, title, body, context)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
    [
      input.detectorId,
      input.dedupeKey,
      input.severity,
      input.title,
      input.body ?? null,
      input.context == null ? null : JSON.stringify(input.context),
    ],
  );
  const alert = inserted.rows[0];

  // Look up sink fan-out for this severity. Falls back to ['dashboard']
  // if the row is somehow missing - alerts must never be silently dropped.
  const routeRow = await query<{ sinks: string[] }>(
    `SELECT sinks FROM alert_routes WHERE severity = $1`,
    [input.severity],
  );
  const sinks: string[] = routeRow.rows.length > 0 ? routeRow.rows[0].sinks : ["dashboard"];

  for (const sink of sinks) {
    await dispatchToSink(sink, alert);
  }
}

/**
 * Mark every active alert (resolved_at IS NULL) for (detectorId,
 * dedupeKey) as resolved. Idempotent - returns 0 if nothing matched.
 *
 * Why this is its own code path and not "let the dedupe window
 * expire": the dashboard's active-alerts query depends on
 * resolved_at IS NULL to filter "what's actually broken right now."
 * Passive expiry leaves a stale alert active for up to an hour,
 * which is exactly the wrong behavior when the underlying condition
 * has already recovered. Detectors with a recovery signal (e.g.,
 * workflow's most recent run is succeeded) call this explicitly so
 * the feed reflects current state, not historical state.
 */
export async function resolveAlert(detectorId: string, dedupeKey: string): Promise<number> {
  const r = await query(
    `UPDATE alerts
        SET resolved_at = NOW()
      WHERE detector_id = $1
        AND dedupe_key = $2
        AND resolved_at IS NULL`,
    [detectorId, dedupeKey],
  );
  return r.rowCount ?? 0;
}

/** Re-export for the test/verification path that wants to bypass the
 *  detector loop and call publish directly. */
export type { AlertSeverity, PublishAlertInput };
