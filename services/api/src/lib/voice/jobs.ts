import { randomUUID } from "node:crypto";
import { query } from "../db.js";
import { config } from "../config/env.js";
import { voiceJobQueue, createVoiceWorker, type Job } from "../queue.js";
import { logEvent } from "../observability/logger.js";
import { checkTrust } from "../security/trust-rules.js";
import { requiresJobConfirmation, selectCliWorker, type CliWorker, type CliResult } from "./job-policy.js";
import { snapshotJobWorkspace } from "./job-workspace.js";
import { runVoiceCli, cliIsLoggedIn } from "./job-runner.js";
import { reserveVoiceJob, getVoiceJob, appendJobLog, finishVoiceJob, broadcastJob } from "./job-store.js";
import type { VoiceTurnInput, VoiceDecisionData, VoiceTurnResponse } from "../../contracts/voice-turns.js";
import docker from "../docker.js";
import { getDeveloperSettings } from "./developer-settings.js";
import { createVoiceJobGuard, VoiceJobGuardError } from "./job-guard.js";

export interface FrozenVoiceJob { project_id: string; folder_path: string; worker: CliWorker }
interface Project { id: string; slug: string; name: string; folder_path: string | null }
async function voiceProject(decision: VoiceDecisionData, approved?: FrozenVoiceJob): Promise<Project | null> {
  const result = approved
    ? await query<Project>("SELECT id,slug,name,folder_path FROM projects WHERE NOT archived AND id=$1 AND folder_path=$2", [approved.project_id, approved.folder_path])
    : await query<Project>("SELECT id,slug,name,folder_path FROM projects WHERE NOT archived AND (lower(slug)=lower($1) OR lower(name)=lower($1)) LIMIT 2", [decision.target_project]);
  return result.rows.length === 1 && result.rows[0].folder_path ? result.rows[0] : null;
}
function projectWorker(request: VoiceTurnInput, project: Project): CliWorker {
  let defaults: Record<string, CliWorker> = {};
  try { defaults = JSON.parse(config.SANDY_VOICE_PROJECT_WORKERS ?? "{}"); } catch { /* env validated at startup */ }
  return selectCliWorker(request.text, defaults[project.slug]);
}
export async function freezeVoiceJob(request: VoiceTurnInput, decision: VoiceDecisionData): Promise<FrozenVoiceJob | null> {
  const project = await voiceProject(decision);
  return project ? { project_id: project.id, folder_path: project.folder_path!, worker: projectWorker(request, project) } : null;
}
export async function dispatchVoiceJob(request: VoiceTurnInput, decision: VoiceDecisionData, approved?: FrozenVoiceJob): Promise<VoiceTurnResponse> {
  if (!(await getDeveloperSettings()).jobs_enabled) return { speech: "Coding workers are not enabled yet. No job was started." };
  if (!approved && requiresJobConfirmation(request.text + "\n" + decision.prompt, decision.risk_level))
    return { speech: "That request needs confirmation. No job was started." };
  const project = await voiceProject(decision, approved);
  if (!project) return { speech: approved ? "The approved project changed or is unavailable. Please ask again."
    : "Which existing project should I use? Please give its exact name from the dashboard." };
  const worker = approved?.worker ?? projectWorker(request, project);
  if (worker === "claude" && (config.SANDY_CLAUDE_MONTHLY_LIMIT_USD ?? 0) <= 0)
    return { speech: "Claude jobs are disabled until a monthly spending limit is configured." };
  if (!await cliIsLoggedIn(worker))
    return { speech: (worker === "codex" ? "Codex" : "Claude") + " needs its normal CLI sign-in inside SandCastles. No job was started." };
  const id = randomUUID();
  const trust = await checkTrust({ tool: "voice_cli_job", source: project.slug, action: "write",
    description: request.text }, { taskId: null, projectId: project.id });
  // Voice stays Once even if there is an Always grant. Existing deny rules
  // and hard limits still apply; a safe snapshot edit is the requested one call.
  if (trust.decision === "deny" || trust.hardLimitTier)
    return { speech: "The project's permission rules block that request. No job was started." };
  try {
    const reservation = await reserveVoiceJob({ id, worker, text: request.text,
      projectId: project.id, folderPath: project.folder_path!, source: request.source, sessionId: request.session_id });
    try {
      await voiceJobQueue.add("voice-cli", { taskId: id }, { jobId: id, attempts: 1, removeOnComplete: false, removeOnFail: false });
    } catch {
      await finishVoiceJob(id, { text: "", cost: null, usage: {}, failed: true },
        "I couldn't queue the coding job. Please try again.", "Queue unavailable", false);
      throw new Error("The coding queue is unavailable. Please try again.");
    }
    broadcastJob(id, { status: "queued", worker, project: project.name, trust_scope: "once" });
    return { job_id: id, speech: "On it. I'll work in an isolated copy and let you know when it's ready." +
      (reservation.warning ? " Claude is past your monthly spending warning threshold." : "") };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const safe = /^(Claude |The coding queue)/.test(message) ? message : "I couldn't start that coding job. Please try again.";
    return { speech: safe };
  }
}

function spokenSummary(value: string): string {
  return value.replace(/\`\`\`[\s\S]*?\`\`\`/g, " ")
    .replace(/[*_\`#]/g, "").replace(/\s+/g, " ").trim()
    .split(/(?<=[.!?])\s+/).slice(0, 2).join(" ").slice(0, 500);
}

export async function processVoiceJob(job: Job<{ taskId: string }>): Promise<void> {
  const record = await getVoiceJob(job.data.taskId);
  if (!record || record.status !== "queued") return;
  // At-most-once execution: a crash must not silently repeat paid CLI work.
  const claimed = await query("UPDATE voice_cli_jobs SET status='running',started_at=now() WHERE task_id=$1 AND status='queued' RETURNING task_id", [record.task_id]);
  if (!claimed.rowCount) return;
  const id = record.task_id;
  if (record.worker === "claude") {
    const valid = await query("SELECT 1 FROM voice_cli_jobs WHERE task_id=$1 AND billing_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date", [id]);
    if (!valid.rowCount) {
      await finishVoiceJob(id, { text: "", cost: null, usage: {}, failed: true },
        "This queued Claude job crossed into a new billing month. Please submit it again.", "Expired budget reservation", false);
      return;
    }
  }
  const empty: CliResult = { text: "", cost: null, usage: {}, failed: true };
  let invoked = false;
  try {
    // A queued approval cannot outlive a project/permission/settings change.
    await createVoiceJobGuard(id)(true);
    await query("UPDATE tasks SET status='executing',updated_at=now() WHERE id=$1", [id]);
    broadcastJob(id, { status: "running", worker: record.worker });
    const directory = await snapshotJobWorkspace(id, record.folder_path,record.resume_from_job);
    await query("UPDATE voice_cli_jobs SET workspace_path=$2 WHERE task_id=$1", [id,directory]);
    await appendJobLog(id, "system", "Created isolated project snapshot; source project will remain unchanged.");
    // Conservatively reserve unknown spend if a runner fails after handoff.
    const settings = await getDeveloperSettings();
    invoked = true;
    const run = await runVoiceCli({ id, worker: record.worker, directory,
      timeoutSeconds: settings.job_timeout_seconds,
      prompt: record.input_message, budget: Number(record.reserved_usd),
      onLine: (stream,line) => appendJobLog(id,stream,line) });
    const error = run.blocked ?? (run.timedOut ? "The coding job exceeded its time limit."
      : run.exitCode !== 0 || run.result.failed ? "The coding worker could not finish. Check the job output."
      : !run.result.text ? "The coding worker returned no completion summary." : null);
    let summary = error ?? spokenSummary(run.result.text);
    if (!error) summary = spokenSummary(summary) || "The coding worker finished. Its changes are saved in the job workspace for review.";
    if (record.worker === "claude" && run.result.cost !== null) {
      const totals = await query<{ total: string }>(
        `SELECT COALESCE(SUM(cost_usd),0) AS total FROM voice_cli_jobs WHERE worker='claude'
         AND billing_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date`);
      if (Number(totals.rows[0].total) + run.result.cost >= (config.SANDY_CLAUDE_WARN_USD || (config.SANDY_CLAUDE_MONTHLY_LIMIT_USD ?? 0) * 0.8))
        summary = summary.split(/(?<=[.!?])\s+/)[0] + " Claude is past your monthly spending warning threshold.";
    }
    await finishVoiceJob(id, run.result, summary, error, run.invoked);
  } catch (error) {
    const blocked = error instanceof VoiceJobGuardError ? error.message : null;
    await finishVoiceJob(id, empty, blocked ?? "The coding job could not finish. Its saved workspace and output are available for review.",
      blocked ?? "Worker setup or execution failed", blocked ? false : invoked);
  }
}

/** Recover only our containers and records. Interrupted jobs are failed,
 * never resumed or automatically billed again. Queued jobs stay queued. */
let activeVoiceWorker: { concurrency: number } | null = null;
export async function setVoiceJobConcurrency(concurrency: number): Promise<void> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Invalid job concurrency");
  await voiceJobQueue.setGlobalConcurrency(concurrency);
  if (activeVoiceWorker) activeVoiceWorker.concurrency = concurrency;
}

export async function startVoiceJobWorker() {
  const orphaned = await docker.listContainers({ all: true, filters: JSON.stringify({ label: ["sandcastles.component=voice-cli-job"] }) });
  for (const item of orphaned) await docker.getContainer(item.Id).remove({ force: true });
  const running = await query<{ task_id: string }>("SELECT task_id FROM voice_cli_jobs WHERE status='running'");
  for (const row of running.rows) await finishVoiceJob(row.task_id,
    { text: "", cost: null, usage: {}, failed: true }, "The server restarted before this job finished. It has not been rerun.",
    "Interrupted by server restart", true);
  // Reconcile an enqueue interrupted between the database commit and Redis.
  const queued = await query<{ task_id: string }>("SELECT task_id FROM voice_cli_jobs WHERE status='queued'");
  for (const row of queued.rows)
    await voiceJobQueue.add("voice-cli", { taskId: row.task_id }, { jobId: row.task_id, attempts: 1, removeOnComplete: false, removeOnFail: false });
  const settings = await getDeveloperSettings();
  await setVoiceJobConcurrency(settings.job_concurrency);
  const worker = createVoiceWorker(processVoiceJob);
  activeVoiceWorker = worker;
  worker.concurrency = settings.job_concurrency;
  worker.on("failed", (job) => {
    if (job) void getVoiceJob(job.data.taskId).then(record => {
      if (record?.status === "running") return finishVoiceJob(record.task_id,
        { text: "", cost: null, usage: {}, failed: true }, "The coding worker was interrupted. It has not been rerun.",
        "Queue worker interrupted", true);
    }).catch(() => {});
  });
  void logEvent("info", "voice-orchestrator", "CLI job worker ready");
  return worker;
}
