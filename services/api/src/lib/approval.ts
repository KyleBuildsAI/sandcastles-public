import bcrypt from "bcryptjs";
import { query } from "./db.js";
import { taskQueue } from "./queue.js";
import { logEvent } from "./observability/logger.js";
import { bumpSessionEpoch } from "./auth.js";

export async function setPin(pin: string): Promise<void> {
  if (!/^\d{4,6}$/.test(pin)) {
    throw new Error("PIN must be 4-6 digits");
  }
  const hash = await bcrypt.hash(pin, 12);
  // Upsert: delete existing, insert new (only one row)
  await query("DELETE FROM approval_config");
  await query(
    "INSERT INTO approval_config (pin_hash) VALUES ($1)",
    [hash]
  );
  // A PIN change invalidates every outstanding session (forces re-login).
  await bumpSessionEpoch();
}

export async function verifyPin(pin: string): Promise<boolean> {
  const result = await query<{ pin_hash: string }>(
    "SELECT pin_hash FROM approval_config LIMIT 1"
  );
  if (result.rows.length === 0) {
    return false;
  }
  return bcrypt.compare(pin, result.rows[0].pin_hash);
}

export async function createApproval(
  subtaskId: string,
  tier: 1 | 2 | 3,
  category: string,
  summary: string
): Promise<string> {
  const result = await query<{ id: string }>(
    `INSERT INTO approvals (subtask_id, tier, category, summary, pin_required)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [subtaskId, tier, category, summary, tier === 3]
  );
  return result.rows[0].id;
}

export async function resolveApproval(
  approvalId: string,
  decision: "approved" | "rejected",
  pin?: string
): Promise<{ subtaskId: string; taskId: string }> {
  // Load approval
  const approvalResult = await query<{
    id: string;
    subtask_id: string;
    status: string;
    pin_required: boolean;
  }>(
    "SELECT id, subtask_id, status, pin_required FROM approvals WHERE id = $1",
    [approvalId]
  );

  if (approvalResult.rows.length === 0) {
    throw Object.assign(new Error("Approval not found"), { statusCode: 404 });
  }

  const approval = approvalResult.rows[0];
  if (approval.status !== "pending") {
    throw Object.assign(new Error("Approval already resolved"), { statusCode: 400 });
  }

  // PIN verification for Tier 3
  if (approval.pin_required && decision === "approved") {
    if (!pin) {
      throw Object.assign(new Error("PIN required for Tier 3 approval"), { statusCode: 403 });
    }
    const valid = await verifyPin(pin);
    if (!valid) {
      throw Object.assign(new Error("Invalid PIN"), { statusCode: 403 });
    }
  }

  // Update approval
  await query(
    "UPDATE approvals SET status = $1, resolved_at = NOW() WHERE id = $2",
    [decision, approvalId]
  );

  // Get task_id from subtask
  const subtaskResult = await query<{ task_id: string }>(
    "SELECT task_id FROM subtasks WHERE id = $1",
    [approval.subtask_id]
  );
  const taskId = subtaskResult.rows[0].task_id;

  if (decision === "approved") {
    // Re-enqueue subtask
    await query(
      "UPDATE subtasks SET status = 'queued' WHERE id = $1",
      [approval.subtask_id]
    );
    await taskQueue.add("execute-subtask", {
      taskId,
      subtaskId: approval.subtask_id,
    });
    // Update task status back to executing if it was awaiting_input
    await query(
      "UPDATE tasks SET status = 'executing' WHERE id = $1 AND status = 'awaiting_input'",
      [taskId]
    );
  } else {
    // Rejection: cancel subtask and downstream, fail the task
    await query(
      "UPDATE subtasks SET status = 'cancelled' WHERE id = $1",
      [approval.subtask_id]
    );
    // Cancel all pending/queued subtasks for the task
    await query(
      "UPDATE subtasks SET status = 'cancelled' WHERE task_id = $1 AND status IN ('pending', 'queued')",
      [taskId]
    );
    await query(
      "UPDATE tasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: "Approval rejected by user" }), taskId]
    );
    logEvent("info", "worker", "Task failed: approval rejected", { taskId });
    taskQueue.add("analyze-failure", { taskId }).catch(() => {});
  }

  return { subtaskId: approval.subtask_id, taskId };
}
