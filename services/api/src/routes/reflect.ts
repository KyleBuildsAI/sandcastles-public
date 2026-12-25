/**
 * Reflect - understand how you use SandCastles.
 *
 * The SandCastles take on Claude Reflect: a usage dashboard that shows WHEN
 * you use the system (GitHub-style activity heatmap, weekday/hour patterns,
 * streaks) and WHAT you use it for (feature mix, models, spend), plus an
 * AI-written reflection over the aggregates with a mindful-use question.
 *
 * Privacy stance mirrors Claude Reflect: the AI reflection sees AGGREGATES
 * and conversation TITLES only - never message bodies.
 *
 * All day/hour bucketing is done in the user's timezone (America/Los_Angeles)
 * so "you're a Saturday person" means the owner's Saturday, not UTC's.
 */
import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();
const TZ = process.env.REFLECT_TZ ?? "America/Los_Angeles";

function clampMonths(raw: unknown): number {
  const n = parseInt(String(raw ?? "3"), 10);
  return [1, 3, 6, 12].includes(n) ? n : 3;
}

/** One UNION of every "the user did something" event with a local-time bucket.
 *  User messages = chatting; tasks = orchestrated asks; agent_runs = handed-off
 *  work (includes Work sessions). System rows are excluded where possible. */
const ACTIVITY_CTE = `
  WITH activity AS (
    SELECT (m.created_at AT TIME ZONE $2)::date AS day,
           extract(dow  FROM m.created_at AT TIME ZONE $2)::int AS weekday,
           extract(hour FROM m.created_at AT TIME ZONE $2)::int AS hour,
           'chat'::text AS kind
      FROM messages m
     WHERE m.role = 'user' AND m.created_at >= now() - ($1 || ' months')::interval
    UNION ALL
    SELECT (t.created_at AT TIME ZONE $2)::date,
           extract(dow  FROM t.created_at AT TIME ZONE $2)::int,
           extract(hour FROM t.created_at AT TIME ZONE $2)::int,
           'task'
      FROM tasks t
     WHERE t.created_at >= now() - ($1 || ' months')::interval
    UNION ALL
    SELECT (r.created_at AT TIME ZONE $2)::date,
           extract(dow  FROM r.created_at AT TIME ZONE $2)::int,
           extract(hour FROM r.created_at AT TIME ZONE $2)::int,
           'agent'
      FROM agent_runs r
     WHERE r.created_at >= now() - ($1 || ' months')::interval
  )
`;

// ─── Daily activity for the heatmap ──────────────────────────────────────────
router.get("/v1/reflect/activity", async (req, res) => {
  const months = clampMonths(req.query.months);
  try {
    const r = await query<{ day: string; chat: string; task: string; agent: string; total: string }>(
      `${ACTIVITY_CTE}
       SELECT day::text,
              count(*) FILTER (WHERE kind = 'chat')  AS chat,
              count(*) FILTER (WHERE kind = 'task')  AS task,
              count(*) FILTER (WHERE kind = 'agent') AS agent,
              count(*) AS total
         FROM activity GROUP BY day ORDER BY day`,
      [String(months), TZ],
    );
    res.json({
      months,
      days: r.rows.map((row) => ({
        day: row.day, total: +row.total, chat: +row.chat, task: +row.task, agent: +row.agent,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── Computed insights ───────────────────────────────────────────────────────
router.get("/v1/reflect/stats", async (req, res) => {
  const months = clampMonths(req.query.months);
  try {
    const [byWeekday, byHour, daily, totals, models, features] = await Promise.all([
      query<{ weekday: number; n: string }>(
        `${ACTIVITY_CTE} SELECT weekday, count(*) AS n FROM activity GROUP BY weekday ORDER BY weekday`,
        [String(months), TZ]),
      query<{ hour: number; n: string }>(
        `${ACTIVITY_CTE} SELECT hour, count(*) AS n FROM activity GROUP BY hour ORDER BY hour`,
        [String(months), TZ]),
      query<{ day: string }>(
        `${ACTIVITY_CTE} SELECT DISTINCT day::text AS day FROM activity ORDER BY day`,
        [String(months), TZ]),
      query<Record<string, string>>(
        `SELECT
           (SELECT count(*) FROM conversations WHERE created_at >= now() - ($1 || ' months')::interval) AS conversations,
           (SELECT count(*) FROM messages WHERE role='user' AND created_at >= now() - ($1 || ' months')::interval) AS messages,
           (SELECT count(*) FROM tasks WHERE created_at >= now() - ($1 || ' months')::interval) AS tasks,
           (SELECT count(*) FROM agent_runs WHERE created_at >= now() - ($1 || ' months')::interval) AS agent_runs,
           (SELECT coalesce(sum(cost_usd),0) FROM cost_log WHERE created_at >= now() - ($1 || ' months')::interval) AS spend,
           (SELECT count(*) FROM messages WHERE role='user' AND created_at >= now() - interval '7 days') AS this_week,
           (SELECT count(*) FROM messages WHERE role='user' AND created_at >= now() - interval '14 days' AND created_at < now() - interval '7 days') AS last_week`,
        [String(months)]),
      query<{ model_name: string; n: string; cost: string }>(
        `SELECT model_name, count(*) AS n, coalesce(sum(cost_usd),0) AS cost
           FROM cost_log WHERE created_at >= now() - ($1 || ' months')::interval AND model_name IS NOT NULL
          GROUP BY model_name ORDER BY count(*) DESC LIMIT 6`,
        [String(months)]),
      query<{ feature: string; n: string }>(
        `SELECT 'Deep Research' AS feature, count(*)::text AS n FROM deep_research_runs WHERE created_at >= now() - ($1 || ' months')::interval
         UNION ALL SELECT 'Headhunter scans', count(*)::text FROM headhunter_runs WHERE started_at >= now() - ($1 || ' months')::interval
         UNION ALL SELECT 'Workflows', count(*)::text FROM workflow_run_instances WHERE created_at >= now() - ($1 || ' months')::interval
         UNION ALL SELECT 'Drawings', count(*)::text FROM drawings WHERE created_at >= now() - ($1 || ' months')::interval
         UNION ALL SELECT 'Widgets built', count(*)::text FROM widgets WHERE created_at >= now() - ($1 || ' months')::interval`,
        [String(months)]).catch(() => ({ rows: [] as Array<{ feature: string; n: string }> })),
    ]);

    // Streaks over distinct active days (local dates).
    const activeDays = daily.rows.map((r2) => r2.day);
    const daySet = new Set(activeDays);
    const todayLocal = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
    let current = 0;
    for (let i = 0; ; i++) {
      const d = new Date(Date.now() - i * 86_400_000).toLocaleDateString("en-CA", { timeZone: TZ });
      if (daySet.has(d)) current++;
      else if (i === 0) continue; // today inactive so far doesn't break the streak
      else break;
    }
    let longest = 0, run = 0, prev: string | null = null;
    for (const d of activeDays) {
      if (prev != null && (new Date(d).getTime() - new Date(prev).getTime()) === 86_400_000) run++;
      else run = 1;
      longest = Math.max(longest, run);
      prev = d;
    }

    const t = totals.rows[0];
    res.json({
      months,
      by_weekday: byWeekday.rows.map((r2) => ({ weekday: +r2.weekday, n: +r2.n })),
      by_hour: byHour.rows.map((r2) => ({ hour: +r2.hour, n: +r2.n })),
      streak: { current, longest, active_days: activeDays.length },
      totals: {
        conversations: +t.conversations, messages: +t.messages, tasks: +t.tasks,
        agent_runs: +t.agent_runs, spend: +t.spend,
        this_week: +t.this_week, last_week: +t.last_week,
      },
      top_models: models.rows.map((m) => ({ model: m.model_name, calls: +m.n, cost: +m.cost })),
      features: features.rows.map((f) => ({ feature: f.feature, n: +f.n })).filter((f) => f.n > 0),
      today: todayLocal,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── AI reflection (aggregates + titles only - never message bodies) ─────────
const REFLECT_PROMPT = `You are writing a short personal "Reflect" report about how someone uses their self-hosted AI platform, in warm plain language (second person). You receive aggregate stats and a sample of recent conversation titles - you never see message contents, so speak in patterns, not specifics.

Structure (markdown, no top-level heading):
1. **How you used it** - 2-3 sentences on volume, rhythm (busiest day/hour, streaks), and what stands out this period.
2. **What you worked on** - infer 3-5 key topic areas from the titles, one line each.
3. **Your working style** - one short paragraph through the AI-fluency lens: how much you delegate whole jobs (agent runs, tasks) vs. converse (chat), and one observation about discernment (reviewing, iterating).
4. **Worth reflecting on** - exactly ONE gentle question about mindful use, e.g. what they'd want to keep doing themselves even if the AI could do it faster. Output it on its own line prefixed with "QUESTION: ".

Keep the whole thing under 300 words. No flattery padding.`;

router.post("/v1/reflect/generate", async (req, res) => {
  const months = clampMonths((req.body ?? {}).months);
  try {
    const statsRes = await fetch(`http://127.0.0.1:${process.env.PORT ?? 3000}/v1/reflect/stats?months=${months}`, {
      headers: { Authorization: req.headers.authorization ?? "" },
    });
    const stats = await statsRes.json() as Record<string, unknown>;
    // Name the buckets - raw indices made the model call Friday "Saturday"
    // (0=Sunday vs 0=Monday ambiguity). Give it words, not numbers.
    const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    if (Array.isArray(stats.by_weekday)) {
      stats.by_weekday = (stats.by_weekday as Array<{ weekday: number; n: number }>).map((w) => ({ day: WEEKDAY_NAMES[w.weekday] ?? String(w.weekday), n: w.n }));
    }
    if (Array.isArray(stats.by_hour)) {
      stats.by_hour = (stats.by_hour as Array<{ hour: number; n: number }>).map((h) => ({ hour_local_24h: h.hour, n: h.n }));
    }
    const titles = await query<{ title: string }>(
      `SELECT title FROM conversations
        WHERE created_at >= now() - ($1 || ' months')::interval AND title IS NOT NULL
        ORDER BY updated_at DESC LIMIT 60`,
      [String(months)],
    );

    const { chatCompletion } = await import("../lib/llm.js");
    const resp = await chatCompletion(
      [
        { role: "system", content: REFLECT_PROMPT },
        { role: "user", content: `Period: last ${months} month(s)\n\nAggregate stats:\n${JSON.stringify(stats, null, 1).slice(0, 6000)}\n\nRecent conversation titles (high-level only):\n${titles.rows.map((r2) => `- ${r2.title.slice(0, 90)}`).join("\n").slice(0, 6000)}`,
      },
      ],
      "claude-sonnet",
      { temperature: 0.4, maxTokens: 900, costContext: "reflect-report" },
    );
    const full = (resp.content ?? "").trim();
    if (!full) { res.status(502).json({ error: "The model returned nothing. Try again." }); return; }
    const qMatch = /QUESTION:\s*(.+)/.exec(full);
    const question = qMatch ? qMatch[1].trim() : null;
    const body = full.replace(/QUESTION:\s*.+/, "").trim();

    const ins = await query<{ id: string; created_at: Date }>(
      "INSERT INTO reflect_reports (months, body, question) VALUES ($1, $2, $3) RETURNING id, created_at",
      [months, body, question],
    );
    res.status(201).json({ id: ins.rows[0].id, months, body, question, created_at: ins.rows[0].created_at });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Test-fire the weekly digest right now (ignores the preference gate) so
// delivery can be verified without waiting for Sunday.
router.post("/v1/reflect/digest-test", async (_req, res) => {
  try {
    const { runReflectDigest } = await import("../lib/reflect/digest.js");
    const r = await runReflectDigest(true);
    res.json(r);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/reflect/reports", async (_req, res) => {
  try {
    const r = await query<Record<string, unknown>>(
      "SELECT id, months, body, question, created_at FROM reflect_reports ORDER BY created_at DESC LIMIT 12");
    res.json({ reports: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
