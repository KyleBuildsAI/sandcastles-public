/**
 * Sandy's operator: online tasks such as ordering food or groceries run in the
 * browser agent's persistent "Sandy operator" session, which the owner can
 * watch and take over on the Browser page. Purchases stay behind the agent's
 * approval gate; Sandy only starts tasks, relays replies, reports and stops.
 */
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { OPERATOR_TITLE } from "../browser-agent/cdp.js";
import { join } from "node:path";
import { runBrowserTurn, requestBrowserCancel, SHOTS_DIR } from "../browser-agent/agent.js";
import { issueLiveTicket } from "../browser-agent/live-tickets.js";
import { isDiagnosticConversation, voiceConversationId } from "./conversation-provenance.js";
import { isFeedback } from "./feedback-phrases.js";
import type { VoiceTurnInput, VoiceTurnResponse } from "../../contracts/voice-turns.js";

const LEAD = /^(?:(?:hey|ok|okay)\s+)?(?:sandy[,.!]?\s+)?(?:please\s+|can you\s+|could you\s+|would you\s+|i want you to\s+|i'd like you to\s+)?/i;
const TASK = /^(?:order|buy|purchase|reorder|re-order|shop for|book|reserve|go online and|use (?:the |your )?(?:browser|internet|computer) to)\b/i;
const STOP = /^(?:stop|cancel|end) (?:the |my |your )?(?:browser|online|shopping) (?:task|order|session)[.!]?$/i;
const STATUS = /^(?:what(?:'s| is) (?:the )?status of (?:my |the )?(?:order|browser task|online task)|how(?:'s| is) (?:my |the )?(?:order|browser task|online task) (?:going|coming along)|(?:order|browser task) status)[?.!]?$/i;
const APPROVE = /^\s*(?:yes|yep|yeah|confirm(?:ed)?|approved?|place (?:it|the order|my order)|go ahead|do it|buy it|order it)\b/i;
const REPLY_WINDOW_MS = 10 * 60 * 1000;
// Words about Sandy herself (corrections, feedback, her instructions) are for Sandy, not the shopping browser.
const ABOUT_SANDY = /\b(?:you should(?:n't| not)?|you shouldn't|your (?:system )?(?:instructions|prompt|permissions|rules)|remember,? you|that was (?:wrong|correct|right|the correct)|rewrite|em dash|m dash|bug report|book report)\b/i;
const OPERATOR_NOTE = "\n\n(Sandy relayed this request from the owner by voice or chat. Use the accounts already signed in on this browser. " +
  "Choose sensible defaults that match the request and ask only when a choice really matters. Before paying, ask with the full order summary " +
  "and tell the owner to say \"yes, place it\" to approve. If a site needs the owner to sign in, stop and reply with only: " +
  "\"Please sign in to <site> in my browser, then tell me.\" The app shows them a sign-in button; don't explain further.)";

interface Entry { role: string; content: string; awaiting_reply?: boolean; at: string; shot?: string }
interface Operator { id: string; status: string; messages: Entry[]; updated_at: string }

export function operatorTask(text: string): string | null {
  const stripped = text.trim().replace(LEAD, "").trim();
  return TASK.test(stripped) && stripped.length >= 8 ? stripped : null;
}

/** Whether words said while the browser waits for an answer are that answer: short, or an approval, and not about Sandy. */
export function answersBrowser(text: string): boolean {
  const words = text.trim().split(/\s+/).length;
  if (APPROVE.test(text)) return words <= 12;
  return words <= 25 && !ABOUT_SANDY.test(text) && !isFeedback(text);
}

export function pendingQuestion(op: Pick<Operator, "status" | "messages"> | null, now = Date.now()): Entry | null {
  if (!op || op.status === "running") return null;
  const last = [...op.messages].reverse().find((m) => m.role === "assistant" || m.role === "user");
  return last?.role === "assistant" && last.awaiting_reply && now - Date.parse(last.at) < REPLY_WINDOW_MS ? last : null;
}

async function findOperator(create: boolean): Promise<Operator | null> {
  const found = await query<Operator>(
    "SELECT id, status, messages, updated_at FROM browser_sessions WHERE title = $1 ORDER BY created_at LIMIT 1", [OPERATOR_TITLE]);
  if (found.rows[0] || !create) return found.rows[0] ?? null;
  const made = await query<Operator>(
    "INSERT INTO browser_sessions (title) VALUES ($1) RETURNING id, status, messages, updated_at", [OPERATOR_TITLE]);
  return made.rows[0];
}

async function dispatch(op: Operator, message: string): Promise<boolean> {
  const claimed = await query(
    "UPDATE browser_sessions SET status = 'running', updated_at = NOW() WHERE id = $1 AND status <> 'running' RETURNING id", [op.id]);
  if (!claimed.rows.length) return false;
  void runBrowserTurn(op.id, message).catch((e) => logEvent("error", "sandy-operator", `turn crashed: ${e}`));
  return true;
}

function lastReply(op: Operator): Entry | null {
  return [...op.messages].reverse().find((m) => m.role === "assistant") ?? null;
}

const SHOT = /^[0-9]{1,6}\.jpg$/;
const SIGN_IN = /\b(?:sign(?:ed)?[ -]?in|log(?:ged)?[ -]?in|logging in|signing in)\b/i;
/** The site waiting for the owner to sign in, when the browser's last reply asks for that. */
export function signInSite(reply: Pick<Entry, "content" | "awaiting_reply"> | null, steps: Entry[] = []): string | null {
  if (!reply?.awaiting_reply || !SIGN_IN.test(reply.content)) return null;
  const named = /\b(?:sign|log) in(?:to| to| on)? ([A-Z][\w.&'-]*(?: [A-Z][\w.&'-]*){0,2})/.exec(reply.content)?.[1];
  const read = [...steps].reverse().find(step => step.role === "step" && /^Read [^:]{2,40}:/.test(step.content))?.content.match(/^Read ([^:]{2,40}):/)?.[1];
  return (named && !/^(?:In|To|Or|And|The|This|Your|My)$/.test(named) ? named : read) ?? "the site";
}
/** Latest operator state for the bridge: the last reply and the newest step screenshot, shown in the chat. */
export async function operatorStatus(): Promise<{ active: boolean; status: string | null; last_reply: { text: string; awaiting_reply: boolean; at: string } | null; shot: string | null; sign_in: string | null }> {
  const op = await findOperator(false);
  const last = op ? lastReply(op) : null;
  const shot = op ? [...op.messages].reverse().find((m) => typeof m.shot === "string" && SHOT.test(m.shot))?.shot ?? null : null;
  // A sign-in wall becomes a sign-in button in the app, not a paragraph.
  const sign_in = op && op.status !== "running" ? signInSite(last, op.messages) : null;
  return { active: op?.status === "running", status: op?.status ?? null, shot, sign_in,
    last_reply: last ? { text: last.content.slice(0, 1200), awaiting_reply: last.awaiting_reply === true, at: last.at } : null };
}

/** A single-use ticket that opens the live view of Sandy's browser in the app, or null when there is no browser yet. */
export async function operatorLiveTicket(): Promise<{ session_id: string; ticket: string } | null> {
  const op = await findOperator(false);
  return op ? { session_id: op.id, ticket: issueLiveTicket(op.id) } : null;
}

/** The file for one of the operator browser's step screenshots, or null for anything else. */
export async function operatorShot(file: string): Promise<string | null> {
  if (!SHOT.test(file)) return null;
  const op = await findOperator(false);
  return op ? join(SHOTS_DIR, op.id, file) : null;
}

/** Online tasks, replies to the agent's pending question, status and stop. Null means this is not an operator turn. */
export async function routeOperatorTurn(request: VoiceTurnInput): Promise<VoiceTurnResponse | null> {
  const text = request.text.trim();
  const task = operatorTask(text);
  if (STOP.test(text)) {
    const op = await findOperator(false);
    if (!op) return { speech: "There's no browser task to stop." };
    requestBrowserCancel(op.id);
    await query("UPDATE browser_sessions SET status = 'idle', updated_at = NOW() WHERE id = $1", [op.id]);
    return { speech: "Stopped the browser task. Nothing more will be ordered." };
  }
  if (STATUS.test(text)) {
    const op = await findOperator(false), last = op ? lastReply(op) : null;
    if (!op || !last) return { speech: "I haven't started a browser task yet." };
    return { speech: op.status === "running" ? "I'm still working on it in my browser. Last update: " + last.content.slice(0, 400)
      : last.content.slice(0, 600) };
  }
  const op = await findOperator(task !== null);
  const question = task ? null : pendingQuestion(op);
  if (question && !answersBrowser(text)) return null;
  if (!op || (!task && !question)) return null;
  if (request.session_id && await isDiagnosticConversation(voiceConversationId(request.source, request.session_id)))
    return { speech: "This is a diagnostic conversation, so I won't act in your online accounts from it." };
  if (task) {
    if (!(await dispatch(op, task + OPERATOR_NOTE)))
      return { speech: "I'm still working on the last browser task. Say stop the browser task to cancel it first." };
    return { speech: "On it. I'm working in my browser now, and you'll see each step here in the chat. I'll check with you before paying for anything." };
  }
  if (!(await dispatch(op, text))) return null;
  return { speech: APPROVE.test(text) ? "Okay, finishing it now. I'll tell you when it's done." : "Got it. I've passed that to my browser." };
}
