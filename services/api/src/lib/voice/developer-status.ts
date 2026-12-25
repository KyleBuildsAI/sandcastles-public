import { query, testConnection as testDb } from "../db.js";
import { testConnection as testRedis } from "../redis.js";
import { config } from "../config/env.js";
import { voiceJobQueue } from "../queue.js";
import { cliIsLoggedIn } from "./job-runner.js";
import { getDeveloperSettings } from "./developer-settings.js";

export async function getDeveloperQueue() {
  const [paused, counts, concurrency] = await Promise.all([
    voiceJobQueue.isPaused(),
    voiceJobQueue.getJobCounts("waiting", "paused", "active", "completed", "failed"),
    voiceJobQueue.getGlobalConcurrency(),
  ]);
  return {
    paused,
    counts: { waiting: (counts.waiting ?? 0) + (counts.paused ?? 0), active: counts.active ?? 0, completed: counts.completed ?? 0, failed: counts.failed ?? 0 },
    concurrency,
  };
}
export async function setDeveloperQueue(paused: boolean) {
  if (paused) await voiceJobQueue.pause();
  else await voiceJobQueue.resume();
  return getDeveloperQueue();
}

// Only known event templates leave this scoped API. Raw messages, errors,
// metadata and CLI output can contain user data or upstream credentials.
export function developerEventMessage(message: string, level: string): string {
  const allowed = new Set([
    "Voice turn routed", "Voice turn unavailable", "CLI job worker ready",
    "Sandy developer settings updated", "Sandy coding queue paused", "Sandy coding queue resumed",
  ]);
  return allowed.has(message) ? message
    : level === "error" || level === "warn" ? "Sandy reported an operational issue." : "Sandy activity recorded.";
}
export function sanitizeDeveloperText(value: string | null, max = 800): string | null {
  if (value === null) return null;
  return value
    .replace(/(?:sk-[A-Za-z0-9_-]{8,}|sck_[A-Fa-f0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]")
    .replace(/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_#-]{48,}/g, "[redacted]")
    .slice(0, max);
}
async function bounded<T>(promise: Promise<T>, ms = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Status check unavailable")), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
export async function developerStatus() {
  const unavailable: string[] = [];
  async function sample<T, F>(name: string, fn: () => Promise<T>, fallback: F): Promise<T | F> {
    try { return await bounded(fn()); }
    catch { unavailable.push(name); return fallback; }
  }
  const [settings, models, projects, queue, jobs, events, costs, database, redis, approvals, audit] = await Promise.all([
    sample("settings", getDeveloperSettings, null),
    sample("models", async () => {
      const result = await query<{ id: string; name: string; provider: string; privacy_tier: string; enabled: boolean }>(
        "SELECT id,name,provider,privacy_tier,enabled FROM model_registry ORDER BY name",
      );
      return result.rows.map(({ privacy_tier, ...row }) => ({ ...row, is_local: privacy_tier === "local" }));
    }, []),
    sample("projects", async () => (await query<{ id: string; name: string; slug: string }>(
      "SELECT id,name,slug FROM projects WHERE NOT archived ORDER BY name",
    )).rows, []),
    sample("queue", getDeveloperQueue, { paused: null, counts: null, concurrency: null }),
    sample("jobs", async () => (await query<{
      job_id: string; status: string; worker: string; project: string; summary: string | null; created_at: string; cost_usd: string | null;
    }>("SELECT * FROM (SELECT j.task_id AS job_id,j.status,j.worker,p.name AS project,j.summary,j.created_at,j.cost_usd FROM voice_cli_jobs j JOIN tasks t ON t.id=j.task_id JOIN projects p ON p.id=t.project_id UNION ALL SELECT task_id AS job_id,status,'action' AS worker,action_name AS project,summary,created_at,NULL::numeric AS cost_usd FROM voice_action_runs) AS recent ORDER BY created_at DESC LIMIT 50"))
      .rows.map(row => ({ ...row, project: sanitizeDeveloperText(row.project), summary: sanitizeDeveloperText(row.summary),
        cost_usd: row.cost_usd === null ? null : Number(row.cost_usd) })), []),
    sample("events", async () => (await query<{ timestamp: string; level: string; component: string; message: string }>(
      "SELECT created_at AS timestamp,level,component,message FROM log_entries WHERE component IN ('voice-orchestrator','sandy-developer') ORDER BY created_at DESC LIMIT 50",
    )).rows.map(row => ({ ...row, message: developerEventMessage(row.message, row.level) })), []),
    sample("costs", async () => {
      const result = await query<{ router_usd: string; claude_worker_usd: string }>(
        "SELECT (SELECT COALESCE(SUM(cost_usd),0) FROM cost_log WHERE context='voice-orchestrator' AND created_at>=date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS router_usd, (SELECT COALESCE(SUM(cost_usd),0) FROM voice_cli_jobs WHERE worker='claude' AND billing_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date) AS claude_worker_usd",
      );
      const row = result.rows[0];
      return { period: "month" as const, router_usd: Number(row.router_usd), claude_worker_usd: Number(row.claude_worker_usd), total_usd: Number(row.router_usd) + Number(row.claude_worker_usd) };
    }, { period: "month" as const, router_usd: null, claude_worker_usd: null, total_usd: null }),
    sample("database", async () => { await testDb(); return "ok"; }, "error"),
    sample("redis", async () => { await testRedis(); return "ok"; }, "error"),
    sample("approvals", async () => (await query<{
      id: string; source: string; session_id: string; summary: string; created_at: string; expires_at: string; status: string;
    }>("SELECT id,source,session_id,summary,created_at,expires_at,CASE WHEN status='pending' AND expires_at<=now() THEN 'expired' ELSE status END AS status FROM voice_confirmations ORDER BY created_at DESC LIMIT 50"))
      .rows.map(row => ({ ...row, summary: sanitizeDeveloperText(row.summary) })), []),
    sample("audit", async () => (await query<{
      id: string; timestamp: string; event: string; source: string; session_id: string | null; summary: string; outcome: string | null;
    }>("SELECT id,created_at AS timestamp,event,source,session_id,summary,outcome FROM voice_audit ORDER BY created_at DESC LIMIT 50"))
      .rows.map(row => ({ ...row, summary: sanitizeDeveloperText(row.summary) })), []),
  ]);
  const workers = await Promise.all((["codex", "claude"] as const).map(async id => ({
    id,
    enabled: settings === null ? null : settings.jobs_enabled && (id === "codex" || (config.SANDY_CLAUDE_MONTHLY_LIMIT_USD ?? 0) > 0),
    authenticated: await sample(id + "_authentication", () => cliIsLoggedIn(id, true), null),
    billing: id === "codex" ? "Codex account allowance; not tracked as API dollars" : "Claude CLI; disabled while monthly limit is zero",
  })));
  return { updated_at: new Date().toISOString(), settings, models, projects, queue, workers, costs, events, jobs, approvals, audit,
    health: { database, redis }, ...(unavailable.length ? { unavailable } : {}) };
}
