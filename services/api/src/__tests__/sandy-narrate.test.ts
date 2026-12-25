/**
 * Sandy narration broker + status-on-demand - Behaviors 7 & 8.
 *
 * Mocks db.query, websocket (subscribe capture + broadcast capture),
 * logger. Never hits Postgres / WS. Imports narrate.js ONCE (no cache
 * busting) so coverage aggregates on a single module instance; tests
 * isolate via UNIQUE task ids so the broker's per-task throttle +
 * dedupe Sets don't cross-contaminate.
 */
import { test, mock, beforeEach } from "node:test"
import assert from "node:assert/strict"

type Row = Record<string, unknown>
let queryHandler: (sql: string, params?: unknown[]) => { rows: Row[] } = () => ({ rows: [] })
mock.module("../lib/db.js", {
  namedExports: { query: async (sql: string, params?: unknown[]) => queryHandler(sql, params) },
})

let capturedSubscriber: ((e: unknown) => void) | null = null
let broadcasts: Array<{ type?: string; task_id?: string; data?: Record<string, unknown> }> = []
mock.module("../lib/websocket.js", {
  namedExports: {
    subscribeToEvents: (cb: (e: unknown) => void) => { capturedSubscriber = cb; return () => {} },
    broadcastEvent: (e: { type?: string; task_id?: string; data?: Record<string, unknown> }) => { broadcasts.push(e) },
  },
})
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } })

const narrate = await import("../lib/voice/narrate.js")
// Single broker init for the whole file; capturedSubscriber is the
// broker's event handler we drive directly.
narrate.initNarrationBroker()

function tick(ms = 40): Promise<void> { return new Promise((r) => setTimeout(r, ms)) }

let idSeq = 0
function uid(prefix: string): string { return `${prefix}-${++idSeq}` }

// Query handler that makes a given task look sandy-voice-sourced.
function sandyVoiceQuery(taskId: string, opts: { subtaskDesc?: string; approvals?: Row[]; input?: string } = {}) {
  return (sql: string): { rows: Row[] } => {
    if (sql.includes("FROM tasks t WHERE t.id")) {
      return { rows: [{ conversation_id: "conv-1", input_message: opts.input ?? "research something big", metadata: null }] }
    }
    if (sql.includes("role = 'system'")) {
      return { rows: [{ content: JSON.stringify({ type: "task_started", task_id: taskId, source: "sandy_voice" }) }] }
    }
    if (sql.includes("FROM subtasks WHERE task_id")) {
      return { rows: [{ description: opts.subtaskDesc ?? "Use web_search to find the latest reviews" }] }
    }
    if (sql.includes("FROM approvals")) {
      return { rows: opts.approvals ?? [] }
    }
    return { rows: [] }
  }
}

beforeEach(() => { broadcasts = [] })

// ── isStatusQuery (Behavior 8a) - pure, no broker ──────────────────

test("isStatusQuery matches documented phrasings", () => {
  for (const probe of [
    "what are you working on", "what are you doing", "status update",
    "how's it going", "how is that going", "are you done",
    "are you finished", "progress update", "task status",
  ]) assert.equal(narrate.isStatusQuery(probe), true, `should match: ${probe}`)
})

test("isStatusQuery rejects non-status utterances", () => {
  for (const probe of ["what's the weather", "draw me a bar chart", "tell me a joke", "find a photo of a cat"])
    assert.equal(narrate.isStatusQuery(probe), false, `should NOT match: ${probe}`)
})

test("isStatusQuery ignores absurdly long input", () => {
  assert.equal(narrate.isStatusQuery("status ".repeat(60)), false)
})

test("isStatusQuery ignores empty input", () => {
  assert.equal(narrate.isStatusQuery(""), false)
})

// ── statusSnapshotForVoice (Behavior 8b) ───────────────────────────

test("statusSnapshotForVoice reports idle when nothing is running", async () => {
  queryHandler = () => ({ rows: [] })
  assert.match(await narrate.statusSnapshotForVoice(), /idle/i)
})

test("statusSnapshotForVoice summarizes a single in-flight task + current subtask", async () => {
  queryHandler = (sql) => {
    if (sql.includes("status IN ('planning', 'executing')"))
      return { rows: [{ id: "t1", input_message: "research the Anker Solix F3800", status: "executing" }] }
    if (sql.includes("status = 'executing'")) return { rows: [{ description: "Use web_search to find reviews" }] }
    return { rows: [] }
  }
  const snap = await narrate.statusSnapshotForVoice()
  assert.match(snap, /still working on/i)
  assert.match(snap, /Anker Solix/i)
})

test("statusSnapshotForVoice handles multiple in-flight tasks", async () => {
  queryHandler = (sql) => {
    if (sql.includes("status IN ('planning', 'executing')"))
      return { rows: [
        { id: "t1", input_message: "task one", status: "executing" },
        { id: "t2", input_message: "task two", status: "planning" },
      ] }
    return { rows: [] }
  }
  assert.match(await narrate.statusSnapshotForVoice(), /Running 2 tasks/i)
})

test("statusSnapshotForVoice surfaces pending approvals + recent completions", async () => {
  queryHandler = (sql) => {
    if (sql.includes("FROM approvals")) return { rows: [{ id: "a1", summary: "send email", tier: 2 }] }
    if (sql.includes("completed_at >")) return { rows: [{ id: "d1", input_message: "old task", status: "completed" }] }
    return { rows: [] }
  }
  const snap = await narrate.statusSnapshotForVoice()
  assert.match(snap, /approval/i)
  assert.match(snap, /finished/i)
})

test("statusSnapshotForVoice degrades gracefully on DB error", async () => {
  queryHandler = () => { throw new Error("db down") }
  assert.match(await narrate.statusSnapshotForVoice(), /can't check/i)
})

// ── Narration broker (Behavior 7) ──────────────────────────────────

test("broker emits 'Working on' for a sandy-voice subtask start", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "search", status: "executing" } })
  await tick()
  const narr = broadcasts.find((b) => b.type === "narrate")
  assert.ok(narr)
  assert.match(String(narr!.data?.text), /Working on/i)
  assert.equal(narr!.data?.priority, "normal")
})

test("broker IGNORES non-sandy-voice tasks", async () => {
  const id = uid("task")
  queryHandler = (sql) => {
    if (sql.includes("FROM tasks t WHERE t.id")) return { rows: [{ conversation_id: "c", input_message: "x", metadata: null }] }
    if (sql.includes("role = 'system'")) return { rows: [] }  // no marker → 'other'
    return { rows: [] }
  }
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "k", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("broker IGNORES events for unknown task ids", async () => {
  queryHandler = (sql) => (sql.includes("FROM tasks t WHERE t.id") ? { rows: [] } : { rows: [] })
  capturedSubscriber!({ type: "subtask_update", task_id: uid("ghost"), data: { subtask_key: "k", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("broker ignores events with no task_id", async () => {
  capturedSubscriber!({ type: "subtask_update", data: { subtask_key: "k", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("broker throttles a second normal narration within 30s", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "a", status: "executing" } })
  await tick()
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "b", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 1)
})

test("high-priority completion bypasses the throttle", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "a", status: "executing" } })
  await tick()
  capturedSubscriber!({ type: "task_complete", task_id: id, data: { result_preview: "All the findings are ready." } })
  await tick()
  const narrations = broadcasts.filter((b) => b.type === "narrate")
  assert.equal(narrations.length, 2)
  const high = narrations.find((n) => n.data?.priority === "high")
  assert.ok(high)
  assert.match(String(high!.data?.text), /Done with/i)
})

test("task_complete with no result_preview still narrates a done line", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id, { input: "make the thing" })
  capturedSubscriber!({ type: "task_complete", task_id: id, data: {} })
  await tick()
  const narr = broadcasts.find((b) => b.type === "narrate")
  assert.ok(narr)
  assert.match(String(narr!.data?.text), /Done with/i)
})

test("broker does NOT narrate trivial subtask completions", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "a", status: "completed", output_preview: "done" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("broker narrates task_failed at high priority", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "task_failed", task_id: id, data: { error: "model timed out" } })
  await tick()
  const narr = broadcasts.find((b) => b.type === "narrate")
  assert.ok(narr)
  assert.equal(narr!.data?.priority, "high")
  assert.match(String(narr!.data?.text), /Couldn't finish/i)
})

test("approval-required emits a high-priority narration once", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id, { approvals: [{ id: uid("ap"), tier: 2, summary: "send an email to Bob" }] })
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "email", status: "executing" } })
  await tick()
  const approvalNarr = broadcasts.filter((b) => b.type === "narrate" && /Approval needed/i.test(String(b.data?.text)))
  assert.equal(approvalNarr.length, 1)
  assert.equal(approvalNarr[0].data?.priority, "high")
})

test("planning event is NOT narrated (ack already spoke)", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "task_update", task_id: id, data: { status: "planning" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("unknown event types are ignored", async () => {
  const id = uid("task")
  queryHandler = sandyVoiceQuery(id)
  capturedSubscriber!({ type: "some_other_event", task_id: id, data: {} })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("initNarrationBroker is idempotent (second call is a no-op)", () => {
  // Already initialized at top; a second call must not throw or
  // re-subscribe.
  narrate.initNarrationBroker()
  assert.ok(capturedSubscriber, "subscriber still captured")
})

test("getTaskMeta DB error is swallowed (no narration, no crash)", async () => {
  const id = uid("task")
  queryHandler = (sql) => {
    if (sql.includes("FROM tasks t WHERE t.id")) throw new Error("db down")
    return { rows: [] }
  }
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "k", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("malformed system marker JSON is skipped (task treated as non-sandy)", async () => {
  const id = uid("task")
  queryHandler = (sql) => {
    if (sql.includes("FROM tasks t WHERE t.id")) return { rows: [{ conversation_id: "c", input_message: "x", metadata: null }] }
    if (sql.includes("role = 'system'")) return { rows: [{ content: "{not valid json" }] }  // parse fails
    return { rows: [] }
  }
  capturedSubscriber!({ type: "subtask_update", task_id: id, data: { subtask_key: "k", status: "executing" } })
  await tick()
  assert.equal(broadcasts.filter((b) => b.type === "narrate").length, 0)
})

test("statusSnapshotForVoice says nothing is running before recent results", async () => {
  queryHandler = (sql) => {
    if (sql.includes("status IN ('completed', 'failed')")) return { rows: [{ id: "t9", input_message: "Fix for Sandy: Maybe gets a greeting", status: "completed" }] }
    return { rows: [] }
  }
  const snap = await narrate.statusSnapshotForVoice()
  assert.match(snap, /^Nothing's running right now\. Last hour, I finished "Fix for Sandy/)
})
