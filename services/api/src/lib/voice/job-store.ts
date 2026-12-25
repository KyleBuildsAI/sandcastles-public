import { auditVoice,safeVoiceText } from "./audit.js";
import pool, { query } from "../db.js";
import { config } from "../config/env.js";
import { broadcastEvent } from "../websocket.js";
import type { CliWorker, CliResult } from "./job-policy.js";
import type { PoolClient } from "pg";

export interface VoiceJob {
  resume_from_job?: string|null;
  task_id: string;
  worker: CliWorker;
  status: "queued" | "running" | "completed" | "failed";
  source: string;
  session_id: string | null;
  workspace_path: string | null;
  summary: string | null;
  error: string | null;
  reserved_usd: string;
  cost_usd: string | null;
  accounting_unknown: boolean;
  input_message: string;
  project_id: string;
  project_name: string;
  folder_path: string;
}

export async function reserveVoiceJob(input: {
  id: string; worker: CliWorker; text: string; projectId: string; folderPath?: string; source: string; sessionId?: string; resumeFromJob?:string;
}, transaction?: PoolClient): Promise<{ budget: number; warning: boolean }> {
  const client = transaction ?? await pool.connect();
  try {
    if (!transaction) await client.query("BEGIN");
    let budget = 0, warning = false;
    if (input.worker === "claude") {
      // Serialize reservations across API instances. Active jobs reserve their
      // full allowance so two concurrent runs cannot each spend the balance.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('sandy-claude-monthly-budget'))");
      const limit = config.SANDY_CLAUDE_MONTHLY_LIMIT_USD ?? 0;
      if (limit <= 0) throw new Error("Claude jobs are disabled until a monthly spending limit is configured.");
      const unknown = await client.query("SELECT 1 FROM voice_cli_jobs WHERE worker='claude' AND accounting_unknown LIMIT 1");
      if (unknown.rowCount) throw new Error("Claude jobs are paused because a previous run has unverified usage.");
      const totals = await client.query<{ committed: string; spent: string }>(
        `SELECT COALESCE(SUM(CASE WHEN status IN ('queued','running') THEN reserved_usd ELSE COALESCE(cost_usd,reserved_usd) END),0) AS committed,
          COALESCE(SUM(cost_usd),0) AS spent FROM voice_cli_jobs
          WHERE worker='claude' AND billing_month=date_trunc('month', now() AT TIME ZONE 'UTC')::date`);
      const committed = Number(totals.rows[0].committed);
      budget = Math.round(Math.min(config.SANDY_CLAUDE_JOB_LIMIT_USD ?? 1, Math.max(0, limit - committed)) * 1e6) / 1e6;
      if (budget < 0.01) throw new Error("Claude has reached its monthly spending limit.");
      warning = Number(totals.rows[0].spent) >= (config.SANDY_CLAUDE_WARN_USD || limit * 0.8);
    }
    await client.query(
      `INSERT INTO tasks (id,status,input_message,project_id,metadata)
       VALUES ($1,'queued',$2,$3,$4::jsonb)`,
      [input.id, input.text, input.projectId, JSON.stringify({ source: "sandy_voice_cli", trust_scope: "once", worker: input.worker, voice_project_path: input.folderPath, resume_from_job: input.resumeFromJob })]);
    await client.query(
      `INSERT INTO voice_cli_jobs(task_id,worker,source,session_id,reserved_usd) VALUES($1,$2,$3,$4,$5)`,
      [input.id,input.worker,input.source,input.sessionId ?? null,budget]);
    if (!transaction) await client.query("COMMIT");
    return { budget, warning };
  } catch (error) {
    if (!transaction) await client.query("ROLLBACK");
    throw error;
  } finally { if (!transaction) client.release(); }
}

export async function getVoiceJob(id: string): Promise<VoiceJob | null> {
  const result = await query<VoiceJob>(
    `SELECT j.*, t.metadata->>'resume_from_job' AS resume_from_job,t.input_message,t.project_id,p.name AS project_name,COALESCE(t.metadata->>'voice_project_path',p.folder_path) AS folder_path
     FROM voice_cli_jobs j JOIN tasks t ON t.id=j.task_id JOIN projects p ON p.id=t.project_id
     WHERE j.task_id=$1`, [id]);
  return result.rows[0] ?? null;
}

export async function voiceJobView(id: string): Promise<Record<string, unknown> | null> {
  const job = await getVoiceJob(id);
  if (!job) return null;
  const logs = await query<{ stream: string; line: string; created_at: string }>(
    "SELECT stream,line,created_at FROM voice_cli_job_logs WHERE task_id=$1 ORDER BY id DESC LIMIT 60", [id]);
  const monthly = await query<{ spent: string }>(
    `SELECT COALESCE(SUM(cost_usd),0) AS spent FROM voice_cli_jobs WHERE worker='claude'
     AND billing_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date`);
  return {
    input_message:safeVoiceText(job.input_message,8000),resume_from_job:job.resume_from_job??null,job_id: id, status: job.status, worker: job.worker, project: job.project_name,
    summary: job.summary, error: job.error, cost_usd: job.cost_usd === null ? null : Number(job.cost_usd),
    claude_monthly_spend_usd: Number(monthly.rows[0].spent), accounting_unknown: job.accounting_unknown,
    workspace_path: job.workspace_path, output_lines: logs.rows.reverse(),
  };
}

export async function appendJobLog(id: string, stream: "stdout" | "stderr" | "system", line: string): Promise<void> {
  const safe = line.replace(/(?:sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g, "[redacted]").slice(0, 8000);
  await query("INSERT INTO voice_cli_job_logs(task_id,stream,line) VALUES($1,$2,$3)", [id,stream,safe]);
  broadcastEvent({ type: "voice_job_output", task_id: id, data: { stream, line: safe }, timestamp: new Date().toISOString() });
}

export function broadcastJob(id: string, data: Record<string, unknown>): void {
  broadcastEvent({ type: "voice_job_update", task_id: id, data, timestamp: new Date().toISOString() });
}

export async function finishVoiceJob(id: string, result: CliResult, summary: string, error: string | null, invoked: boolean): Promise<void> {
  const job = await getVoiceJob(id);
  if (!job) throw new Error("Job record missing");
  const costUnknown = job.worker === "claude" && invoked && result.cost === null;
  const cost = job.worker === "claude" ? (invoked ? result.cost : 0) : 0;
  const status = error ? "failed" : "completed";
  const client = await pool.connect();
  let delivered=false;
  try {
    await client.query("BEGIN");
    const changed = await client.query(
      `UPDATE voice_cli_jobs SET status=$2,summary=$3,error=$4,cost_usd=$5,accounting_unknown=$6,
       usage=$7::jsonb,completed_at=now() WHERE task_id=$1 AND status IN ('queued','running') RETURNING task_id`,
      [id,status,summary,error,cost,costUnknown,JSON.stringify(result.usage)]);
    if (changed.rowCount) {
      delivered=true;
      await auditVoice("job_outcome", { source: job.source as "ha" | "iphone" | "dashboard", session_id: job.session_id ?? undefined },
        summary, { job_id: id, worker: job.worker, cost_usd: cost, accounting_unknown: costUnknown }, status, null,
        (sql, args) => client.query(sql, args));
      await client.query(
        `UPDATE tasks SET status=$2,output_message=$3,result=$3,cost_usd=$4,completed_at=now(),updated_at=now(),
         error_details=$5::jsonb WHERE id=$1`, [id,status,summary,cost,error ? JSON.stringify({error}) : null]);
      if (job.worker === "claude" && cost !== null) {
        await client.query(
          `INSERT INTO cost_log(task_id,model_name,model_provider,input_tokens,output_tokens,cost_usd,context,status)
           VALUES($1,'claude-code-cli','anthropic',$2,$3,$4,'voice-cli',$5)`,
          [id,Number(result.usage.input_tokens ?? 0),Number(result.usage.output_tokens ?? 0),cost,error ? "error" : "success"]);
      }
    }
    await client.query("COMMIT");
  } catch (e) { await client.query("ROLLBACK"); throw e; }
  finally { client.release(); }
  if(!delivered)return;
  broadcastJob(id, { status, summary, cost_usd: cost, accounting_unknown: costUnknown });
  broadcastEvent({ type: "narrate", task_id: id, data: { text: summary, priority: "high", session_id: job.session_id }, timestamp: new Date().toISOString() });
}
