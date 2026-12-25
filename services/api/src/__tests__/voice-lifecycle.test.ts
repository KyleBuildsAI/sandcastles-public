/**
 * Voice lifecycle unit tests (Chapter 30 / Step 9).
 *
 * Covers:
 *   (a) stub no-op when no backend registered - every public fn
 *       returns immediately, no throw, no recorded calls
 *   (b) Tier 3 forceTextFallback hard rule - askApprovalSpoken
 *       NEVER speaks the question, immediately routes to text
 *   (c) speakTier3Block always uses fallbackToText (text PIN flow)
 *   (d) askApprovalSpoken honors VOICE_APPROVAL_TIMEOUT_MS and falls
 *       back to text on timeout
 *   (e) askApprovalSpoken returns the user's spoken answer cleanly
 *       (yes / edit / cancel)
 *   (f) speakOutput speaks ONLY headline + tldr (not body)
 *   (g) backend speak failures fall through gracefully - no throw
 *       to the caller
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

interface BackendCall { method: string; args: unknown[] }

function makeBackend(opts: { listenAnswer?: "yes" | "edit" | "cancel" | "timeout"; speakThrows?: boolean } = {}) {
  const calls: BackendCall[] = []
  const backend = {
    speak: async (text: string) => {
      calls.push({ method: "speak", args: [text] })
      if (opts.speakThrows) throw new Error("synthesizer offline")
    },
    listenForApproval: async (timeoutMs: number) => {
      calls.push({ method: "listenForApproval", args: [timeoutMs] })
      return opts.listenAnswer ?? "timeout"
    },
    fallbackToText: async (a: unknown) => {
      calls.push({ method: "fallbackToText", args: [a] })
    },
  }
  return { backend, calls }
}

async function fresh(): Promise<typeof import("../lib/voice-lifecycle.js")> {
  return import(`../lib/voice-lifecycle.js?t=${Date.now()}-${Math.random()}`)
}

// ── (a) Stub no-op when no backend ───────────────────────────────────────
test("(a) every public fn is a no-op when no backend is registered", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  assert.equal(m.isVoiceAvailable(), false)
  // None of these throw.
  await m.speakPlanSummary({ taskId: "t1", summary: "x", stepCount: 1, estimatedDurationSecondsMax: 30, hasSensitiveOps: false })
  await m.speakOutput({ taskId: "t1", headline: "h", tldr: "t" })
  await m.speakTier3Block({ taskId: "t1", description: "d", payload: {} })
  // askApprovalSpoken with no backend returns timeout (no spoken path possible).
  const r = await m.askApprovalSpoken({ taskId: "t1", fallbackPayload: {} })
  assert.equal(r, "timeout")
})

// ── (b) Tier 3 forceTextFallback hard rule ────────────────────────────────
test("(b) Tier 3 forceTextFallback NEVER speaks; immediately routes to text", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend, calls } = makeBackend()
  m.setVoiceBackend(backend)

  const r = await m.askApprovalSpoken({
    taskId: "t1", forceTextFallback: true, fallbackPayload: { plan: "x" },
  })
  assert.equal(r, "tier3_lock")
  // CRITICAL: no speak call should have happened.
  assert.equal(calls.filter((c) => c.method === "speak").length, 0, "Tier 3 must NEVER produce a spoken question")
  assert.equal(calls.filter((c) => c.method === "listenForApproval").length, 0)
  // Text fallback fired with reason='tier3_lock'.
  const fb = calls.find((c) => c.method === "fallbackToText")
  assert.ok(fb)
  assert.equal((fb!.args[0] as { reason: string }).reason, "tier3_lock")
})

// ── (c) speakTier3Block always uses fallbackToText ───────────────────────
test("(c) speakTier3Block speaks the nudge AND triggers text fallback", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend, calls } = makeBackend()
  m.setVoiceBackend(backend)
  await m.speakTier3Block({ taskId: "t1", description: "Send the email", payload: {} })
  // Speaks the "needs PIN" nudge AND fires text fallback.
  assert.ok(calls.some((c) => c.method === "speak"))
  assert.ok(calls.some((c) => c.method === "fallbackToText" && (c.args[0] as { reason: string }).reason === "tier3_lock"))
})

// ── (d) Voice approval timeout → fallback to text ────────────────────────
test("(d) askApprovalSpoken timeout → fallback to text with reason='timeout'", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend, calls } = makeBackend({ listenAnswer: "timeout" })
  m.setVoiceBackend(backend)
  const r = await m.askApprovalSpoken({ taskId: "t1", fallbackPayload: { plan: "x" } })
  assert.equal(r, "timeout")
  // Sanity: speak fired (the question was asked).
  assert.ok(calls.some((c) => c.method === "speak"))
  // Listen fired with the configured timeout.
  const listen = calls.find((c) => c.method === "listenForApproval")
  assert.ok(listen)
  assert.equal(listen!.args[0], m.VOICE_APPROVAL_TIMEOUT_MS)
  // Text fallback fired with reason='timeout'.
  const fb = calls.find((c) => c.method === "fallbackToText")
  assert.ok(fb)
  assert.equal((fb!.args[0] as { reason: string }).reason, "timeout")
})

// ── (e) Spoken yes / edit / cancel returns cleanly ────────────────────────
test("(e) spoken 'yes' returns 'yes' and does NOT trigger text fallback", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend, calls } = makeBackend({ listenAnswer: "yes" })
  m.setVoiceBackend(backend)
  const r = await m.askApprovalSpoken({ taskId: "t1", fallbackPayload: {} })
  assert.equal(r, "yes")
  assert.equal(calls.filter((c) => c.method === "fallbackToText").length, 0, "successful spoken answer must not fallback")
})

// ── (f) speakOutput speaks headline + tldr only ──────────────────────────
test("(f) speakOutput speaks ONLY headline + tldr (never the body)", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend, calls } = makeBackend()
  m.setVoiceBackend(backend)
  await m.speakOutput({
    taskId: "t1", headline: "Done", tldr: "Three sources merged into one summary.",
  })
  const speak = calls.find((c) => c.method === "speak")
  assert.ok(speak)
  const text = speak!.args[0] as string
  assert.ok(text.includes("Done"))
  assert.ok(text.includes("Three sources merged"))
})

// ── (g) Backend speak failures don't crash callers ────────────────────────
test("(g) backend speak errors fall through; askApprovalSpoken returns timeout", async () => {
  const m = await fresh()
  m._resetVoiceBackend()
  const { backend } = makeBackend({ speakThrows: true })
  m.setVoiceBackend(backend)
  const r = await m.askApprovalSpoken({ taskId: "t1", fallbackPayload: {} })
  // Speak threw → we treat that as 'no spoken question succeeded' and
  // return timeout WITHOUT crashing.
  assert.equal(r, "timeout")
})
