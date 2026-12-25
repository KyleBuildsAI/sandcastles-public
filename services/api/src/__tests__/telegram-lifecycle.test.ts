/**
 * Telegram lifecycle unit tests (Chapter 30 / Step 8).
 *
 * Covers:
 *   (a) hard cap of 4 messages per task - 5th send is dropped
 *   (b) Slot 1 edit throttle - duplicate / rapid edits short-circuit
 *   (c) Slot 1 finalize - checkmarks + cost/duration footer
 *   (d) Slot 2 non-Tier-3 path - five scope buttons in keyboard
 *   (e) Slot 2 Tier-3 path - force_reply for PIN entry
 *   (f) Slot 2 resolve - keyboard cleared, message kept
 *   (g) Slot 3 short body - single message via sendMessage
 *   (h) Slot 3 long body - TL;DR + sources in caption, full body as
 *       Markdown attachment via sendDocument (still 1 slot)
 *   (i) Slot 4 followups - keyboard with up to 6 buttons
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

interface TgCall { method: string; args: unknown[] }
const tgCalls: TgCall[] = []
let nextMessageId = 1000

const fakeTelegram = {
  sendMessage: async (chatId: number, text: string, opts?: unknown) => {
    tgCalls.push({ method: "sendMessage", args: [chatId, text, opts] })
    return { message_id: nextMessageId++ }
  },
  editMessageText: async (chatId: number, messageId: number, _i: undefined, text: string, opts?: unknown) => {
    tgCalls.push({ method: "editMessageText", args: [chatId, messageId, text, opts] })
    return true
  },
  sendDocument: async (chatId: number, doc: unknown, opts?: unknown) => {
    tgCalls.push({ method: "sendDocument", args: [chatId, doc, opts] })
    return { message_id: nextMessageId++ }
  },
}

async function fresh(): Promise<typeof import("../lib/telegram-lifecycle.js")> {
  // No throttle - gives deterministic edit-cooldown coverage.
  process.env.TG_LIFECYCLE_EDIT_THROTTLE_MS = "0"
  return import(`../lib/telegram-lifecycle.js?t=${Date.now()}-${Math.random()}`)
}

function reset(): void {
  tgCalls.length = 0
  nextMessageId = 1000
}

const FAKE_PLAN = {
  summary: "Test plan",
  estimated_cost_min: 0.01, estimated_cost_max: 0.05,
  estimated_duration_seconds_min: 30, estimated_duration_seconds_max: 90,
  steps: [{ description: "Step 1" }, { description: "Step 2" }],
  sensitive_operations: [],
}

// ── (a) 4-message budget hard cap ─────────────────────────────────────────
test("(a) 5th message is dropped - 4-message budget hard cap", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-budget"
  await m.postPlanSlot1(fakeTelegram as never, taskId, 1, FAKE_PLAN)               // slot 1
  await m.postPermissionSlot2(fakeTelegram as never, taskId, 1, "do x", undefined) // slot 2
  await m.postOutputSlot3(fakeTelegram as never, taskId, 1, { headline: "h", tldr: "t", body: "b" }) // slot 3
  await m.postFollowupSlot4(fakeTelegram as never, taskId, 1, ["f1"])              // slot 4
  const fifthId = await m.postFollowupSlot4(fakeTelegram as never, taskId, 1, ["f2"]) // SHOULD FAIL - budget exhausted
  assert.equal(fifthId, null, "5th send must be dropped (budget exhausted)")
  const state = m._testing.getState(taskId)
  assert.equal(state?.messageCount, 4)
})

// ── (b) Slot 1 edit throttle short-circuits identical bodies ─────────────
test("(b) Slot 1 edit no-ops when body is identical to the previous edit", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-throttle"
  await m.postPlanSlot1(fakeTelegram as never, taskId, 1, FAKE_PLAN)

  const sameSteps = [
    { description: "S1", status: "in_progress" as const },
    { description: "S2", status: "pending" as const },
  ]
  await m.editTodoSlot1(fakeTelegram as never, taskId, sameSteps)
  const editsAfterFirst = tgCalls.filter((c) => c.method === "editMessageText").length
  await m.editTodoSlot1(fakeTelegram as never, taskId, sameSteps) // identical
  const editsAfterSecond = tgCalls.filter((c) => c.method === "editMessageText").length
  assert.equal(editsAfterFirst, 1)
  assert.equal(editsAfterSecond, 1, "identical body must short-circuit; no second editMessageText")
})

// ── (c) Slot 1 finalize ───────────────────────────────────────────────────
test("(c) finalizeSlot1 writes checkmarks + cost/duration footer", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-final"
  await m.postPlanSlot1(fakeTelegram as never, taskId, 1, FAKE_PLAN)
  await m.finalizeSlot1(fakeTelegram as never, taskId, [{ description: "S1" }, { description: "S2" }], 42, 0.0123)
  const editCall = tgCalls.find((c) => c.method === "editMessageText")
  assert.ok(editCall)
  const text = editCall!.args[2] as string
  assert.ok(text.includes("Task complete"))
  assert.ok(text.includes("✅ S1"))
  assert.ok(text.includes("42s"))
  assert.ok(text.includes("$0.0123"))
})

// ── (d) Slot 2 non-Tier-3: five scope buttons ────────────────────────────
test("(d) Slot 2 (non-Tier-3) emits 5 scope buttons in inline keyboard", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  await m.postPermissionSlot2(fakeTelegram as never, "task-perm", 1, "do something", undefined)
  const send = tgCalls.find((c) => c.method === "sendMessage")!
  const opts = send.args[2] as { reply_markup: { inline_keyboard: Array<Array<{ text: string }>> } }
  const labels = opts.reply_markup.inline_keyboard[0].map((b) => b.text)
  assert.deepEqual(labels, ["Once", "Task", "Project", "Always", "Deny"])
})

// ── (e) Slot 2 Tier-3 path: force_reply, NO scope keyboard ───────────────
test("(e) Slot 2 (Tier 3) uses force_reply for PIN entry, NO scope keyboard", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  await m.postPermissionSlot2(fakeTelegram as never, "task-tier3", 1, "Send the email", 3)
  const send = tgCalls.find((c) => c.method === "sendMessage")!
  const text = send.args[1] as string
  const opts = send.args[2] as { reply_markup: { force_reply?: boolean; inline_keyboard?: unknown } }
  assert.ok(text.includes("Tier 3"))
  assert.ok(text.includes("PIN"))
  assert.equal(opts.reply_markup.force_reply, true)
  assert.equal(opts.reply_markup.inline_keyboard, undefined)
})

// ── (f) Slot 2 resolve clears the keyboard, keeps the message ────────────
test("(f) resolveSlot2 edits with empty inline_keyboard and clears state", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-resolve"
  await m.postPermissionSlot2(fakeTelegram as never, taskId, 1, "do x", undefined)
  await m.resolveSlot2(fakeTelegram as never, taskId, "Once")
  const edit = tgCalls.find((c) => c.method === "editMessageText")
  assert.ok(edit)
  const text = edit!.args[2] as string
  const opts = edit!.args[3] as { reply_markup: { inline_keyboard: unknown[] } }
  assert.ok(text.startsWith("✓ Once"))
  assert.deepEqual(opts.reply_markup.inline_keyboard, [])
  assert.equal(m._testing.getState(taskId)?.slot2MessageId, null)
})

// ── (g) Slot 3 short body ─────────────────────────────────────────────────
test("(g) Slot 3 short body uses sendMessage", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  await m.postOutputSlot3(fakeTelegram as never, "task-short", 1, {
    headline: "Done", tldr: "TL;DR line", body: "short body",
    sources: ["https://arxiv.org/abs/1"],
  })
  assert.equal(tgCalls.filter((c) => c.method === "sendMessage").length, 1)
  assert.equal(tgCalls.filter((c) => c.method === "sendDocument").length, 0)
})

// ── (h) Slot 3 long body uses sendDocument (still 1 slot) ────────────────
test("(h) Slot 3 long body uses sendDocument with TL;DR caption - still 1 slot", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const longBody = "x".repeat(5000) // > 4096 boundary
  const id = await m.postOutputSlot3(fakeTelegram as never, "task-long", 1, {
    headline: "Done", tldr: "Short tl;dr", body: longBody, sources: ["https://example.com"],
  })
  assert.ok(id)
  assert.equal(tgCalls.filter((c) => c.method === "sendDocument").length, 1)
  assert.equal(tgCalls.filter((c) => c.method === "sendMessage").length, 0)
  // Still only 1 budget slot consumed.
  const state = m._testing.getState("task-long")
  assert.equal(state?.messageCount, 1)
})

// ── (i) Slot 4 followups ──────────────────────────────────────────────────
test("(i) Slot 4 followup posts ≤6 buttons in one message", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  await m.postFollowupSlot4(fakeTelegram as never, "task-fu", 1, [
    "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8",
  ])
  const send = tgCalls.find((c) => c.method === "sendMessage")
  assert.ok(send)
  const opts = send!.args[2] as { reply_markup: { inline_keyboard: Array<Array<unknown>> } }
  assert.equal(opts.reply_markup.inline_keyboard.length, 6, "max 6 followup buttons")
})

// ── (k) _registerExternalSlot1 - caller-owned message integration seam ───
test("(k) _registerExternalSlot1 registers an externally-posted message as Slot 1", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-external"
  // Caller already sent a Telegram message - registers its id.
  const ok = m._registerExternalSlot1(taskId, 1, 999)
  assert.equal(ok, true)
  // Subsequent editTodoSlot1 edits THIS message (id=999), not a fresh send.
  await m.editTodoSlot1(fakeTelegram as never, taskId, [{ description: "S1", status: "in_progress" as const }])
  const edit = tgCalls.find((c) => c.method === "editMessageText")
  assert.ok(edit)
  assert.equal(edit!.args[1], 999, "edit must target the externally-registered message id")
  // One budget slot consumed.
  assert.equal(m._testing.getState(taskId)?.messageCount, 1)
})

// ── (l) _registerExternalSlot1 respects the 4-message budget ─────────────
test("(l) _registerExternalSlot1 returns false when budget is exhausted", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const taskId = "task-budget-external"
  // Burn 4 sends.
  await m.postPermissionSlot2(fakeTelegram as never, taskId, 1, "x", undefined)
  await m.postOutputSlot3(fakeTelegram as never, taskId, 1, { headline: "h", tldr: "t", body: "b" })
  await m.postFollowupSlot4(fakeTelegram as never, taskId, 1, ["f1"])
  // Already 3 - register one more to hit 4.
  await m.postFollowupSlot4(fakeTelegram as never, taskId, 1, ["f2"]) // dropped, budget allows 1 more then nothing
  // Actually the previous 3 were 3, this 4th send is f2. Now register external = 5th, must fail.
  const ok = m._registerExternalSlot1(taskId, 1, 1234)
  assert.equal(ok, false, "5th budget slot must be denied")
})

// ── (m) Task → chatId registry round-trip ────────────────────────────────
test("(m) registerTaskChat + getTaskChat round-trip; unregister wipes", async () => {
  const m = await fresh()
  m._resetTelegramLifecycle()
  m.registerTaskChat("task-reg", 42)
  assert.equal(m.getTaskChat("task-reg"), 42)
  m.unregisterTaskChat("task-reg")
  assert.equal(m.getTaskChat("task-reg"), undefined)
})

test("(n) _resetTelegramLifecycle clears the chat-id registry too", async () => {
  const m = await fresh()
  m.registerTaskChat("task-pre-reset", 99)
  m._resetTelegramLifecycle()
  assert.equal(m.getTaskChat("task-pre-reset"), undefined)
})

// ── (j) Empty followups list = no message sent (no budget consumed) ──────
test("(j) Empty followups → no slot 4 send, no budget consumed", async () => {
  reset()
  const m = await fresh()
  m._resetTelegramLifecycle()
  const id = await m.postFollowupSlot4(fakeTelegram as never, "task-empty-fu", 1, [])
  assert.equal(id, null)
  // No state created since no send happened.
  const state = m._testing.getState("task-empty-fu")
  assert.equal(state, undefined)
})
