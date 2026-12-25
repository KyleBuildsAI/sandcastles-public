/**
 * Failure-analyses route tests (services/api/src/routes/failure-analyses.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake). Uses the REAL validation.js (UUID_REGEX)
 * so the :taskId validation branch is exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface AnalysisRow {
  id: string; task_id: string; what_happened: string; why: string;
  similar_failures: number; recommendations: string[]; severity: string;
  created_at: string; input_message: string;
}

function makeAnalysis(over: Partial<AnalysisRow> = {}): AnalysisRow {
  return {
    id: "aaaaaaaa-1111-4111-8111-111111111111",
    task_id: "11111111-1111-4111-8111-111111111111",
    what_happened: "it broke", why: "because",
    similar_failures: 2, recommendations: ["retry", "fix config"],
    severity: "high",
    created_at: "2026-05-02T00:00:00Z",
    input_message: "do the thing",
    ...over,
  }
}

const db = {
  analyses: [] as AnalysisRow[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── COUNT (list endpoint, second query) ────────────────────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM failure_analyses fa")) {
        let rows = [...db.analyses]
        if (s.includes("WHERE")) {
          const [severity] = params as [string]
          rows = rows.filter((a) => a.severity === severity)
        }
        return { rows: [{ count: String(rows.length) }] }
      }

      // ── list with JOIN tasks (list endpoint, first query) ──────────
      if (s.startsWith("SELECT fa.id, fa.task_id, fa.what_happened, fa.why, fa.similar_failures,") &&
          s.includes("FROM failure_analyses fa") && s.includes("JOIN tasks t ON fa.task_id = t.id")) {
        let rows = [...db.analyses]
        // params end with [limit, offset]; optional leading severity filter
        if (s.includes("WHERE fa.severity = $1")) {
          const [severity] = params as [string, number, number]
          rows = rows.filter((a) => a.severity === severity)
        }
        const offset = params[params.length - 1] as number
        const limit = params[params.length - 2] as number
        const page = rows.slice(offset, offset + limit)
        return { rows: page }
      }

      // ── single analysis by task_id (detail endpoint) ───────────────
      if (s.startsWith("SELECT id, task_id, what_happened, why, similar_failures, recommendations, severity, created_at FROM failure_analyses WHERE task_id = $1")) {
        const [taskId] = params as [string]
        const matches = db.analyses
          .filter((a) => a.task_id === taskId)
          .sort((left, right) => right.created_at.localeCompare(left.created_at))
        return { rows: matches.slice(0, 1) }
      }

      return { rows: [] }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const failureAnalyses = (await import(`../routes/failure-analyses.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(failureAnalyses)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.analyses = []; db.throwNext = false
}

const TASK_ID = "11111111-1111-4111-8111-111111111111"
const TASK_ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"

// ── GET /v1/failure-analyses ──────────────────────────────────────────────────
test("GET /v1/failure-analyses - lists analyses with total", async () => {
  reset()
  db.analyses.push(
    makeAnalysis({ id: "a-1", task_id: TASK_ID, severity: "high" }),
    makeAnalysis({ id: "a-2", task_id: TASK_ID2, severity: "low" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses`)
    assert.equal(res.status, 200)
    const body = await res.json() as { analyses: AnalysisRow[]; total: number }
    assert.equal(body.analyses.length, 2)
    assert.equal(body.total, 2)
    assert.equal(body.analyses[0].input_message, "do the thing")
  } finally { await close() }
})

test("GET /v1/failure-analyses - severity filter narrows results", async () => {
  reset()
  db.analyses.push(
    makeAnalysis({ id: "a-1", task_id: TASK_ID, severity: "high" }),
    makeAnalysis({ id: "a-2", task_id: TASK_ID2, severity: "low" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses?severity=high`)
    assert.equal(res.status, 200)
    const body = await res.json() as { analyses: AnalysisRow[]; total: number }
    assert.equal(body.analyses.length, 1)
    assert.equal(body.analyses[0].severity, "high")
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/failure-analyses - limit + offset paginate", async () => {
  reset()
  db.analyses.push(
    makeAnalysis({ id: "a-1", task_id: TASK_ID }),
    makeAnalysis({ id: "a-2", task_id: TASK_ID2 }),
    makeAnalysis({ id: "a-3", task_id: TASK_ID }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { analyses: AnalysisRow[]; total: number }
    assert.equal(body.analyses.length, 1)
    assert.equal(body.analyses[0].id, "a-2")
    // total ignores limit/offset
    assert.equal(body.total, 3)
  } finally { await close() }
})

test("GET /v1/failure-analyses - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/failure-analyses/:taskId ──────────────────────────────────────────
test("GET /v1/failure-analyses/:taskId - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses/${BAD}`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid task ID")
  } finally { await close() }
})

test("GET /v1/failure-analyses/:taskId - no analysis → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses/${TASK_ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "No analysis found for this task")
  } finally { await close() }
})

test("GET /v1/failure-analyses/:taskId - success returns latest analysis", async () => {
  reset()
  db.analyses.push(
    makeAnalysis({ id: "old", task_id: TASK_ID, created_at: "2026-05-01T00:00:00Z", why: "first" }),
    makeAnalysis({ id: "new", task_id: TASK_ID, created_at: "2026-05-03T00:00:00Z", why: "latest" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses/${TASK_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; task_id: string; why: string; recommendations: string[] }
    assert.equal(body.id, "new")
    assert.equal(body.task_id, TASK_ID)
    assert.equal(body.why, "latest")
    assert.deepEqual(body.recommendations, ["retry", "fix config"])
  } finally { await close() }
})

test("GET /v1/failure-analyses/:taskId - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/failure-analyses/${TASK_ID}`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
