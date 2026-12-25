import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

interface FileTriggerData {
  mode?: string;
  file_path_glob?: string;
}
interface WorkflowNode {
  id: string;
  type: string;
  data?: FileTriggerData & { label?: string };
}

interface FileSubSpec {
  triggerNodeId: string;
  pathGlob: string | null;
}

function extractFileTriggers(nodes: unknown): FileSubSpec[] {
  if (!Array.isArray(nodes)) return [];
  const out: FileSubSpec[] = [];
  for (const n of nodes as WorkflowNode[]) {
    if (n.type !== "trigger") continue;
    const d = n.data ?? {};
    if (d.mode !== "file_uploaded") continue;
    const glob = typeof d.file_path_glob === "string" ? d.file_path_glob.trim() : "";
    out.push({
      triggerNodeId: n.id,
      pathGlob: glob.length > 0 ? glob : null,
    });
  }
  return out;
}

export interface FileSyncResult {
  upserted: number;
  removed: number;
}

export async function syncFileTriggersForWorkflow(workflowId: string): Promise<FileSyncResult> {
  const wfRows = await query<{ id: string; nodes: unknown; enabled: boolean; archived: boolean }>(
    `SELECT id, nodes, enabled, archived FROM workflows WHERE id = $1`,
    [workflowId],
  );
  const result: FileSyncResult = { upserted: 0, removed: 0 };

  if (wfRows.rows.length === 0) {
    await query(`DELETE FROM workflow_file_subscriptions WHERE workflow_id = $1`, [workflowId]);
    return result;
  }

  const wf = wfRows.rows[0];
  const desired = wf.enabled && !wf.archived ? extractFileTriggers(wf.nodes) : [];
  const desiredNodeIds = new Set(desired.map((d) => d.triggerNodeId));

  const existing = await query<{ id: string; trigger_node_id: string }>(
    `SELECT id, trigger_node_id FROM workflow_file_subscriptions WHERE workflow_id = $1`,
    [workflowId],
  );

  for (const row of existing.rows) {
    if (!desiredNodeIds.has(row.trigger_node_id)) {
      await query(`DELETE FROM workflow_file_subscriptions WHERE id = $1`, [row.id]);
      result.removed++;
    }
  }

  for (const spec of desired) {
    await query(
      `INSERT INTO workflow_file_subscriptions (workflow_id, trigger_node_id, path_glob)
       VALUES ($1, $2, $3)
       ON CONFLICT (workflow_id, trigger_node_id) DO UPDATE
         SET path_glob = EXCLUDED.path_glob,
             updated_at = NOW()`,
      [workflowId, spec.triggerNodeId, spec.pathGlob],
    );
    result.upserted++;
  }

  if (result.upserted || result.removed) {
    logEvent("info", "workflow-file", `Synced file subs for workflow ${workflowId}`, {
      metadata: { upserted: result.upserted, removed: result.removed },
    });
  }

  return result;
}
