/**
 * System-managed schedule registry (v1.5.0).
 *
 * Lists every recurring background job the API process registers at
 * startup so the dashboard's Schedules page can show them under a
 * "System" section alongside user-defined cron entries. These jobs
 * differ from the user `schedules` table in three ways:
 *
 *   * They are owned by the codebase, not the operator.
 *   * They self-rearm via the worker handler (delayed BullMQ jobs
 *     with stable jobIds like "weekly-report" or "backup-db").
 *   * They cannot be edited or deleted, only paused (by removing
 *     the delayed job from BullMQ) and re-armed.
 *
 * Each entry knows its jobId, human-readable name, cadence label,
 * category, and a re-arm function. The registry is the single
 * source of truth - adding a new system job means appending one row
 * here, not chasing it across the routes / dashboard / docs.
 */

import { taskQueue } from "./queue.js";
import { query } from "./db.js";

export interface LastRun {
  status: "success" | "error" | "unknown";
  ran_at: string | null;
  message: string | null;
}

export interface JobLogEntry {
  id: string;
  level: string;
  message: string;
  created_at: string;
}

export interface SystemJob {
  jobId: string;
  name: string;
  description: string;
  cadence: string;
  /** 5-field cron (Pacific) describing the cadence, so the calendar view
   * can expand these codebase-owned jobs the same way as user schedules. */
  cron: string;
  category: "Models" | "Observability" | "Storage" | "Heartbeat";
  /** Computes the next-run timestamp from scratch (used by "Refresh now"
   * and the bootstrap startup hook). */
  reschedule: (initialDelayMs?: number) => Promise<void>;
  /** Returns the status of the most recent run. Each job has its own
   * source of truth (backup uses log_entries+backup component, OR
   * uses the snapshot table, etc). */
  lastRun: () => Promise<LastRun>;
  /** Returns recent log entries scoped to this job. Used by the
   * Schedules page dropdown. */
  logs: (limit: number) => Promise<JobLogEntry[]>;
}

interface RawLogRow {
  id: string;
  level: string;
  message: string;
  created_at: string;
}

/**
 * Helper: most-recent log_entries row matching (component, message LIKE).
 * Status is derived from level - info/debug = success, warn/error = error.
 */
async function lastRunFromLog(componentEq: string, messagePrefix: string): Promise<LastRun> {
  const row = (await query<RawLogRow>(
    `SELECT id, level, message, created_at
     FROM log_entries
     WHERE component = $1 AND message LIKE $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [componentEq, messagePrefix + "%"],
  )).rows[0];
  if (!row) return { status: "unknown", ran_at: null, message: null };
  return {
    status: row.level === "error" ? "error" : "success",
    ran_at: row.created_at,
    message: row.message,
  };
}

async function logsFromLog(componentEq: string, messagePrefix: string, limit: number): Promise<JobLogEntry[]> {
  return (await query<RawLogRow>(
    `SELECT id, level, message, created_at
     FROM log_entries
     WHERE component = $1 AND message LIKE $2
     ORDER BY created_at DESC
     LIMIT $3`,
    [componentEq, messagePrefix + "%", limit],
  )).rows;
}

async function loadJobs(): Promise<SystemJob[]> {
  const [reporter, backup, openrouter] = await Promise.all([
    import("./observability/reporter.js"),
    import("./backup.js"),
    import("./openrouter-refresh.js"),
  ]);

  return [
    {
      jobId: "weekly-report",
      name: "Weekly Report",
      description:
        "Generates the weekly observability narrative (cost, latency, top failures, AutoSkill candidates) and stores it in the reports table.",
      cadence: "Weekly · Sunday 00:00 Pacific",
      cron: "0 0 * * 0",
      category: "Observability",
      reschedule: () => reporter.scheduleWeeklyReport(),
      // logEvent("info"|"error", "worker", "Weekly report ...")
      lastRun: () => lastRunFromLog("worker", "Weekly report"),
      logs: (limit) => logsFromLog("worker", "Weekly report", limit),
    },
    {
      jobId: "prune-logs",
      name: "Daily Log Prune",
      description:
        "Deletes log_entries older than LOG_RETENTION_DAYS (default 30) so the table stays bounded.",
      cadence: "Daily · 02:00 Pacific",
      cron: "0 2 * * *",
      category: "Observability",
      reschedule: () => reporter.scheduleDailyPrune(),
      // logEvent("info"|"error", "worker", "Log pruning ...")
      lastRun: () => lastRunFromLog("worker", "Log pruning"),
      logs: (limit) => logsFromLog("worker", "Log pruning", limit),
    },
    {
      jobId: "backup-db",
      name: "Daily Database Backup",
      description:
        "pg_dump the SandCastles Postgres database to /workspace/backups, prunes anything past retention.",
      cadence: "Daily · 04:00 Pacific",
      cron: "0 4 * * *",
      category: "Storage",
      reschedule: () => backup.scheduleDailyBackup(),
      lastRun: () => lastRunFromLog("backup", "Daily backup completed"),
      logs: (limit) => logsFromLog("backup", "", limit),
    },
    {
      jobId: "refresh-openrouter-catalog",
      name: "OpenRouter Catalog Refresh",
      description:
        "Pulls openrouter.ai/api/v1/models, dedupes against model_registry, stages new candidates in pending_models for operator review.",
      cadence: "Twice weekly · Monday + Thursday 03:00 Pacific",
      cron: "0 3 * * 1,4",
      category: "Models",
      reschedule: (delay) => openrouter.scheduleOpenRouterRefresh(delay),
      // OR refresh has its own snapshot table that distinguishes
      // success (error IS NULL) from failure cleanly. Prefer that
      // over log_entries.
      lastRun: async () => {
        const row = (await query<{ fetched_at: string; error: string | null; staged_count: number; model_count: number }>(
          "SELECT fetched_at, error, staged_count, model_count FROM openrouter_catalog_snapshot ORDER BY fetched_at DESC LIMIT 1",
        )).rows[0];
        if (!row) return { status: "unknown", ran_at: null, message: null };
        return {
          status: row.error ? "error" : "success",
          ran_at: row.fetched_at,
          message: row.error
            ? `Failed: ${row.error}`
            : `Refreshed ${row.model_count} upstream / staged ${row.staged_count}`,
        };
      },
      logs: (limit) => logsFromLog("openrouter_refresh", "", limit),
    },
  ];
}

export interface SystemJobStatus {
  jobId: string;
  name: string;
  description: string;
  cadence: string;
  cron: string;
  category: SystemJob["category"];
  scheduled: boolean;
  next_run_iso: string | null;
  delay_seconds: number | null;
  last_run: LastRun;
}

/**
 * Lightweight metadata for every system job - jobId/name/cron/category only,
 * with no BullMQ or DB round-trips. Used by the calendar view, which just
 * needs to expand each job's cron and doesn't care about last-run state.
 */
export async function listSystemJobCrons(): Promise<Array<{ jobId: string; name: string; cron: string; category: SystemJob["category"] }>> {
  const jobs = await loadJobs();
  return jobs.map((j) => ({ jobId: j.jobId, name: j.name, cron: j.cron, category: j.category }));
}

/**
 * Return every system job with its current BullMQ state. `scheduled`
 * is false when the delayed job is missing - that means a previous
 * run failed to re-arm or the operator removed it; the dashboard
 * surfaces a "Re-arm" button in that state.
 */
export async function listSystemJobs(): Promise<SystemJobStatus[]> {
  const jobs = await loadJobs();
  // Pull all delayed jobs once and bucket them by NAME - we no
  // longer pin stable jobIds (see openrouter-refresh.ts for why).
  const allDelayed = await taskQueue.getDelayed(0, -1).catch(() => []);
  const delayedByName = new Map<string, typeof allDelayed[number]>();
  for (const d of allDelayed) {
    const existing = delayedByName.get(d.name);
    const dEta = (d.timestamp ?? Date.now()) + (d.opts.delay ?? 0);
    if (!existing) { delayedByName.set(d.name, d); continue; }
    const eEta = (existing.timestamp ?? Date.now()) + (existing.opts.delay ?? 0);
    if (dEta < eEta) delayedByName.set(d.name, d);
  }
  const out: SystemJobStatus[] = [];
  for (const j of jobs) {
    const queued = delayedByName.get(j.jobId) ?? null;
    let nextRunIso: string | null = null;
    let delaySeconds: number | null = null;
    if (queued && queued.opts.delay !== undefined) {
      const ts = (queued.timestamp ?? Date.now()) + (queued.opts.delay ?? 0);
      nextRunIso = new Date(ts).toISOString();
      delaySeconds = Math.max(0, Math.round((ts - Date.now()) / 1000));
    }
    const lastRun = await j.lastRun().catch((): LastRun => ({ status: "unknown", ran_at: null, message: null }));
    out.push({
      jobId: j.jobId,
      name: j.name,
      description: j.description,
      cadence: j.cadence,
      cron: j.cron,
      category: j.category,
      scheduled: !!queued,
      next_run_iso: nextRunIso,
      delay_seconds: delaySeconds,
      last_run: lastRun,
    });
  }
  return out;
}

/**
 * Fetch recent log entries scoped to a single system job. Used by
 * the dashboard's per-job log dropdown.
 */
export async function getSystemJobLogs(jobId: string, limit = 20): Promise<JobLogEntry[]> {
  const jobs = await loadJobs();
  const match = jobs.find((j) => j.jobId === jobId);
  if (!match) throw new Error(`Unknown system job '${jobId}'`);
  return match.logs(Math.min(Math.max(limit, 1), 100));
}

/**
 * Force a system job to run immediately. Removes any pending delayed
 * job with the same jobId, then enqueues with delay 0. The worker
 * handler re-arms the regular cadence at the end of the run.
 */
export async function runSystemJobNow(jobId: string): Promise<{ ok: boolean }> {
  const jobs = await loadJobs();
  const match = jobs.find((j) => j.jobId === jobId);
  if (!match) throw new Error(`Unknown system job '${jobId}'`);

  // Drop any already-delayed runs with the same name so the manual
  // run isn't immediately followed by the previously-scheduled one.
  try {
    const delayed = await taskQueue.getDelayed(0, -1);
    for (const j of delayed) {
      if (j.name === jobId) await j.remove().catch(() => {});
    }
  } catch { /* ignore */ }

  await taskQueue.add(jobId, {}, { delay: 0 });
  return { ok: true };
}

/**
 * Re-arm a system job that lost its delayed BullMQ entry (rare -
 * usually only after a forced queue flush or a Redis outage).
 */
export async function rearmSystemJob(jobId: string): Promise<{ ok: boolean }> {
  const jobs = await loadJobs();
  const match = jobs.find((j) => j.jobId === jobId);
  if (!match) throw new Error(`Unknown system job '${jobId}'`);
  await match.reschedule();
  return { ok: true };
}
