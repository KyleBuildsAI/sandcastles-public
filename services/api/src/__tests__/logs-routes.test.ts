/**
 * Logs route tests (services/api/src/routes/logs.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake). The route imports nothing else - its
 * only I/O dependency is query() from ../lib/db.js - so this is the sole
 * module mocked. The route has no auth middleware (no req.user/req.auth).
 *
 * Endpoints:
 *   GET /v1/logs/components  - distinct components with counts
 *   GET /v1/logs            - filtered/paginated log listing + total
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface LogRow {
  id: string
  level: string
  component: string
  message: string
  task_id: string | null
  subtask_id: string | null
  metadata: Record<string, unknown>
  created_at: string
}

function makeLog(over: Partial<LogRow> = {}): LogRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    level: "info",
    component: "orchestrator",
    message: "started up",
    task_id: null,
    subtask_id: null,
    metadata: {},
    created_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

// Records the params bound to the last entries (SELECT ... FROM log_entries
// with LIMIT/OFFSET) query so tests can assert on filter side-effects.
const db = {
  logs: [] as LogRow[],
  lastEntriesParams: [] as unknown[],
  lastCountParams: [] as unknown[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/logs/components ────────────────────────────────────
      if (s.startsWith("SELECT component, COUNT(*)::text AS count FROM log_entries")) {
        const counts = new Map<string, number>()
        for (const row of db.logs) counts.set(row.component, (counts.get(row.component) ?? 0) + 1)
        const rows = [...counts.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([component, count]) => ({ component, count: String(count) }))
        return { rows }
      }

      // ── GET /v1/logs count query (may carry a WHERE clause) ────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM log_entries")) {
        db.lastCountParams = [...params]
        return { rows: [{ count: String(db.logs.length) }] }
      }

      // ── GET /v1/logs entries query (may carry a WHERE clause) ──────
      if (s.startsWith("SELECT id, level, component, message, task_id, subtask_id, metadata, created_at FROM log_entries")) {
        db.lastEntriesParams = [...params]
        // Last two params are LIMIT then OFFSET; honor them so pagination
        // is exercised against the in-memory store.
        const limit = Number(params[params.length - 2])
        const offset = Number(params[params.length - 1])
        const rows = db.logs.slice(offset, offset + limit)
        return { rows }
      }

      return { rows: [] }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const logs = (await import(`../routes/logs.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(logs)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.logs = []
  db.lastEntriesParams = []
  db.lastCountParams = []
  db.throwNext = false
}

interface ComponentsBody { components: Array<{ name: string; count: number }> }
interface ListBody { entries: LogRow[]; total: number }

// ── GET /v1/logs/components ───────────────────────────────────────────────────
test("GET /v1/logs/components - distinct components with parsed counts", async () => {
  reset()
  db.logs.push(
    makeLog({ id: "a", component: "orchestrator" }),
    makeLog({ id: "b", component: "orchestrator" }),
    makeLog({ id: "c", component: "worker" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs/components`)
    assert.equal(res.status, 200)
    const body = await res.json() as ComponentsBody
    assert.equal(body.components.length, 2)
    // sorted by component name; counts parsed to numbers
    assert.deepEqual(body.components[0], { name: "orchestrator", count: 2 })
    assert.deepEqual(body.components[1], { name: "worker", count: 1 })
    assert.equal(typeof body.components[0].count, "number")
  } finally { await close() }
})

test("GET /v1/logs/components - empty store → empty list", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs/components`)
    assert.equal(res.status, 200)
    const body = await res.json() as ComponentsBody
    assert.deepEqual(body.components, [])
  } finally { await close() }
})

test("GET /v1/logs/components - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs/components`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/logs ──────────────────────────────────────────────────────────────
test("GET /v1/logs - no filters: default limit/offset, returns entries + total", async () => {
  reset()
  db.logs.push(makeLog({ id: "a" }), makeLog({ id: "b", component: "worker" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs`)
    assert.equal(res.status, 200)
    const body = await res.json() as ListBody
    assert.equal(body.total, 2)
    assert.equal(body.entries.length, 2)
    // default limit 50, offset 0 are the only bound params (no WHERE)
    assert.deepEqual(db.lastEntriesParams, [50, 0])
    assert.deepEqual(db.lastCountParams, [])
  } finally { await close() }
})

test("GET /v1/logs - limit is clamped to 200 max", async () => {
  reset()
  db.logs.push(makeLog({ id: "a" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs?limit=9999`)
    assert.equal(res.status, 200)
    // Math.min(9999, 200) === 200
    assert.equal(db.lastEntriesParams[db.lastEntriesParams.length - 2], 200)
  } finally { await close() }
})

test("GET /v1/logs - custom offset is honored", async () => {
  reset()
  db.logs.push(makeLog({ id: "a" }), makeLog({ id: "b" }), makeLog({ id: "c" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs?limit=2&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as ListBody
    assert.equal(body.total, 3)
    assert.equal(body.entries.length, 2)
    assert.equal(body.entries[0].id, "b")
    assert.deepEqual(db.lastEntriesParams, [2, 1])
  } finally { await close() }
})

test("GET /v1/logs - all filter branches build WHERE params in order", async () => {
  reset()
  db.logs.push(makeLog({ id: "a", level: "error", component: "worker", task_id: "t-1" }))
  const { baseUrl, close } = await startApp()
  try {
    const qs = new URLSearchParams({
      level: "error",
      component: "worker",
      task_id: "t-1",
      from: "2026-05-01",
      to: "2026-05-31",
      q: "boom",
    }).toString()
    const res = await fetch(`${baseUrl}/v1/logs?${qs}`)
    assert.equal(res.status, 200)
    const body = await res.json() as ListBody
    assert.equal(body.total, 1)
    // Count query binds only the 6 filter params (no limit/offset).
    assert.deepEqual(db.lastCountParams, [
      "error", "worker", "t-1", "2026-05-01", "2026-05-31", "%boom%",
    ])
    // Entries query binds the 6 filter params plus limit + offset.
    assert.deepEqual(db.lastEntriesParams, [
      "error", "worker", "t-1", "2026-05-01", "2026-05-31", "%boom%", 50, 0,
    ])
  } finally { await close() }
})

test("GET /v1/logs - single filter (level only) builds one-param WHERE", async () => {
  reset()
  db.logs.push(makeLog({ id: "a", level: "warn" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs?level=warn`)
    assert.equal(res.status, 200)
    assert.deepEqual(db.lastCountParams, ["warn"])
    assert.deepEqual(db.lastEntriesParams, ["warn", 50, 0])
  } finally { await close() }
})

test("GET /v1/logs - q filter wraps the term in ILIKE wildcards", async () => {
  reset()
  db.logs.push(makeLog({ id: "a", message: "needle in haystack" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs?q=needle`)
    assert.equal(res.status, 200)
    assert.deepEqual(db.lastCountParams, ["%needle%"])
  } finally { await close() }
})

test("GET /v1/logs - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/logs`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
