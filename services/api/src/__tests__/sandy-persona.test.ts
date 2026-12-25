/**
 * Sandy persona - Behavior 9: realtime persona acknowledges visuals
 * are prepared by the side panel and NEVER claims/refuses rendering;
 * pipeline persona is unchanged (no realtime suffix appended).
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => { /* swallow */ } },
})

const { getSandyPersona, getSandyRealtimePersona } =
  await import("../lib/voice/persona.js")

test("realtime persona = base persona + suffix (suffix is appended)", () => {
  const base = getSandyPersona()
  const realtime = getSandyRealtimePersona()
  assert.ok(realtime.startsWith(base), "realtime persona must start with the base persona")
  assert.ok(realtime.length > base.length, "realtime persona must add the suffix")
})

test("realtime suffix tells the model the side panel renders visuals", () => {
  const realtime = getSandyRealtimePersona()
  assert.match(realtime, /side panel/i)
})

test("realtime suffix forbids claiming/refusing rendering", () => {
  const realtime = getSandyRealtimePersona()
  // Softened wording: must instruct NEVER claim + NEVER refuse.
  assert.match(realtime, /NEVER claim YOU rendered/i)
  assert.match(realtime, /NEVER refuse/i)
})

test("realtime suffix does NOT carry the old 'not available on this voice' refusal", () => {
  const realtime = getSandyRealtimePersona()
  // The OLD persona said "visual rendering isn't available on this voice yet".
  // The softened one explicitly says they ARE available via the side panel.
  assert.equal(
    /rendering isn't available on this voice yet/i.test(realtime),
    false,
    "old refusal language must be gone",
  )
})

test("pipeline persona (getSandyPersona) is unchanged - no realtime suffix", () => {
  const base = getSandyPersona()
  // The realtime-only "side panel" framing must not leak into the
  // pipeline persona (chat-bridge renders visuals synchronously).
  assert.equal(/separate visual layer that prepares/i.test(base), false)
})

test("base persona establishes Sandy identity", () => {
  const base = getSandyPersona()
  assert.match(base, /Sandy/)
})
