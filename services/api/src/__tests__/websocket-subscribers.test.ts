/**
 * In-process WS subscriber unit tests.
 *
 * Covers:
 *   (a) subscribeToEvents fires synchronously on broadcastEvent
 *   (b) the unsubscribe handle stops further notifications
 *   (c) a subscriber that throws does NOT block other subscribers
 *   (d) _resetWsSubscribers wipes the set (test-only seam)
 *
 * Note: broadcastEvent's WS-server side requires initWebSocket to
 * have been called, but the in-process subscriber path is unaffected
 * by that - `if (wssInstance) broadcast(...)` short-circuits cleanly
 * when wssInstance is null.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

mock.module("../lib/auth.js", {
  namedExports: {
    verifyToken: () => ({ user: "test" }),
    isAuthEnabled: () => false,
  },
})

async function fresh(): Promise<typeof import("../lib/websocket.js")> {
  return import(`../lib/websocket.js?t=${Date.now()}-${Math.random()}`)
}

const sampleEvent = (): import("../types/index.js").WsEvent => ({
  type: "task_phase_changed",
  task_id: "t1",
  data: { newPhase: "execute" },
  timestamp: new Date().toISOString(),
})

test("(a) subscribeToEvents fires synchronously on broadcastEvent", async () => {
  const m = await fresh()
  m._resetWsSubscribers()
  let calls = 0
  m.subscribeToEvents(() => { calls++ })
  m.broadcastEvent(sampleEvent())
  assert.equal(calls, 1)
})

test("(b) unsubscribe handle stops further deliveries", async () => {
  const m = await fresh()
  m._resetWsSubscribers()
  let calls = 0
  const unsub = m.subscribeToEvents(() => { calls++ })
  m.broadcastEvent(sampleEvent())
  unsub()
  m.broadcastEvent(sampleEvent())
  assert.equal(calls, 1)
})

test("(c) subscriber that throws does NOT block siblings", async () => {
  const m = await fresh()
  m._resetWsSubscribers()
  let secondCalls = 0
  m.subscribeToEvents(() => { throw new Error("kaboom") })
  m.subscribeToEvents(() => { secondCalls++ })
  m.broadcastEvent(sampleEvent())
  assert.equal(secondCalls, 1, "second subscriber must still fire")
})

test("(d) _resetWsSubscribers wipes the set", async () => {
  const m = await fresh()
  m._resetWsSubscribers()
  let calls = 0
  m.subscribeToEvents(() => { calls++ })
  m._resetWsSubscribers()
  m.broadcastEvent(sampleEvent())
  assert.equal(calls, 0)
})
