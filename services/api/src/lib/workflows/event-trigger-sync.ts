import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

const VALID_SOURCES = new Set([
  "task_completed",
  "agent_run_failed",
  "wallet_alert",
  "schedule_fired",
  "memory_changed",
  "workflow_run_failed",
]);

interface EventTriggerData {
  mode?: string;
  event_source?: string;
}
interface WorkflowNode {
  id: string;
  type: string;
  data?: EventTriggerData & { label?: string };
}

interface EventSubSpec {
  triggerNodeId: string;
  eventSource: string;
}

function extractEventTriggers(nodes: unknown): EventSubSpec[] {
  if (!Array.isArray(nodes)) return [];
  const out: EventSubSpec[] = [];
  for (const n of nodes as WorkflowNode[]) {
    if (n.type !== "trigger") continue;
    const d = n.data ?? {};
    if (d.mode !== "project_event") continue;
    const source = typeof d.event_source === "string" ? d.event_source.trim() : "";
    if (!source || !VALID_SOURCES.has(source)) continue;
    out.push({ triggerNodeId: n.id, eventSource: source });
  }
  return out;
}

export interface EventSyncResult {
  upserted: number;
  removed: number;
}

export async function syncEventTriggersForWorkflow(workflowId: string): Promise<EventSyncResult> {
  const wfRows = await query<{ id: string; nodes: unknown; enabled: boolean; archived: boolean }>(
    `SELECT id, nodes, enabled, archived FROM workflows WHERE id = $1`,
    [workflowId],
  );
  const result: EventSyncResult = { upserted: 0, removed: 0 };

  if (wfRows.rows.length === 0) {
    await query(`DELETE FROM workflow_event_subscriptions WHERE workflow_id = $1`, [workflowId]);
    return result;
  }

  const wf = wfRows.rows[0];
  const desired = wf.enabled && !wf.archived ? extractEventTriggers(wf.nodes) : [];
  const desiredNodeIds = new Set(desired.map((d) => d.triggerNodeId));

  const existing = await query<{ id: string; trigger_node_id: string }>(
    `SELECT id, trigger_node_id FROM workflow_event_subscriptions WHERE workflow_id = $1`,
    [workflowId],
  );

  for (const row of existing.rows) {
    if (!desiredNodeIds.has(row.trigger_node_id)) {
      await query(`DELETE FROM workflow_event_subscriptions WHERE id = $1`, [row.id]);
      result.removed++;
    }
  }

  for (const spec of desired) {
    await query(
      `INSERT INTO workflow_event_subscriptions (workflow_id, trigger_node_id, event_source)
       VALUES ($1, $2, $3)
       ON CONFLICT (workflow_id, trigger_node_id) DO UPDATE
         SET event_source = EXCLUDED.event_source,
             updated_at = NOW()`,
      [workflowId, spec.triggerNodeId, spec.eventSource],
    );
    result.upserted++;
  }

  if (result.upserted || result.removed) {
    logEvent("info", "workflow-event", `Synced event subs for workflow ${workflowId}`, {
      metadata: { upserted: result.upserted, removed: result.removed },
    });
  }

  return result;
}
