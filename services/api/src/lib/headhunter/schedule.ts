/** Registers/clears the recurring Headhunter run as a BullMQ repeatable. */
import { taskQueue } from "../queue.js";
import { logEvent } from "../observability/logger.js";
import { getConfig } from "./store.js";

export const HEADHUNTER_JOB = "headhunter-run";

async function clearRepeatable(): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const job of jobs) {
      if (job.name === HEADHUNTER_JOB) await taskQueue.removeRepeatableByKey(job.key);
    }
  } catch (err) {
    logEvent("warn", "headhunter", `clear repeatable failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Sync the schedule to the current config (call at boot and on config change). */
export async function syncHeadhunterSchedule(): Promise<void> {
  await clearRepeatable();
  const cfg = await getConfig();
  if (!cfg.schedule_enabled) {
    logEvent("info", "headhunter", "schedule disabled");
    return;
  }
  await taskQueue.add(HEADHUNTER_JOB, {}, {
    repeat: { pattern: cfg.schedule_cron, tz: "America/Los_Angeles" },
    removeOnComplete: true,
    removeOnFail: false,
  });
  logEvent("info", "headhunter", `scheduled: "${cfg.schedule_cron}" America/Los_Angeles`);
}
