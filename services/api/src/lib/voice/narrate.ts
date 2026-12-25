/**
 * Sandy narration broker (Piece Live-Narrate).
 *
 * Subscribes to the global broadcastEvent stream, filters task /
 * subtask updates down to the MEANINGFUL milestones, throttles to
 * one narration per task every NARRATION_THROTTLE_MS, and emits
 * a new `{type:"narrate", text, task_id, priority, conversation_id}`
 * frame back into the same broadcast stream. The dashboard client
 * picks it up via the existing /ws socket and speaks the text via
 * a Web-Speech side channel (independent of the realtime SDKs so it
 * can never break the live session's audio mixing).
 *
 * This module is intentionally a passive listener - it never modifies
 * the orchestrator core, the executor, or the approval rules. It
 * just polls postgres + emits narrate frames for events the operator
 * actually cares about hearing about.
 */
import { subscribeToEvents, broadcastEvent } from "../websocket.js";
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

const NARRATION_ENABLED = (process.env.SANDY_NARRATION_ENABLED ?? "1") !== "0";
const NARRATION_THROTTLE_MS = Number(process.env.SANDY_NARRATION_THROTTLE_MS) > 0
  ? Number(process.env.SANDY_NARRATION_THROTTLE_MS)
  : 30_000;

// Per-task throttle: last-narrated timestamp.
const lastNarratedAt = new Map<string, number>();
// Per-task seen-approvals: prevent re-narrating the same approval.
const narratedApprovalIds = new Set<string>();
// Per-task seen "started" subtasks: don't narrate the same subtask
// start twice if the worker re-emits the event.
const narratedSubtaskStarts = new Set<string>();  // `${task_id}::${subtask_key}`

/**
 * Look up a task's conversation_id + title for narration framing.
 * Cached aggressively - tasks don't change their conversation back-ref.
 */
const taskMetaCache = new Map<string, { conversation_id: string | null; input_message: string; source: "sandy_voice" | "other" }>();
async function getTaskMeta(taskId: string): Promise<{ conversation_id: string | null; input_message: string; source: "sandy_voice" | "other" } | null> {
  const cached = taskMetaCache.get(taskId);
  if (cached) return cached;
  try {
    const r = await query<{ conversation_id: string | null; input_message: string; metadata: Record<string, unknown> | null }>(
      `SELECT
         (SELECT m.conversation_id FROM messages m WHERE m.task_id = $1 ORDER BY m.created_at LIMIT 1) AS conversation_id,
         t.input_message,
         NULL::jsonb AS metadata
       FROM tasks t WHERE t.id = $1`,
      [taskId],
    );
    if (r.rows.length === 0) return null;
    // Determine if this task came from Sandy voice - look at the
    // task_started system marker we inserted in voice-pipeline.ts.
    const sysCheck = await query<{ content: string }>(
      `SELECT content FROM messages
       WHERE conversation_id = $1 AND role = 'system' AND content LIKE '{"type":"task_started"%'
       ORDER BY created_at DESC LIMIT 1`,
      [r.rows[0].conversation_id ?? ""],
    );
    let source: "sandy_voice" | "other" = "other";
    for (const row of sysCheck.rows) {
      try {
        const env = JSON.parse(row.content) as { task_id?: string; source?: string };
        if (env.task_id === taskId && env.source === "sandy_voice") {
          source = "sandy_voice";
          break;
        }
      } catch { /* skip malformed */ }
    }
    const meta = {
      conversation_id: r.rows[0].conversation_id,
      input_message: r.rows[0].input_message ?? "",
      source,
    };
    taskMetaCache.set(taskId, meta);
    return meta;
  } catch (e) {
    logEvent("warn", "narrate", `task meta lookup failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Look up a subtask's description by key. The description is the
 * model-authored "Use web_search to find …" sentence that's much
 * more narration-friendly than the slugified key.
 */
async function getSubtaskDescription(taskId: string, subtaskKey: string): Promise<string> {
  try {
    const r = await query<{ description: string }>(
      "SELECT description FROM subtasks WHERE task_id = $1 AND key = $2 LIMIT 1",
      [taskId, subtaskKey],
    );
    return r.rows[0]?.description ?? subtaskKey;
  } catch { return subtaskKey; }
}

/** Trim long descriptions to a single-clause spoken phrase. */
function shortenForSpeech(s: string, max = 140): string {
  const trimmed = (s ?? "").trim().replace(/\s+/g, " ");
  if (trimmed.length <= max) return trimmed;
  // Cut at sentence boundary if there's one within the budget.
  const cut = trimmed.slice(0, max);
  const lastDot = cut.lastIndexOf(".");
  if (lastDot > max * 0.5) return cut.slice(0, lastDot + 1);
  return cut.replace(/[, ]+$/, "") + "…";
}

interface QueuedNarration { text: string; priority: "normal" | "high" }

/**
 * Emit a narration frame. Throttles per task - at most one normal-
 * priority narration every NARRATION_THROTTLE_MS. High-priority
 * (completion, failure, approval) always emits regardless of throttle
 * but still updates the timer to suppress trailing chatter.
 */
function emitNarration(
  taskId: string,
  conversationId: string | null,
  narration: QueuedNarration,
): void {
  const now = Date.now();
  const last = lastNarratedAt.get(taskId) ?? 0;
  if (narration.priority === "normal" && now - last < NARRATION_THROTTLE_MS) {
    // Throttled - skip silently.
    return;
  }
  lastNarratedAt.set(taskId, now);
  broadcastEvent({
    type: "narrate",
    task_id: taskId,
    data: {
      text: narration.text,
      priority: narration.priority,
      conversation_id: conversationId,
    },
    timestamp: new Date().toISOString(),
  });
  logEvent("info", "narrate", `narrate: ${narration.priority}: ${narration.text.slice(0, 120)}`, {
    metadata: { task_id: taskId, conversation_id: conversationId, priority: narration.priority },
  });
}

async function maybeNarrateApproval(taskId: string, conversationId: string | null): Promise<void> {
  // One-shot DB poll for pending approvals tied to this task's subtasks.
  try {
    const r = await query<{ id: string; tier: number; summary: string }>(
      `SELECT ap.id, ap.tier, ap.summary
       FROM approvals ap
       JOIN subtasks s ON ap.subtask_id = s.id
       WHERE s.task_id = $1 AND ap.status = 'pending'
       ORDER BY ap.created_at`,
      [taskId],
    );
    for (const row of r.rows) {
      if (narratedApprovalIds.has(row.id)) continue;
      narratedApprovalIds.add(row.id);
      const tierLabel = row.tier === 3 ? "high-stakes" : row.tier === 2 ? "moderate" : "low-stakes";
      emitNarration(taskId, conversationId, {
        text: `Approval needed - ${tierLabel}: ${shortenForSpeech(row.summary, 120)}. Confirm it in the dashboard approval banner.`,
        priority: "high",
      });
    }
  } catch { /* fire-and-forget; skip on DB hiccup */ }
}

/**
 * Decide whether to narrate an incoming event + emit if so.
 */
async function onEvent(event: { type?: string; task_id?: string; data?: unknown }): Promise<void> {
  if (!event || typeof event !== "object") return;
  const type = String(event.type ?? "");
  const taskId = typeof event.task_id === "string" ? event.task_id : "";
  if (!taskId) return;

  // Skip events for tasks we already know aren't Sandy-fired. Cuts
  // the cost of polling task metadata for every dashboard task event.
  const meta = await getTaskMeta(taskId);
  if (!meta) return;
  if (meta.source !== "sandy_voice") return;

  switch (type) {
    case "task_update": {
      // status=planning is the initial creation - the voice route
      // already spoke an ack ("Sure, I'll dig into that"). Skip.
      return;
    }
    case "subtask_update": {
      const data = (event.data ?? {}) as { subtask_key?: string; status?: string; output_preview?: string };
      const key = String(data.subtask_key ?? "");
      const status = String(data.status ?? "");
      if (!key) return;
      if (status === "executing") {
        const tag = `${taskId}::${key}::started`;
        if (narratedSubtaskStarts.has(tag)) return;
        narratedSubtaskStarts.add(tag);
        const desc = await getSubtaskDescription(taskId, key);
        emitNarration(taskId, meta.conversation_id, {
          text: `Working on: ${shortenForSpeech(desc, 120)}`,
          priority: "normal",
        });
        // Opportunistically check for fresh approvals as the worker
        // begins executing - that's where createApproval fires.
        await maybeNarrateApproval(taskId, meta.conversation_id);
        return;
      }
      // Subtask completions are intermediate - don't narrate each
      // one (would spam). The task_complete event covers the macro
      // milestone. Skip silently.
      return;
    }
    case "task_complete": {
      const data = (event.data ?? {}) as { result_preview?: string };
      const preview = String(data.result_preview ?? "").trim();
      const summary = preview.length > 0
        ? `Done with the ${shortenForSpeech(meta.input_message, 80)}. Result: ${shortenForSpeech(preview, 160)}`
        : `Done with the ${shortenForSpeech(meta.input_message, 80)}.`;
      emitNarration(taskId, meta.conversation_id, { text: summary, priority: "high" });
      await maybeNarrateApproval(taskId, meta.conversation_id);
      // Clean up: drop throttle / subtask cache entries for this task.
      lastNarratedAt.delete(taskId);
      for (const tag of [...narratedSubtaskStarts]) {
        if (tag.startsWith(taskId + "::")) narratedSubtaskStarts.delete(tag);
      }
      return;
    }
    case "task_failed": {
      const data = (event.data ?? {}) as { error?: string };
      const err = String(data.error ?? "unknown error").trim();
      emitNarration(taskId, meta.conversation_id, {
        text: `Couldn't finish the ${shortenForSpeech(meta.input_message, 80)}. ${shortenForSpeech(err, 140)}`,
        priority: "high",
      });
      lastNarratedAt.delete(taskId);
      return;
    }
    default:
      return;
  }
}

let unsubscribe: (() => void) | null = null;

/**
 * One-shot init at server startup. Idempotent - calling twice
 * is a no-op so test setups can re-run.
 */
export function initNarrationBroker(): void {
  if (!NARRATION_ENABLED) {
    logEvent("info", "narrate", "narration broker disabled (SANDY_NARRATION_ENABLED=0)");
    return;
  }
  if (unsubscribe) return;
  unsubscribe = subscribeToEvents((event) => {
    // Don't await - broker work runs in background.
    void onEvent(event as { type?: string; task_id?: string; data?: unknown });
  });
  logEvent("info", "narrate", `narration broker initialized (throttle=${NARRATION_THROTTLE_MS}ms)`);
}

/**
 * Status-on-demand snapshot. Returns a spoken-style summary of the
 * user's currently active tasks. Called from chat-bridge (pipeline)
 * and from the realtime gateways' "what are you working on" branch.
 */
export async function statusSnapshotForVoice(): Promise<string> {
  try {
    // In-flight: planning / executing.
    const inflightR = await query<{ id: string; input_message: string; status: string }>(
      `SELECT id, input_message, status FROM tasks
       WHERE status IN ('planning', 'executing')
       ORDER BY created_at DESC LIMIT 5`,
    );
    const inflight = inflightR.rows;
    // Recent (last hour) completed.
    const doneR = await query<{ id: string; input_message: string; status: string }>(
      `SELECT id, input_message, status FROM tasks
       WHERE status IN ('completed', 'failed')
       AND completed_at > NOW() - INTERVAL '1 hour'
       ORDER BY completed_at DESC LIMIT 3`,
    );
    const done = doneR.rows;
    // Pending approvals.
    const apvR = await query<{ id: string; summary: string; tier: number }>(
      `SELECT id, summary, tier FROM approvals
       WHERE status = 'pending'
       ORDER BY created_at DESC LIMIT 3`,
    );
    const approvals = apvR.rows;

    const parts: string[] = [];
    if (inflight.length === 0 && done.length === 0 && approvals.length === 0) {
      return "Nothing's running right now - I'm idle.";
    }
    // "Is anything running?" is answered first, even when the rest is about finished work or approvals.
    if (inflight.length === 0) parts.push("Nothing's running right now.");
    if (inflight.length > 0) {
      const first = inflight[0];
      // Find the current executing subtask for narrative color.
      let currentSubtask = "";
      try {
        const sr = await query<{ description: string }>(
          `SELECT description FROM subtasks
           WHERE task_id = $1 AND status = 'executing'
           ORDER BY created_at DESC LIMIT 1`,
          [first.id],
        );
        currentSubtask = sr.rows[0]?.description ?? "";
      } catch { /* skip */ }
      const tail = currentSubtask
        ? `currently ${shortenForSpeech(currentSubtask, 100).toLowerCase()}`
        : `status is ${first.status}`;
      if (inflight.length === 1) {
        parts.push(`Still working on "${shortenForSpeech(first.input_message, 80)}" - ${tail}.`);
      } else {
        parts.push(`Running ${inflight.length} tasks. Most recent: "${shortenForSpeech(first.input_message, 60)}" - ${tail}.`);
      }
    }
    if (approvals.length > 0) {
      parts.push(`${approvals.length} approval${approvals.length === 1 ? "" : "s"} pending in the dashboard.`);
    }
    if (done.length > 0) {
      const last = done[0];
      const verb = last.status === "completed" ? "finished" : "failed";
      parts.push(`Last hour, I ${verb} "${shortenForSpeech(last.input_message, 60)}".`);
    }
    return parts.join(" ");
  } catch (e) {
    logEvent("warn", "narrate", `statusSnapshotForVoice failed: ${e instanceof Error ? e.message : String(e)}`);
    return "I can't check the task list right now.";
  }
}

/**
 * Lightweight regex pre-check for status-on-demand. Returns true when
 * the user's utterance looks like a "what are you working on" query
 * regardless of phrasing.
 */
const STATUS_QUERY_RE = /\b(what (are|r) you (working on|doing|building)|status (update|check)?|how('s| is) (it|that) going|are you (done|finished)|where (are )?(we|you at)|progress (so far|update)?|task (status|list))\b/i;

export function isStatusQuery(text: string): boolean {
  if (!text || text.length > 200) return false;
  return STATUS_QUERY_RE.test(text);
}

/**
 * Spoken-activity narration (Piece visual-model+activity). Unlike the
 * task-driven emitNarration above, this is a direct, un-throttled push
 * used by the smart-visual tool loop (chat-bridge) to say short
 * activity lines - "Searching the web…", "Putting the visual
 * together…" - as each distinct tool phase begins. The caller dedupes
 * to one line per phase per turn; the client narration queue applies
 * the mic-RMS gate so Sandy never talks over the operator. Scoped to
 * the conversation so it only speaks in the active overlay.
 */
export function emitVoiceActivity(
  conversationId: string | null,
  text: string,
  priority: "normal" | "high" = "normal",
): void {
  if (!NARRATION_ENABLED) return;
  const trimmed = (text ?? "").trim();
  if (!trimmed) return;
  broadcastEvent({
    type: "narrate",
    task_id: `sandy-activity:${conversationId ?? "live"}`,
    data: { text: trimmed, priority, conversation_id: conversationId },
    timestamp: new Date().toISOString(),
  });
  logEvent("info", "narrate", `voice-activity: ${trimmed.slice(0, 80)}`, {
    metadata: { conversation_id: conversationId, priority, kind: "voice_activity" },
  });
}
