/**
 * Tasks route tests (services/api/src/routes/tasks.ts).
 *
 * Harness mirrors wallets-routes.test.ts / lifecycle-routes.test.ts: mount the
 * Router on a bare Express app, hit it with native fetch on a random port.
 * Mocks db.js (in-memory SQL-matching fake) plus every I/O dependency the
 * route pulls in (queue, orchestrator, executor, websocket, logger, trace,
 * messages, workflows/event-trigger-fire). Uses the REAL validation.js (pure)
 * so UUID_REGEX is exercised for free.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface TaskRow {
  id: string
  status: string
  is_orchestrated: boolean
  input_message: string
  plan: unknown
  result: string | null
  model_used: string | null
  error_details: Record<string, unknown> | null
  cost_usd: number | null
  latency_ms: number | null
  assistant_id: string | null
  created_at: string
  completed_at: string | null
}

interface SubtaskRow {
  id: string
  task_id: string
  key: string
  description: string
  assistant_id: string | null
  status: string
  output: string | null
  depends_on: string[]
  latency_ms: number | null
  slug: string | null
}

interface ConversationRow { id: string; title: string }
interface MessageRow { id: string; conversation_id: string; content: string; task_id: string | null }
interface ApprovalRow {
  id: string; subtask_id: string; tier: number; category: string;
  summary: string; pin_required: boolean; status: string
}
interface AssistantRow { id: string; slug: string; name: string; enabled: boolean }

function makeTask(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    status: "completed",
    is_orchestrated: false,
    input_message: "hello",
    plan: null,
    result: "done",
    model_used: "gpt-4",
    error_details: null,
    cost_usd: null,
    latency_ms: 100,
    assistant_id: null,
    created_at: "2026-05-01T00:00:00Z",
    completed_at: "2026-05-01T01:00:00Z",
    ...over,
  }
}

const db = {
  tasks: [] as TaskRow[],
  subtasks: [] as SubtaskRow[],
  conversations: [] as ConversationRow[],
  messages: [] as MessageRow[],
  approvals: [] as ApprovalRow[],
  assistants: [] as AssistantRow[],
  throwNext: false,
}

// ── db.js fake ───────────────────────────────────────────────────────────────
mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── processPlan: assistants (enabled) ──────────────────────────────
      if (s.startsWith("SELECT id, name, slug, description, model, is_default, enabled, routing_tier FROM assistants")) {
        return { rows: db.assistants.filter((a) => a.enabled) }
      }
      if (s.startsWith("SELECT slug, id FROM assistants WHERE enabled = true")) {
        return { rows: db.assistants.filter((a) => a.enabled).map((a) => ({ slug: a.slug, id: a.id })) }
      }
      // ── processPlan: conversation history ──────────────────────────────
      if (s.startsWith("SELECT role, content FROM messages WHERE conversation_id")) {
        return { rows: [] }
      }
      if (s.startsWith("UPDATE tasks SET plan =")) return { rows: [] }
      if (s.startsWith("INSERT INTO subtasks")) {
        const [taskId, key, description, assistantId, dependsOn] =
          params as [string, string, string, string | null, string[]]
        db.subtasks.push({
          id: `sub-${db.subtasks.length + 1}`, task_id: taskId, key, description,
          assistant_id: assistantId, status: "pending", output: null,
          depends_on: dependsOn ?? [], latency_ms: null, slug: null,
        })
        return { rows: [] }
      }
      if (s.startsWith("UPDATE tasks SET status = 'executing'")) return { rows: [] }
      if (s.startsWith("UPDATE tasks SET status = 'failed'")) return { rows: [] }

      // ── POST /v1/tasks ─────────────────────────────────────────────────
      if (s.startsWith("SELECT id FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.conversations.filter((c) => c.id === id).map((c) => ({ id: c.id })) }
      }
      if (s.startsWith("UPDATE conversations SET updated_at")) return { rows: [] }
      if (s.startsWith("INSERT INTO conversations")) {
        const [title] = params as [string]
        const row: ConversationRow = { id: `conv-${db.conversations.length + 1}`, title }
        db.conversations.push(row)
        return { rows: [{ id: row.id }] }
      }
      if (s.startsWith("INSERT INTO tasks (status, input_message, is_orchestrated)")) {
        const [input] = params as [string]
        const row = makeTask({
          id: `task-${db.tasks.length + 1}`, status: "planning",
          is_orchestrated: true, input_message: input, result: null,
          model_used: null, completed_at: null,
        })
        db.tasks.push(row)
        return { rows: [{ id: row.id }] }
      }
      if (s.startsWith("UPDATE messages SET task_id")) return { rows: [] }

      // ── GET /v1/tasks/:id ──────────────────────────────────────────────
      if (s.startsWith("SELECT id, status, is_orchestrated, input_message, plan, result, model_used, error_details, created_at, completed_at FROM tasks WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.tasks.filter((t) => t.id === id) }
      }
      if (s.includes("FROM subtasks s") && s.includes("LEFT JOIN assistants a") && s.includes("WHERE s.task_id = $1")) {
        const [taskId] = params as [string]
        return { rows: db.subtasks.filter((st) => st.task_id === taskId) }
      }
      if (s.includes("FROM approvals ap") && s.includes("JOIN subtasks s")) {
        const [taskId] = params as [string]
        const subIds = new Set(db.subtasks.filter((st) => st.task_id === taskId).map((st) => st.id))
        const rows = db.approvals
          .filter((ap) => subIds.has(ap.subtask_id) && ap.status === "pending")
          .map((ap) => ({ id: ap.id, tier: ap.tier, category: ap.category, summary: ap.summary, pin_required: ap.pin_required }))
        return { rows: rows.slice(0, 1) }
      }
      if (s.startsWith("SELECT DISTINCT conversation_id FROM messages WHERE task_id = $1")) {
        const [taskId] = params as [string]
        const m = db.messages.find((x) => x.task_id === taskId)
        return { rows: m ? [{ conversation_id: m.conversation_id }] : [] }
      }

      // ── GET /v1/tasks (list) ───────────────────────────────────────────
      if (s.includes("FROM tasks t") && s.includes("LEFT JOIN assistants a") && s.includes("ORDER BY t.created_at DESC")) {
        const [limit, offset] = params as [number, number]
        const rows = db.tasks
          .slice()
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(offset, offset + limit)
          .map((t) => ({
            id: t.id, status: t.status, is_orchestrated: t.is_orchestrated,
            input_message: t.input_message, created_at: t.created_at, completed_at: t.completed_at,
            model_used: t.model_used, cost_usd: t.cost_usd, latency_ms: t.latency_ms,
            assistant_slug: null,
          }))
        return { rows }
      }
      if (s.startsWith("SELECT COUNT(*) as count FROM tasks")) {
        return { rows: [{ count: String(db.tasks.length) }] }
      }

      // ── PATCH /v1/tasks/:id/status ─────────────────────────────────────
      if (s.startsWith("UPDATE tasks SET status = $1") && s.includes("RETURNING id, status")) {
        const [status] = params as [string]
        const id = params[params.length - 1] as string
        const t = db.tasks.find((x) => x.id === id)
        if (!t) return { rows: [] }
        t.status = status
        return { rows: [{ id: t.id, status: t.status }] }
      }

      return { rows: [] }
    },
  },
})

// ── queue.js ─────────────────────────────────────────────────────────────────
const queuedJobs: Array<{ name: string; data: unknown }> = []
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      add: async (name: string, data: unknown) => { queuedJobs.push({ name, data }); return { id: `job-${queuedJobs.length}` } },
    },
    kairosQueue: { add: async () => ({ id: "k" }) },
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
  },
})

// ── orchestrator.js ──────────────────────────────────────────────────────────
mock.module("../lib/orchestrator.js", {
  namedExports: {
    generatePlan: async () => ({
      subtasks: [
        { key: "a", description: "do a", assistant: "alpha", depends_on: [] },
        { key: "b", description: "do b", assistant: "ghost", depends_on: ["a"] },
      ],
    }),
  },
})

// ── executor.js ──────────────────────────────────────────────────────────────
mock.module("../lib/executor.js", {
  namedExports: {
    getReadySubtasks: async (taskId: string) =>
      db.subtasks.filter((st) => st.task_id === taskId && st.status === "pending"),
  },
})

// ── websocket.js ─────────────────────────────────────────────────────────────
const wsEvents: Array<{ type: string; task_id: string; data: unknown }> = []
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (e: { type: string; task_id: string; data: unknown }) => {
      wsEvents.push({ type: e.type, task_id: e.task_id, data: e.data })
    },
    initWebSocket: () => null,
  },
})

// ── logger.js ────────────────────────────────────────────────────────────────
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

// ── trace.js ─────────────────────────────────────────────────────────────────
let nextTrace: unknown = null
let traceThrows = false
mock.module("../lib/observability/trace.js", {
  namedExports: {
    getTaskTrace: async () => {
      if (traceThrows) throw new Error("trace boom")
      return nextTrace
    },
  },
})

// ── messages.js (dynamic import) ─────────────────────────────────────────────
const insertedMessages: Array<{ conversation_id: string; role: string; content: string }> = []
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (m: { conversation_id: string; role: string; content: string }) => {
      insertedMessages.push(m)
      const row: MessageRow = { id: `msg-${db.messages.length + 1}`, conversation_id: m.conversation_id, content: m.content, task_id: null }
      db.messages.push(row)
      return row
    },
  },
})

// ── workflows/event-trigger-fire.js (dynamic import) ─────────────────────────
const emittedEvents: Array<{ type: string; payload: unknown }> = []
mock.module("../lib/workflows/event-trigger-fire.js", {
  namedExports: {
    emitProjectEvent: async (type: string, payload: unknown) => { emittedEvents.push({ type, payload }) },
  },
})

// ── Build app + listener ─────────────────────────────────────────────────────
async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const tasks = (await import(`../routes/tasks.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(tasks)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.tasks = []; db.subtasks = []; db.conversations = []; db.messages = []
  db.approvals = []; db.assistants = []; db.throwNext = false
  queuedJobs.length = 0; wsEvents.length = 0; insertedMessages.length = 0; emittedEvents.length = 0
  nextTrace = null; traceThrows = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const CONV_ID = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ── POST /v1/tasks ────────────────────────────────────────────────────────────
test("POST /v1/tasks - missing message → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, j({}))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, j({ message: "   " }))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, j({ message: 123 }))).status, 400)
  } finally { await close() }
})

test("POST /v1/tasks - message too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "x".repeat(50001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/tasks - invalid conversation_id uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "hi", conversation_id: BAD }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/tasks - conversation_id not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "hi", conversation_id: CONV_ID }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/tasks - new conversation → 202 + processPlan side effects", async () => {
  reset()
  db.assistants.push({ id: "ast-1", slug: "alpha", name: "Alpha", enabled: true })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "build me a thing" }))
    assert.equal(res.status, 202)
    const body = await res.json() as { task_id: string; status: string; conversation_id: string; message: string }
    assert.equal(body.status, "planning")
    assert.ok(body.task_id)
    assert.ok(body.conversation_id)
    assert.equal(db.tasks.length, 1)
    assert.equal(db.conversations.length, 1)
    assert.equal(insertedMessages.length, 1)
    // task_update planning event fired synchronously before response
    assert.ok(wsEvents.some((e) => e.type === "task_update"))
    // Allow the fire-and-forget processPlan to run.
    await sleep(50)
    assert.equal(db.subtasks.length, 2, "processPlan inserted 2 subtasks")
    assert.ok(queuedJobs.some((q) => q.name === "execute-subtask"), "ready subtask enqueued")
    assert.ok(wsEvents.some((e) => e.type === "task_update" && (e.data as { status?: string }).status === "executing"))
  } finally { await close() }
})

test("POST /v1/tasks - existing conversation → 202 (reuses conversation)", async () => {
  reset()
  db.conversations.push({ id: CONV_ID, title: "Existing" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "continue please", conversation_id: CONV_ID }))
    assert.equal(res.status, 202)
    const body = await res.json() as { conversation_id: string }
    assert.equal(body.conversation_id, CONV_ID)
    assert.equal(db.conversations.length, 1, "no new conversation created")
    await sleep(50)
  } finally { await close() }
})

test("POST /v1/tasks - db error → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    db.throwNext = true
    const res = await fetch(`${baseUrl}/v1/tasks`, j({ message: "boom" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.ok(body.error)
  } finally { await close() }
})

// ── GET /v1/tasks/:id/trace ────────────────────────────────────────────────────
test("GET /v1/tasks/:id/trace - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks/${BAD}/trace`)).status, 400) } finally { await close() }
})

test("GET /v1/tasks/:id/trace - not found → 404", async () => {
  reset()
  nextTrace = null
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks/${ID}/trace`)).status, 404) } finally { await close() }
})

test("GET /v1/tasks/:id/trace - success → 200", async () => {
  reset()
  nextTrace = { task_id: ID, spans: [] }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/trace`)
    assert.equal(res.status, 200)
    const body = await res.json() as { task_id: string }
    assert.equal(body.task_id, ID)
  } finally { await close() }
})

test("GET /v1/tasks/:id/trace - getTaskTrace throws → 500", async () => {
  reset()
  traceThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/trace`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.ok(body.error)
  } finally { await close() }
})

// ── GET /v1/tasks/:id ──────────────────────────────────────────────────────────
test("GET /v1/tasks/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/tasks/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/tasks/:id - non-orchestrated success → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, is_orchestrated: false }))
  db.messages.push({ id: "m-1", conversation_id: CONV_ID, content: "hi", task_id: ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      id: string; status: string; subtasks: unknown[]; approval_pending: unknown; conversation_id: string
    }
    assert.equal(body.id, ID)
    assert.equal(body.subtasks.length, 0)
    assert.equal(body.approval_pending, null)
    assert.equal(body.conversation_id, CONV_ID)
  } finally { await close() }
})

test("GET /v1/tasks/:id - orchestrated with subtasks + pending approval → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, is_orchestrated: true }))
  db.subtasks.push({
    id: "sub-1", task_id: ID, key: "a", description: "do a", assistant_id: "ast-1",
    status: "completed", output: "ok", depends_on: [], latency_ms: 42, slug: null,
  })
  db.approvals.push({
    id: "ap-1", subtask_id: "sub-1", tier: 2, category: "exec",
    summary: "needs ok", pin_required: true, status: "pending",
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      subtasks: Array<{ assistant_slug: string; depends_on: string[] }>;
      approval_pending: { id: string } | null
    }
    assert.equal(body.subtasks.length, 1)
    assert.equal(body.subtasks[0].assistant_slug, "unknown")
    assert.ok(Array.isArray(body.subtasks[0].depends_on))
    assert.ok(body.approval_pending)
    assert.equal(body.approval_pending!.id, "ap-1")
  } finally { await close() }
})

test("GET /v1/tasks/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks/${ID}`)).status, 500) } finally { await close() }
})

// ── GET /v1/tasks (list) ─────────────────────────────────────────────────────
test("GET /v1/tasks - list with no filters → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, cost_usd: 1.5 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks`)
    assert.equal(res.status, 200)
    const body = await res.json() as { tasks: Array<{ id: string; cost_usd: number | null }>; total: number }
    assert.equal(body.tasks.length, 1)
    assert.equal(body.tasks[0].cost_usd, 1.5)
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/tasks - with all filters → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, status: "completed", is_orchestrated: true }))
  const { baseUrl, close } = await startApp()
  try {
    const qs = "limit=5&offset=0&status=completed&from=2026-01-01&to=2026-12-31&orchestrated=true&assistant=alpha"
    const res = await fetch(`${baseUrl}/v1/tasks?${qs}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { tasks: unknown[]; total: number }
    assert.ok(Array.isArray(body.tasks))
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/tasks - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/tasks`)).status, 500) } finally { await close() }
})

// ── PATCH /v1/tasks/:id/status ──────────────────────────────────────────────────
test("PATCH /v1/tasks/:id/status - invalid id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${BAD}/status`, { ...j({ status: "queued" }), method: "PATCH" })
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - invalid status value → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({ status: "not-a-status" }), method: "PATCH" })
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - missing status → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({}), method: "PATCH" })
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({ status: "queued" }), method: "PATCH" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - success (queued) → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, status: "planning" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({ status: "queued" }), method: "PATCH" })
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; status: string }
    assert.equal(body.status, "queued")
    assert.equal(db.tasks[0].status, "queued")
    assert.equal(emittedEvents.length, 0, "no project event for non-completed status")
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - completed fires emitProjectEvent → 200", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID, status: "executing" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({ status: "completed" }), method: "PATCH" })
    assert.equal(res.status, 200)
    assert.equal(db.tasks[0].status, "completed")
    await sleep(20)
    assert.ok(emittedEvents.some((e) => e.type === "task_completed"), "task_completed event emitted")
  } finally { await close() }
})

test("PATCH /v1/tasks/:id/status - db error → 500", async () => {
  reset()
  db.tasks.push(makeTask({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${ID}/status`, { ...j({ status: "queued" }), method: "PATCH" })
    assert.equal(res.status, 500)
  } finally { await close() }
})
