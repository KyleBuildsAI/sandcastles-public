import { query } from "../db.js";

export interface Metrics {
  period: string;
  tasks: {
    total: number;
    completed: number;
    failed: number;
    success_rate: number;
    avg_latency_ms: number;
  };
  cost: {
    total_usd: number;
    avg_per_task: number;
  };
  models: Array<{
    name: string;
    calls: number;
    avg_latency_ms: number;
    cost_usd: number;
    error_rate: number;
  }>;
  assistants: Array<{
    slug: string;
    tasks: number;
    success_rate: number;
    cost_usd: number;
  }>;
  tools: Array<{
    name: string;
    executions: number;
    success_rate: number;
    avg_duration_ms: number;
  }>;
  errors: {
    total: number;
    by_component: Record<string, number>;
    top_categories: Array<{ category: string; count: number }>;
  };
}

function periodToInterval(period: string): string {
  switch (period) {
    case "day": return "1 day";
    case "week": return "7 days";
    case "month": return "30 days";
    default: return "1 day";
  }
}

export async function getMetrics(period: "day" | "week" | "month"): Promise<Metrics> {
  const interval = periodToInterval(period);

  // Tasks
  const taskStats = await query<{
    total: string; completed: string; failed: string; avg_latency: string | null;
  }>(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status = 'completed') AS completed,
       COUNT(*) FILTER (WHERE status = 'failed') AS failed,
       AVG(latency_ms) FILTER (WHERE status = 'completed' AND latency_ms IS NOT NULL) AS avg_latency
     FROM tasks
     WHERE created_at >= NOW() - $1::interval`,
    [interval]
  );
  const ts = taskStats.rows[0];
  const total = parseInt(ts.total, 10);
  const completed = parseInt(ts.completed, 10);
  const failed = parseInt(ts.failed, 10);

  // Cost
  const costStats = await query<{ total_cost: string | null; call_count: string }>(
    `SELECT COALESCE(SUM(cost_usd), 0) AS total_cost, COUNT(*) AS call_count
     FROM cost_log
     WHERE status = 'success'
       AND created_at >= NOW() - $1::interval`,
    [interval]
  );
  const totalCost = parseFloat(costStats.rows[0].total_cost ?? "0");

  // Models
  const modelStats = await query<{
    model_name: string; calls: string; avg_latency: string | null; cost: string; error_count: string;
  }>(
    `SELECT
       model_name,
       COUNT(*) AS calls,
       AVG(latency_ms) AS avg_latency,
       SUM(cost_usd) AS cost,
       COUNT(*) FILTER (WHERE fallback_from IS NOT NULL) AS error_count
     FROM cost_log
     WHERE status = 'success'
       AND created_at >= NOW() - $1::interval
     GROUP BY model_name
     ORDER BY SUM(cost_usd) DESC`,
    [interval]
  );

  // Assistants
  const assistantStats = await query<{
    slug: string; task_count: string; completed_count: string; cost: string;
  }>(
    `SELECT
       a.slug,
       COUNT(t.id) AS task_count,
       COUNT(t.id) FILTER (WHERE t.status = 'completed') AS completed_count,
       COALESCE(SUM(t.cost_usd), 0) AS cost
     FROM tasks t
     JOIN assistants a ON t.assistant_id = a.id
     WHERE t.created_at >= NOW() - $1::interval
     GROUP BY a.slug
     ORDER BY COUNT(t.id) DESC`,
    [interval]
  );

  // Tools
  const toolStats = await query<{
    tool_name: string; executions: string; success_count: string; avg_duration: string | null;
  }>(
    `SELECT
       tool_name,
       COUNT(*) AS executions,
       COUNT(*) FILTER (WHERE status = 'completed') AS success_count,
       AVG(duration_ms) AS avg_duration
     FROM tool_executions
     WHERE created_at >= NOW() - $1::interval
     GROUP BY tool_name
     ORDER BY COUNT(*) DESC`,
    [interval]
  );

  // Errors
  const errorStats = await query<{ total: string }>(
    `SELECT COUNT(*) AS total FROM log_entries
     WHERE level = 'error' AND created_at >= NOW() - $1::interval`,
    [interval]
  );

  const errorByComponent = await query<{ component: string; count: string }>(
    `SELECT component, COUNT(*) AS count FROM log_entries
     WHERE level = 'error' AND created_at >= NOW() - $1::interval
     GROUP BY component ORDER BY COUNT(*) DESC`,
    [interval]
  );

  const errorCategories = await query<{ category: string; count: string }>(
    `SELECT
       CASE
         WHEN message ILIKE '%timeout%' THEN 'timeout'
         WHEN message ILIKE '%rate limit%' OR message ILIKE '%429%' THEN 'rate_limit'
         WHEN message ILIKE '%permission%' OR message ILIKE '%denied%' THEN 'permission'
         WHEN message ILIKE '%not found%' OR message ILIKE '%404%' THEN 'not_found'
         WHEN message ILIKE '%parse%' OR message ILIKE '%json%' THEN 'parse_error'
         ELSE 'other'
       END AS category,
       COUNT(*) AS count
     FROM log_entries
     WHERE level = 'error' AND created_at >= NOW() - $1::interval
     GROUP BY category
     ORDER BY COUNT(*) DESC
     LIMIT 10`,
    [interval]
  );

  const byComponent: Record<string, number> = {};
  for (const row of errorByComponent.rows) {
    byComponent[row.component] = parseInt(row.count, 10);
  }

  return {
    period,
    tasks: {
      total,
      completed,
      failed,
      success_rate: total > 0 ? Math.round((completed / total) * 10000) / 100 : 0,
      avg_latency_ms: Math.round(parseFloat(ts.avg_latency ?? "0")),
    },
    cost: {
      total_usd: Math.round(totalCost * 10000) / 10000,
      avg_per_task: total > 0 ? Math.round((totalCost / total) * 10000) / 10000 : 0,
    },
    models: modelStats.rows.map((m) => {
      const calls = parseInt(m.calls, 10);
      const errors = parseInt(m.error_count, 10);
      return {
        name: m.model_name,
        calls,
        avg_latency_ms: Math.round(parseFloat(m.avg_latency ?? "0")),
        cost_usd: Math.round(parseFloat(m.cost) * 10000) / 10000,
        error_rate: calls > 0 ? Math.round((errors / calls) * 10000) / 100 : 0,
      };
    }),
    assistants: assistantStats.rows.map((a) => {
      const taskCount = parseInt(a.task_count, 10);
      const completedCount = parseInt(a.completed_count, 10);
      return {
        slug: a.slug,
        tasks: taskCount,
        success_rate: taskCount > 0 ? Math.round((completedCount / taskCount) * 10000) / 100 : 0,
        cost_usd: Math.round(parseFloat(a.cost) * 10000) / 10000,
      };
    }),
    tools: toolStats.rows.map((t) => {
      const execs = parseInt(t.executions, 10);
      const successes = parseInt(t.success_count, 10);
      return {
        name: t.tool_name,
        executions: execs,
        success_rate: execs > 0 ? Math.round((successes / execs) * 10000) / 100 : 0,
        avg_duration_ms: Math.round(parseFloat(t.avg_duration ?? "0")),
      };
    }),
    errors: {
      total: parseInt(errorStats.rows[0].total, 10),
      by_component: byComponent,
      top_categories: errorCategories.rows.map((c) => ({
        category: c.category,
        count: parseInt(c.count, 10),
      })),
    },
  };
}
