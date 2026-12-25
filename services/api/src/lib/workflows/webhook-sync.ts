import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

interface WebhookTriggerData {
  mode?: string;
  webhook_path?: string;
  webhook_secret?: string;
}
interface WorkflowNode {
  id: string;
  type: string;
  data?: WebhookTriggerData & { label?: string };
}

const PATH_RE = /^[a-z0-9][a-z0-9_-]*$/i;

interface WebhookSpec {
  triggerNodeId: string;
  path: string;
  secret: string | null;
}

function extractWebhookTriggers(nodes: unknown): WebhookSpec[] {
  if (!Array.isArray(nodes)) return [];
  const out: WebhookSpec[] = [];
  for (const n of nodes as WorkflowNode[]) {
    if (n.type !== "trigger") continue;
    const d = n.data ?? {};
    if (d.mode !== "webhook") continue;
    const path = typeof d.webhook_path === "string" ? d.webhook_path.trim() : "";
    if (!path || !PATH_RE.test(path)) continue;
    const rawSecret = typeof d.webhook_secret === "string" ? d.webhook_secret.trim() : "";
    out.push({
      triggerNodeId: n.id,
      path,
      secret: rawSecret.length > 0 ? rawSecret : null,
    });
  }
  return out;
}

export interface WebhookSyncResult {
  upserted: string[];
  removed: string[];
  conflicts: { path: string; conflictingWorkflowId: string }[];
}

export async function syncWebhooksForWorkflow(workflowId: string): Promise<WebhookSyncResult> {
  const wfRows = await query<{ id: string; nodes: unknown; enabled: boolean; archived: boolean }>(
    `SELECT id, nodes, enabled, archived FROM workflows WHERE id = $1`,
    [workflowId],
  );
  const result: WebhookSyncResult = { upserted: [], removed: [], conflicts: [] };

  if (wfRows.rows.length === 0) {
    await query(`DELETE FROM workflow_webhooks WHERE workflow_id = $1`, [workflowId]);
    return result;
  }

  const wf = wfRows.rows[0];
  const desired = wf.enabled && !wf.archived ? extractWebhookTriggers(wf.nodes) : [];
  const desiredNodeIds = new Set(desired.map((d) => d.triggerNodeId));

  const existing = await query<{ id: string; trigger_node_id: string; path: string }>(
    `SELECT id, trigger_node_id, path FROM workflow_webhooks WHERE workflow_id = $1`,
    [workflowId],
  );

  for (const row of existing.rows) {
    if (!desiredNodeIds.has(row.trigger_node_id)) {
      await query(`DELETE FROM workflow_webhooks WHERE id = $1`, [row.id]);
      result.removed.push(row.path);
    }
  }

  for (const spec of desired) {
    const conflict = await query<{ workflow_id: string }>(
      `SELECT workflow_id FROM workflow_webhooks WHERE path = $1 AND workflow_id <> $2`,
      [spec.path, workflowId],
    );
    if (conflict.rows.length > 0) {
      result.conflicts.push({ path: spec.path, conflictingWorkflowId: conflict.rows[0].workflow_id });
      logEvent("warn", "workflow-webhook", `Webhook path "${spec.path}" already used by workflow ${conflict.rows[0].workflow_id}; skipping for ${workflowId}`);
      continue;
    }

    await query(
      `INSERT INTO workflow_webhooks (workflow_id, trigger_node_id, path, secret)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workflow_id, trigger_node_id) DO UPDATE
         SET path = EXCLUDED.path,
             secret = EXCLUDED.secret,
             updated_at = NOW()`,
      [workflowId, spec.triggerNodeId, spec.path, spec.secret],
    );
    result.upserted.push(spec.path);
  }

  if (result.upserted.length || result.removed.length) {
    logEvent("info", "workflow-webhook", `Synced webhooks for workflow ${workflowId}`, {
      metadata: { upserted: result.upserted, removed: result.removed, conflicts: result.conflicts.length },
    });
  }

  return result;
}
