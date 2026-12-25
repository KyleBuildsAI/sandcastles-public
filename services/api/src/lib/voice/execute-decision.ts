import { getDeveloperSettings } from "./developer-settings.js";
import { dispatchVoiceJob, freezeVoiceJob } from "./jobs.js";
import { requiresJobConfirmation } from "./job-policy.js";
import { issueConfirmation, consumeConfirmation, ConfirmationError } from "./confirmations.js";
import { listActions, validateActionArgs, manifestHash } from "./action-provider.js";
import { performVoiceAction } from "./actions.js";
import { auditVoice } from "./audit.js";
import { VoiceTurnRequest, VoiceDecision, type VoiceTurnInput, type VoiceDecisionData, type VoiceTurnResponse, type VoiceConfirmInput } from "../../contracts/voice-turns.js";

/** Whether running this decision first asks the owner. Test conversations report it instead of running anything. */
export function needsOwnerConfirmation(request: VoiceTurnInput, decision: VoiceDecisionData, action?: { read_only?: boolean; requires_confirmation?: boolean }): boolean {
  if (decision.intent === "job") return requiresJobConfirmation(request.text + "\n" + decision.prompt, decision.risk_level);
  return !action?.read_only || Boolean(action.requires_confirmation) || requiresJobConfirmation(request.text, decision.risk_level);
}

export async function executeVoiceDecision(request: VoiceTurnInput, decision: VoiceDecisionData): Promise<VoiceTurnResponse> {
  if (decision.intent === "job") {
    if (!(await getDeveloperSettings()).jobs_enabled) return { speech: "I can't start coding jobs yet. Your request hasn't started any work." };
    if (needsOwnerConfirmation(request, decision)) {
      const job = await freezeVoiceJob(request, decision);
      if (!job) return { speech: "Which existing project should I use? Please give its exact name from the dashboard." };
      return issueConfirmation(request, decision, { kind: "job", job }, "Confirm this coding request for " + decision.target_project + ": " + request.text);
    }
    return dispatchVoiceJob(request, decision);
  }
  if (decision.intent === "action") {
    const action = (await listActions()).find(item => item.name === decision.action?.name);
    if (!action || !decision.action) return { speech: "That action is not available from the configured action provider." };
    const args = validateActionArgs(action, decision.action.args);
    const prepared = { kind: "action" as const, name: action.name, args, manifest_hash: manifestHash(action) };
    if (needsOwnerConfirmation(request, decision, action))
      return issueConfirmation(request, decision, prepared, "Confirm: " + action.description + (Object.keys(args).length ? " Arguments: " + JSON.stringify(args) : ""));
    return performVoiceAction(request, prepared, false);
  }
  return { speech: decision.speech };
}
export function spokenConfirmation(text: string): boolean | null {
  if (/^yes[, ]+confirm[.!]?$/i.test(text.trim())) return true;
  if (/^(?:no[, ]+cancel|cancel confirmation)[.!]?$/i.test(text.trim())) return false;
  return null;
}
export async function confirmVoiceTurn(input: VoiceConfirmInput | { approve: boolean; source: VoiceTurnInput["source"]; session_id: string }): Promise<VoiceTurnResponse> {
  const record = await consumeConfirmation(input);
  if (!input.approve) return { speech: "Cancelled. Nothing has been started." };
  // Only the immutable stored envelope is executed; permission checks repeat.
  const request = VoiceTurnRequest.parse(record.request);
  const decision = VoiceDecision.parse(record.decision);
  let result: VoiceTurnResponse;
  if (record.prepared.kind === "job") result = await dispatchVoiceJob(request, decision, record.prepared.job);
  else if (record.prepared.kind === "action") result = await performVoiceAction(request, record.prepared, true);
  else if (record.prepared.kind === "browser") result = await (await import("../browser-agent/sandy-computer.js")).performComputerAction(request, record.prepared.plan);
  else throw new ConfirmationError("That confirmation cannot be used. Please ask again.");
  // Consumption and executor start/outcome already have durable audit entries.
  // A later telemetry failure must not hide the returned job ID and invite retries.
  await auditVoice("confirmed_outcome", request, result.speech, { job_id: result.job_id ?? null }, result.job_id ? "started" : record.prepared.kind === "browser" ? "browser_result" : "blocked", record.id)
    .catch(() => {});
  return result;
}
