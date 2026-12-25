import { query } from "../db.js";

interface TraceEvent {
  timestamp: string;
  type: "subtask_start" | "subtask_complete" | "subtask_fail" | "llm_call" | "tool_call" | "approval" | "log";
  details: Record<string, unknown>;
}

export interface TaskTrace {
  task: {
    id: string;
    status: string;
    input: string;
    result: string | null;
    created_at: string;
    completed_at: string | null;
  };
  plan: unknown | null;
  events: TraceEvent[];
}

export async function getTaskTrace(taskId: string): Promise<TaskTrace | null> {
  // Load task
  const taskResult = await query<{
    id: string; status: string; input_message: string; result: string | null;
    plan: unknown | null; created_at: Date; completed_at: Date | null;
  }>(
    "SELECT id, status, input_message, result, plan, created_at, completed_at FROM tasks WHERE id = $1",
    [taskId]
  );
  if (taskResult.rows.length === 0) return null;
  const task = taskResult.rows[0];

  const events: TraceEvent[] = [];

  // Subtask events
  const subtasks = await query<{
    key: string; status: string; description: string; model_used: string | null;
    input_tokens: number | null; output_tokens: number | null; latency_ms: number | null;
    started_at: Date | null; completed_at: Date | null; error_details: unknown | null;
  }>(
    "SELECT key, status, description, model_used, input_tokens, output_tokens, latency_ms, started_at, completed_at, error_details FROM subtasks WHERE task_id = $1 ORDER BY created_at",
    [taskId]
  );

  for (const s of subtasks.rows) {
    if (s.started_at) {
      events.push({
        timestamp: new Date(s.started_at).toISOString(),
        type: "subtask_start",
        details: { key: s.key, description: s.description.slice(0, 200) },
      });
    }
    if (s.completed_at) {
      const eventType = s.status === "failed" ? "subtask_fail" : "subtask_complete";
      events.push({
        timestamp: new Date(s.completed_at).toISOString(),
        type: eventType,
        details: {
          key: s.key,
          status: s.status,
          model: s.model_used,
          latency_ms: s.latency_ms,
          tokens: s.input_tokens && s.output_tokens ? { input: s.input_tokens, output: s.output_tokens } : undefined,
          error: s.status === "failed" ? s.error_details : undefined,
        },
      });
    }
  }

  // LLM calls from cost_log.
  // Intentionally unfiltered - shows full call history including errors.
  // Other FROM cost_log queries add `AND status = 'success'` after the
  // 098 migration introduced error-row capture; this trace IS the
  // diagnostic view that should surface failed attempts too.
  const llmCalls = await query<{
    model_name: string; input_tokens: number; output_tokens: number;
    cost_usd: number; latency_ms: number; context: string | null;
    subtask_id: string | null; created_at: Date;
  }>(
    "SELECT model_name, input_tokens, output_tokens, cost_usd, latency_ms, context, subtask_id, created_at FROM cost_log WHERE task_id = $1 ORDER BY created_at",
    [taskId]
  );

  for (const c of llmCalls.rows) {
    events.push({
      timestamp: new Date(c.created_at).toISOString(),
      type: "llm_call",
      details: {
        model: c.model_name,
        input_tokens: c.input_tokens,
        output_tokens: c.output_tokens,
        cost_usd: Number(c.cost_usd),
        latency_ms: c.latency_ms,
        context: c.context,
      },
    });
  }

  // Tool calls
  const toolCalls = await query<{
    tool_name: string; input: unknown | null; output: string | null;
    duration_ms: number; status: string; created_at: Date;
  }>(
    "SELECT tool_name, input, output, duration_ms, status, created_at FROM tool_executions WHERE task_id = $1 ORDER BY created_at",
    [taskId]
  );

  for (const t of toolCalls.rows) {
    const inputStr = t.input ? (typeof t.input === "string" ? t.input : JSON.stringify(t.input)) : null;
    events.push({
      timestamp: new Date(t.created_at).toISOString(),
      type: "tool_call",
      details: {
        tool: t.tool_name,
        status: t.status,
        duration_ms: t.duration_ms,
        input_preview: inputStr ? inputStr.slice(0, 200) : null,
        output_preview: t.output ? t.output.slice(0, 200) : null,
      },
    });
  }

  // Log entries
  const logs = await query<{
    level: string; component: string; message: string;
    metadata: Record<string, unknown>; created_at: Date;
  }>(
    "SELECT level, component, message, metadata, created_at FROM log_entries WHERE task_id = $1 ORDER BY created_at",
    [taskId]
  );

  for (const l of logs.rows) {
    events.push({
      timestamp: new Date(l.created_at).toISOString(),
      type: "log",
      details: {
        level: l.level,
        component: l.component,
        message: l.message,
        metadata: l.metadata,
      },
    });
  }

  // Approvals (through subtasks)
  const approvals = await query<{
    id: string; tier: number; category: string; status: string;
    summary: string; created_at: Date; resolved_at: Date | null;
    subtask_key: string;
  }>(
    `SELECT ap.id, ap.tier, ap.category, ap.status, ap.summary, ap.created_at, ap.resolved_at, s.key AS subtask_key
     FROM approvals ap
     JOIN subtasks s ON ap.subtask_id = s.id
     WHERE s.task_id = $1
     ORDER BY ap.created_at`,
    [taskId]
  );

  for (const a of approvals.rows) {
    events.push({
      timestamp: new Date(a.created_at).toISOString(),
      type: "approval",
      details: {
        id: a.id,
        tier: a.tier,
        category: a.category,
        status: a.status,
        summary: a.summary,
        subtask_key: a.subtask_key,
        resolved_at: a.resolved_at ? new Date(a.resolved_at).toISOString() : null,
      },
    });
  }

  // Sort all events by timestamp
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  return {
    task: {
      id: task.id,
      status: task.status,
      input: task.input_message,
      result: task.result,
      created_at: new Date(task.created_at).toISOString(),
      completed_at: task.completed_at ? new Date(task.completed_at).toISOString() : null,
    },
    plan: task.plan,
    events,
  };
}
