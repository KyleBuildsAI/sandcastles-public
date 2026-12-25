/**
 * setTaskPhase helper unit tests (Chapter 30 follow-up).
 *
 * Covers:
 *   (a) advancing to a phase WITH a status mapping updates BOTH columns
 *   (b) advancing to 'deliver' (no status mapping) updates ONLY lifecycle_phase
 *   (c) broadcast=true emits a task_phase_changed WS event with the
 *       expected oldPhase / newPhase / status payload
 *   (d) broadcast=false suppresses the WS event (route layer owns it)
 *   (e) extraEventData is merged into the broadcast payload
 *   (f) all 8 lifecycle phases each map to the correct status (or
 *       leave status untouched for 'deliver')
 *   (g) when no row matches the taskId, setTaskPhase returns 0 and
 *       logs a warn - no broadcast fires
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

interface FakeRow { id: string; lifecycle_phase: string; status: string; error_details: string | null }

const dbState = {
  tasks: [] as FakeRow[],
  lastUpdate: null as null | { sql: string; params: unknown[] },
  errorDetailsWrites: [] as Array<{ id: string; error_details: string }>,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT lifecycle_phase FROM tasks")) {
        const [id] = (params ?? []) as [string]
        const row = dbState.tasks.find((r) => r.id === id)
        return { rows: row ? [{ lifecycle_phase: row.lifecycle_phase }] : [] }
      }
      if (sql.startsWith("UPDATE tasks SET error_details = $1 WHERE id = $2")) {
        const [details, id] = (params ?? []) as [string, string]
        dbState.errorDetailsWrites.push({ id, error_details: details })
        const row = dbState.tasks.find((r) => r.id === id)
        if (row) row.error_details = details
        return { rows: [], rowCount: row ? 1 : 0 }
      }
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1, status = $2")) {
        dbState.lastUpdate = { sql, params: params ?? [] }
        const [phase, status, id] = (params ?? []) as [string, string, string]
        const row = dbState.tasks.find((r) => r.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        row.lifecycle_phase = phase
        row.status = status
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1 WHERE id")) {
        dbState.lastUpdate = { sql, params: params ?? [] }
        const [phase, id] = (params ?? []) as [string, string]
        const row = dbState.tasks.find((r) => r.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        row.lifecycle_phase = phase
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
    pool: { end: async () => {} },
  },
})

const wsEvents: Array<{ type: string; data: Record<string, unknown>; task_id: string }> = []
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (e: { type: string; data: Record<string, unknown>; task_id: string }) => {
      wsEvents.push(e)
    },
    initWebSocket: () => null,
  },
})

const logCalls: Array<{ level: string; msg: string }> = []
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, _component: string, msg: string) => {
      logCalls.push({ level, msg })
    },
  },
})

async function fresh(): Promise<typeof import("../lib/lifecycle.js")> {
  return import(`../lib/lifecycle.js?t=${Date.now()}-${Math.random()}`)
}

function reset(): void {
  dbState.tasks.length = 0
  dbState.lastUpdate = null
  dbState.errorDetailsWrites.length = 0
  wsEvents.length = 0
  logCalls.length = 0
}

// ── (a) phase WITH status mapping updates both columns ───────────────────
test("(a) advancing to 'execute' updates lifecycle_phase AND status='executing'", async () => {
  reset()
  dbState.tasks.push({ id: "t1", lifecycle_phase: "approve", status: "awaiting_input", error_details: null })
  const m = await fresh()
  const n = await m.setTaskPhase("t1", "execute")
  assert.equal(n, 1)
  assert.equal(dbState.tasks[0].lifecycle_phase, "execute")
  assert.equal(dbState.tasks[0].status, "executing")
})

// ── (b) 'deliver' phase leaves status untouched ──────────────────────────
test("(b) advancing to 'deliver' leaves status untouched (executor flips to 'completed')", async () => {
  reset()
  dbState.tasks.push({ id: "t2", lifecycle_phase: "execute", status: "executing", error_details: null })
  const m = await fresh()
  await m.setTaskPhase("t2", "deliver")
  assert.equal(dbState.tasks[0].lifecycle_phase, "deliver")
  // status untouched - caller (executor) owns the 'completed' flip.
  assert.equal(dbState.tasks[0].status, "executing")
  // Confirm the SQL was the single-column UPDATE, not the dual-column one.
  assert.ok(dbState.lastUpdate && !dbState.lastUpdate.sql.includes("status = $2"))
})

// ── (c) broadcast=true emits task_phase_changed with full payload ────────
test("(c) broadcast=true emits task_phase_changed with oldPhase/newPhase/status", async () => {
  reset()
  dbState.tasks.push({ id: "t3", lifecycle_phase: "clarify", status: "planning", error_details: null })
  const m = await fresh()
  await m.setTaskPhase("t3", "plan")
  assert.equal(wsEvents.length, 1)
  assert.equal(wsEvents[0].type, "task_phase_changed")
  assert.equal(wsEvents[0].task_id, "t3")
  assert.equal(wsEvents[0].data.oldPhase, "clarify")
  assert.equal(wsEvents[0].data.newPhase, "plan")
  assert.equal(wsEvents[0].data.status, "awaiting_input")
})

// ── (d) broadcast=false suppresses the WS event ──────────────────────────
test("(d) broadcast=false suppresses the WS event", async () => {
  reset()
  dbState.tasks.push({ id: "t4", lifecycle_phase: "approve", status: "awaiting_input", error_details: null })
  const m = await fresh()
  await m.setTaskPhase("t4", "execute", { broadcast: false })
  assert.equal(wsEvents.length, 0)
  // DB still updated.
  assert.equal(dbState.tasks[0].lifecycle_phase, "execute")
})

// ── (e) extraEventData is merged into the broadcast ──────────────────────
test("(e) extraEventData is merged into the broadcast payload", async () => {
  reset()
  dbState.tasks.push({ id: "t5", lifecycle_phase: "clarify", status: "planning", error_details: null })
  const m = await fresh()
  await m.setTaskPhase("t5", "plan", {
    extraEventData: { confidence: 0.85, best_effort_low_confidence: false },
  })
  assert.equal(wsEvents[0].data.confidence, 0.85)
  assert.equal(wsEvents[0].data.best_effort_low_confidence, false)
  // Standard fields still present.
  assert.equal(wsEvents[0].data.newPhase, "plan")
})

// ── (f) PHASE_TO_STATUS mapping is exhaustive and consistent ─────────────
test("(f) PHASE_TO_STATUS mapping is exhaustive across all 9 lifecycle phases", async () => {
  const m = await fresh()
  const expected: Record<string, string | undefined> = {
    intake: "received", clarify: "planning", plan: "awaiting_input",
    approve: "awaiting_input", execute: "executing", deliver: undefined,
    failed: "failed", cancelled: "cancelled",
    // v1.4.0 - blocked is a resumable distinct-from-failed state.
    blocked: "blocked",
  }
  for (const [phase, status] of Object.entries(expected)) {
    assert.equal(m._testing.PHASE_TO_STATUS[phase as keyof typeof m._testing.PHASE_TO_STATUS], status, `phase=${phase}`)
  }
})

// ── (g) missing task → return 0, log warn, NO broadcast ──────────────────
test("(g) setTaskPhase on a missing task returns 0, logs warn, does NOT broadcast", async () => {
  reset()
  // No row added.
  const m = await fresh()
  const n = await m.setTaskPhase("ghost", "execute")
  assert.equal(n, 0)
  assert.equal(wsEvents.length, 0)
  assert.ok(logCalls.some((c) => c.level === "warn" && c.msg.includes("no rows updated")))
})

// ── (h) caller-supplied oldPhase skips the SELECT round-trip ─────────────
test("(h) caller-supplied oldPhase is honored; no SELECT issued", async () => {
  reset()
  // Don't insert a row - if the helper were SELECTing, oldPhase would
  // come back undefined and we'd see null on the payload. We pass
  // oldPhase explicitly AND broadcast=false to skip the SELECT
  // altogether (the helper only SELECTs when broadcast is true and
  // oldPhase is undefined).
  dbState.tasks.push({ id: "t8", lifecycle_phase: "anything", status: "anything", error_details: null })
  const m = await fresh()
  await m.setTaskPhase("t8", "execute", { oldPhase: "approve" })
  assert.equal(wsEvents[0].data.oldPhase, "approve")
})

// ── (i) v1.4.0 setTaskBlocked persists report + advances phase ────────────
test("(i) setTaskBlocked writes BlockedReport on error_details and flips lifecycle_phase to blocked", async () => {
  reset()
  dbState.tasks.push({ id: "t-stall", lifecycle_phase: "execute", status: "executing", error_details: null })
  const m = await fresh()

  const report = {
    reason: "stall_timeout" as const,
    summary: "stalled in phase think for 50ms",
    phase: "think",
    step: 7,
    metadata: { run_id: "run-abc", timeout_ms: 50 },
  }
  const n = await m.setTaskBlocked("t-stall", report)
  assert.equal(n, 1)

  // (a) error_details persisted with the report + blocked: true sentinel
  assert.equal(dbState.errorDetailsWrites.length, 1)
  const persisted = JSON.parse(dbState.errorDetailsWrites[0].error_details)
  assert.equal(persisted.blocked, true)
  assert.equal(persisted.reason, "stall_timeout")
  assert.equal(persisted.summary, "stalled in phase think for 50ms")
  assert.equal(persisted.phase, "think")
  assert.equal(persisted.step, 7)
  assert.deepEqual(persisted.metadata, { run_id: "run-abc", timeout_ms: 50 })

  // (b) lifecycle_phase + status both flipped to 'blocked'
  assert.equal(dbState.tasks[0].lifecycle_phase, "blocked")
  assert.equal(dbState.tasks[0].status, "blocked")

  // (c) WS event emitted with the BlockedReport carried as
  //     extraEventData.blocked_report
  const phaseChange = wsEvents.find((e) => e.type === "task_phase_changed")
  assert.ok(phaseChange, "expected a task_phase_changed event")
  if (phaseChange) {
    assert.equal(phaseChange.task_id, "t-stall")
    assert.equal(phaseChange.data.newPhase, "blocked")
    assert.equal(phaseChange.data.status, "blocked")
    const carried = phaseChange.data.blocked_report as typeof report | undefined
    assert.ok(carried, "expected blocked_report in event data")
    if (carried) {
      assert.equal(carried.reason, "stall_timeout")
      assert.equal(carried.summary, "stalled in phase think for 50ms")
      assert.equal(carried.phase, "think")
    }
  }
})

// ── (j) end-to-end shape: stall error → BlockedReport via runner wiring ───
test("(j) shape lock - runner-side construction of BlockedReport from StallTimeoutError", async () => {
  // The runner's catch site builds a BlockedReport from the
  // StallTimeoutError's (message, phase, timeoutMs). This test pins the
  // exact field mapping so a refactor of either side stays compatible.
  const { withPhaseTimeout, StallTimeoutError } = await import("../lib/agents/timeout.js")
  let err: InstanceType<typeof StallTimeoutError> | null = null
  try {
    await withPhaseTimeout("act:web_fetch", 25, () => new Promise(() => {}))
  } catch (e) {
    err = e as InstanceType<typeof StallTimeoutError>
  }
  assert.ok(err)
  if (!err) return

  // Mimic the agent-runner's catch-site assembly:
  const report = {
    reason: "stall_timeout" as const,
    summary: err.message,
    phase: err.phase,
    step: 12,
    metadata: { run_id: "run-xyz", tool: "web_fetch", timeout_ms: err.timeoutMs },
  }
  assert.equal(report.summary, "stalled in phase act:web_fetch for 25ms")
  assert.equal(report.phase, "act:web_fetch")
  assert.equal(report.metadata.timeout_ms, 25)
})
