/**
 * Detector: scheduled-workflow-missed-window.
 *
 * For each enabled schedule that targets an enabled workflow, checks
 * whether the most recent past cron-fire moment is more than
 * `tolerance` seconds in the past with no corresponding workflow run
 * record. If so, alerts at warn severity.
 *
 * Cheap path: schedules.last_run_at >= shouldHaveFired - jitter →
 * not missed, skip the workflow_runs scan. Common case is a single
 * index lookup.
 *
 * Authoritative path: schedules.last_run_at IS NULL or stale → scan
 * workflow_runs for any row matching workflow_id with started_at in
 * the expected window. Handles the case where a run started but
 * crashed between INSERT and the schedules.last_run_at UPDATE.
 *
 * Filter: schedules.enabled = true AND workflows.enabled = true AND
 * workflow_id IS NOT NULL. Disabled or deleted workflows have no
 * expectation of a run.
 *
 * TODO(brain): orphaned-schedule detector - schedule pointing at a
 *   deleted workflow_id (NULL after SET NULL cascade) becomes its
 *   own opt-in detector later, not noise on this one.
 */
import cronParser from "cron-parser";
import { query } from "../../db.js";
import type { Detector } from "../types.js";

const { parseExpression } = cronParser;

const TOLERANCE_SECONDS = 120; // grace before alerting that a fire is "missed"
const JITTER_SECONDS = 60;     // run started slightly before/after cron tick is fine
// TODO(brain): per-detector configurable tolerance via UI. Today these
//   are hard-coded so the platform ships before the per-detector config
//   surface lands.

interface ScheduleRow {
  schedule_id: string;
  schedule_name: string;
  cron: string;
  timezone: string;
  workflow_id: string;
  workflow_name: string;
  last_run_at: string | null;
}

export const detector: Detector = {
  id: "scheduled-workflow-missed-window",
  name: "Scheduled workflow missed its window",
  defaultSeverity: "warn",
  intervalSeconds: 60,

  async evaluate(ctx) {
    const rows = await query<ScheduleRow>(
      `SELECT s.id   AS schedule_id,
              s.name AS schedule_name,
              s.cron,
              s.timezone,
              s.workflow_id,
              w.name AS workflow_name,
              s.last_run_at
         FROM schedules s
         JOIN workflows w ON w.id = s.workflow_id
        WHERE s.enabled = true
          AND w.enabled = true
          AND s.workflow_id IS NOT NULL`,
    );

    const nowMs = Date.now();
    for (const r of rows.rows) {
      let lastShouldHaveFiredAt: Date;
      try {
        const it = parseExpression(r.cron, { tz: r.timezone, currentDate: new Date() });
        lastShouldHaveFiredAt = it.prev().toDate();
      } catch {
        // Bad cron string - skip silently this round. A "broken cron"
        // detector could surface this in a follow-up prompt; for now
        // the schedule UI's own validation catches most of these.
        continue;
      }
      const shouldHaveFiredMs = lastShouldHaveFiredAt.getTime();
      const ageS = (nowMs - shouldHaveFiredMs) / 1000;
      if (ageS <= TOLERANCE_SECONDS) continue; // hasn't been long enough yet

      // Cheap path: check the cached last_run_at column. If it covers
      // the most recent expected fire (allowing for jitter), we're
      // good - no workflow_runs scan needed.
      if (r.last_run_at) {
        const lastRunMs = new Date(r.last_run_at).getTime();
        if (lastRunMs >= shouldHaveFiredMs - JITTER_SECONDS * 1000) continue;
      }

      // Authoritative path: scan workflow_runs for a row that started
      // within the expected window. Handles "runner crashed between
      // INSERT and the schedules cache UPDATE" - last_run_at lies in
      // that case but workflow_runs is honest.
      const runs = await query<{ id: string }>(
        `SELECT id FROM workflow_runs
          WHERE workflow_id = $1
            AND started_at >= $2
          LIMIT 1`,
        [r.workflow_id, new Date(shouldHaveFiredMs - JITTER_SECONDS * 1000).toISOString()],
      );
      if (runs.rows.length > 0) continue;

      // Confirmed missed window - emit. Dedupe key includes the iso
      // moment so subsequent missed fires of the SAME schedule produce
      // distinct alerts (one per missed window), not one rolling alert.
      await ctx.publishAlert({
        detectorId: detector.id,
        dedupeKey: `${r.workflow_id}:${lastShouldHaveFiredAt.toISOString()}`,
        severity: detector.defaultSeverity,
        title: `Scheduled workflow missed its window: ${r.workflow_name}`,
        body:
          `Schedule "${r.schedule_name}" (cron: ${r.cron}) was expected to fire at ` +
          `${lastShouldHaveFiredAt.toISOString()}, but no run record was found within tolerance. ` +
          `Last successful run: ${r.last_run_at ?? "never"}.`,
        context: {
          schedule_id: r.schedule_id,
          workflow_id: r.workflow_id,
          cron: r.cron,
          timezone: r.timezone,
          should_have_fired_at: lastShouldHaveFiredAt.toISOString(),
          last_run_at: r.last_run_at,
        },
      });
    }
  },
};
