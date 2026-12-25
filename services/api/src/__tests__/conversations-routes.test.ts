/**
 * Conversations route tests (services/api/src/routes/conversations.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), memory/summarizer.js, and messages.js.
 * Uses the REAL validation.js (UUID_REGEX) and context-health.js
 * (computeConversationHealth) so those pure modules are exercised too.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ConversationRow {
  id: string; title: string | null; updated_at: string;
  starred: boolean; starred_at: string | null; project_id: string | null;
}
interface MessageRow {
  id: string; conversation_id: string; role: string; content: string;
  model_used: string | null; created_at: string; assistant_id: string | null;
  privacy_tier: string; task_id: string | null; tool_call_count: number | null;
}
interface AttachmentRow {
  message_id: string; id: string; original_filename: string;
  mime_type: string; size_bytes: string | number; status: string;
}
interface TaskTokenRow { id: string; input_tokens: number | null; output_tokens: number | null }
interface ModelRow { name: string; context_window: number; context_health_overrides: Record<string, unknown> | null }

function makeConversation(over: Partial<ConversationRow> = {}): ConversationRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title: "Hello", updated_at: "2026-05-01T00:00:00Z",
    starred: false, starred_at: null, project_id: null,
    ...over,
  }
}

const db = {
  conversations: [] as ConversationRow[],
  messages: [] as MessageRow[],
  attachments: [] as AttachmentRow[],
  tasks: [] as TaskTokenRow[],
  models: [] as ModelRow[],
  projects: [] as Array<{ id: string; name: string; slug: string }>,
  branchInserts: [] as Array<{ to: string; from: string; limit: number }>,
  throwNext: false,
  convSeq: 0,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/conversations: list ──────────────────────────────────────
      if (s.startsWith("SELECT c.id, c.title") && s.includes("FROM conversations c")) {
        const [limit, offset] = params as [number, number]
        const sorted = [...db.conversations].sort((a, b) => {
          if (a.starred !== b.starred) return a.starred ? -1 : 1
          const sa = a.starred_at ?? ""
          const sb = b.starred_at ?? ""
          if (sa !== sb) return sb.localeCompare(sa)
          return b.updated_at.localeCompare(a.updated_at)
        })
        const page = sorted.slice(offset, offset + limit)
        const rows = page.map((c) => {
          const proj = db.projects.find((p) => p.id === c.project_id)
          return {
            id: c.id, title: c.title, updated_at: c.updated_at,
            starred: c.starred, starred_at: c.starred_at, project_id: c.project_id,
            project_name: proj ? proj.name : null,
            project_slug: proj ? proj.slug : null,
            message_count: String(db.messages.filter((m) => m.conversation_id === c.id).length),
          }
        })
        return { rows }
      }
      if (s.startsWith("SELECT COUNT(*) as count FROM conversations")) {
        return { rows: [{ count: String(db.conversations.length) }] }
      }

      // ── PATCH /v1/conversations/:id ──────────────────────────────────────
      if (s.startsWith("UPDATE conversations SET") && s.includes("RETURNING")) {
        const id = params[params.length - 1] as string
        const conv = db.conversations.find((c) => c.id === id)
        if (!conv) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) {
            const value = params[parseInt(m[2], 10) - 1]
            ;(conv as unknown as Record<string, unknown>)[m[1]] =
              value instanceof Date ? value.toISOString() : value
          }
          // `updated_at = NOW()` (no placeholder) is a no-op for the fake.
        }
        return {
          rows: [{
            id: conv.id, title: conv.title, updated_at: conv.updated_at,
            starred: conv.starred, starred_at: conv.starred_at, project_id: conv.project_id,
          }],
        }
      }

      // ── conversation existence / detail SELECTs ──────────────────────────
      if (s.startsWith("SELECT id FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        const conv = db.conversations.find((c) => c.id === id)
        return { rows: conv ? [{ id: conv.id }] : [] }
      }
      if (s.startsWith("SELECT id, title, project_id FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        const conv = db.conversations.find((c) => c.id === id)
        return { rows: conv ? [{ id: conv.id, title: conv.title, project_id: conv.project_id }] : [] }
      }

      // ── GET messages list (with assistant join) ──────────────────────────
      if (s.startsWith("SELECT m.id, m.role, m.content") && s.includes("FROM messages m")) {
        const [convId] = params as [string]
        const rows = db.messages
          .filter((m) => m.conversation_id === convId)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map((m) => ({
            id: m.id, role: m.role, content: m.content, model_used: m.model_used,
            created_at: m.created_at, assistant_slug: null, privacy_tier: m.privacy_tier,
          }))
        return { rows }
      }

      // ── attachments for messages ─────────────────────────────────────────
      if (s.startsWith("SELECT ma.message_id, f.id") && s.includes("FROM message_attachments ma")) {
        const ids = params as string[]
        const rows = db.attachments.filter((a) => ids.includes(a.message_id) && a.status !== "deleted")
        return { rows }
      }

      // ── context-health: latest assistant turn ────────────────────────────
      if (s.startsWith("SELECT t.input_tokens, t.output_tokens, m.model_used")) {
        const [convId] = params as [string]
        const assistant = db.messages
          .filter((m) => m.conversation_id === convId && m.role === "assistant" && m.task_id !== null)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
        const top = assistant[0]
        if (!top) return { rows: [] }
        const task = db.tasks.find((t) => t.id === top.task_id)
        return {
          rows: [{
            input_tokens: task ? task.input_tokens : null,
            output_tokens: task ? task.output_tokens : null,
            model_used: top.model_used,
          }],
        }
      }

      // ── context-health: recent messages for heuristics ───────────────────
      if (s.startsWith("SELECT role, content, tool_call_count")) {
        const [convId] = params as [string]
        const rows = db.messages
          .filter((m) => m.conversation_id === convId)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
          .slice(0, 60)
          .map((m) => ({ role: m.role, content: m.content, tool_call_count: m.tool_call_count }))
        return { rows }
      }

      // ── context-health: model registry lookup ────────────────────────────
      if (s.startsWith("SELECT context_window, context_health_overrides FROM model_registry")) {
        const [name] = params as [string]
        const model = db.models.find((m) => m.name === name)
        return {
          rows: model
            ? [{ context_window: model.context_window, context_health_overrides: model.context_health_overrides }]
            : [],
        }
      }

      // ── fork-with-summary: full message read ─────────────────────────────
      if (s.startsWith("SELECT role, content, created_at, assistant_id, privacy_tier")) {
        const [convId] = params as [string]
        const rows = db.messages
          .filter((m) => m.conversation_id === convId)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .map((m) => ({
            role: m.role, content: m.content, created_at: m.created_at,
            assistant_id: m.assistant_id, privacy_tier: m.privacy_tier,
          }))
        return { rows }
      }

      // ── INSERT new conversation (fork + branch) ──────────────────────────
      if (s.startsWith("INSERT INTO conversations (title, project_id)")) {
        const [title, project_id] = params as [string, string | null]
        db.convSeq += 1
        const row = makeConversation({ id: `conv-${db.convSeq}`, title, project_id })
        db.conversations.push(row)
        return { rows: [{ id: row.id }] }
      }

      // ── branch bulk INSERT…SELECT ────────────────────────────────────────
      if (s.startsWith("INSERT INTO messages (conversation_id, task_id, role")) {
        const [to, from, limit] = params as [string, string, number]
        db.branchInserts.push({ to, from, limit })
        const copied = db.messages
          .filter((m) => m.conversation_id === from)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .slice(0, limit)
        for (const m of copied) {
          db.messages.push({ ...m, id: `${m.id}-copy`, conversation_id: to })
        }
        return { rows: [] }
      }

      return { rows: [] }
    },
  },
})

// Mock the heavy summarizer (LLM + memory I/O). Returns a synthetic summary.
const summarizerCalls: Array<{ convId: string; privacy: string | undefined }> = []
mock.module("../lib/memory/summarizer.js", {
  namedExports: {
    summarizeConversation: async (
      conversationId: string,
      _messages: unknown,
      opts?: { privacy?: string },
    ) => {
      summarizerCalls.push({ convId: conversationId, privacy: opts?.privacy })
      return "synthetic summary text"
    },
  },
})

// Mock the messages helper (embedding capture + DB write).
const insertedMessages: Array<Record<string, unknown>> = []
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (input: Record<string, unknown>) => {
      insertedMessages.push(input)
      return { id: "msg-1", ...input }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const conversations = (await import(`../routes/conversations.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(conversations)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.conversations = []
  db.messages = []
  db.attachments = []
  db.tasks = []
  db.models = []
  db.projects = []
  db.branchInserts = []
  db.throwNext = false
  db.convSeq = 0
  summarizerCalls.length = 0
  insertedMessages.length = 0
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const PROJ_ID = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"
const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
const patch = (body: unknown) => ({ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

function pushMessage(over: Partial<MessageRow>): void {
  db.messages.push({
    id: over.id ?? "m-1", conversation_id: over.conversation_id ?? ID,
    role: over.role ?? "user", content: over.content ?? "hi",
    model_used: over.model_used ?? null, created_at: over.created_at ?? "2026-05-01T00:00:00Z",
    assistant_id: over.assistant_id ?? null, privacy_tier: over.privacy_tier ?? "cloud",
    task_id: over.task_id ?? null, tool_call_count: over.tool_call_count ?? null,
  })
}

// ── GET /v1/conversations ─────────────────────────────────────────────────────
test("GET /v1/conversations - list with counts + project metadata + total", async () => {
  reset()
  db.projects.push({ id: PROJ_ID, name: "Work", slug: "work" })
  db.conversations.push(makeConversation({ id: ID, starred: true, starred_at: "2026-05-02T00:00:00Z", project_id: PROJ_ID }))
  db.conversations.push(makeConversation({ id: ID2, title: "Second", updated_at: "2026-05-03T00:00:00Z" }))
  pushMessage({ id: "m-1", conversation_id: ID })
  pushMessage({ id: "m-2", conversation_id: ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      conversations: Array<{ id: string; message_count: number; project_name: string | null; starred: boolean }>
      total: number
    }
    assert.equal(body.total, 2)
    assert.equal(body.conversations.length, 2)
    // starred conversation sorts first
    assert.equal(body.conversations[0].id, ID)
    assert.equal(body.conversations[0].message_count, 2)
    assert.equal(body.conversations[0].project_name, "Work")
  } finally { await close() }
})

test("GET /v1/conversations - honours limit + offset query params", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, updated_at: "2026-05-03T00:00:00Z" }))
  db.conversations.push(makeConversation({ id: ID2, updated_at: "2026-05-01T00:00:00Z" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { conversations: Array<{ id: string }>; total: number }
    assert.equal(body.conversations.length, 1)
    assert.equal(body.conversations[0].id, ID2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/conversations - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── PATCH /v1/conversations/:id ───────────────────────────────────────────────
test("PATCH /v1/conversations/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}`, patch({ starred: true }))).status, 400) } finally { await close() }
})

test("PATCH /v1/conversations/:id - no updatable fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({}))).status, 400) } finally { await close() }
})

test("PATCH /v1/conversations/:id - bad project_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ project_id: "garbage-not-uuid" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("project_id"))
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - empty title → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ title: "   " }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("1-200"))
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - over-long title → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ title: "x".repeat(201) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ starred: true }))).status, 404) } finally { await close() }
})

test("PATCH /v1/conversations/:id - star + assign project + rename → 200", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, title: "Old", starred: false, project_id: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ starred: true, project_id: PROJ_ID, title: " New Name " }))
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; starred: boolean; project_id: string | null; title: string | null }
    assert.equal(body.starred, true)
    assert.equal(body.project_id, PROJ_ID)
    assert.equal(body.title, "New Name")
    assert.equal(db.conversations[0].starred, true)
    assert.ok(db.conversations[0].starred_at !== null)
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - unstar clears starred_at; empty project_id → null", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, starred: true, starred_at: "2026-05-01T00:00:00Z", project_id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ starred: false, project_id: "" }))
    assert.equal(res.status, 200)
    assert.equal(db.conversations[0].starred, false)
    assert.equal(db.conversations[0].starred_at, null)
    assert.equal(db.conversations[0].project_id, null)
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - project_id null clears folder → 200", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, project_id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ project_id: null }))
    assert.equal(res.status, 200)
    assert.equal(db.conversations[0].project_id, null)
  } finally { await close() }
})

test("PATCH /v1/conversations/:id - db error → 500", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}`, patch({ starred: true }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/conversations/:id/messages ────────────────────────────────────────
test("GET /v1/conversations/:id/messages - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/messages`)).status, 400) } finally { await close() }
})

test("GET /v1/conversations/:id/messages - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/messages`)).status, 404) } finally { await close() }
})

test("GET /v1/conversations/:id/messages - success with attachments grouped", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "hello", created_at: "2026-05-01T00:00:00Z" })
  pushMessage({ id: "m-2", conversation_id: ID, role: "assistant", content: "world", created_at: "2026-05-01T00:01:00Z" })
  db.attachments.push({ message_id: "m-1", id: "f-1", original_filename: "a.png", mime_type: "image/png", size_bytes: "1024", status: "ready" })
  db.attachments.push({ message_id: "m-1", id: "f-2", original_filename: "del.png", mime_type: "image/png", size_bytes: 2048, status: "deleted" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/messages`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      messages: Array<{ id: string; attachments: Array<{ id: string; size_bytes: number }> }>
    }
    assert.equal(body.messages.length, 2)
    // deleted attachment excluded; size_bytes coerced to number
    assert.equal(body.messages[0].attachments.length, 1)
    assert.equal(body.messages[0].attachments[0].size_bytes, 1024)
    assert.equal(body.messages[1].attachments.length, 0)
  } finally { await close() }
})

test("GET /v1/conversations/:id/messages - empty conversation skips attachment query", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/messages`)
    assert.equal(res.status, 200)
    const body = await res.json() as { messages: unknown[] }
    assert.equal(body.messages.length, 0)
  } finally { await close() }
})

// ── GET /v1/conversations/:id/context-health ──────────────────────────────────
test("GET /v1/conversations/:id/context-health - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/context-health`)).status, 400) } finally { await close() }
})

test("GET /v1/conversations/:id/context-health - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/context-health`)).status, 404) } finally { await close() }
})

test("GET /v1/conversations/:id/context-health - uses model registry + overrides + ?model", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  db.tasks.push({ id: "task-1", input_tokens: 80000, output_tokens: 5000 })
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "first question about python", created_at: "2026-05-01T00:00:00Z" })
  pushMessage({ id: "m-2", conversation_id: ID, role: "assistant", content: "answer with ```code```", model_used: "registry-model", task_id: "task-1", tool_call_count: 1, created_at: "2026-05-01T00:01:00Z" })
  db.models.push({ name: "registry-model", context_window: 120000, context_health_overrides: { green: 20, yellow: 50, red: 100 } })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/context-health?model=registry-model`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      context_health: { tokensUsed: number; contextWindow: number; thresholds: { green: number }; signals: unknown }
      model: string | null
    }
    assert.equal(body.model, "registry-model")
    assert.equal(body.context_health.tokensUsed, 85000)
    assert.equal(body.context_health.contextWindow, 120000)
    assert.equal(body.context_health.thresholds.green, 20)
    assert.ok(body.context_health.signals)
  } finally { await close() }
})

test("GET /v1/conversations/:id/context-health - model=auto falls back to message model_used, default window", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  db.tasks.push({ id: "task-1", input_tokens: null, output_tokens: null })
  pushMessage({ id: "m-1", conversation_id: ID, role: "assistant", content: "x", model_used: "unknown-model", task_id: "task-1", created_at: "2026-05-01T00:01:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/context-health?model=auto`)
    assert.equal(res.status, 200)
    const body = await res.json() as { context_health: { tokensUsed: number; contextWindow: number }; model: string | null }
    // falls back to row.model_used since "auto" is ignored
    assert.equal(body.model, "unknown-model")
    assert.equal(body.context_health.tokensUsed, 0)
    // model not in registry → default 200000 window
    assert.equal(body.context_health.contextWindow, 200000)
  } finally { await close() }
})

test("GET /v1/conversations/:id/context-health - no assistant turns → zero usage, null model", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "hi", created_at: "2026-05-01T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/context-health`)
    assert.equal(res.status, 200)
    const body = await res.json() as { context_health: { tokensUsed: number }; model: string | null }
    assert.equal(body.model, null)
    assert.equal(body.context_health.tokensUsed, 0)
  } finally { await close() }
})

test("GET /v1/conversations/:id/context-health - db error → 500", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/context-health`)).status, 500)
  } finally { await close() }
})

// ── POST /v1/conversations/:id/fork-with-summary ──────────────────────────────
test("POST /v1/conversations/:id/fork-with-summary - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/fork-with-summary`, post({}))).status, 400) } finally { await close() }
})

test("POST /v1/conversations/:id/fork-with-summary - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/fork-with-summary`, post({}))).status, 404) } finally { await close() }
})

test("POST /v1/conversations/:id/fork-with-summary - no messages → 400", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/fork-with-summary`, post({}))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("no messages"))
  } finally { await close() }
})

test("POST /v1/conversations/:id/fork-with-summary - cloud path → 200, summarizes + seeds new conversation", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, title: "Deep Chat", project_id: PROJ_ID }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "ask", created_at: "2026-05-01T00:00:00Z", privacy_tier: "cloud" })
  pushMessage({ id: "m-2", conversation_id: ID, role: "assistant", content: "reply", assistant_id: "asst-9", created_at: "2026-05-01T00:01:00Z", privacy_tier: "cloud" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/fork-with-summary`, post({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { conversation_id: string; title: string }
    assert.equal(body.title, "(continued) Deep Chat")
    assert.equal(summarizerCalls.length, 1)
    assert.equal(summarizerCalls[0].privacy, "preferred")
    // new conversation row was created and inherits project
    assert.equal(db.conversations.length, 2)
    assert.equal(db.conversations[1].project_id, PROJ_ID)
    // seed message inserted, inheriting latest assistant + cloud tier
    assert.equal(insertedMessages.length, 1)
    assert.equal(insertedMessages[0].assistant_id, "asst-9")
    assert.equal(insertedMessages[0].privacy_tier, "cloud")
    assert.equal(insertedMessages[0].role, "assistant")
  } finally { await close() }
})

test("POST /v1/conversations/:id/fork-with-summary - local path forces required privacy + local seed", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, title: null, project_id: null }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "secret", created_at: "2026-05-01T00:00:00Z", privacy_tier: "local" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/fork-with-summary`, post({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { title: string }
    // null title falls back to "Conversation"
    assert.equal(body.title, "(continued) Conversation")
    assert.equal(summarizerCalls[0].privacy, "required")
    assert.equal(insertedMessages[0].privacy_tier, "local")
    assert.equal(insertedMessages[0].assistant_id, null)
  } finally { await close() }
})

test("POST /v1/conversations/:id/fork-with-summary - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/fork-with-summary`, post({}))).status, 500)
  } finally { await close() }
})

// ── POST /v1/conversations/:id/branch ─────────────────────────────────────────
test("POST /v1/conversations/:id/branch - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/branch`, post({ message_count: 2 }))).status, 400) } finally { await close() }
})

test("POST /v1/conversations/:id/branch - missing/invalid message_count → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({}))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({ message_count: 0 }))).status, 400)
  } finally { await close() }
})

test("POST /v1/conversations/:id/branch - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({ message_count: 2 }))).status, 404)
  } finally { await close() }
})

test("POST /v1/conversations/:id/branch - success copies first N messages → 200", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, title: "Source", project_id: PROJ_ID }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "a", created_at: "2026-05-01T00:00:00Z" })
  pushMessage({ id: "m-2", conversation_id: ID, role: "assistant", content: "b", created_at: "2026-05-01T00:01:00Z" })
  pushMessage({ id: "m-3", conversation_id: ID, role: "user", content: "c", created_at: "2026-05-01T00:02:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({ message_count: 2 }))
    assert.equal(res.status, 200)
    const body = await res.json() as { conversation_id: string; title: string }
    assert.equal(body.title, "Source (branch)")
    assert.equal(db.conversations.length, 2)
    assert.equal(db.conversations[1].project_id, PROJ_ID)
    assert.equal(db.branchInserts.length, 1)
    assert.equal(db.branchInserts[0].limit, 2)
    assert.equal(db.branchInserts[0].from, ID)
    // two copied rows landed in the new conversation
    const newId = db.branchInserts[0].to
    assert.equal(db.messages.filter((m) => m.conversation_id === newId).length, 2)
  } finally { await close() }
})

test("POST /v1/conversations/:id/branch - null source title → 'Branch' default", async () => {
  reset()
  db.conversations.push(makeConversation({ id: ID, title: null }))
  pushMessage({ id: "m-1", conversation_id: ID, role: "user", content: "a", created_at: "2026-05-01T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({ message_count: 1 }))
    assert.equal(res.status, 200)
    const body = await res.json() as { title: string }
    assert.equal(body.title, "Branch")
  } finally { await close() }
})

test("POST /v1/conversations/:id/branch - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${ID}/branch`, post({ message_count: 1 }))).status, 500)
  } finally { await close() }
})
