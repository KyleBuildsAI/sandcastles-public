import { query } from "../db.js";
import { executeWorkflow } from "./executor.js";
import { logEvent } from "../observability/logger.js";

export type ProjectEventSource =
  | "task_completed"
  | "agent_run_failed"
  | "wallet_alert"
  | "schedule_fired"
  | "memory_changed"
  | "workflow_run_failed";

interface MatchedSub {
  id: string;
  workflow_id: string;
  trigger_node_id: string;
}

// Producer sites call this to announce a project event. Lookup is fast
// (partial index on event_source). Fire-and-forget so producers stay
// hot - workflow execution never blocks the originating action.
export async function emitProjectEvent(
  source: ProjectEventSource,
  payload: Record<string, unknown>,
): Promise<void> {
  let subs: MatchedSub[];
  try {
    const r = await query<MatchedSub>(
      `SELECT id, workflow_id, trigger_node_id
       FROM workflow_event_subscriptions
       WHERE enabled = true AND event_source = $1`,
      [source],
    );
    subs = r.rows;
  } catch (err) {
    logEvent("error", "workflow-event", `Lookup failed for ${source}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (subs.length === 0) return;

  const fullPayload = {
    event_source: source,
    received_at: new Date().toISOString(),
    ...payload,
  };

  for (const sub of subs) {
    executeWorkflow(sub.workflow_id, { ...fullPayload, trigger_node_id: sub.trigger_node_id }, "project_event")
      .then(async (res) => {
        await query(
          `UPDATE workflow_event_subscriptions SET hit_count = hit_count + 1, last_hit_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sub.id],
        ).catch(() => undefined);
        logEvent("info", "workflow-event", `Fired workflow ${sub.workflow_id} for ${source}`, {
          metadata: { run_id: res.runId, status: res.status, sub_id: sub.id },
        });
      })
      .catch((err) => {
        logEvent("error", "workflow-event", `Workflow ${sub.workflow_id} failed for ${source}: ${err instanceof Error ? err.message : String(err)}`, {
          metadata: { sub_id: sub.id },
        });
      });
  }
}
