/**
 * Heartbeat - OpenClaw-style proactive pulse for SandCastles.
 *
 * On a configurable interval (default 30 min) the agent wakes, reads the
 * user-editable checklist (the HEARTBEAT.md idea), looks at a compact live
 * snapshot of the system, and decides whether anything needs the user's
 * attention. If not, it must reply exactly HEARTBEAT_OK - that contract is
 * what keeps beats cheap and silent. Quiet hours are passed to the model
 * (stay silent overnight unless urgent), mirroring OpenClaw's rules.
 *
 * Scheduling follows the meta-harness pattern: a BullMQ repeatable job
 * ("heartbeat-beat") dispatched by lib/worker.ts.
 */
import { query } from "../db.js";
import { taskQueue } from "../queue.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";

const HEARTBEAT_JOB = "heartbeat-beat";
const TIMEZONE = process.env.TZ ?? "America/Los_Angeles";

export interface HeartbeatConfig {
  enabled: boolean;
  interval_minutes: number;
  checklist: string;
  quiet_enabled: boolean;
  quiet_start: number;
  quiet_end: number;
  notify_push: boolean;
  last_beat_at: string | null;
}

export async function getHeartbeatConfig(): Promise<HeartbeatConfig> {
  const r = await query<HeartbeatConfig>(
    "SELECT enabled, interval_minutes, checklist, quiet_enabled, quiet_start, quiet_end, notify_push, last_beat_at FROM heartbeat_config WHERE id = 1",
  );
  return r.rows[0] ?? { enabled: false, interval_minutes: 30, checklist: "", quiet_enabled: true, quiet_start: 23, quiet_end: 8, notify_push: true, last_beat_at: null };
}

export async function updateHeartbeatConfig(patch: Partial<HeartbeatConfig>): Promise<HeartbeatConfig> {
  const cur = await getHeartbeatConfig();
  const next = {
    enabled: patch.enabled ?? cur.enabled,
    interval_minutes: Math.min(1440, Math.max(5, patch.interval_minutes ?? cur.interval_minutes)),
    checklist: patch.checklist ?? cur.checklist,
    quiet_enabled: patch.quiet_enabled ?? cur.quiet_enabled,
    quiet_start: Math.min(23, Math.max(0, patch.quiet_start ?? cur.quiet_start)),
    quiet_end: Math.min(23, Math.max(0, patch.quiet_end ?? cur.quiet_end)),
    notify_push: patch.notify_push ?? cur.notify_push,
  };
  await query(
    `UPDATE heartbeat_config SET enabled = $1, interval_minutes = $2, checklist = $3,
       quiet_enabled = $4, quiet_start = $5, quiet_end = $6, notify_push = $7, updated_at = NOW() WHERE id = 1`,
    [next.enabled, next.interval_minutes, next.checklist, next.quiet_enabled, next.quiet_start, next.quiet_end, next.notify_push],
  );
  await syncHeartbeatSchedule();
  return getHeartbeatConfig();
}

/** Sync the repeatable to the current config (call at boot and on config change). */
export async function syncHeartbeatSchedule(): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const job of jobs) {
      if (job.name === HEARTBEAT_JOB) await taskQueue.removeRepeatableByKey(job.key);
    }
  } catch (err) {
    logEvent("warn", "heartbeat", `clear repeatable failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const cfg = await getHeartbeatConfig();
  if (!cfg.enabled) {
    logEvent("info", "heartbeat", "heartbeat disabled");
    return;
  }
  await taskQueue.add(HEARTBEAT_JOB, {}, {
    repeat: { every: cfg.interval_minutes * 60_000 },
    removeOnComplete: true,
    removeOnFail: false,
  });
  logEvent("info", "heartbeat", `heartbeat scheduled every ${cfg.interval_minutes}m`);
}

export async function getNextBeatTime(): Promise<string | null> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    const job = jobs.find((j) => j.name === HEARTBEAT_JOB);
    return job?.next ? new Date(job.next).toISOString() : null;
  } catch { return null; }
}

function localHour(): number {
  return parseInt(new Intl.DateTimeFormat("en-US", { hour: "numeric", hour12: false, timeZone: TIMEZONE }).format(new Date()), 10) % 24;
}

function inQuietHours(start: number, end: number): boolean {
  const h = localHour();
  return start <= end ? h >= start && h < end : h >= start || h < end; // wraps midnight
}

async function count(sql: string): Promise<number> {
  try {
    const r = await query<{ n: number }>(sql);
    return Number(r.rows[0]?.n ?? 0);
  } catch { return 0; }
}

// Compact live snapshot: cheap counts the checklist can reason over.
async function buildSnapshot(sinceIso: string): Promise<string> {
  const [failedTasks, runningTasks, pendingApprovals, pendingRecs, unreadAlerts, recentErrors, upcoming] = await Promise.all([
    count(`SELECT count(*)::int AS n FROM tasks WHERE status = 'failed' AND updated_at > '${sinceIso}'`),
    count("SELECT count(*)::int AS n FROM tasks WHERE status = 'running'"),
    count("SELECT count(*)::int AS n FROM approvals WHERE status = 'pending'"),
    count("SELECT count(*)::int AS n FROM meta_harness_changes WHERE status = 'pending'"),
    count("SELECT count(*)::int AS n FROM wallet_alerts WHERE is_read = false"),
    count(`SELECT count(*)::int AS n FROM log_entries WHERE level = 'error' AND created_at > '${sinceIso}'`),
    count("SELECT count(*)::int AS n FROM schedules WHERE enabled = true"),
  ]);
  return JSON.stringify({
    since_last_beat: { failed_tasks: failedTasks, error_log_entries: recentErrors },
    now: { running_tasks: runningTasks, pending_approvals: pendingApprovals, pending_improvement_suggestions: pendingRecs, unread_wallet_alerts: unreadAlerts, enabled_schedules: upcoming },
  }, null, 2);
}

const SYSTEM_PROMPT =
  "You are the heartbeat of SandCastles, a self-hosted AI workspace. You wake on a schedule, read the owner's checklist and a live system snapshot, and decide if anything genuinely needs their attention. " +
  "Follow the checklist strictly. Do not infer or repeat tasks from prior beats. Do not invent data beyond the snapshot. " +
  "If NOTHING needs attention, reply with exactly HEARTBEAT_OK and nothing else. " +
  "If something does need attention, reply with a short, specific note (2-5 sentences, markdown ok) saying what it is and what to do about it. During quiet hours, only urgent issues justify a note; otherwise reply HEARTBEAT_OK.";

/** Run one beat. Invoked by the worker (schedule) or the beat-now route. */
export async function runHeartbeat(trigger: "schedule" | "manual"): Promise<void> {
  const cfg = await getHeartbeatConfig();
  if (!cfg.enabled && trigger === "schedule") {
    logEvent("info", "heartbeat", "beat skipped: disabled");
    return;
  }
  // Quiet hours only apply when the owner opted into them.
  const quiet = cfg.quiet_enabled && inQuietHours(cfg.quiet_start, cfg.quiet_end);
  const started = Date.now();
  const ins = await query<{ id: string }>(
    "INSERT INTO heartbeat_beats (status, trigger, quiet_hours) VALUES ('running', $1, $2) RETURNING id",
    [trigger, quiet],
  );
  const beatId = ins.rows[0].id;

  try {
    const since = cfg.last_beat_at ?? new Date(Date.now() - cfg.interval_minutes * 60_000).toISOString();
    const snapshot = await buildSnapshot(since);
    const nowLocal = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeStyle: "short", timeZone: TIMEZONE }).format(new Date());

    const resp = await chatCompletion(
      [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content:
            `Checklist:\n${cfg.checklist || "(no checklist configured - just check the snapshot for problems)"}\n\n` +
            `System snapshot:\n${snapshot}\n\n` +
            `Local time: ${nowLocal}. ${cfg.quiet_enabled ? `Quiet hours: ${cfg.quiet_start}:00-${cfg.quiet_end}:00 (currently ${quiet ? "IN" : "not in"} quiet hours). ` : "Quiet hours are off. "}` +
            `Last beat: ${cfg.last_beat_at ?? "never"}.`,
        },
      ],
      undefined,
      { temperature: 0.2, maxTokens: 700, costContext: "heartbeat" },
    );

    const reply = resp.content.trim();
    const isOk = reply === "HEARTBEAT_OK" || reply.replace(/[.!*`\s]/g, "") === "HEARTBEAT_OK";
    await query(
      "UPDATE heartbeat_beats SET status = $2, result = $3, duration_ms = $4 WHERE id = $1",
      [beatId, isOk ? "ok" : "attention", isOk ? "HEARTBEAT_OK" : reply, Date.now() - started],
    );
    await query("UPDATE heartbeat_config SET last_beat_at = NOW() WHERE id = 1");
    if (!isOk) {
      logEvent("info", "heartbeat", `beat needs attention: ${reply.slice(0, 140)}`);
      // Mobile / web push: only when something needs attention, push enabled,
      // and not silenced by quiet hours.
      if (cfg.notify_push && !quiet) {
        const { sendPushNotification } = await import("../push.js");
        const firstLine = reply.split("\n").find((l) => l.trim()) ?? reply;
        await sendPushNotification("SandCastles heartbeat", firstLine.replace(/[#*`]/g, "").slice(0, 180), "/heartbeat").catch(() => {});
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logEvent("error", "heartbeat", `beat failed: ${msg}`);
    await query(
      "UPDATE heartbeat_beats SET status = 'error', result = $2, duration_ms = $3 WHERE id = $1",
      [beatId, msg, Date.now() - started],
    ).catch(() => {});
  }
}
