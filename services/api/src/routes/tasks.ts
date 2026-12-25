import { Router } from "express";
import { query } from "../lib/db.js";
import { taskQueue } from "../lib/queue.js";
import { generatePlan } from "../lib/orchestrator.js";
import { getReadySubtasks } from "../lib/executor.js";
import { broadcastEvent } from "../lib/websocket.js";
import { logEvent } from "../lib/observability/logger.js";
import { runWithLogContext } from "../lib/observability/log-context.js";
import { getTaskTrace } from "../lib/observability/trace.js";
import type {
  TaskSubmitRequest,
  TaskSubmitResponse,
  AssistantListItem,
  ExecutionPlan,
} from "../types/index.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


export async function processPlan(
  taskId: string,
  message: string,
  conversationId: string,
  planTier: "fast" | "balanced" | "frontier" = "frontier",
): Promise<void> {
  try {
    // Load assistants (only enabled)
    const assistantsResult = await query<AssistantListItem>(
      "SELECT id, name, slug, description, model, is_default, enabled, routing_tier FROM assistants WHERE enabled = true ORDER BY name"
    );

    // Load recent conversation history
    const historyResult = await query<{ role: string; content: string }>(
      "SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 10",
      [conversationId]
    );
    const history = historyResult.rows.reverse();

    // Generate plan
    const plan = await generatePlan(message, assistantsResult.rows, history, planTier);

    // Save plan
    await query("UPDATE tasks SET plan = $1 WHERE id = $2", [JSON.stringify(plan), taskId]);

    // M8: Batch-load assistant slug→id map before the loop (was N+1)
    const assistantMap = new Map<string, string>();
    const allAssistants = await query<{ slug: string; id: string }>("SELECT slug, id FROM assistants WHERE enabled = true");
    for (const a of allAssistants.rows) assistantMap.set(a.slug, a.id);

    // Insert subtask records
    for (const st of plan.subtasks) {
      const assistantId = assistantMap.get(st.assistant) ?? null;

      await query(
        `INSERT INTO subtasks (task_id, key, description, assistant_id, status, depends_on)
         VALUES ($1, $2, $3, $4, 'pending', $5)`,
        [taskId, st.key, st.description, assistantId, st.depends_on]
      );
    }

    // Set task to executing
    await query("UPDATE tasks SET status = 'executing' WHERE id = $1", [taskId]);
    broadcastEvent({
      type: "task_update",
      task_id: taskId,
      data: { status: "executing", subtask_count: plan.subtasks.length },
      timestamp: new Date().toISOString(),
    });

    // Find ready subtasks and enqueue them
    const ready = await getReadySubtasks(taskId);
    for (const readySt of ready) {
      await taskQueue.add("execute-subtask", {
        taskId,
        subtaskId: readySt.id,
      });
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logEvent("error", "orchestrator", `Planning failed: ${errorMsg.slice(0, 200)}`, { taskId });
    await query(
      "UPDATE tasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: errorMsg }), taskId]
    );
    taskQueue.add("analyze-failure", { taskId }).catch(() => {});
  }
}

// POST /v1/tasks - submit an orchestrated task
router.post("/v1/tasks", async (req, res) => {
  const body = req.body as TaskSubmitRequest;

  if (!body.message || typeof body.message !== "string" || body.message.trim().length === 0) {
    res.status(400).json({ error: "message is required and must be a non-empty string" });
    return;
  }
  if (body.message.length > 50000) {
    res.status(400).json({ error: "Message too long (max 50,000 characters)" });
    return;
  }

  try {
    // Create or retrieve conversation
    let conversationId: string;
    if (body.conversation_id) {
      if (!UUID_REGEX.test(body.conversation_id)) {
        res.status(400).json({ error: "conversation_id must be a valid UUID" });
        return;
      }
      const existing = await query<{ id: string }>(
        "SELECT id FROM conversations WHERE id = $1",
        [body.conversation_id]
      );
      if (existing.rows.length === 0) {
        res.status(404).json({ error: "conversation_id not found" });
        return;
      }
      conversationId = existing.rows[0].id;
      await query("UPDATE conversations SET updated_at = NOW() WHERE id = $1", [conversationId]);
    } else {
      const newConv = await query<{ id: string }>(
        "INSERT INTO conversations (title) VALUES ($1) RETURNING id",
        [body.message.substring(0, 100)]
      );
      conversationId = newConv.rows[0].id;
    }

    // Save user message
    const { insertMessage } = await import("../lib/messages.js");
    await insertMessage({
      conversation_id: conversationId,
      role: "user",
      content: body.message,
    });

    // Create task
    const taskResult = await query<{ id: string }>(
      "INSERT INTO tasks (status, input_message, is_orchestrated) VALUES ('planning', $1, true) RETURNING id",
      [body.message]
    );
    const taskId = taskResult.rows[0].id;

    // Link task to conversation via a message task_id reference (so assembleResult can find it)
    await query(
      `UPDATE messages SET task_id = $1
       WHERE id = (
         SELECT id FROM messages
         WHERE conversation_id = $2 AND content = $3 AND task_id IS NULL
         ORDER BY created_at DESC LIMIT 1
       )`,
      [taskId, conversationId, body.message]
    );

    broadcastEvent({
      type: "task_update",
      task_id: taskId,
      data: { status: "planning" },
      timestamp: new Date().toISOString(),
    });

    // Return 202 immediately
    const resp: TaskSubmitResponse = {
      task_id: taskId,
      status: "planning",
      conversation_id: conversationId,
      message: "Task submitted. Poll GET /v1/tasks/:id for status.",
    };
    res.status(202).json(resp);

    // Fire and forget async planning. The task id doubles as the
    // correlation id (cid): every log line and queued job downstream of
    // this call inherits it via AsyncLocalStorage + the queue's cid stamping.
    runWithLogContext({ cid: taskId, taskId }, () =>
      processPlan(taskId, body.message, conversationId)
    ).catch((err) => {
      logEvent("error", "orchestrator", `Unhandled error in processPlan: ${err instanceof Error ? err.message : String(err)}`, { taskId });
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: errorMsg });
  }
});

// GET /v1/tasks/:id/trace - task execution trace
router.get("/v1/tasks/:id/trace", async (req, res) => {
  const taskId = req.params.id;
  if (!UUID_REGEX.test(taskId)) {
    res.status(400).json({ error: "Invalid task ID format" });
    return;
  }

  try {
    const trace = await getTaskTrace(taskId);
    if (!trace) {
      res.status(404).json({ error: "Task not found" });
      return;
    }
    res.json(trace);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/tasks/:id - get task status
router.get("/v1/tasks/:id", async (req, res) => {
  const taskId = req.params.id;

  if (!UUID_REGEX.test(taskId)) {
    res.status(400).json({ error: "Invalid task ID format" });
    return;
  }

  try {
    const taskResult = await query<{
      id: string;
      status: string;
      is_orchestrated: boolean;
      input_message: string;
      plan: ExecutionPlan | null;
      result: string | null;
      model_used: string | null;
      error_details: Record<string, unknown> | null;
      created_at: Date;
      completed_at: Date | null;
    }>(
      "SELECT id, status, is_orchestrated, input_message, plan, result, model_used, error_details, created_at, completed_at FROM tasks WHERE id = $1",
      [taskId]
    );

    if (taskResult.rows.length === 0) {
      res.status(404).json({ error: "Task not found" });
      return;
    }

    const task = taskResult.rows[0];

    // Load subtasks with assistant slugs
    let subtasks: Array<{
      key: string;
      description: string;
      assistant_slug: string;
      status: string;
      output: string | null;
      depends_on: string[];
      latency_ms: number | null;
    }> = [];

    if (task.is_orchestrated) {
      const subtasksResult = await query<{
        key: string;
        description: string;
        status: string;
        output: string | null;
        depends_on: string[];
        latency_ms: number | null;
        slug: string | null;
      }>(
        `SELECT s.key, s.description, s.status, s.output, s.depends_on, s.latency_ms, a.slug
         FROM subtasks s
         LEFT JOIN assistants a ON s.assistant_id = a.id
         WHERE s.task_id = $1
         ORDER BY s.created_at ASC`,
        [taskId]
      );

      subtasks = subtasksResult.rows.map((row) => ({
        key: row.key,
        description: row.description,
        assistant_slug: row.slug ?? "unknown",
        status: row.status,
        output: row.output,
        depends_on: row.depends_on ?? [],
        latency_ms: row.latency_ms,
      }));
    }

    // Check for pending approvals
    let approvalPending: {
      id: string;
      tier: number;
      category: string;
      summary: string;
      pin_required: boolean;
    } | null = null;

    if (task.is_orchestrated) {
      const approvalResult = await query<{
        id: string;
        tier: number;
        category: string;
        summary: string;
        pin_required: boolean;
      }>(
        `SELECT ap.id, ap.tier, ap.category, ap.summary, ap.pin_required
         FROM approvals ap
         JOIN subtasks s ON ap.subtask_id = s.id
         WHERE s.task_id = $1 AND ap.status = 'pending'
         LIMIT 1`,
        [taskId]
      );
      if (approvalResult.rows.length > 0) {
        approvalPending = approvalResult.rows[0];
      }
    }

    // Get conversation_id from messages
    const convResult = await query<{ conversation_id: string }>(
      "SELECT DISTINCT conversation_id FROM messages WHERE task_id = $1 LIMIT 1",
      [taskId]
    );
    const conversationId = convResult.rows[0]?.conversation_id ?? "";

    res.json({
      id: task.id,
      status: task.status,
      is_orchestrated: task.is_orchestrated,
      message: task.input_message,
      plan: task.plan,
      subtasks,
      result: task.result,
      approval_pending: approvalPending,
      conversation_id: conversationId,
      model_used: task.model_used,
      created_at: task.created_at,
      completed_at: task.completed_at,
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: errorMsg });
  }
});

// GET /v1/tasks - list recent tasks with filters
router.get("/v1/tasks", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const conditions: string[] = [];
    const params: unknown[] = [limit, offset];
    let paramIdx = 3;

    if (req.query.status) {
      conditions.push(`status = $${paramIdx++}`);
      params.push(req.query.status);
    }
    if (req.query.from) {
      conditions.push(`created_at >= $${paramIdx++}`);
      params.push(req.query.from);
    }
    if (req.query.to) {
      conditions.push(`created_at <= $${paramIdx++}`);
      params.push(req.query.to);
    }
    if (req.query.orchestrated) {
      conditions.push(`is_orchestrated = $${paramIdx++}`);
      params.push(req.query.orchestrated === "true");
    }
    if (req.query.assistant) {
      conditions.push(`assistant_id = (SELECT id FROM assistants WHERE slug = $${paramIdx++})`);
      params.push(req.query.assistant);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const tasksResult = await query<{
      id: string;
      status: string;
      is_orchestrated: boolean;
      input_message: string;
      created_at: Date;
      completed_at: Date | null;
      model_used: string | null;
      cost_usd: number | null;
      latency_ms: number | null;
      assistant_slug: string | null;
    }>(
      `SELECT t.id, t.status, t.is_orchestrated, t.input_message, t.created_at, t.completed_at,
              t.model_used, t.cost_usd, t.latency_ms, a.slug as assistant_slug
       FROM tasks t
       LEFT JOIN assistants a ON t.assistant_id = a.id
       ${whereClause.replace(/\bstatus\b/g, "t.status").replace(/\bcreated_at\b/g, "t.created_at").replace(/\bis_orchestrated\b/g, "t.is_orchestrated").replace(/\bassistant_id\b/g, "t.assistant_id")}
       ORDER BY t.created_at DESC
       LIMIT $1 OFFSET $2`,
      params
    );

    // Count query with same filters (without limit/offset)
    const countParams = params.slice(2);
    const countConditions = conditions.map((c, i) => c.replace(`$${i + 3}`, `$${i + 1}`));
    const countWhere = countConditions.length > 0 ? `WHERE ${countConditions.join(" AND ")}` : "";
    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) as count FROM tasks ${countWhere}`,
      countParams
    );

    res.json({
      tasks: tasksResult.rows.map((t) => ({
        id: t.id,
        status: t.status,
        is_orchestrated: t.is_orchestrated,
        message: t.input_message,
        created_at: t.created_at,
        completed_at: t.completed_at,
        model_used: t.model_used,
        cost_usd: t.cost_usd ? Number(t.cost_usd) : null,
        latency_ms: t.latency_ms,
        assistant_slug: t.assistant_slug,
      })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: errorMsg });
  }
});

// PATCH /v1/tasks/:id/status - update task status (for Kanban drag-drop)
const VALID_STATUSES = new Set(["received", "planning", "queued", "executing", "awaiting_input", "reviewing", "completed", "failed", "cancelled"]);

router.patch("/v1/tasks/:id/status", async (req, res) => {
  const { id } = req.params;
  const { status } = req.body as { status?: string };

  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) { res.status(400).json({ error: "Invalid task ID" }); return; }
  if (!status || !VALID_STATUSES.has(status)) { res.status(400).json({ error: `Invalid status. Must be one of: ${[...VALID_STATUSES].join(", ")}` }); return; }

  try {
    const completedAt = (status === "completed" || status === "failed" || status === "cancelled") ? "NOW()" : "NULL";
    const result = await query(
      `UPDATE tasks SET status = $1, completed_at = ${completedAt} WHERE id = $2 RETURNING id, status`,
      [status, id]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Task not found" }); return; }
    if (status === "completed") {
      const { emitProjectEvent } = await import("../lib/workflows/event-trigger-fire.js");
      emitProjectEvent("task_completed", { task_id: id, status: "completed" }).catch(() => undefined);
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
