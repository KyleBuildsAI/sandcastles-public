/**
 * Meta-harness scan scheduling: config store + BullMQ repeatable sync + the
 * scheduled scan runner.
 *
 * The self-improvement loop used to run only as a side-effect of the weekly
 * report. It is now a first-class repeatable job ("meta-harness-scan") whose
 * cadence lives in the meta_harness_config singleton row (default: daily) and
 * can be changed at runtime via PUT /v1/meta-harness/config. BullMQ fires the
 * next iteration automatically - no self-re-arm in the worker handler.
 */
import { taskQueue } from "../queue.js";
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { getMetrics } from "../observability/metrics.js";
import { extractMetaHarnessRecommendations } from "../observability/reporter.js";
import { getNextRepeatableRun } from "../observability/schedule-info.js";
import { sendPushNotification } from "../push.js";
import { executeAction } from "./actions.js";

export const META_HARNESS_SCAN_JOB = "meta-harness-scan";

export interface MetaHarnessConfig {
  schedule_enabled: boolean;
  interval_hours: number;
  auto_apply_low_risk: boolean;
  last_scan_at: string | null;
  updated_at: string;
}

export interface MetaHarnessConfigPatch {
  schedule_enabled?: boolean;
  interval_hours?: number;
  auto_apply_low_risk?: boolean;
}

export async function getMetaHarnessConfig(): Promise<MetaHarnessConfig> {
  const result = await query<MetaHarnessConfig>(
    `SELECT schedule_enabled, interval_hours, auto_apply_low_risk, last_scan_at, updated_at
     FROM meta_harness_config WHERE id = 1`,
  );
  if (result.rows.length > 0) return result.rows[0];
  // Self-heal: migration 118 seeds the singleton, but a manually truncated
  // table must not brick the scheduler. Re-seed with defaults.
  await query(`INSERT INTO meta_harness_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  return {
    schedule_enabled: true,
    interval_hours: 24,
    auto_apply_low_risk: false,
    last_scan_at: null,
    updated_at: new Date().toISOString(),
  };
}

/** Update config fields, then re-sync the repeatable to the new cadence. */
export async function updateMetaHarnessConfig(patch: MetaHarnessConfigPatch): Promise<MetaHarnessConfig> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.schedule_enabled !== undefined) {
    params.push(patch.schedule_enabled);
    sets.push(`schedule_enabled = $${params.length}`);
  }
  if (patch.interval_hours !== undefined) {
    params.push(patch.interval_hours);
    sets.push(`interval_hours = $${params.length}`);
  }
  if (patch.auto_apply_low_risk !== undefined) {
    params.push(patch.auto_apply_low_risk);
    sets.push(`auto_apply_low_risk = $${params.length}`);
  }
  if (sets.length > 0) {
    sets.push("updated_at = now()");
    await query(`UPDATE meta_harness_config SET ${sets.join(", ")} WHERE id = 1`, params);
  }
  await syncMetaHarnessSchedule();
  return getMetaHarnessConfig();
}

async function clearScanRepeatable(): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const job of jobs) {
      if (job.name === META_HARNESS_SCAN_JOB) await taskQueue.removeRepeatableByKey(job.key);
    }
  } catch (err) {
    logEvent("warn", "meta-harness", `clear scan repeatable failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Sync the scan repeatable to the current config (call at boot and on config change). */
export async function syncMetaHarnessSchedule(): Promise<void> {
  await clearScanRepeatable();
  const cfg = await getMetaHarnessConfig();
  if (!cfg.schedule_enabled) {
    logEvent("info", "meta-harness", "scan schedule disabled");
    return;
  }
  await taskQueue.add(META_HARNESS_SCAN_JOB, {}, {
    repeat: { every: cfg.interval_hours * 3_600_000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
  logEvent("info", "meta-harness", `scan scheduled every ${cfg.interval_hours}h`);
}

export async function getNextScanTime(): Promise<string | null> {
  return getNextRepeatableRun(META_HARNESS_SCAN_JOB);
}

/**
 * One scheduled scan: metrics snapshot → recommendation extraction (deduped
 * against pending rows) → optional auto-apply of low-risk items → stamp
 * last_scan_at. Invoked by the worker for "meta-harness-scan" jobs.
 */
export async function runScheduledMetaHarnessScan(): Promise<void> {
  const cfg = await getMetaHarnessConfig();
  if (!cfg.schedule_enabled) {
    // Config raced off between the job firing and the handler running.
    logEvent("info", "meta-harness", "scheduled scan skipped: schedule disabled");
    return;
  }

  const metrics = await getMetrics("week");
  const metricsJson = JSON.stringify(metrics, null, 2);
  const periodEnd = new Date();
  const periodStart = new Date(periodEnd.getTime() - 7 * 24 * 60 * 60 * 1000);

  const insertResult = await query<{ id: string }>(
    `INSERT INTO reports (report_type, period_start, period_end, summary, data)
     VALUES ('scheduled_improvement', $1, $2, $3, $4) RETURNING id`,
    [
      periodStart.toISOString(),
      periodEnd.toISOString(),
      "Scheduled self-improvement scan - recommendations only.",
      JSON.stringify(metrics),
    ],
  );
  const reportId = insertResult.rows[0].id;

  const inserted = await extractMetaHarnessRecommendations(reportId, metricsJson);

  // Autonomy lane: low-risk recommendations that carry a whitelisted
  // executable action are run for real (migration 119). Only rows from THIS
  // scan - never sweep older pendings the operator may be triaging.
  // Actionless recommendations always stay pending: marking advice "applied"
  // when nothing changed is exactly the lie this feature removes.
  let autoExecuted = 0;
  let autoFailed = 0;
  if (cfg.auto_apply_low_risk && inserted > 0) {
    const candidates = await query<{ id: string; title: string; action: unknown }>(
      `SELECT id, title, action FROM meta_harness_changes
       WHERE report_id = $1 AND status = 'pending' AND risk_level = 'low' AND action IS NOT NULL`,
      [reportId],
    );
    for (const row of candidates.rows) {
      const result = await executeAction(row.action);
      if (result.ok) {
        await query(
          `UPDATE meta_harness_changes
           SET status = 'applied', applied_at = NOW(), executed_at = NOW(),
               execution_result = $1,
               applied_notes = 'auto-executed by scheduled scan (risk_level=low)', updated_at = NOW()
           WHERE id = $2`,
          [JSON.stringify(result), row.id],
        );
        autoExecuted++;
      } else {
        // Keep it pending with the failure attached so the operator sees
        // what was attempted and why it did not take.
        await query(
          `UPDATE meta_harness_changes SET execution_result = $1, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(result), row.id],
        );
        autoFailed++;
      }
    }
  }

  await query(`UPDATE meta_harness_config SET last_scan_at = NOW() WHERE id = 1`);

  const detail = `${inserted} new recommendation(s)` +
    (autoExecuted > 0 ? `, ${autoExecuted} auto-executed` : "") +
    (autoFailed > 0 ? `, ${autoFailed} execution failure(s)` : "");
  logEvent("info", "meta-harness", `Scheduled scan complete: ${detail}`, {
    metadata: { report_id: reportId, inserted, auto_executed: autoExecuted, auto_failed: autoFailed },
  });
  if (inserted > 0) {
    sendPushNotification("Self-improvement scan", detail, "/reports").catch(() => {});
  }
}
