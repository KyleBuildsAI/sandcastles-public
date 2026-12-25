/**
 * Chapter 30 - Telegram four-message-budget driver.
 *
 * §A.6 says: every SandCastles task in Telegram produces at most four
 * messages - Slot 1 (Plan/Status, edited in place), Slot 2 (Permission
 * prompt, only if needed), Slot 3 (Output), optional Slot 4
 * (Followup). The bot is a dumb relay; all routing happens through
 * the API. This module owns:
 *
 *   - Slot 1 lifecycle: post the Plan Card, edit to Todo on approve,
 *     edit to "Task complete in {N}s, ${cost}" footer on done.
 *   - Slot 2 lifecycle: emit a permission prompt with the four scope
 *     buttons (or PIN-reply for Tier 3) and edit to "✓ <choice>"
 *     after the user taps. Disappears after resolution per §A.6.
 *   - Slot 3 lifecycle: post Headline + TL;DR + Body. Files attached
 *     as documents (Markdown for >4096-char bodies).
 *   - Slot 4 lifecycle: optional follow-up keyboard.
 *
 * Edit throttle: at most one editMessageText per slot per 3-5s
 * (configurable via TG_LIFECYCLE_EDIT_THROTTLE_MS, default 3500).
 *
 * Tracking is in-memory keyed by taskId. The 4-message budget is
 * enforced by a counter on the per-task struct; any attempt to send a
 * 5th is logged and dropped.
 */
import type { Telegraf } from "telegraf"
import { logEvent } from "./observability/logger.js"

const EDIT_THROTTLE_MS = parseInt(process.env.TG_LIFECYCLE_EDIT_THROTTLE_MS ?? "3500", 10)
const MAX_MESSAGES_PER_TASK = 4
const TELEGRAM_BODY_LIMIT = 4096

// Track per-task state in memory. The bot resets on container restart;
// in-flight tasks lose their lifecycle state, which is fine - they fall
// back to the dashboard for review.
interface TaskLifecycleState {
  chatId: number
  /** Slot 1 - Plan/Status, edited in place. */
  slot1MessageId: number | null
  /** Slot 2 - current permission-prompt message (cleared on resolve). */
  slot2MessageId: number | null
  /** Slot 3 - output message. */
  slot3MessageId: number | null
  /** Slot 4 - optional followup. */
  slot4MessageId: number | null
  /** Total messages sent for this task. Hard-capped at 4. */
  messageCount: number
  /** Last edit timestamp on Slot 1, for throttling. */
  slot1LastEditAt: number
  /** Last text we wrote to Slot 1 - short-circuit identical edits. */
  slot1LastText: string
  startedAt: number
}

const taskStates = new Map<string, TaskLifecycleState>()

/** Test seam - clear the in-memory state. */
export function _resetTelegramLifecycle(): void {
  taskStates.clear()
  taskToChat.clear()
}

/** Wipe state for one task (call on terminal task transition). */
export function clearTaskState(taskId: string): void {
  taskStates.delete(taskId)
}

/**
 * Integration seam: caller already posted a message that should
 * count as Slot 1 (e.g. the /task command's seeded "Planning…"
 * message). Registers the message id, consumes one of the four
 * budget slots, and from this point onward editTodoSlot1 /
 * finalizeSlot1 will edit THIS message rather than expect Slot 1
 * to come from postPlanSlot1.
 *
 * Returns false (and logs) if the budget is already exhausted,
 * matching the contract for postPlanSlot1.
 */
export function _registerExternalSlot1(taskId: string, chatId: number, messageId: number): boolean {
  const state = getOrCreateState(taskId, chatId)
  if (!consumeBudget(state, 1)) return false
  state.slot1MessageId = messageId
  return true
}

// ── Task → chatId registry (for Slot 2/4 in-process WS subscribers) ──────
//
// The bot's Slot-2 (permission prompt) and Slot-4 (followup) flows
// react to in-process WS events that carry only a taskId. They need
// to know which Telegram chat to post to. The /task command path
// registers the mapping when it creates the task; the subscriber
// reads from it. Mapping is wiped on terminal task transitions.
const taskToChat = new Map<string, number>()

export function registerTaskChat(taskId: string, chatId: number): void {
  taskToChat.set(taskId, chatId)
}

export function getTaskChat(taskId: string): number | undefined {
  return taskToChat.get(taskId)
}

export function unregisterTaskChat(taskId: string): void {
  taskToChat.delete(taskId)
}

interface SendBudgetedOpts {
  taskId: string
  /** Slot the message is being sent to. Used only for tracking. */
  slot: 1 | 2 | 3 | 4
}

/**
 * Try to consume a message from the per-task budget. Returns true if
 * the send is allowed; false (with a logged warning) when the cap is
 * exceeded. Slot updates that EDIT an existing message do NOT consume
 * budget - only NEW messages do.
 */
function consumeBudget(state: TaskLifecycleState, slot: 1 | 2 | 3 | 4): boolean {
  if (state.messageCount >= MAX_MESSAGES_PER_TASK) {
    logEvent("warn", "telegram_lifecycle", "4-message budget exhausted; dropping send", {
      metadata: { slot, count: state.messageCount },
    })
    return false
  }
  state.messageCount += 1
  return true
}

function getOrCreateState(taskId: string, chatId: number): TaskLifecycleState {
  let state = taskStates.get(taskId)
  if (!state) {
    state = {
      chatId,
      slot1MessageId: null, slot2MessageId: null, slot3MessageId: null, slot4MessageId: null,
      messageCount: 0, slot1LastEditAt: 0, slot1LastText: "", startedAt: Date.now(),
    }
    taskStates.set(taskId, state)
  }
  return state
}

// ── Slot 1 - Plan / Status ────────────────────────────────────────────────

export async function postPlanSlot1(
  telegram: Telegraf["telegram"],
  taskId: string,
  chatId: number,
  planCard: {
    summary: string;
    estimated_cost_min: number; estimated_cost_max: number;
    estimated_duration_seconds_min: number; estimated_duration_seconds_max: number;
    steps: Array<{ description: string }>;
    sensitive_operations: Array<{ tier: number; category: string }>;
  },
): Promise<number | null> {
  const state = getOrCreateState(taskId, chatId)
  if (!consumeBudget(state, 1)) return null

  const tier3 = planCard.sensitive_operations.filter((s) => s.tier === 3)
  const summaryLines = [
    `📋 *Plan* - ${planCard.summary}`,
    "",
    `💰 \`$${Number(planCard.estimated_cost_min).toFixed(4)} - $${Number(planCard.estimated_cost_max).toFixed(4)}\`  ⏱ \`${planCard.estimated_duration_seconds_min}-${planCard.estimated_duration_seconds_max}s\``,
    "",
    `*Steps* (${planCard.steps.length})`,
    ...planCard.steps.slice(0, 8).map((s, i) => `${i + 1}. ${s.description}`),
    planCard.steps.length > 8 ? `…and ${planCard.steps.length - 8} more` : "",
    "",
  ].filter(Boolean)
  if (tier3.length > 0) {
    summaryLines.push(`⚠️ ${tier3.length} Tier 3 step${tier3.length > 1 ? "s" : ""} - PIN required at execute time`)
  }

  try {
    const msg = await telegram.sendMessage(chatId, summaryLines.join("\n"), {
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Approve",  callback_data: `pc_approve:${taskId}` },
          { text: "✏️ Edit",     callback_data: `pc_edit:${taskId}` },
          { text: "✖ Cancel",    callback_data: `pc_reject:${taskId}` },
        ]],
      },
      parse_mode: "Markdown",
    } as never)
    state.slot1MessageId = msg.message_id
    state.slot1LastText = summaryLines.join("\n")
    return msg.message_id
  } catch (err) {
    logEvent("warn", "telegram_lifecycle", `slot 1 send failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    return null
  }
}

/**
 * Edit Slot 1 to show the live Todo. Throttled to once every
 * EDIT_THROTTLE_MS per task. No-ops when the message body would be
 * identical to the previous edit (saves a Telegram API call AND
 * avoids the "message is not modified" 400).
 */
export async function editTodoSlot1(
  telegram: Telegraf["telegram"],
  taskId: string,
  steps: Array<{ description: string; status: "pending" | "in_progress" | "completed" | "failed" }>,
): Promise<void> {
  const state = taskStates.get(taskId)
  if (!state || state.slot1MessageId === null) return
  const now = Date.now()
  if (now - state.slot1LastEditAt < EDIT_THROTTLE_MS) return

  const STATUS_EMOJI: Record<string, string> = {
    pending: "⏳", in_progress: "🔧", completed: "✅", failed: "❌",
  }
  const lines = [
    `🔧 *In progress*`,
    "",
    ...steps.slice(0, 12).map((s) => `${STATUS_EMOJI[s.status]} ${s.description}`),
    steps.length > 12 ? `…and ${steps.length - 12} more` : "",
  ].filter(Boolean)
  const body = lines.join("\n")
  if (body === state.slot1LastText) return

  try {
    await telegram.editMessageText(state.chatId, state.slot1MessageId, undefined, body, { parse_mode: "Markdown" })
    state.slot1LastEditAt = now
    state.slot1LastText = body
  } catch (err) {
    // editMessageText 400 is normal when the body matches; only log on
    // unexpected failure.
    const msg = err instanceof Error ? err.message : String(err)
    if (!msg.includes("message is not modified")) {
      logEvent("warn", "telegram_lifecycle", `slot 1 edit failed: ${msg}`, { taskId })
    }
  }
}

/** Final Slot 1 - all checkmarks + cost/duration footer. */
export async function finalizeSlot1(
  telegram: Telegraf["telegram"],
  taskId: string,
  steps: Array<{ description: string }>,
  durationSeconds: number,
  costUsd: number,
): Promise<void> {
  const state = taskStates.get(taskId)
  if (!state || state.slot1MessageId === null) return
  const lines = [
    `✅ *Task complete*`,
    "",
    ...steps.slice(0, 12).map((s) => `✅ ${s.description}`),
    "",
    `_${durationSeconds}s · $${costUsd.toFixed(4)}_`,
  ]
  try {
    await telegram.editMessageText(state.chatId, state.slot1MessageId, undefined, lines.join("\n"), { parse_mode: "Markdown" })
  } catch {
    // fire-and-forget
  }
}

// ── Slot 2 - Permission prompt ────────────────────────────────────────────

export async function postPermissionSlot2(
  telegram: Telegraf["telegram"],
  taskId: string,
  chatId: number,
  callDescription: string,
  hardLimitTier: 1 | 2 | 3 | undefined,
): Promise<number | null> {
  const state = getOrCreateState(taskId, chatId)
  if (!consumeBudget(state, 2)) return null

  if (hardLimitTier === 3) {
    try {
      const msg = await telegram.sendMessage(chatId,
        `🔒 *Tier 3 - PIN required*\n\n${callDescription}\n\n_Reply to this message with your PIN to proceed._`,
        { parse_mode: "Markdown", reply_markup: { force_reply: true } as never } as never,
      )
      state.slot2MessageId = msg.message_id
      return msg.message_id
    } catch (err) {
      logEvent("warn", "telegram_lifecycle", `slot 2 (tier 3) send failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
      return null
    }
  }

  try {
    const msg = await telegram.sendMessage(chatId,
      `🔐 *Permission needed*\n\n${callDescription}`,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [[
            { text: "Once",    callback_data: `tr_once:${taskId}` },
            { text: "Task",    callback_data: `tr_task:${taskId}` },
            { text: "Project", callback_data: `tr_project:${taskId}` },
            { text: "Always",  callback_data: `tr_always:${taskId}` },
            { text: "Deny",    callback_data: `tr_deny:${taskId}` },
          ]],
        },
      } as never,
    )
    state.slot2MessageId = msg.message_id
    return msg.message_id
  } catch (err) {
    logEvent("warn", "telegram_lifecycle", `slot 2 send failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    return null
  }
}

/** Edit Slot 2 to "✓ <choice>" and clear the inline keyboard. §A.6
 *  says permission prompts disappear (or collapse) after resolution.
 *  We keep the message but drop the keyboard so the chat stays clean. */
export async function resolveSlot2(
  telegram: Telegraf["telegram"],
  taskId: string,
  choice: string,
): Promise<void> {
  const state = taskStates.get(taskId)
  if (!state || state.slot2MessageId === null) return
  try {
    await telegram.editMessageText(state.chatId, state.slot2MessageId, undefined,
      `✓ ${choice}`,
      { reply_markup: { inline_keyboard: [] } as never } as never,
    )
  } catch {
    // fire-and-forget
  }
  state.slot2MessageId = null
}

// ── Slot 3 - Output ───────────────────────────────────────────────────────

export async function postOutputSlot3(
  telegram: Telegraf["telegram"],
  taskId: string,
  chatId: number,
  output: { headline: string; tldr: string; body: string; sources?: string[] },
): Promise<number | null> {
  const state = getOrCreateState(taskId, chatId)
  if (!consumeBudget(state, 3)) return null

  // §A.6: outputs over 4096 chars → TL;DR in primary message + full
  // body as a Markdown attachment. We compute the boundary against
  // the full message length (headline + tldr + body) rather than just
  // body, since Telegram counts everything together.
  const sourcesText = output.sources && output.sources.length > 0
    ? "\n\n*Sources*\n" + output.sources.map((s, i) => `${i + 1}. ${s}`).join("\n")
    : ""
  const fullMessage = `*${output.headline}*\n\n${output.tldr}\n\n${output.body}${sourcesText}`

  if (fullMessage.length <= TELEGRAM_BODY_LIMIT) {
    try {
      const msg = await telegram.sendMessage(chatId, fullMessage, { parse_mode: "Markdown" })
      state.slot3MessageId = msg.message_id
      return msg.message_id
    } catch (err) {
      logEvent("warn", "telegram_lifecycle", `slot 3 send failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
      return null
    }
  }

  // Long-output path: send TL;DR + sources in the message text, ship
  // full body as a Markdown document attachment in the SAME send
  // (sendDocument with caption). This stays within Slot 3's single
  // budget allocation.
  const caption = `*${output.headline}*\n\n${output.tldr}${sourcesText}\n\n_(full body attached as Markdown - too long for Telegram)_`
  try {
    const msg = await telegram.sendDocument(chatId,
      { source: Buffer.from(output.body, "utf-8"), filename: `task-${taskId.slice(0, 8)}.md` } as never,
      { caption, parse_mode: "Markdown" } as never,
    )
    state.slot3MessageId = msg.message_id
    return msg.message_id
  } catch (err) {
    logEvent("warn", "telegram_lifecycle", `slot 3 sendDocument failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    return null
  }
}

// ── Slot 4 - Followup ─────────────────────────────────────────────────────

export async function postFollowupSlot4(
  telegram: Telegraf["telegram"],
  taskId: string,
  chatId: number,
  followups: string[],
): Promise<number | null> {
  if (followups.length === 0) return null
  const state = getOrCreateState(taskId, chatId)
  if (!consumeBudget(state, 4)) return null

  const buttons = followups.slice(0, 6).map((text) => [{
    text: text.length > 40 ? text.slice(0, 37) + "…" : text,
    // Tap → bot routes the literal text as the next /task input.
    callback_data: `fu:${taskId}`,
  }])

  try {
    const msg = await telegram.sendMessage(chatId,
      "💡 *Suggested follow-ups*",
      { parse_mode: "Markdown", reply_markup: { inline_keyboard: buttons } as never } as never,
    )
    state.slot4MessageId = msg.message_id
    return msg.message_id
  } catch (err) {
    logEvent("warn", "telegram_lifecycle", `slot 4 send failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    return null
  }
}

// ── Test/inspection seam ──────────────────────────────────────────────────

export const _testing = {
  getState: (taskId: string): TaskLifecycleState | undefined => taskStates.get(taskId),
  MAX_MESSAGES_PER_TASK,
  TELEGRAM_BODY_LIMIT,
}
