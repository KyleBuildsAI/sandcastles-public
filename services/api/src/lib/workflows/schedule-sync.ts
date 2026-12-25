import { query } from "../db.js";
import { syncSchedule, validateCron, nextOccurrence } from "../schedules.js";
import { logEvent } from "../observability/logger.js";

interface TriggerNodeData {
  mode?: string;
  schedule?: string;
  schedule_builder?: { timezone?: string };
}
interface WorkflowNode {
  id: string;
  type: string;
  data?: TriggerNodeData & { label?: string };
}

function findScheduledTrigger(nodes: unknown): { cron: string; tz: string } | null {
  if (!Array.isArray(nodes)) return null;
  for (const n of nodes as WorkflowNode[]) {
    if (n.type !== "trigger") continue;
    const d = n.data ?? {};
    if (d.mode !== "schedule") continue;
    const cron = typeof d.schedule === "string" ? d.schedule.trim() : "";
    if (!cron) continue;
    const tz = d.schedule_builder?.timezone || "America/Los_Angeles";
    if (validateCron(cron, tz)) continue;
    return { cron, tz };
  }
  return null;
}

export async function syncSchedulesForWorkflow(
  workflowId: string,
): Promise<{ action: "created" | "updated" | "deleted" | "noop"; scheduleId: string | null }> {
  const wfRows = await query<{ id: string; name: string; nodes: unknown; enabled: boolean; archived: boolean }>(
    `SELECT id, name, nodes, enabled, archived FROM workflows WHERE id = $1`,
    [workflowId],
  );
  if (wfRows.rows.length === 0) {
    await query(`DELETE FROM schedules WHERE workflow_id = $1`, [workflowId]);
    return { action: "deleted", scheduleId: null };
  }
  const wf = wfRows.rows[0];

  const trigger = wf.enabled && !wf.archived ? findScheduledTrigger(wf.nodes) : null;

  const existing = await query<{ id: string }>(
    `SELECT id FROM schedules WHERE workflow_id = $1`,
    [workflowId],
  );

  if (!trigger) {
    if (existing.rows.length === 0) return { action: "noop", scheduleId: null };
    const id = existing.rows[0].id;
    await query(`DELETE FROM schedules WHERE id = $1`, [id]);
    await syncSchedule(id);
    logEvent("info", "scheduler", `Removed schedule ${id} for workflow ${wf.name} (no longer cron-triggered)`);
    return { action: "deleted", scheduleId: id };
  }

  const next = nextOccurrence(trigger.cron, trigger.tz);
  if (existing.rows.length === 0) {
    const ins = await query<{ id: string }>(
      `INSERT INTO schedules (name, description, cron, timezone, prompt, workflow_id, enabled, next_run_at)
       VALUES ($1, $2, $3, $4, NULL, $5, true, $6) RETURNING id`,
      [
        `Workflow: ${wf.name}`,
        `Auto-managed by workflow ${wf.name}`,
        trigger.cron,
        trigger.tz,
        wf.id,
        next,
      ],
    );
    const id = ins.rows[0].id;
    await syncSchedule(id);
    logEvent("info", "scheduler", `Created schedule ${id} for workflow ${wf.name} (${trigger.cron} ${trigger.tz})`);
    return { action: "created", scheduleId: id };
  }

  const id = existing.rows[0].id;
  await query(
    `UPDATE schedules
     SET name = $1, cron = $2, timezone = $3, next_run_at = $4, updated_at = NOW()
     WHERE id = $5`,
    [`Workflow: ${wf.name}`, trigger.cron, trigger.tz, next, id],
  );
  await syncSchedule(id);
  logEvent("info", "scheduler", `Updated schedule ${id} for workflow ${wf.name} (${trigger.cron} ${trigger.tz})`);
  return { action: "updated", scheduleId: id };
}
