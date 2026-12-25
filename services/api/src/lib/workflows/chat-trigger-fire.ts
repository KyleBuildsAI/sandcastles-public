import { query } from "../db.js";
import { executeWorkflow } from "./executor.js";
import { logEvent } from "../observability/logger.js";

interface FireOpts {
  messageId: string;
  conversationId: string;
  taskId: string | null;
  assistantId: string;
  assistantSlug: string;
  content: string;
}

interface MatchedSub {
  id: string;
  workflow_id: string;
  trigger_node_id: string;
}

export async function fireChatMessageTriggers(opts: FireOpts): Promise<void> {
  let matches: MatchedSub[];
  try {
    const r = await query<MatchedSub>(
      `SELECT id, workflow_id, trigger_node_id
       FROM workflow_chat_subscriptions
       WHERE enabled = true
         AND (assistant_slug IS NULL OR assistant_slug = $1)`,
      [opts.assistantSlug],
    );
    matches = r.rows;
  } catch (err) {
    logEvent("error", "workflow-chat", `Lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (matches.length === 0) return;

  const payload = {
    message_id: opts.messageId,
    conversation_id: opts.conversationId,
    task_id: opts.taskId,
    assistant_id: opts.assistantId,
    assistant_slug: opts.assistantSlug,
    content: opts.content,
    received_at: new Date().toISOString(),
  };

  for (const sub of matches) {
    executeWorkflow(sub.workflow_id, { ...payload, trigger_node_id: sub.trigger_node_id }, "chat_message")
      .then(async (res) => {
        await query(
          `UPDATE workflow_chat_subscriptions SET hit_count = hit_count + 1, last_hit_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sub.id],
        ).catch(() => undefined);
        logEvent("info", "workflow-chat", `Fired workflow ${sub.workflow_id}`, {
          metadata: { run_id: res.runId, status: res.status, sub_id: sub.id },
        });
      })
      .catch((err) => {
        logEvent("error", "workflow-chat", `Workflow ${sub.workflow_id} failed: ${err instanceof Error ? err.message : String(err)}`, {
          metadata: { sub_id: sub.id },
        });
      });
  }
}
