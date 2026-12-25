import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();

const DEFAULT_DAILY = parseFloat(process.env.COST_ALERT_DAILY ?? "10.00");
const DEFAULT_MONTHLY = parseFloat(process.env.COST_ALERT_MONTHLY ?? "100.00");

// Read user-configured budget from core_memory, fall back to env defaults
async function getBudgets(): Promise<{ daily: number; monthly: number }> {
  try {
    const result = await query<{ key: string; value: string }>(
      "SELECT key, value FROM core_memory WHERE key IN ('budget_daily', 'budget_monthly')"
    );
    let daily = DEFAULT_DAILY;
    let monthly = DEFAULT_MONTHLY;
    for (const row of result.rows) {
      if (row.key === "budget_daily") daily = parseFloat(row.value) || DEFAULT_DAILY;
      if (row.key === "budget_monthly") monthly = parseFloat(row.value) || DEFAULT_MONTHLY;
    }
    return { daily, monthly };
  } catch {
    return { daily: DEFAULT_DAILY, monthly: DEFAULT_MONTHLY };
  }
}

// GET /v1/cost/budget - read current budget settings
router.get("/v1/cost/budget", async (_req, res) => {
  const b = await getBudgets();
  res.json(b);
});

// POST /v1/cost/budget - set budget thresholds
router.post("/v1/cost/budget", async (req, res) => {
  const { daily, monthly } = req.body as { daily?: number; monthly?: number };
  try {
    if (daily !== undefined && daily > 0) {
      await query(
        `INSERT INTO core_memory (key, value, category) VALUES ('budget_daily', $1, 'settings')
         ON CONFLICT (key) DO UPDATE SET value = $1`,
        [String(daily)]
      );
    }
    if (monthly !== undefined && monthly > 0) {
      await query(
        `INSERT INTO core_memory (key, value, category) VALUES ('budget_monthly', $1, 'settings')
         ON CONFLICT (key) DO UPDATE SET value = $1`,
        [String(monthly)]
      );
    }
    const b = await getBudgets();
    res.json(b);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Alias-aware time filter. The "all" case returns "TRUE" instead of the
// historical "1=1" so it can be safely interpolated after a table alias -
// "WHERE cl.1=1" was a syntax error that broke the by-assistant query for
// M12: Alias-aware time filter. Returns safe literal SQL - no user input is
// interpolated; all interval values are hardcoded constants. The structured
// approach supports future parameterized intervals without a refactor.
function timeFilter(period: string, alias = ""): string {
  const col = alias ? `${alias}.created_at` : "created_at";
  switch (period) {
    case "day": return `${col} > NOW() - interval '24 hours'`;
    case "week": return `${col} > NOW() - interval '7 days'`;
    case "month": return `${col} > date_trunc('month', NOW())`;
    case "all": return "TRUE";
    default: return `${col} > NOW() - interval '24 hours'`;
  }
}

// Map a fine-grained cost_log.context tag to a top-level spending
// category for the "By Category" breakdown. Prefix-based so new tags in
// an existing family (e.g. a future "chat-foo") are grouped without code
// changes. Unknown tags → "Other"; null/empty (untagged calls) →
// "Uncategorized". Pure + deterministic - unit-testable in isolation.
export function categorizeContext(context: string | null): string {
  const c = (context ?? "").trim().toLowerCase();
  if (c === "") return "Uncategorized";
  if (c.startsWith("chat") || c === "btw" || c === "title-gen" || c === "compare") return "Chat";
  // Multi-agent runs (subagents) — must precede the generic "agent" rule
  // even though "multi-agent" doesn't start with "agent"; kept explicit
  // so the subagent spend the /usage guidance cares about is broken out
  // of "Other" rather than buried in it.
  if (c.startsWith("multi-agent")) return "Multi-Agents";
  if (c.startsWith("agent")) return "Agents";
  if (c === "orchestrator") return "Orchestrator";
  if (c.startsWith("workflow") || c === "flow-rewrite") return "Workflows";
  if (c.startsWith("widget")) return "Widgets";
  if (c.startsWith("mcp")) return "MCP";
  if (c.startsWith("skill")) return "Skills";
  if (c.startsWith("voice")) return "Voice";
  if (c.startsWith("draw")) return "Draw";
  if (c.startsWith("schedule") || c.startsWith("loop")) return "Loops & Schedules";
  if (c.startsWith("headhunter")) return "Headhunter";
  if (c.includes("harness") || c === "failure-analysis") return "Harness";
  if (c.startsWith("constraint") || c === "clarification") return "Planning";
  if (c.includes("report")) return "Reports";
  return "Other";
}

router.get("/v1/cost", async (req, res) => {
  const period = (req.query.period as string) ?? "day";
  const filter = timeFilter(period);

  try {
    const [totalResult, byModelResult, byAssistantResult, byContextResult, dailyResult, monthlyResult, savingsResult] = await Promise.all([
      query<{ total_cost: string; total_input: string; total_output: string; call_count: string }>(
        `SELECT COALESCE(SUM(cost_usd), 0) as total_cost, COALESCE(SUM(input_tokens), 0) as total_input, COALESCE(SUM(output_tokens), 0) as total_output, COUNT(*) as call_count FROM cost_log WHERE status = 'success' AND ${filter}`
      ),
      query<{ model_name: string; cost: string; calls: string }>(
        `SELECT model_name, COALESCE(SUM(cost_usd), 0) as cost, COUNT(*) as calls FROM cost_log WHERE status = 'success' AND ${filter} GROUP BY model_name ORDER BY cost DESC`
      ),
      query<{ assistant: string; cost: string; calls: string }>(
        `SELECT COALESCE(assistant_slug, 'system') as assistant, COALESCE(SUM(cost_usd), 0) as cost, COUNT(*) as calls FROM cost_log WHERE status = 'success' AND ${filter} GROUP BY assistant_slug ORDER BY cost DESC`
      ),
      // Raw per-context spend; rolled up into top-level categories in JS
      // (categorizeContext) so the mapping stays testable and adjustable
      // without a sprawling SQL CASE.
      query<{ context: string | null; cost: string; calls: string }>(
        `SELECT context, COALESCE(SUM(cost_usd), 0) as cost, COUNT(*) as calls FROM cost_log WHERE status = 'success' AND ${filter} GROUP BY context`
      ),
      query<{ cost: string }>(
        "SELECT COALESCE(SUM(cost_usd), 0) as cost FROM cost_log WHERE status = 'success' AND created_at > NOW() - interval '24 hours'"
      ),
      query<{ cost: string }>(
        "SELECT COALESCE(SUM(cost_usd), 0) as cost FROM cost_log WHERE status = 'success' AND created_at > date_trunc('month', NOW())"
      ),
      // Savings (D1 contract): sum of cloud_equivalent_cost_usd for rows
      // where local_first actually served the request (provider=lm_studio,
      // and the column is non-null). NULL rows are excluded - they
      // represent local-routed calls whose rule had no fallback configured
      // and so don't have an auditable savings reference.
      query<{ savings: string; local_calls: string; rule_break: string }>(
        `SELECT
           COALESCE(SUM(cloud_equivalent_cost_usd), 0) as savings,
           COUNT(*) FILTER (WHERE cloud_equivalent_cost_usd IS NOT NULL) as local_calls,
           COUNT(*) FILTER (WHERE cloud_equivalent_cost_usd IS NULL AND model_provider = 'lm_studio') as rule_break
         FROM cost_log
         WHERE status = 'success' AND ${filter} AND model_provider = 'lm_studio'`
      ),
    ]);

    const t = totalResult.rows[0];
    const dailyCost = Number(dailyResult.rows[0].cost);
    const monthlyCost = Number(monthlyResult.rows[0].cost);
    const budgets = await getBudgets();
    const sav = savingsResult.rows[0];

    // Roll raw per-context rows up into top-level categories.
    const catTotals = new Map<string, { cost: number; calls: number }>();
    for (const row of byContextResult.rows) {
      const category = categorizeContext(row.context);
      const entry = catTotals.get(category) ?? { cost: 0, calls: 0 };
      entry.cost += Number(row.cost);
      entry.calls += parseInt(row.calls, 10);
      catTotals.set(category, entry);
    }
    const by_category = Array.from(catTotals.entries())
      .map(([category, v]) => ({ category, cost: v.cost, calls: v.calls }))
      .sort((a, b) => b.cost - a.cost);

    res.json({
      period,
      total_cost: Number(t.total_cost),
      total_input_tokens: parseInt(t.total_input, 10),
      total_output_tokens: parseInt(t.total_output, 10),
      call_count: parseInt(t.call_count, 10),
      by_model: byModelResult.rows.map((r) => ({ model: r.model_name, cost: Number(r.cost), calls: parseInt(r.calls, 10) })),
      by_assistant: byAssistantResult.rows.map((r) => ({ assistant: r.assistant, cost: Number(r.cost), calls: parseInt(r.calls, 10) })),
      by_category,
      alerts: {
        daily: { threshold: budgets.daily, current: dailyCost, exceeded: dailyCost > budgets.daily },
        monthly: { threshold: budgets.monthly, current: monthlyCost, exceeded: monthlyCost > budgets.monthly },
      },
      // local_first savings: cumulative dollars NOT spent because a
      // local_first rule routed to the workstation. local_calls counts
      // the rows that actually accrued savings; rule_break counts
      // local-served rows whose rule had no unavailable_fallback (those
      // calls happened but their savings are unauditable, so they're
      // excluded from the sum but surfaced as a count).
      local_first_savings: {
        amount: Number(sav.savings),
        local_calls: parseInt(sav.local_calls, 10),
        unaudited_local_calls: parseInt(sav.rule_break, 10),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
