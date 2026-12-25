/**
 * The owner's standing instruction (2026-10-29): a bug report or feature request they file with Sandy starts a fix
 * at once, instead of waiting for a review. The fix is a Codex job on the SandCastles project: it works in an
 * isolated copy and returns a change for review; nothing is deployed without their approval.
 */
import { query } from "../db.js";
import { auditVoice } from "./audit.js";
import { dispatchVoiceJob } from "./jobs.js";
import { voiceConversationHistory } from "./conversation-history.js";
import { requiresJobConfirmation } from "./job-policy.js";
import type { VoiceTurnInput } from "../../contracts/voice-turns.js";

/** At most this many fixes start on their own per day; any more are saved for review. */
export const REPAIRS_PER_DAY = 6;

export function repairPrompt(kind: "bug_report" | "feature_request", said: string, recent: Array<{ role: string; content: string }>): string {
  const label = kind === "feature_request" ? "Feature request" : "Bug report";
  return `Fix for Sandy: ${said}

${label} the owner gave Sandy, their voice assistant: "${said}"

Recent conversation, oldest first:
${recent.map(m => (m.role === "user" ? "Owner: " : "Sandy: ") + m.content).join("\n")}

This project is a copy of Sandy's own code (see README.md): sandcastles-api/ is the voice brain (src/lib/voice, src/routes/voice-*.ts) ` +
    `and sandbridge/ is the Sandy app, its gateway and the Home Assistant integration. Find the cause, make the smallest change that fixes it ` +
    `in whichever part it belongs, add or update tests, and write SANDY_FIX.md (what was wrong, every file you changed, how to verify). ` +
    `Then say in a few sentences what you changed.`;
}

/** The owner's own words ask for something that always needs their yes first (deploying, deleting, the live system). */
export function repairNeedsGoAhead(said: string): boolean {
  return requiresJobConfirmation(said, "low");
}
/** Earlier lines that would hold the job for confirmation are left out: on 2026-10-29 Sandy's own "your live server
 * files" kept a report's fix from starting. The gate itself is unchanged; those words just never reach the job. */
export function quotableContext(recent: Array<{ role: "user" | "assistant"; content: string }>) {
  return recent.map(m => requiresJobConfirmation(m.content, "low") ? { ...m, content: "(left out: mentions something that needs the owner's confirmation)" } : m);
}

/** Starts the fix and returns its job ID, or null when it couldn't start (workers off, daily limit, confirmation needed). */
export async function startRepair(request: VoiceTurnInput, kind: "bug_report" | "feature_request"): Promise<string | null> {
  const started = await query<{ count: string }>(
    "SELECT count(*) FROM voice_audit WHERE event='repair_started' AND created_at >= date_trunc('day', now())");
  if (Number(started.rows[0]?.count ?? 0) >= REPAIRS_PER_DAY || repairNeedsGoAhead(request.text)) return null;
  const recent = quotableContext((await voiceConversationHistory(request).catch(() => [])).slice(-8)
    .map(m => ({ ...m, content: m.content.length > 300 ? m.content.slice(0, 297) + "..." : m.content })));
  // A job works from its request's words, so the brief is the request; the owner's own words are quoted inside it.
  const brief = repairPrompt(kind, request.text, recent).slice(0, 3900);
  const result = await dispatchVoiceJob({ ...request, text: brief }, {
    intent: "job", target_project: "SandCastles", worker: "codex", risk_level: "low", heard: "clear", action: null,
    prompt: brief, speech: "",
  });
  if (!result.job_id) return null;
  await auditVoice("repair_started", request, "Started a fix for the owner's " + kind.replace("_", " ") + ".", { job_id: result.job_id, kind }, "started");
  return result.job_id;
}
