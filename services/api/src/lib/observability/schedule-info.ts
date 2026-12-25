import { taskQueue } from "../queue.js";

/**
 * Next fire time of a BullMQ repeatable job by name. Returns `null` if no
 * repeatable with that name is registered or anything goes wrong - callers
 * must tolerate `null`.
 */
export async function getNextRepeatableRun(jobName: string): Promise<string | null> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    const job = jobs.find((j) => j.name === jobName);
    return job?.next ? new Date(job.next).toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * Next fire time for the recurring weekly-report job. The report is a BullMQ
 * repeatable (cron + tz); the old delayed-job chain was replaced because it
 * silently broke after every run - the in-handler re-add was deduped against
 * the still-active job.
 */
export async function getNextWeeklyReportTime(): Promise<string | null> {
  return getNextRepeatableRun("weekly-report");
}
