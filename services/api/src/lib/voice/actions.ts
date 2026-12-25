import { randomUUID } from "node:crypto";
import pool, { query } from "../db.js";
import { checkTrust } from "../security/trust-rules.js";
import { listActions, runAction, actionStatus, validateActionArgs, manifestHash, type ProviderResult } from "./action-provider.js";
import { auditVoice, safeVoiceText } from "./audit.js";
import type { VoiceTurnInput, VoiceTurnResponse } from "../../contracts/voice-turns.js";
import type { PreparedOperation } from "./confirmations.js";

interface ActionRow {
  task_id: string; action_name: string; source: VoiceTurnInput["source"]; session_id: string | null;
  status: "running" | "completed" | "failed"; summary: string; error: string | null; created_at: string;
}
async function settleAction(id: string, result: ProviderResult): Promise<void> {
  const summary = safeVoiceText(result.speech, 600);
  if (result.status === "pending") {
    await query("UPDATE voice_action_runs SET summary=$2 WHERE task_id=$1 AND status='running'", [id, summary]); return;
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const update = await client.query<ActionRow>(
      "UPDATE voice_action_runs SET status=$2,summary=$3,error=$4,completed_at=now() WHERE task_id=$1 AND status='running' RETURNING *",
      [id, result.status, summary, result.status === "failed" ? summary : null]);
    if (update.rows[0]) {
      const row = update.rows[0];
      await auditVoice("action_outcome", { source: row.source, session_id: row.session_id ?? undefined }, summary,
        { job_id: id, action: row.action_name }, result.status, null, (sql, args) => client.query(sql, args));
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
}
export async function performVoiceAction(request: VoiceTurnInput, prepared: Extract<PreparedOperation, { kind: "action" }>, confirmed: boolean): Promise<VoiceTurnResponse> {
  const action = (await listActions()).find(item => item.name === prepared.name);
  if (!action || manifestHash(action) !== prepared.manifest_hash)
    return { speech: "That action's configuration changed. Please ask again before I do anything." };
  const args = validateActionArgs(action, prepared.args);
  if ((!action.read_only || action.requires_confirmation) && !confirmed)
    return { speech: "That action requires confirmation. Nothing has been changed." };
  const id = randomUUID();
  const trust = await checkTrust({ tool: "voice_action", source: action.name, action: action.read_only ? "read" : "write",
    description: safeVoiceText(request.text + "\n" + action.name + "\n" + action.description) }, { taskId: id });
  if (trust.decision === "deny" || trust.hardLimitTier)
    return { speech: "The existing permission rules require stronger approval for that action. Nothing has been changed." };
  await auditVoice("action_started", request, "Starting action: " + action.name, { job_id: id, action: action.name, args, confirmed, trust_scope: "once" }, "running");
  await query("INSERT INTO voice_action_runs(task_id,action_name,source,session_id,status,summary) VALUES($1,$2,$3,$4,'running',$5)",
    [id, action.name, request.source, request.session_id ?? null, "Waiting for the action provider."]);
  let result: ProviderResult;
  try {
    // Exactly one POST per request. After an ambiguous timeout only GET status
    // checks are allowed; confirmation retries cannot resend the action.
    result = await runAction(action.name, args, id);
  } catch {
    const speech = "I couldn't verify whether the action started. Check its status before trying again.";
    await query("UPDATE voice_action_runs SET summary=$2,error=$2 WHERE task_id=$1", [id, speech]);
    await auditVoice("action_unverified", request, speech, { job_id: id, action: action.name }, "unknown");
    return { job_id: id, speech };
  }
  try { await settleAction(id, result); }
  catch { return { job_id: id, speech: "The action provider responded, but I couldn't save its final status. Check this action before trying again." }; }
  return { job_id: id, speech: safeVoiceText(result.speech, 600) };
}
export async function voiceActionView(id: string): Promise<Record<string, unknown> | null> {
  const result = await query<ActionRow>("SELECT * FROM voice_action_runs WHERE task_id=$1", [id]);
  let row = result.rows[0];
  if (!row) return null;
  if (row.status === "running") {
    try {
      await settleAction(id, await actionStatus(id));
      row = (await query<ActionRow>("SELECT * FROM voice_action_runs WHERE task_id=$1", [id])).rows[0] ?? row;
    } catch { /* A failed status read never repeats an external action. */ }
  }
  return { job_id: id, status: row.status, worker: "action", project: row.action_name,
    summary: safeVoiceText(row.summary, 600), error: row.error ? safeVoiceText(row.error, 600) : null,
    cost_usd: null, accounting_unknown: false, workspace_path: null, output_lines: [] };
}
