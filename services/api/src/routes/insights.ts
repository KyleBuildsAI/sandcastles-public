import { Router } from "express";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

export interface CostByProvider {
  provider: string;
  cost_usd: number;
  call_count: number;
  is_free_tier: boolean;
}

export interface CostByModel {
  model_name: string;
  provider: string | null;
  cost_usd: number;
  call_count: number;
  input_tokens: number;
  output_tokens: number;
}

export interface TopConversationByCost {
  conversation_id: string;
  title: string | null;
  cost_usd: number;
  message_count: number;
  first_activity: string;
  last_activity: string;
}

export interface TopConversationByActivity {
  conversation_id: string;
  title: string | null;
  message_count: number;
  last_activity: string;
}

export interface CostByDay {
  date: string;
  cost_usd: number;
  call_count: number;
}

export interface InsightsReport {
  days: number;
  window_start: string;
  generated_at: string;
  query_latency_ms: Record<string, number>;
  cost_summary: {
    total_cost_usd: number;
    total_calls: number;
    by_provider: CostByProvider[];
    by_model: CostByModel[];
  };
  token_usage: {
    input_tokens: number;
    output_tokens: number;
    ratio_output_over_input: number | null;
  };
  top_conversations_by_cost: TopConversationByCost[];
  top_conversations_by_activity: TopConversationByActivity[];
  cost_by_day: CostByDay[];
  notes: string[];
  // Reserved for future event-log expansion. Today these surface as
  // "wired once event logging is structured" footers in the renderer.
  deferred_sections: string[];
  perf_warning?: string;
}

const FREE_TIER_PROVIDERS = new Set(["google", "gemini", "lm_studio", "ollama"]);

async function getCostSummary(days: number) {
  const totalsP = query<{ total_cost: string; total_calls: string }>(
    `SELECT COALESCE(SUM(cost_usd), 0)::text AS total_cost,
            COUNT(*)::text AS total_calls
       FROM cost_log
      WHERE status = 'success'
        AND created_at >= NOW() - ($1 || ' days')::interval`,
    [String(days)],
  );
  const byProviderP = query<{ provider: string | null; cost_usd: string; call_count: string }>(
    `SELECT COALESCE(model_provider, 'unknown') AS provider,
            COALESCE(SUM(cost_usd), 0)::text AS cost_usd,
            COUNT(*)::text AS call_count
       FROM cost_log
      WHERE status = 'success'
        AND created_at >= NOW() - ($1 || ' days')::interval
      GROUP BY provider
      ORDER BY SUM(cost_usd) DESC NULLS LAST, COUNT(*) DESC`,
    [String(days)],
  );
  const byModelP = query<{ model_name: string; provider: string | null; cost_usd: string; call_count: string; input_tokens: string; output_tokens: string }>(
    `SELECT model_name,
            model_provider AS provider,
            COALESCE(SUM(cost_usd), 0)::text AS cost_usd,
            COUNT(*)::text AS call_count,
            COALESCE(SUM(input_tokens), 0)::text AS input_tokens,
            COALESCE(SUM(output_tokens), 0)::text AS output_tokens
       FROM cost_log
      WHERE status = 'success'
        AND created_at >= NOW() - ($1 || ' days')::interval
      GROUP BY model_name, model_provider
      ORDER BY SUM(cost_usd) DESC NULLS LAST, COUNT(*) DESC
      LIMIT 20`,
    [String(days)],
  );
  const [totals, byProvider, byModel] = await Promise.all([totalsP, byProviderP, byModelP]);
  return {
    total_cost_usd: Number(totals.rows[0]?.total_cost ?? 0),
    total_calls: Number(totals.rows[0]?.total_calls ?? 0),
    by_provider: byProvider.rows.map((r) => ({
      provider: r.provider ?? "unknown",
      cost_usd: Number(r.cost_usd),
      call_count: Number(r.call_count),
      is_free_tier: FREE_TIER_PROVIDERS.has((r.provider ?? "").toLowerCase()),
    })),
    by_model: byModel.rows.map((r) => ({
      model_name: r.model_name,
      provider: r.provider,
      cost_usd: Number(r.cost_usd),
      call_count: Number(r.call_count),
      input_tokens: Number(r.input_tokens),
      output_tokens: Number(r.output_tokens),
    })),
  };
}

async function getTokenUsage(days: number) {
  const result = await query<{ input_tokens: string; output_tokens: string }>(
    `SELECT COALESCE(SUM(input_tokens), 0)::text AS input_tokens,
            COALESCE(SUM(output_tokens), 0)::text AS output_tokens
       FROM cost_log
      WHERE status = 'success'
        AND created_at >= NOW() - ($1 || ' days')::interval`,
    [String(days)],
  );
  const input = Number(result.rows[0]?.input_tokens ?? 0);
  const output = Number(result.rows[0]?.output_tokens ?? 0);
  return {
    input_tokens: input,
    output_tokens: output,
    ratio_output_over_input: input > 0 ? Number((output / input).toFixed(3)) : null,
  };
}

async function getTopConversationsByCost(days: number): Promise<TopConversationByCost[]> {
  const result = await query<{
    conversation_id: string; title: string | null; cost_usd: string; message_count: string;
    first_activity: string; last_activity: string;
  }>(
    `SELECT m.conversation_id,
            c.title,
            COALESCE(SUM(cl.cost_usd), 0)::text AS cost_usd,
            COUNT(DISTINCT m.id)::text AS message_count,
            MIN(m.created_at)::text AS first_activity,
            MAX(m.created_at)::text AS last_activity
       FROM messages m
       JOIN cost_log cl ON cl.task_id = m.task_id AND cl.status = 'success'
       JOIN conversations c ON c.id = m.conversation_id
      WHERE m.created_at >= NOW() - ($1 || ' days')::interval
      GROUP BY m.conversation_id, c.title
      ORDER BY SUM(cl.cost_usd) DESC NULLS LAST
      LIMIT 5`,
    [String(days)],
  );
  return result.rows.map((r) => ({
    conversation_id: r.conversation_id,
    title: r.title,
    cost_usd: Number(r.cost_usd),
    message_count: Number(r.message_count),
    first_activity: r.first_activity,
    last_activity: r.last_activity,
  }));
}

async function getTopConversationsByActivity(days: number): Promise<TopConversationByActivity[]> {
  const result = await query<{
    conversation_id: string; title: string | null; message_count: string; last_activity: string;
  }>(
    `SELECT m.conversation_id,
            c.title,
            COUNT(*)::text AS message_count,
            MAX(m.created_at)::text AS last_activity
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE m.created_at >= NOW() - ($1 || ' days')::interval
      GROUP BY m.conversation_id, c.title
      ORDER BY COUNT(*) DESC
      LIMIT 5`,
    [String(days)],
  );
  return result.rows.map((r) => ({
    conversation_id: r.conversation_id,
    title: r.title,
    message_count: Number(r.message_count),
    last_activity: r.last_activity,
  }));
}

async function getCostByDay(days: number): Promise<CostByDay[]> {
  const result = await query<{ date: string; cost_usd: string; call_count: string }>(
    `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS date,
            COALESCE(SUM(cost_usd), 0)::text AS cost_usd,
            COUNT(*)::text AS call_count
       FROM cost_log
      WHERE status = 'success'
        AND created_at >= NOW() - ($1 || ' days')::interval
      GROUP BY 1
      ORDER BY 1`,
    [String(days)],
  );
  return result.rows.map((r) => ({
    date: r.date,
    cost_usd: Number(r.cost_usd),
    call_count: Number(r.call_count),
  }));
}

export async function generateInsights(days: number): Promise<InsightsReport> {
  const startedAt = Date.now();
  const windowStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<{ label: string; ms: number; value: T }> => {
    const t0 = Date.now();
    const value = await fn();
    return { label, ms: Date.now() - t0, value };
  };

  const [costSummary, tokenUsage, byCost, byActivity, byDay] = await Promise.all([
    timed("cost_summary", () => getCostSummary(days)),
    timed("token_usage", () => getTokenUsage(days)),
    timed("top_by_cost", () => getTopConversationsByCost(days)),
    timed("top_by_activity", () => getTopConversationsByActivity(days)),
    timed("cost_by_day", () => getCostByDay(days)),
  ]);

  const queryLatency: Record<string, number> = {
    cost_summary: costSummary.ms,
    token_usage: tokenUsage.ms,
    top_by_cost: byCost.ms,
    top_by_activity: byActivity.ms,
    cost_by_day: byDay.ms,
  };

  const notes: string[] = [];
  if (days >= 365) {
    notes.push("Wide windows may include older data with less detail.");
  }
  if (costSummary.value.by_provider.some((p) => p.is_free_tier && p.cost_usd === 0)) {
    notes.push("Providers shown at $0.00 are free-tier (Gemini, LM Studio, Ollama). Calls are real; cost is genuinely $0.");
  }

  const totalLatency = Date.now() - startedAt;
  const perfWarning = totalLatency > 2000 ? `insights queries took ${totalLatency}ms (>2s threshold)` : undefined;

  return {
    days,
    window_start: windowStart,
    generated_at: new Date().toISOString(),
    query_latency_ms: queryLatency,
    cost_summary: costSummary.value,
    token_usage: tokenUsage.value,
    top_conversations_by_cost: byCost.value,
    top_conversations_by_activity: byActivity.value,
    cost_by_day: byDay.value,
    notes,
    deferred_sections: [
      "recall_usage",
      "skill_usage",
      "memory_activity",
      "errors_and_stalls",
    ],
    perf_warning: perfWarning,
  };
}

router.get("/v1/insights", async (req, res) => {
  const daysRaw = (req.query.days as string | undefined) ?? "7";
  const days = parseInt(daysRaw, 10);
  if (isNaN(days) || days < 1) {
    res.status(400).json({ error: "days must be a positive integer (default 7, min 1)" });
    return;
  }
  if (days > 3650) {
    res.status(400).json({ error: "days must be 3650 or less" });
    return;
  }
  const startedAt = Date.now();
  try {
    const report = await generateInsights(days);
    const latency = Date.now() - startedAt;
    logEvent("info", "api", "insights_query", {
      metadata: {
        days,
        latency_ms: latency,
        sections_returned: 5,
      },
    });
    res.json(report);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logEvent("error", "api", `insights_failed: ${message}`, { metadata: { days } });
    res.status(500).json({ error: message });
  }
});

export default router;
