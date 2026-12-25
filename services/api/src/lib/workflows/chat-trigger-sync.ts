import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

interface ChatTriggerData {
  mode?: string;
  chat_assistant_slug?: string;
}
interface WorkflowNode {
  id: string;
  type: string;
  data?: ChatTriggerData & { label?: string };
}

interface ChatSubSpec {
  triggerNodeId: string;
  assistantSlug: string | null;
}

function extractChatTriggers(nodes: unknown): ChatSubSpec[] {
  if (!Array.isArray(nodes)) return [];
  const out: ChatSubSpec[] = [];
  for (const n of nodes as WorkflowNode[]) {
    if (n.type !== "trigger") continue;
    const d = n.data ?? {};
    if (d.mode !== "chat_message") continue;
    const slug = typeof d.chat_assistant_slug === "string" ? d.chat_assistant_slug.trim() : "";
    out.push({
      triggerNodeId: n.id,
      assistantSlug: slug.length > 0 ? slug : null,
    });
  }
  return out;
}

export interface ChatSyncResult {
  upserted: number;
  removed: number;
}

export async function syncChatTriggersForWorkflow(workflowId: string): Promise<ChatSyncResult> {
  const wfRows = await query<{ id: string; nodes: unknown; enabled: boolean; archived: boolean }>(
    `SELECT id, nodes, enabled, archived FROM workflows WHERE id = $1`,
    [workflowId],
  );
  const result: ChatSyncResult = { upserted: 0, removed: 0 };

  if (wfRows.rows.length === 0) {
    await query(`DELETE FROM workflow_chat_subscriptions WHERE workflow_id = $1`, [workflowId]);
    return result;
  }

  const wf = wfRows.rows[0];
  const desired = wf.enabled && !wf.archived ? extractChatTriggers(wf.nodes) : [];
  const desiredNodeIds = new Set(desired.map((d) => d.triggerNodeId));

  const existing = await query<{ id: string; trigger_node_id: string }>(
    `SELECT id, trigger_node_id FROM workflow_chat_subscriptions WHERE workflow_id = $1`,
    [workflowId],
  );

  for (const row of existing.rows) {
    if (!desiredNodeIds.has(row.trigger_node_id)) {
      await query(`DELETE FROM workflow_chat_subscriptions WHERE id = $1`, [row.id]);
      result.removed++;
    }
  }

  for (const spec of desired) {
    await query(
      `INSERT INTO workflow_chat_subscriptions (workflow_id, trigger_node_id, assistant_slug)
       VALUES ($1, $2, $3)
       ON CONFLICT (workflow_id, trigger_node_id) DO UPDATE
         SET assistant_slug = EXCLUDED.assistant_slug,
             updated_at = NOW()`,
      [workflowId, spec.triggerNodeId, spec.assistantSlug],
    );
    result.upserted++;
  }

  if (result.upserted || result.removed) {
    logEvent("info", "workflow-chat", `Synced chat subs for workflow ${workflowId}`, {
      metadata: { upserted: result.upserted, removed: result.removed },
    });
  }

  return result;
}
