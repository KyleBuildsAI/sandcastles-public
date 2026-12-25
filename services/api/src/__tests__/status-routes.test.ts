/**
 * Status route tests (services/api/src/routes/status.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake, exposing both query + testConnection),
 * redis.js + llm.js (their testConnection only), version.js
 * (getApiVersion) and system-metrics.js (getSystemMetrics).
 *
 * Error semantics caught from the source:
 *  - GET /v1/status swallows health-check failures via `.catch(() => "error")`,
 *    so a throwing testConnection becomes a health="error" field, NOT a 500.
 *    The only path to a 500 on /v1/status is a throwing query() call, so the
 *    db.throwNext flag is used for that, while db.healthThrows.* drives the
 *    "error" health branches independently.
 *  - GET /v1/status/system 500s when getSystemMetrics() rejects.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

const db = {
  // task-stats aggregate row returned by the FROM tasks query
  taskStats: {
    active: "0",
    completed_today: "0",
    failed_today: "0",
    total: "0",
  } as { active: string; completed_today: string; failed_today: string; total: string },
  assistantsCount: "0",
  skillsCount: "0",
  toolsCount: "0",
  // /v1/status/overview: per-table COUNT(*) results keyed by table name, plus a
  // single table whose query should throw (drives the safeCount → null branch).
  overviewCounts: {} as Record<string, string>,
  overviewThrow: null as string | null,
  // throwNext only trips the next query() call (drives /v1/status → 500)
  throwNext: false,
  // independent health-check toggles (drive the .catch("error") branches)
  healthThrows: { db: false, redis: false, llm: false },
  // system-metrics behaviour
  metrics: { cpu: 1, memory: 2, disk: 3, uptime: 4 } as Record<string, number>,
  metricsThrows: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    testConnection: async () => {
      if (db.healthThrows.db) throw new Error("db down")
    },
    query: async (sql: string, _params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.includes("FROM tasks")) {
        return { rows: [{ ...db.taskStats }] }
      }
      if (s.startsWith("SELECT COUNT(*) as count FROM assistants WHERE enabled = true")) {
        return { rows: [{ count: db.assistantsCount }] }
      }
      if (s.startsWith("SELECT COUNT(*) as count FROM skills WHERE enabled = true")) {
        return { rows: [{ count: db.skillsCount }] }
      }
      if (s.startsWith("SELECT COUNT(*) as count FROM tools WHERE enabled = true")) {
        return { rows: [{ count: db.toolsCount }] }
      }
      // Overview COUNT(*) queries: "SELECT COUNT(*) as count FROM <table> ..."
      const countMatch = s.match(/^SELECT COUNT\(\*\) as count FROM (\w+)/i)
      if (countMatch) {
        const table = countMatch[1]
        if (db.overviewThrow === table) throw new Error(`boom ${table}`)
        if (table in db.overviewCounts) return { rows: [{ count: db.overviewCounts[table] }] }
      }
      return { rows: [] }
    },
  },
})

mock.module("../lib/redis.js", {
  namedExports: {
    testConnection: async () => {
      if (db.healthThrows.redis) throw new Error("redis down")
    },
  },
})

mock.module("../lib/llm.js", {
  namedExports: {
    testConnection: async () => {
      if (db.healthThrows.llm) throw new Error("llm down")
    },
  },
})

mock.module("../lib/version.js", {
  namedExports: {
    getApiVersion: () => "9.9.9-test",
  },
})

mock.module("../lib/system-metrics.js", {
  namedExports: {
    getSystemMetrics: async () => {
      if (db.metricsThrows) throw new Error("metrics boom")
      return { ...db.metrics }
    },
    primeCpuSampler: () => {},
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const status = (await import(`../routes/status.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(status)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.taskStats = { active: "0", completed_today: "0", failed_today: "0", total: "0" }
  db.assistantsCount = "0"
  db.skillsCount = "0"
  db.toolsCount = "0"
  db.overviewCounts = {}
  db.overviewThrow = null
  db.throwNext = false
  db.healthThrows = { db: false, redis: false, llm: false }
  db.metrics = { cpu: 1, memory: 2, disk: 3, uptime: 4 }
  db.metricsThrows = false
}

interface StatusBody {
  version: string
  health: { database: string; redis: string; llm: string }
  tasks: { active: number; completed_today: number; failed_today: number; total: number }
  assistants: number
  skills: number
  tools: number
}

// ── GET /v1/status/system ─────────────────────────────────────────────────────
test("GET /v1/status/system - returns metrics → 200", async () => {
  reset()
  db.metrics = { cpu: 12, memory: 34, disk: 56, uptime: 78 }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status/system`)
    assert.equal(res.status, 200)
    const body = await res.json() as Record<string, number>
    assert.equal(body.cpu, 12)
    assert.equal(body.memory, 34)
    assert.equal(body.disk, 56)
    assert.equal(body.uptime, 78)
  } finally { await close() }
})

test("GET /v1/status/system - getSystemMetrics rejects → 500", async () => {
  reset()
  db.metricsThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status/system`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "metrics boom")
  } finally { await close() }
})

// ── GET /v1/status ────────────────────────────────────────────────────────────
test("GET /v1/status - all healthy, parses counts → 200", async () => {
  reset()
  db.taskStats = { active: "3", completed_today: "5", failed_today: "1", total: "42" }
  db.assistantsCount = "7"
  db.skillsCount = "11"
  db.toolsCount = "13"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as StatusBody
    assert.equal(body.version, "9.9.9-test")
    assert.deepEqual(body.health, { database: "ok", redis: "ok", llm: "ok" })
    assert.deepEqual(body.tasks, { active: 3, completed_today: 5, failed_today: 1, total: 42 })
    assert.equal(body.assistants, 7)
    assert.equal(body.skills, 11)
    assert.equal(body.tools, 13)
  } finally { await close() }
})

test("GET /v1/status - db health check failure → database 'error', still 200", async () => {
  reset()
  db.healthThrows.db = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as StatusBody
    assert.equal(body.health.database, "error")
    assert.equal(body.health.redis, "ok")
    assert.equal(body.health.llm, "ok")
  } finally { await close() }
})

test("GET /v1/status - redis health check failure → redis 'error', still 200", async () => {
  reset()
  db.healthThrows.redis = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as StatusBody
    assert.equal(body.health.redis, "error")
    assert.equal(body.health.database, "ok")
  } finally { await close() }
})

test("GET /v1/status - llm health check failure → llm 'error', still 200", async () => {
  reset()
  db.healthThrows.llm = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as StatusBody
    assert.equal(body.health.llm, "error")
    assert.equal(body.health.database, "ok")
    assert.equal(body.health.redis, "ok")
  } finally { await close() }
})

test("GET /v1/status - query() throws → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/status/overview ───────────────────────────────────────────────────
interface OverviewBody {
  work: { tasks_active: number | null; projects: number | null; schedules: number | null; workflows: number | null; widgets: number | null }
  ai: { assistants: number | null; agents: number | null; skills: number | null; tools: number | null; memory_facts: number | null }
  models: { models: number | null; mcp_servers: number | null }
  insights: { experiments: number | null; reports: number | null; wallets: number | null }
  sampled_at: string
}

test("GET /v1/status/overview - grouped counts, unset tables → null, 200", async () => {
  reset()
  db.assistantsCount = "7"
  db.overviewCounts = { projects: "4", model_registry: "31", experiments: "2", api_wallets: "5" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status/overview`)
    assert.equal(res.status, 200)
    const body = await res.json() as OverviewBody
    assert.equal(body.work.projects, 4)
    assert.equal(body.ai.assistants, 7)
    assert.equal(body.models.models, 31)
    assert.equal(body.insights.experiments, 2)
    assert.equal(body.insights.wallets, 5)
    // Tables we didn't stub resolve to null rather than throwing.
    assert.equal(body.work.schedules, null)
    assert.equal(body.models.mcp_servers, null)
    assert.ok(typeof body.sampled_at === "string")
  } finally { await close() }
})

test("GET /v1/status/overview - one count query throws → that field null, still 200", async () => {
  reset()
  db.overviewCounts = { schedules: "9" }
  db.overviewThrow = "projects"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/status/overview`)
    assert.equal(res.status, 200)
    const body = await res.json() as OverviewBody
    assert.equal(body.work.projects, null)   // safeCount swallowed the throw
    assert.equal(body.work.schedules, 9)      // sibling count unaffected
  } finally { await close() }
})
