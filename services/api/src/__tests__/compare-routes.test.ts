/**
 * Compare route tests (services/api/src/routes/compare.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), the statically-imported llm.js
 * (chatCompletion) + observability/logger.js (logEvent), and the
 * dynamically-imported messages.js (insertMessage). The route does pure
 * validation in-handler (no external helper), so those branches resolve
 * real for free.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ConversationRow { id: string; title: string }
interface MessageRow {
  conversation_id: string
  role: string
  content: string
  model_used: string | null
  privacy_tier: string | null
}

const db = {
  conversations: [] as ConversationRow[],
  messages: [] as MessageRow[],
  convSeq: 0,
  // chatCompletion control
  llmFailFor: new Set<string>(),
  // throw flag for the db fake (drives 500s on the branch endpoint)
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── conversation insert for /branch-to-conversation ────────────
      if (s.startsWith("INSERT INTO conversations (title) VALUES ($1) RETURNING id")) {
        const [title] = params as [string]
        db.convSeq += 1
        const id = `conv-${db.convSeq}`
        db.conversations.push({ id, title })
        return { rows: [{ id }], rowCount: 1 }
      }

      // logEvent INSERT INTO log_entries - accept silently.
      if (s.startsWith("INSERT INTO log_entries")) return { rows: [], rowCount: 1 }

      return { rows: [], rowCount: 0 }
    },
  },
})

// llm.js - chatCompletion is the only call the /compare handler makes. We
// return a synthetic LLMResponse-shaped object per model, and throw for any
// model listed in db.llmFailFor so the per-model error branch is exercised.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model?: string,
    ) => {
      const name = model ?? "unknown"
      if (db.llmFailFor.has(name)) {
        throw new Error(`model ${name} exploded`)
      }
      // Echo the user turn count so tests can assert per-panel history merge.
      const userTurns = messages.filter((m) => m.role === "user").length
      return {
        content: `reply from ${name} (msgs=${messages.length}, users=${userTurns})`,
        model: name,
        input_tokens: 11,
        output_tokens: 22,
        cost_usd: 0.0033,
        routing_reason: "test",
        fallback_used: name === "claude-fallback",
        tool_call_count: 0,
      }
    },
  },
})

// observability/logger.js - keep logEvent a no-op so handlers don't touch
// real logging infrastructure (it would otherwise INSERT INTO log_entries
// through our db fake, which is harmless, but a no-op keeps tests focused).
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: async () => {},
  },
})

// messages.js - dynamically imported inside /branch-to-conversation. Records
// each inserted row so the test can assert ordering, model tagging and the
// assistant-vs-user branch (user rows carry no model_used).
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (input: {
      conversation_id: string
      role: string
      content: string
      model_used?: string | null
      privacy_tier?: string | null
    }) => {
      const row: MessageRow = {
        conversation_id: input.conversation_id,
        role: input.role,
        content: input.content,
        model_used: input.model_used ?? null,
        privacy_tier: input.privacy_tier ?? null,
      }
      db.messages.push(row)
      return row
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const compare = (await import(`../routes/compare.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(compare)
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
  db.convSeq = 0
  db.llmFailFor = new Set<string>()
  db.throwNext = false
}

const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

interface CompareResult {
  model: string
  response: string | null
  error: string | null
  cost_usd: number
  tokens_in: number
  tokens_out: number
  latency_ms: number
  fallback_used: boolean
}

// ── POST /v1/compare - validation branches ──────────────────────────────────
test("POST /v1/compare - missing prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ models: ["a"] }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "prompt is required")
  } finally { await close() }
})

test("POST /v1/compare - blank/whitespace prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "   ", models: ["a"] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "prompt is required")
  } finally { await close() }
})

test("POST /v1/compare - non-string prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: 123, models: ["a"] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/compare - models not an array → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "hi", models: "nope" }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "models must be a non-empty array")
  } finally { await close() }
})

test("POST /v1/compare - empty models array → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "hi", models: [] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "models must be a non-empty array")
  } finally { await close() }
})

test("POST /v1/compare - more than 4 models → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "hi", models: ["a", "b", "c", "d", "e"] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "max 4 models")
  } finally { await close() }
})

test("POST /v1/compare - prompt too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "x".repeat(10001), models: ["a"] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "prompt too long (max 10,000 chars)")
  } finally { await close() }
})

// ── POST /v1/compare - happy paths ──────────────────────────────────────────
test("POST /v1/compare - runs multiple models in parallel → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "what is 2+2", models: ["m1", "m2"] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { results: CompareResult[]; total_latency_ms: number }
    assert.equal(body.results.length, 2)
    assert.equal(body.results[0].model, "m1")
    assert.equal(body.results[0].error, null)
    assert.ok(body.results[0].response?.startsWith("reply from m1"))
    assert.equal(body.results[0].cost_usd, 0.0033)
    assert.equal(body.results[0].tokens_in, 11)
    assert.equal(body.results[0].tokens_out, 22)
    assert.equal(body.results[0].fallback_used, false)
    assert.ok(typeof body.results[0].latency_ms === "number")
    assert.ok(typeof body.total_latency_ms === "number")
  } finally { await close() }
})

test("POST /v1/compare - system + per-model histories are threaded per panel", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({
      prompt: "follow up",
      models: ["m1", "m2"],
      system: "  you are terse  ",
      histories: {
        m1: [
          { role: "user", content: "earlier q" },
          { role: "assistant", content: "earlier a" },
          // an invalid turn that must be filtered out by the route
          { role: "tool", content: "ignored" },
          { role: "user", content: 999 },
        ],
        // m2 has no history → only system + the new user turn
      },
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { results: CompareResult[] }
    // m1: system + (2 valid prior turns) + user = 4 total, 2 user turns
    assert.ok(body.results[0].response?.includes("msgs=4"))
    assert.ok(body.results[0].response?.includes("users=2"))
    // m2: system + user = 2 total, 1 user turn
    assert.ok(body.results[1].response?.includes("msgs=2"))
    assert.ok(body.results[1].response?.includes("users=1"))
  } finally { await close() }
})

test("POST /v1/compare - one model fails, others still succeed (per-model error branch)", async () => {
  reset()
  db.llmFailFor.add("bad")
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "go", models: ["good", "bad"] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { results: CompareResult[] }
    assert.equal(body.results.length, 2)
    assert.equal(body.results[0].error, null)
    assert.ok(body.results[0].response?.startsWith("reply from good"))
    assert.equal(body.results[1].model, "bad")
    assert.equal(body.results[1].response, null)
    assert.equal(body.results[1].error, "model bad exploded")
    assert.equal(body.results[1].cost_usd, 0)
    assert.equal(body.results[1].fallback_used, false)
  } finally { await close() }
})

test("POST /v1/compare - fallback_used surfaced from llm response", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare`, j({ prompt: "hi", models: ["claude-fallback"] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { results: CompareResult[] }
    assert.equal(body.results[0].fallback_used, true)
  } finally { await close() }
})

// ── POST /v1/compare/branch-to-conversation - validation branches ───────────
test("POST /v1/compare/branch-to-conversation - messages not an array → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages: "nope" }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "messages must be a non-empty array")
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - empty messages array → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages: [] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - too many messages → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const messages = Array.from({ length: 101 }, () => ({ role: "user", content: "x" }))
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "too many messages (max 100)")
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - bad role → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages: [{ role: "system", content: "x" }] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "every message must have role and string content")
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - non-string content → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages: [{ role: "user", content: 5 }] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - message content too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({ messages: [{ role: "user", content: "x".repeat(100_001) }] }))
    assert.equal(res.status, 400)
    assert.equal((await res.json() as { error: string }).error, "message content too long (max 100k chars)")
  } finally { await close() }
})

// ── POST /v1/compare/branch-to-conversation - happy paths ───────────────────
test("POST /v1/compare/branch-to-conversation - creates conversation + inserts messages in order", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({
      title: "  My Branch  ",
      model_used: "claude-sonnet",
      messages: [
        { role: "user", content: "q1" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "q2" },
      ],
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { conversation_id: string; title: string }
    assert.equal(body.conversation_id, "conv-1")
    assert.equal(body.title, "My Branch")
    assert.equal(db.conversations.length, 1)
    assert.equal(db.conversations[0].title, "My Branch")
    assert.equal(db.messages.length, 3)
    // order preserved
    assert.deepEqual(db.messages.map((m) => m.content), ["q1", "a1", "q2"])
    // assistant row tagged with model_used; user rows are not
    assert.equal(db.messages[0].model_used, null)
    assert.equal(db.messages[1].model_used, "claude-sonnet")
    assert.equal(db.messages[2].model_used, null)
    // every row defaults to the cloud privacy tier
    assert.ok(db.messages.every((m) => m.privacy_tier === "cloud"))
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - default title from model when title blank", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({
      title: "   ",
      model_used: "claude-haiku",
      messages: [{ role: "assistant", content: "a" }],
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { title: string }
    assert.equal(body.title, "From comparison: claude-haiku")
    assert.equal(db.conversations[0].title, "From comparison: claude-haiku")
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - default title falls back to 'model' when model_used absent", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({
      messages: [{ role: "user", content: "hello" }],
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { title: string }
    assert.equal(body.title, "From comparison: model")
    // assistant_id-less user row also carries no model_used
    assert.equal(db.messages[0].model_used, null)
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - long title is sliced to 200 chars", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({
      title: "T".repeat(300),
      messages: [{ role: "user", content: "x" }],
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { title: string }
    assert.equal(body.title.length, 200)
  } finally { await close() }
})

test("POST /v1/compare/branch-to-conversation - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/compare/branch-to-conversation`, j({
      messages: [{ role: "user", content: "x" }],
    }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
