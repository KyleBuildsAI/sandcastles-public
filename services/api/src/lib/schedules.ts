import cronParser from "cron-parser";
import { taskQueue } from "./queue.js";

const { parseExpression } = cronParser;
import { query } from "./db.js";
import { logEvent } from "./observability/logger.js";
import { runWithLogContext } from "./observability/log-context.js";

export interface Schedule {
  id: string;
  name: string;
  description: string | null;
  cron: string;
  timezone: string;
  prompt: string | null;
  workflow_id: string | null;
  widget_id: string | null;
  assistant_id: string | null;
  project_id: string | null;
  conversation_id: string | null;
  enabled: boolean;
  last_run_at: Date | null;
  next_run_at: Date | null;
  run_count: number;
  created_at: Date;
  updated_at: Date;
}

const JOB_NAME_PREFIX = "scheduled-task:";

export function jobNameForSchedule(scheduleId: string): string {
  return `${JOB_NAME_PREFIX}${scheduleId}`;
}

export function scheduleIdFromJobName(jobName: string): string | null {
  if (!jobName.startsWith(JOB_NAME_PREFIX)) return null;
  return jobName.substring(JOB_NAME_PREFIX.length);
}

export function validateCron(cron: string, tz: string = "America/Los_Angeles"): string | null {
  try {
    parseExpression(cron, { tz });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "invalid cron";
  }
}

export function nextOccurrence(cron: string, tz: string = "America/Los_Angeles"): Date | null {
  try {
    const it = parseExpression(cron, { tz });
    return it.next().toDate();
  } catch {
    // fire-and-forget
    return null;
  }
}

export async function removeRepeatable(scheduleId: string): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    const targetName = jobNameForSchedule(scheduleId);
    for (const job of jobs) {
      // Match by job name - BullMQ doesn't propagate `jobId` to child fires,
      // and it doesn't expose our custom `key` directly, so we encode the
      // schedule id in the name instead.
      if (job.name === targetName) {
        await taskQueue.removeRepeatableByKey(job.key);
      }
    }
  } catch (err) {
    logEvent("warn", "scheduler", `Failed to remove repeatable for schedule ${scheduleId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function syncSchedule(scheduleId: string): Promise<void> {
  // Look up the schedule
  const result = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [scheduleId]);
  if (result.rows.length === 0) {
    // Schedule was deleted - remove the repeatable
    await removeRepeatable(scheduleId);
    return;
  }
  const schedule = result.rows[0];

  // Always remove any existing repeatable first
  await removeRepeatable(scheduleId);

  if (!schedule.enabled) return; // Disabled - leave it removed

  // Add the new repeatable. The schedule id is encoded in the job NAME so the
  // worker can recover it on each fire - BullMQ does not propagate the parent
  // `data` payload to child jobs of a repeatable.
  await taskQueue.add(
    jobNameForSchedule(schedule.id),
    {},
    {
      repeat: {
        pattern: schedule.cron,
        tz: schedule.timezone,
      },
      removeOnComplete: true,
      removeOnFail: false,
    }
  );

  // Update the cached next_run_at
  const next = nextOccurrence(schedule.cron, schedule.timezone);
  if (next) {
    await query("UPDATE schedules SET next_run_at = $1 WHERE id = $2", [next, scheduleId]);
  }
}

export async function syncAllSchedules(): Promise<void> {
  try {
    const result = await query<{ id: string }>("SELECT id FROM schedules WHERE enabled = true");
    for (const row of result.rows) {
      try {
        await syncSchedule(row.id);
      } catch (err) {
        logEvent("error", "scheduler", `syncSchedule failed for ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    logEvent("info", "scheduler", `Synced ${result.rows.length} enabled schedule(s)`);
  } catch (err) {
    logEvent("error", "scheduler", `syncAllSchedules failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function runScheduledTask(scheduleId: string, isManual: boolean = false): Promise<string> {
  // Re-check the schedule is still enabled (race guard)
  const result = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [scheduleId]);
  if (result.rows.length === 0) {
    logEvent("warn", "scheduler", `Scheduled job fired for missing schedule ${scheduleId}`);
    throw new Error("Schedule not found");
  }
  const schedule = result.rows[0];
  if (!schedule.enabled) {
    logEvent("info", "scheduler", `Skipping fire for disabled schedule ${scheduleId}`);
    throw new Error("Schedule disabled");
  }

  if (schedule.widget_id) {
    return runScheduledWidget(schedule, isManual);
  }
  if (schedule.workflow_id) {
    return runScheduledWorkflow(schedule, isManual);
  }
  if (!schedule.prompt) {
    logEvent("error", "scheduler", `Schedule ${scheduleId} has no target (prompt, workflow_id, or widget_id)`);
    throw new Error("Schedule has no target");
  }

  // Resolve conversation: use the schedule's per-schedule conversation, or create one if missing
  let conversationId = schedule.conversation_id;
  if (!conversationId) {
    const conv = await query<{ id: string }>(
      "INSERT INTO conversations (title) VALUES ($1) RETURNING id",
      [`Schedule: ${schedule.name}`]
    );
    conversationId = conv.rows[0].id;
    await query("UPDATE schedules SET conversation_id = $1 WHERE id = $2", [conversationId, scheduleId]);
  }

  // Save the prompt as a user message in the schedule's conversation
  const { insertMessage } = await import("./messages.js");
  await insertMessage({
    conversation_id: conversationId,
    role: "user",
    content: schedule.prompt,
  });

  // Create the task with schedule_id set
  const taskResult = await query<{ id: string }>(
    `INSERT INTO tasks (status, input_message, is_orchestrated, schedule_id, assistant_id, project_id)
     VALUES ('planning', $1, true, $2, $3, $4) RETURNING id`,
    [schedule.prompt, scheduleId, schedule.assistant_id, schedule.project_id]
  );
  const taskId = taskResult.rows[0].id;

  // Link the user message to the task
  await query(
    `UPDATE messages SET task_id = $1
     WHERE id = (
       SELECT id FROM messages
       WHERE conversation_id = $2 AND content = $3 AND task_id IS NULL
       ORDER BY created_at DESC LIMIT 1
     )`,
    [taskId, conversationId, schedule.prompt]
  );

  // Update last_run_at and run_count. Only recompute next_run_at on automatic
  // (BullMQ-triggered) fires - manual run-now should not advance the displayed
  // cadence, since the next scheduled BullMQ fire is unchanged.
  if (isManual) {
    await query(
      `UPDATE schedules
       SET last_run_at = NOW(), run_count = run_count + 1, updated_at = NOW()
       WHERE id = $1`,
      [scheduleId]
    );
  } else {
    const next = nextOccurrence(schedule.cron, schedule.timezone);
    await query(
      `UPDATE schedules
       SET last_run_at = NOW(), run_count = run_count + 1, next_run_at = $1, updated_at = NOW()
       WHERE id = $2`,
      [next, scheduleId]
    );
  }

  logEvent("info", "scheduler", `Schedule fired: ${schedule.name}`, {
    taskId,
    metadata: { schedule_id: scheduleId, run_count: schedule.run_count + 1 },
  });

  const { emitProjectEvent } = await import("./workflows/event-trigger-fire.js");
  emitProjectEvent("schedule_fired", {
    schedule_id: scheduleId,
    schedule_name: schedule.name,
    task_id: taskId,
    is_manual: isManual,
  }).catch(() => undefined);

  // Hand off to the planner via dynamic import (avoids circular import at module-load time)
  const { processPlan } = await import("../routes/tasks.js");
  // Fire-and-forget: planning is async and may take many seconds. The schedule's
  // run_count and next_run_at are already updated.
  const promptForPlan = schedule.prompt as string;
  // Recurring/loop runs plan on the "balanced" tier, not the interactive
  // "frontier" default — routine work shouldn't burn a frontier model to
  // plan every single fire. Subtask execution already routes by the
  // assistant's own tier, so this closes the frontier-planning overspend.
  runWithLogContext({ cid: taskId, taskId }, () =>
    processPlan(taskId, promptForPlan, conversationId, "balanced")
  ).catch((err) => {
    logEvent("error", "scheduler", `processPlan failed for scheduled task ${taskId}: ${err instanceof Error ? err.message : String(err)}`, { taskId });
  });

  return taskId;
}

async function runScheduledWorkflow(schedule: Schedule, isManual: boolean): Promise<string> {
  if (isManual) {
    await query(
      `UPDATE schedules SET last_run_at = NOW(), run_count = run_count + 1, updated_at = NOW() WHERE id = $1`,
      [schedule.id],
    );
  } else {
    const next = nextOccurrence(schedule.cron, schedule.timezone);
    await query(
      `UPDATE schedules SET last_run_at = NOW(), run_count = run_count + 1, next_run_at = $1, updated_at = NOW() WHERE id = $2`,
      [next, schedule.id],
    );
  }

  const { executeWorkflow } = await import("./workflows/executor.js");
  const workflowId = schedule.workflow_id as string;
  const result = await executeWorkflow(workflowId, { schedule_id: schedule.id }, "cron");

  logEvent("info", "scheduler", `Schedule fired (workflow): ${schedule.name}`, {
    metadata: {
      schedule_id: schedule.id,
      workflow_id: workflowId,
      workflow_run_id: result.runId,
      status: result.status,
      run_count: schedule.run_count + 1,
    },
  });

  const { emitProjectEvent } = await import("./workflows/event-trigger-fire.js");
  emitProjectEvent("schedule_fired", {
    schedule_id: schedule.id,
    schedule_name: schedule.name,
    workflow_id: workflowId,
    workflow_run_id: result.runId,
    is_manual: isManual,
  }).catch(() => undefined);

  return result.runId;
}

// Tier B: a scheduled widget invocation. Mirrors runScheduledWorkflow but calls
// invokeWidget instead of the workflow executor. Invoke failures are swallowed
// (logged, not thrown) so a disabled/broken widget cannot retry-storm the
// BullMQ repeatable.
async function runScheduledWidget(schedule: Schedule, isManual: boolean): Promise<string> {
  if (isManual) {
    await query(
      `UPDATE schedules SET last_run_at = NOW(), run_count = run_count + 1, updated_at = NOW() WHERE id = $1`,
      [schedule.id],
    );
  } else {
    const next = nextOccurrence(schedule.cron, schedule.timezone);
    await query(
      `UPDATE schedules SET last_run_at = NOW(), run_count = run_count + 1, next_run_at = $1, updated_at = NOW() WHERE id = $2`,
      [next, schedule.id],
    );
  }

  const widgetId = schedule.widget_id as string;
  const w = await query<{ slug: string; enabled: boolean }>(
    "SELECT slug, enabled FROM widgets WHERE id = $1",
    [widgetId],
  );
  if (w.rows.length === 0) {
    logEvent("error", "scheduler", `Schedule ${schedule.id} targets a missing widget ${widgetId}`);
    return widgetId;
  }
  const slug = w.rows[0].slug;

  const { invokeWidget } = await import("./tools/widget-invoke.js");
  const result = await invokeWidget(slug, {}, {
    assistantId: "system",
    workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
  });

  logEvent(
    result.success ? "info" : "error",
    "scheduler",
    result.success
      ? `Schedule fired (widget): ${schedule.name}`
      : `Schedule FAILED (widget): ${schedule.name}${result.error ? ` - ${result.error}` : ""}`,
    {
    metadata: {
      schedule_id: schedule.id,
      widget_id: widgetId,
      slug,
      success: result.success,
      error: result.error ?? null,
      run_count: schedule.run_count + 1,
    },
  });

  const { emitProjectEvent } = await import("./workflows/event-trigger-fire.js");
  emitProjectEvent("schedule_fired", {
    schedule_id: schedule.id,
    schedule_name: schedule.name,
    widget_id: widgetId,
    widget_slug: slug,
    is_manual: isManual,
  }).catch(() => undefined);

  return slug;
}
