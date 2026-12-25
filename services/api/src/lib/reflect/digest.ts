/**
 * Reflect weekly digest - "your week in SandCastles", delivered proactively.
 *
 * Runs Sunday 6 PM (America/Los_Angeles) via the repeatable job queue and
 * sends a short, deterministic stats digest through the existing outbound
 * channels (Telegram + web push). Gated by the `reflect_digest_enabled`
 * preference (on by default; toggle lives on the Reflect page).
 *
 * Deterministic by design: a cron notification must never depend on an LLM
 * call succeeding. The AI-written narrative stays on the Reflect page.
 */
import { query } from "../db.js";
import { syncRepeatableCron } from "../queue.js";
import { logEvent } from "../observability/logger.js";
import { sendTelegramNotification } from "../telegram-notify.js";
import { sendPushNotification } from "../push.js";

const TZ = process.env.REFLECT_TZ ?? "America/Los_Angeles";
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface WeekStats {
  actions: number;
  prevActions: number;
  activeDays: number;
  busiestDay: string | null;
  peakHour: string | null;
  chats: number;
  tasks: number;
  agents: number;
  spend: number;
  topModel: string | null;
}

function hourLabel(h: number): string {
  if (h === 0) return "midnight";
  if (h === 12) return "noon";
  return h < 12 ? `${h} AM` : `${h - 12} PM`;
}

async function collectWeekStats(): Promise<WeekStats> {
  const cte = `
    WITH activity AS (
      SELECT m.created_at AS ts, 'chat'::text AS kind FROM messages m
       WHERE m.role = 'user' AND m.created_at >= now() - interval '7 days'
      UNION ALL
      SELECT t.created_at, 'task' FROM tasks t WHERE t.created_at >= now() - interval '7 days'
      UNION ALL
      SELECT r.created_at, 'agent' FROM agent_runs r WHERE r.created_at >= now() - interval '7 days'
    )`;
  const [main, prev, spend, model] = await Promise.all([
    query<Record<string, string>>(
      `${cte}
       SELECT count(*) AS actions,
              count(DISTINCT (ts AT TIME ZONE $1)::date) AS active_days,
              count(*) FILTER (WHERE kind='chat')  AS chats,
              count(*) FILTER (WHERE kind='task')  AS tasks,
              count(*) FILTER (WHERE kind='agent') AS agents,
              mode() WITHIN GROUP (ORDER BY extract(dow  FROM ts AT TIME ZONE $1)::int) AS busiest_dow,
              mode() WITHIN GROUP (ORDER BY extract(hour FROM ts AT TIME ZONE $1)::int) AS peak_hour
         FROM activity`, [TZ]),
    query<{ n: string }>(
      `SELECT (SELECT count(*) FROM messages WHERE role='user' AND created_at >= now() - interval '14 days' AND created_at < now() - interval '7 days')
            + (SELECT count(*) FROM tasks WHERE created_at >= now() - interval '14 days' AND created_at < now() - interval '7 days')
            + (SELECT count(*) FROM agent_runs WHERE created_at >= now() - interval '14 days' AND created_at < now() - interval '7 days') AS n`),
    query<{ s: string }>(
      "SELECT coalesce(sum(cost_usd),0) AS s FROM cost_log WHERE created_at >= now() - interval '7 days'"),
    query<{ model_name: string }>(
      `SELECT model_name FROM cost_log
        WHERE created_at >= now() - interval '7 days' AND model_name IS NOT NULL
        GROUP BY model_name ORDER BY count(*) DESC LIMIT 1`),
  ]);
  const m = main.rows[0];
  return {
    actions: +m.actions,
    prevActions: +prev.rows[0].n,
    activeDays: +m.active_days,
    busiestDay: m.busiest_dow != null ? WEEKDAYS[+m.busiest_dow] ?? null : null,
    peakHour: m.peak_hour != null ? hourLabel(+m.peak_hour) : null,
    chats: +m.chats, tasks: +m.tasks, agents: +m.agents,
    spend: +spend.rows[0].s,
    topModel: model.rows[0]?.model_name ?? null,
  };
}

export function formatDigest(s: WeekStats): string {
  const delta = s.prevActions > 0
    ? `${s.actions >= s.prevActions ? "up" : "down"} ${Math.abs(Math.round(((s.actions - s.prevActions) / s.prevActions) * 100))}% vs last week`
    : "first active week in a while";
  const lines = [
    `*Your week in SandCastles*`,
    ``,
    `${s.actions} actions across ${s.activeDays} day${s.activeDays === 1 ? "" : "s"} (${delta}).`,
    s.busiestDay && s.peakHour ? `Busiest on *${s.busiestDay}*, peak around *${s.peakHour}*.` : null,
    `${s.chats} chats · ${s.tasks} tasks · ${s.agents} agent runs · $${s.spend.toFixed(2)} spend`,
    s.topModel ? `Most-used model: ${s.topModel}` : null,
    ``,
    `Full picture + AI reflection: /reflect`,
  ].filter((l): l is string => l !== null);
  return lines.join("\n");
}

async function digestEnabled(): Promise<boolean> {
  try {
    const r = await query<{ v: string | null }>(
      "SELECT prefs->>'reflect_digest_enabled' AS v FROM user_preferences WHERE id = 1");
    return r.rows[0]?.v !== "false";
  } catch { return true; }
}

/** Build + deliver the digest. `force` skips the preference gate (test-fire). */
export async function runReflectDigest(force = false): Promise<{ sent: boolean; text: string }> {
  if (!force && !(await digestEnabled())) return { sent: false, text: "" };
  const stats = await collectWeekStats();
  if (!force && stats.actions === 0) return { sent: false, text: "" }; // silent week - nothing to say
  const text = formatDigest(stats);
  await Promise.allSettled([
    sendTelegramNotification(text),
    sendPushNotification("Your week in SandCastles", `${stats.actions} actions · busiest ${stats.busiestDay ?? "-"} · $${stats.spend.toFixed(2)}`, "/reflect"),
  ]);
  logEvent("info", "reflect", "Weekly digest sent", { metadata: { actions: stats.actions, active_days: stats.activeDays } });
  return { sent: true, text };
}

/** Register the Sunday 6 PM (LA) repeatable job. Idempotent. */
export async function scheduleReflectDigest(): Promise<void> {
  await syncRepeatableCron("reflect-digest", "0 18 * * 0");
}
