/**
 * Memory route tests (services/api/src/routes/memory.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), embeddings.js (searchSimilar /
 * isEmbeddingEnabled - both touch the embedding service + DB), and the
 * dynamically-imported memory/core-memory.js (getCoreMemory /
 * setCoreMemoryBounded / deleteCoreMemory / getCoreMemoryLiveState - all
 * DB-backed). The route has no pure helpers worth keeping real; the only
 * live SQL is the ANY($1) task lookup, matched in the db fake.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface TaskRow {
  id: string
  input_message: string
  result: string | null
  created_at: string
}

const db = {
  tasks: [] as TaskRow[],
  // embeddings.js sinks/toggles
  matches: [] as Array<{ id: string; score: number }>,
  embeddingEnabled: false,
  searchThrows: false,
  // core-memory.js synthetic state
  coreItems: [] as Array<{ key: string; value: string; category: string }>,
  setResult: { success: true } as Record<string, unknown>,
  setThrows: false,
  getCoreThrows: false,
  deleteThrows: false,
  deletedReturn: true,
  liveState: { used: 0, limit: 1000 } as Record<string, unknown>,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    testConnection: async () => {},
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.startsWith("SELECT id, input_message, result, created_at FROM tasks WHERE id = ANY($1)")) {
        const [ids] = params as [string[]]
        const wanted = new Set(ids)
        const rows = db.tasks.filter((t) => wanted.has(t.id))
        return { rows, rowCount: rows.length }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// embeddings.js - searchSimilar hits the embedding service + DB and
// isEmbeddingEnabled reads process state; both are mocked. The route
// passes table "tasks", the query text, and a numeric limit.
mock.module("../lib/embeddings.js", {
  namedExports: {
    searchSimilar: async (_table: string, _queryText: string, _limit: number) => {
      if (db.searchThrows) throw new Error("embedding service down")
      return [...db.matches]
    },
    isEmbeddingEnabled: () => db.embeddingEnabled,
  },
})

// memory/core-memory.js - dynamically imported inside each /v1/memory/core
// handler. All four functions are DB-backed and mocked here with toggles.
mock.module("../lib/memory/core-memory.js", {
  namedExports: {
    getCoreMemory: async () => {
      if (db.getCoreThrows) throw new Error("core read failed")
      return [...db.coreItems]
    },
    setCoreMemoryBounded: async (
      key: string,
      value: string,
      _category: string | undefined,
      _opts: { writer: string },
    ) => {
      if (db.setThrows) throw new Error("core write failed")
      if (db.setResult.success === true) {
        db.coreItems.push({ key, value, category: (_category as string) ?? "preference" })
      }
      return db.setResult
    },
    deleteCoreMemory: async (key: string) => {
      if (db.deleteThrows) throw new Error("core delete failed")
      if (db.deletedReturn) db.coreItems = db.coreItems.filter((i) => i.key !== key)
      return db.deletedReturn
    },
    getCoreMemoryLiveState: async () => db.liveState,
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const memory = (await import(`../routes/memory.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(memory)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.tasks = []
  db.matches = []
  db.embeddingEnabled = false
  db.searchThrows = false
  db.coreItems = []
  db.setResult = { success: true }
  db.setThrows = false
  db.getCoreThrows = false
  db.deleteThrows = false
  db.deletedReturn = true
  db.liveState = { used: 0, limit: 1000 }
  db.throwNext = false
}

const TASK_A = "11111111-1111-4111-8111-111111111111"
const TASK_B = "22222222-2222-4222-8222-222222222222"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/memory/search ────────────────────────────────────────────────────
test("GET /v1/memory/search - missing q → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.match(body.error, /q query parameter is required/)
  } finally { await close() }
})

test("GET /v1/memory/search - no matches → empty results + fulltext mode", async () => {
  reset()
  db.embeddingEnabled = false
  db.matches = []
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search?q=hello`)
    assert.equal(res.status, 200)
    const body = await res.json() as { results: unknown[]; search_mode: string }
    assert.deepEqual(body.results, [])
    assert.equal(body.search_mode, "fulltext")
  } finally { await close() }
})

test("GET /v1/memory/search - matches joined to tasks, sorted by score desc, vector mode", async () => {
  reset()
  db.embeddingEnabled = true
  db.matches = [
    { id: TASK_A, score: 0.3 },
    { id: TASK_B, score: 0.9 },
  ]
  db.tasks = [
    { id: TASK_A, input_message: "msg a", result: "r".repeat(600), created_at: "2026-05-02T00:00:00Z" },
    { id: TASK_B, input_message: "msg b", result: null, created_at: "2026-05-03T00:00:00Z" },
  ]
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search?q=hello&limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      results: Array<{ task_id: string; message: string; result: string | null; score: number; created_at: string }>
      search_mode: string
    }
    assert.equal(body.search_mode, "vector")
    assert.equal(body.results.length, 2)
    // sorted by score descending → TASK_B (0.9) first
    assert.equal(body.results[0].task_id, TASK_B)
    assert.equal(body.results[0].score, 0.9)
    assert.equal(body.results[1].task_id, TASK_A)
    assert.equal(body.results[1].score, 0.3)
    // result truncated to 500 chars; null stays null
    assert.equal(body.results[1].result?.length, 500)
    assert.equal(body.results[0].result, null)
    assert.equal(body.results[1].message, "msg a")
  } finally { await close() }
})

test("GET /v1/memory/search - match without backing task row falls back to score 0", async () => {
  reset()
  db.embeddingEnabled = false
  db.matches = [{ id: TASK_A, score: 0.5 }]
  // no db.tasks row → taskResult.rows empty → results empty
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search?q=hello`)
    assert.equal(res.status, 200)
    const body = await res.json() as { results: unknown[]; search_mode: string }
    assert.deepEqual(body.results, [])
    assert.equal(body.search_mode, "fulltext")
  } finally { await close() }
})

test("GET /v1/memory/search - searchSimilar throws → 500", async () => {
  reset()
  db.searchThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search?q=hello`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.match(body.error, /embedding service down/)
  } finally { await close() }
})

test("GET /v1/memory/search - db query throws → 500", async () => {
  reset()
  db.matches = [{ id: TASK_A, score: 0.5 }]
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/search?q=hello`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.match(body.error, /boom db/)
  } finally { await close() }
})

// ── GET /v1/memory/core ──────────────────────────────────────────────────────
test("GET /v1/memory/core - returns items", async () => {
  reset()
  db.coreItems = [
    { key: "name", value: "Alex", category: "identity" },
    { key: "tz", value: "PST", category: "preference" },
  ]
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`)
    assert.equal(res.status, 200)
    const body = await res.json() as { items: Array<{ key: string; value: string }> }
    assert.equal(body.items.length, 2)
    assert.equal(body.items[0].key, "name")
  } finally { await close() }
})

test("GET /v1/memory/core - getCoreMemory throws → 500", async () => {
  reset()
  db.getCoreThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.match(body.error, /core read failed/)
  } finally { await close() }
})

// ── POST /v1/memory/core ─────────────────────────────────────────────────────
test("POST /v1/memory/core - missing key → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ value: "v" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.match(body.error, /key and value are required/)
  } finally { await close() }
})

test("POST /v1/memory/core - missing value → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ key: "k" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/memory/core - success → 200 and persists", async () => {
  reset()
  db.setResult = { success: true, key: "k", value: "v" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ key: "k", value: "v", category: "preference" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { success: boolean; key: string }
    assert.equal(body.success, true)
    assert.equal(body.key, "k")
    assert.equal(db.coreItems.length, 1)
    assert.equal(db.coreItems[0].key, "k")
  } finally { await close() }
})

test("POST /v1/memory/core - scanner block reject → 422", async () => {
  reset()
  db.setResult = { success: false, scanner_verdict: "block", message: "blocked content" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ key: "k", value: "secret" }))
    assert.equal(res.status, 422)
    const body = await res.json() as { success: boolean; scanner_verdict: string }
    assert.equal(body.success, false)
    assert.equal(body.scanner_verdict, "block")
    assert.equal(db.coreItems.length, 0)
  } finally { await close() }
})

test("POST /v1/memory/core - capacity reject (no block verdict) → 409", async () => {
  reset()
  db.setResult = { success: false, message: "core memory full" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ key: "k", value: "v" }))
    assert.equal(res.status, 409)
    const body = await res.json() as { success: boolean }
    assert.equal(body.success, false)
  } finally { await close() }
})

test("POST /v1/memory/core - setCoreMemoryBounded throws → 500", async () => {
  reset()
  db.setThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core`, j({ key: "k", value: "v" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.match(body.error, /core write failed/)
  } finally { await close() }
})

// ── DELETE /v1/memory/core/:key ──────────────────────────────────────────────
test("DELETE /v1/memory/core/:key - key not found → 404", async () => {
  reset()
  db.deletedReturn = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core/ghost`, { method: "DELETE" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.match(body.error, /Key not found/)
  } finally { await close() }
})

test("DELETE /v1/memory/core/:key - success → 200 with live_state", async () => {
  reset()
  db.coreItems = [{ key: "k", value: "v", category: "preference" }]
  db.deletedReturn = true
  db.liveState = { used: 42, limit: 1000 }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core/k`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as {
      success: boolean; action: string; target: string; key: string; live_state: { used: number }
    }
    assert.equal(body.success, true)
    assert.equal(body.action, "delete")
    assert.equal(body.target, "core_memory")
    assert.equal(body.key, "k")
    assert.equal(body.live_state.used, 42)
    assert.equal(db.coreItems.length, 0)
  } finally { await close() }
})

test("DELETE /v1/memory/core/:key - deleteCoreMemory throws → 500", async () => {
  reset()
  db.deleteThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/memory/core/k`, { method: "DELETE" })
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.match(body.error, /core delete failed/)
  } finally { await close() }
})
