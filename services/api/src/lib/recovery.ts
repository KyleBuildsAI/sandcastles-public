// H8: Task recovery logic extracted from index.ts. Called on startup to
// mark stuck tasks as failed after a crash/restart.
import { query } from "./db.js";
import { logEvent } from "./observability/logger.js";

export async function recoverStuckTasks(): Promise<void> {
  const timeoutMs = parseInt(process.env.ORCHESTRATOR_TIMEOUT_MS ?? "600000", 10);
  const cutoff = new Date(Date.now() - timeoutMs);

  const stuck = await query<{ id: string; status: string; input_message: string }>(
    `SELECT id, status, input_message FROM tasks
     WHERE status IN ('planning', 'executing', 'awaiting_input')
     AND created_at < $1`,
    [cutoff]
  );

  for (const task of stuck.rows) {
    const completed = await query<{ count: string }>(
      "SELECT COUNT(*) as count FROM subtasks WHERE task_id = $1 AND status = 'completed'",
      [task.id]
    );
    const completedCount = parseInt(completed.rows[0].count, 10);

    const errorMsg = completedCount > 0
      ? `Interrupted by system restart. ${completedCount} subtask(s) completed before interruption. Re-submit to try again.`
      : "Interrupted by system restart before execution began. Re-submit to try again.";

    await query(
      "UPDATE tasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: errorMsg }), task.id]
    );
    await query(
      "UPDATE subtasks SET status = 'cancelled' WHERE task_id = $1 AND status IN ('pending', 'queued', 'executing')",
      [task.id]
    );
    logEvent("info", "recovery", `Recovered stuck task: ${task.id} (was ${task.status})`, { taskId: task.id });
  }

  if (stuck.rows.length > 0) {
    logEvent("info", "recovery", `Recovered ${stuck.rows.length} stuck task(s) from previous crash`);
  }
}
