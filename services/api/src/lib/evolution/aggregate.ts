/**
 * Evolution: quantitative proof that SandCastles is a self-improving system.
 *
 * Pulls real signals from across the platform and turns them into trends:
 *  - CAPABILITIES the system has (skills, tools, workflows, widgets, apps,
 *    assistants, agents, integrations...) - only grows.
 *  - KNOWLEDGE it has accumulated (facts, core memory) - only grows.
 *  - SELF-IMPROVEMENT it has applied to itself (meta-harness changes, approved
 *    skill/widget/workflow candidates, experiments, router recommendations).
 *  - EFFICIENCY it operates at (cost per call, latency, error rate, and money
 *    saved by local-first routing vs the cloud-equivalent).
 *
 * A composite System Score is computed at weekly points from the as-of-then
 * cumulative values, so the score climbs as the system expands and improves.
 * Every query is defensive: a missing table/column yields 0, never a 500.
 */
import { query } from "../db.js";

const WEEKS = 12;

// Tables whose row count is a "capability" the system has gained over time.
const CAPABILITY_TABLES = [
  "skills", "tools", "workflows", "widgets", "apps", "assistants", "agents",
  "custom_integrations", "mcp_servers", "sandbar_designs", "drawings", "reports",
  "deep_research_runs",
];

interface Weekly { total: number; buckets: Record<string, number> }

async function count(table: string, where = ""): Promise<number> {
  try {
    const r = await query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} ${where}`);
    return Number(r.rows[0]?.n ?? 0);
  } catch { return 0; }
}

// Total rows + a map of week-start -> rows added that week (last WEEKS weeks).
async function weekly(table: string, dateCol = "created_at", extra = ""): Promise<Weekly> {
  const notNull = `${dateCol} IS NOT NULL`;
  const where = extra ? `WHERE ${extra} AND ${notNull}` : `WHERE ${notNull}`;
  try {
    const total = await count(table, where);
    const r = await query<{ wk: string; n: number }>(
      `SELECT to_char(date_trunc('week', ${dateCol}), 'YYYY-MM-DD') AS wk, count(*)::int AS n
       FROM ${table} ${where} AND ${dateCol} > now() - interval '${WEEKS} weeks' GROUP BY 1`,
    );
    const buckets: Record<string, number> = {};
    for (const row of r.rows) buckets[row.wk] = Number(row.n);
    return { total, buckets };
  } catch { return { total: 0, buckets: {} }; }
}

// Cumulative value at each week-start: rows before the window + running sum.
function cumulative(weekStarts: string[], w: Weekly): number[] {
  const windowSum = Object.values(w.buckets).reduce((a, b) => a + b, 0);
  const baseline = Math.max(0, w.total - windowSum);
  let running = baseline;
  return weekStarts.map((wk) => { running += w.buckets[wk] ?? 0; return running; });
}

const sat = (x: number, k: number) => x / (x + k); // saturating 0..1, monotonic in x

export async function buildEvolution(): Promise<Record<string, unknown>> {
  // 1. Week-start timeline (12 Mondays, oldest -> current).
  const wsRes = await query<{ wk: string }>(
    `SELECT to_char(generate_series(date_trunc('week', now()) - interval '${WEEKS - 1} weeks', date_trunc('week', now()), interval '1 week'), 'YYYY-MM-DD') AS wk`,
  ).catch(() => ({ rows: [] as Array<{ wk: string }> }));
  const weekStarts = wsRes.rows.map((r) => r.wk);

  // 2. CAPABILITIES - per-table counts + a combined cumulative series.
  const capWeeklies = await Promise.all(CAPABILITY_TABLES.map((t) => weekly(t)));
  const capItems = CAPABILITY_TABLES.map((t, i) => ({ table: t, count: capWeeklies[i].total }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count);
  const capCumSeries = weekStarts.map((_, idx) =>
    capWeeklies.reduce((sum, w) => sum + cumulative(weekStarts, w)[idx], 0),
  );
  const capTotal = capWeeklies.reduce((s, w) => s + w.total, 0);
  const capAdded30d = (await Promise.all(CAPABILITY_TABLES.map((t) => count(t, "WHERE created_at > now() - interval '30 days'"))))
    .reduce((a, b) => a + b, 0);

  // 3. KNOWLEDGE - facts + core memory.
  const factsW = await weekly("facts");
  const factsCum = cumulative(weekStarts, factsW);
  const coreMemory = await count("core_memory");
  const summaries = await count("memory_summaries");
  const factsAdded30d = await count("facts", "WHERE created_at > now() - interval '30 days'");

  // 4. SELF-IMPROVEMENT - meta-harness changes applied + approved candidates.
  const appliedW = await weekly("meta_harness_changes", "applied_at");
  const appliedCum = cumulative(weekStarts, appliedW);
  const mhTotal = await count("meta_harness_changes");
  const applied30d = await count("meta_harness_changes", "WHERE applied_at > now() - interval '30 days'");
  const byCatRes = await query<{ category: string | null; n: number }>(
    "SELECT category, count(*)::int AS n FROM meta_harness_changes WHERE status = 'applied' GROUP BY category ORDER BY n DESC",
  ).catch(() => ({ rows: [] as Array<{ category: string | null; n: number }> }));
  const byCategory = byCatRes.rows.map((r) => ({ category: r.category ?? "general", count: Number(r.n) }));
  const candidatesApproved =
    (await count("skill_discovery_candidates", "WHERE status = 'approved'")) +
    (await count("widget_candidates", "WHERE status = 'approved'")) +
    (await count("workflow_candidates", "WHERE status = 'approved'")) +
    (await count("project_candidates", "WHERE status = 'approved'"));
  const experiments = await count("experiments");
  const failuresAnalyzed = await count("failure_analyses");
  const routerRecs = await count("router_recommendations");

  // 5. EFFICIENCY - cost/latency/errors + local-first savings, from cost_log.
  // Latency averages exclude latency_ms = 0: success rows logged a hardcoded 0
  // before 2026-07-08 (llm.ts fix), and a 0ms LLM call is impossible, so those
  // rows would drag the average down and show the fix itself as a regression.
  let eff = { cost_cur: 0, cost_prev: 0, lat_cur: 0, lat_prev: 0, err_cur: 0, err_prev: 0, savings_total: 0, savings_30d: 0, calls_30d: 0 };
  try {
    const e = await query<typeof eff>(
      `SELECT
        COALESCE(avg(cost_usd) FILTER (WHERE created_at > now() - interval '30 days'), 0)::float AS cost_cur,
        COALESCE(avg(cost_usd) FILTER (WHERE created_at <= now() - interval '30 days' AND created_at > now() - interval '60 days'), 0)::float AS cost_prev,
        COALESCE(avg(latency_ms) FILTER (WHERE latency_ms > 0 AND created_at > now() - interval '30 days'), 0)::float AS lat_cur,
        COALESCE(avg(latency_ms) FILTER (WHERE latency_ms > 0 AND created_at <= now() - interval '30 days' AND created_at > now() - interval '60 days'), 0)::float AS lat_prev,
        COALESCE(avg(CASE WHEN status = 'error' OR error_class IS NOT NULL THEN 1.0 ELSE 0.0 END) FILTER (WHERE created_at > now() - interval '30 days'), 0)::float AS err_cur,
        COALESCE(avg(CASE WHEN status = 'error' OR error_class IS NOT NULL THEN 1.0 ELSE 0.0 END) FILTER (WHERE created_at <= now() - interval '30 days' AND created_at > now() - interval '60 days'), 0)::float AS err_prev,
        COALESCE(sum(GREATEST(cloud_equivalent_cost_usd - cost_usd, 0)), 0)::float AS savings_total,
        COALESCE(sum(GREATEST(cloud_equivalent_cost_usd - cost_usd, 0)) FILTER (WHERE created_at > now() - interval '30 days'), 0)::float AS savings_30d,
        COALESCE(count(*) FILTER (WHERE created_at > now() - interval '30 days'), 0)::int AS calls_30d
       FROM cost_log`,
    );
    if (e.rows[0]) eff = e.rows[0];
  } catch { /* keep zeros */ }

  // weekly efficiency series (cost per call + error rate)
  const effWeekRes = await query<{ wk: string; cost: number; err: number }>(
    `SELECT to_char(date_trunc('week', created_at), 'YYYY-MM-DD') AS wk,
            COALESCE(avg(cost_usd), 0)::float AS cost,
            COALESCE(avg(CASE WHEN status = 'error' OR error_class IS NOT NULL THEN 1.0 ELSE 0.0 END), 0)::float AS err
     FROM cost_log WHERE created_at > now() - interval '${WEEKS} weeks' GROUP BY 1`,
  ).catch(() => ({ rows: [] as Array<{ wk: string; cost: number; err: number }> }));
  const effByWeek: Record<string, { cost: number; err: number }> = {};
  for (const r of effWeekRes.rows) effByWeek[r.wk] = { cost: Number(r.cost), err: Number(r.err) };
  const costSeries = weekStarts.map((wk) => effByWeek[wk]?.cost ?? 0);

  // 6. ACTIVITY - usage is the fuel for learning.
  const messages = await count("messages");
  const messages30d = await count("messages", "WHERE created_at > now() - interval '30 days'");
  const tasks = await count("tasks");
  const runs =
    (await count("agent_runs")) + (await count("multi_agent_runs")) +
    (await count("sand_runs")) + (await count("harness_runs")) + (await count("deep_research_runs"));

  // 7. SYSTEM SCORE per week (as-of-then cumulative values -> a climbing index).
  const scoreSeries = weekStarts.map((wk, idx) => {
    const capN = sat(capCumSeries[idx], 150);
    const knowN = sat(factsCum[idx] + coreMemory, 600);
    const imprN = sat(appliedCum[idx] + candidatesApproved, 120);
    const err = effByWeek[wk]?.err ?? eff.err_cur;
    const effN = Math.max(0, Math.min(1, 1 - err)); // fewer errors = better
    const score = 100 * (0.35 * capN + 0.30 * knowN + 0.25 * imprN + 0.10 * effN);
    return { week: wk, score: Math.round(score * 10) / 10 };
  });
  const scoreNow = scoreSeries.length ? scoreSeries[scoreSeries.length - 1].score : 0;
  const score4wAgo = scoreSeries.length >= 5 ? scoreSeries[scoreSeries.length - 5].score : (scoreSeries[0]?.score ?? scoreNow);
  const scoreDelta30d = Math.round((scoreNow - score4wAgo) * 10) / 10;

  const pct = (cur: number, prev: number) => (prev > 0 ? Math.round(((cur - prev) / prev) * 1000) / 10 : 0);

  // Honest narrative: report cost in whichever direction it actually moved,
  // and surface a material error-rate change instead of staying silent.
  const costPct = pct(eff.cost_cur, eff.cost_prev);
  const costPhrase = eff.cost_prev <= 0 ? "started tracking cost per call"
    : costPct <= -3 ? `cut cost per call by ${Math.abs(costPct)}%`
    : costPct >= 3 ? `saw cost per call rise ${costPct}%`
    : "kept cost per call steady";
  const errPhrase = eff.err_prev > 0 && eff.err_cur > eff.err_prev * 2 && eff.err_cur > 0.05
    ? ` Error rate rose to ${(eff.err_cur * 100).toFixed(1)}% (from ${(eff.err_prev * 100).toFixed(1)}%) and is worth watching.`
    : eff.err_prev > 0.05 && eff.err_cur < eff.err_prev / 2
      ? ` Error rate improved to ${(eff.err_cur * 100).toFixed(1)}% (from ${(eff.err_prev * 100).toFixed(1)}%).`
      : "";
  const narrative =
    `In the last 30 days SandCastles gained ${capAdded30d} new capabilit${capAdded30d === 1 ? "y" : "ies"}, ` +
    `applied ${applied30d} self-improvement${applied30d === 1 ? "" : "s"} to itself, learned ${factsAdded30d} new fact${factsAdded30d === 1 ? "" : "s"}, ` +
    `and ${costPhrase}.${errPhrase} ` +
    `The System Score is ${scoreNow}${scoreDelta30d >= 0 ? ` and up ${scoreDelta30d} in 30 days` : ` (${scoreDelta30d} in 30 days)`}.`;

  // Recent self-improvements: the actual latest changes the system applied to
  // itself, for the "what exactly changed" feed on the page.
  const recentRes = await query<{ title: string | null; category: string | null; applied_at: string; executed: boolean }>(
    `SELECT title, category, applied_at, (executed_at IS NOT NULL) AS executed
     FROM meta_harness_changes WHERE status = 'applied' AND applied_at IS NOT NULL
     ORDER BY applied_at DESC LIMIT 8`,
  ).catch(() => ({ rows: [] as Array<{ title: string | null; category: string | null; applied_at: string; executed: boolean }> }));
  const recentImprovements = recentRes.rows.map((r) => ({
    title: r.title ?? "Improvement", category: r.category ?? "general", applied_at: r.applied_at, executed: r.executed,
  }));

  // Gap scan: deterministic "consider setting this up" checks computed from
  // live state, complementing the meta-harness's LLM-derived suggestions.
  const gaps: Array<{ title: string; rationale: string; category: string }> = [];
  try {
    const failing = await query<{ name: string }>(
      "SELECT name FROM model_registry WHERE enabled = true AND health_status = 'failed' LIMIT 5",
    );
    for (const m of failing.rows) {
      gaps.push({ title: `Disable or repair failing model ${m.name}`, rationale: "This model is enabled but failing health checks, so routed traffic to it can error.", category: "reliability" });
    }
  } catch { /* registry shape differs; skip */ }
  const exp30d = await count("experiments", "WHERE created_at > now() - interval '30 days'");
  if (exp30d === 0 && (await count("experiments")) > 0) {
    gaps.push({ title: "Run a routing experiment", rationale: "No experiments in 30 days. A quick A/B validates that current model routing still wins on cost and quality.", category: "routing" });
  }
  if (coreMemory < 5) {
    gaps.push({ title: "Add more core memory about yourself", rationale: `Only ${coreMemory} core memory entr${coreMemory === 1 ? "y" : "ies"}. Filling in Getting Started on the Memory page personalizes every conversation.`, category: "capability" });
  }
  if (eff.err_prev > 0 && eff.err_cur > eff.err_prev * 2 && eff.err_cur > 0.05) {
    gaps.push({ title: "Investigate the error-rate increase", rationale: `LLM call error rate is ${(eff.err_cur * 100).toFixed(1)}% over 30 days vs ${(eff.err_prev * 100).toFixed(1)}% before. Check Observability for the failing contexts.`, category: "reliability" });
  }
  if (factsAdded30d === 0 && factsW.total > 0) {
    gaps.push({ title: "Memory ingestion looks stalled", rationale: "No new facts learned in 30 days despite prior growth. Verify fact extraction is running.", category: "capability" });
  }

  return {
    generated_at: new Date().toISOString(),
    score: { value: scoreNow, delta_30d: scoreDelta30d, series: scoreSeries },
    capabilities: {
      total: capTotal,
      added_30d: capAdded30d,
      items: capItems,
      series: weekStarts.map((wk, i) => ({ week: wk, value: capCumSeries[i] })),
    },
    knowledge: {
      facts: factsW.total,
      facts_added_30d: factsAdded30d,
      core_memory: coreMemory,
      summaries,
      series: weekStarts.map((wk, i) => ({ week: wk, value: factsCum[i] })),
    },
    self_improvement: {
      total_changes: mhTotal,
      applied: appliedW.total,
      applied_30d: applied30d,
      by_category: byCategory,
      candidates_approved: candidatesApproved,
      experiments,
      failures_analyzed: failuresAnalyzed,
      router_recommendations: routerRecs,
      series: weekStarts.map((wk, i) => ({ week: wk, value: appliedCum[i] })),
      recent: recentImprovements,
    },
    gaps,
    efficiency: {
      cost_per_call: { current: eff.cost_cur, previous: eff.cost_prev, delta_pct: pct(eff.cost_cur, eff.cost_prev) },
      latency_ms: { current: Math.round(eff.lat_cur), previous: Math.round(eff.lat_prev), delta_pct: pct(eff.lat_cur, eff.lat_prev) },
      error_rate: { current: eff.err_cur, previous: eff.err_prev, delta_pct: pct(eff.err_cur, eff.err_prev) },
      local_savings_usd: { total: eff.savings_total, last_30d: eff.savings_30d },
      calls_30d: eff.calls_30d,
      series: weekStarts.map((wk, i) => ({ week: wk, value: costSeries[i] })),
    },
    activity: { messages, messages_30d: messages30d, tasks, runs },
    narrative,
  };
}
