/**
 * Reports route tests (services/api/src/routes/reports.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and the two dynamically-imported
 * observability modules (schedule-info.js → getNextWeeklyReportTime and
 * reporter.js → generateWeeklyReport). Uses the REAL validation.js
 * (UUID_REGEX) so the :id validation branch is exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ReportRow {
  id: string; report_type: string; period_start: string;
  period_end: string; summary: string; data: unknown; created_at: string;
}

function makeReport(over: Partial<ReportRow> = {}): ReportRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    report_type: "weekly",
    period_start: "2026-05-01T00:00:00Z",
    period_end: "2026-05-08T00:00:00Z",
    summary: "All systems nominal",
    data: { foo: "bar" },
    created_at: "2026-05-08T00:00:00Z",
    ...over,
  }
}

interface RecRow {
  id: string; report_id: string; title: string; rationale: string;
  category: string; severity: string; status: string;
  applied_notes: string | null; applied_at: string | null;
  rejected_at: string | null; created_at: string;
}

const db = {
  reports: [] as ReportRow[],
  recommendations: [] as RecRow[],
  // call sinks for the observability mocks
  generateCalls: 0,
  nextWeeklyReportTime: null as string | null,
  scheduleInfoThrows: false,
  reporterThrows: false,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/reports list ────────────────────────────────────────
      if (s.startsWith("SELECT id, report_type, period_start, period_end, summary, created_at FROM reports ORDER BY created_at DESC LIMIT $1 OFFSET $2")) {
        const [limit, offset] = params as [number, number]
        const sorted = [...db.reports].sort((a, b) => b.created_at.localeCompare(a.created_at))
        const page = sorted.slice(offset, offset + limit).map((r) => ({
          id: r.id, report_type: r.report_type, period_start: r.period_start,
          period_end: r.period_end, summary: r.summary, created_at: r.created_at,
        }))
        return { rows: page, rowCount: page.length }
      }

      // ── GET /v1/reports count ───────────────────────────────────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM reports")) {
        return { rows: [{ count: String(db.reports.length) }], rowCount: 1 }
      }

      // ── POST /v1/reports/generate latest probe (LIMIT 1) - must be
      //    matched before the generic single-by-id SELECT below ────────
      if (s.startsWith("SELECT id, report_type, period_start, period_end, summary, data, created_at FROM reports ORDER BY created_at DESC LIMIT 1")) {
        const sorted = [...db.reports].sort((a, b) => b.created_at.localeCompare(a.created_at))
        return { rows: sorted.slice(0, 1), rowCount: Math.min(1, sorted.length) }
      }

      // ── GET /v1/reports/:id single report ───────────────────────────
      if (s.startsWith("SELECT id, report_type, period_start, period_end, summary, data, created_at FROM reports WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.reports.filter((r) => r.id === id), rowCount: db.reports.filter((r) => r.id === id).length }
      }

      // ── GET /v1/reports/:id recommendations ─────────────────────────
      if (s.startsWith("SELECT id, report_id, title, rationale, category, severity, risk_level, status,") && s.includes("FROM meta_harness_changes")) {
        const [id] = params as [string]
        const rows = db.recommendations.filter((r) => r.report_id === id)
        return { rows, rowCount: rows.length }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// schedule-info.js - dynamically imported inside GET /v1/reports/next-scheduled.
mock.module("../lib/observability/schedule-info.js", {
  namedExports: {
    getNextWeeklyReportTime: async () => {
      if (db.scheduleInfoThrows) throw new Error("schedule info exploded")
      return db.nextWeeklyReportTime
    },
  },
})

// reporter.js - dynamically imported inside POST /v1/reports/generate.
mock.module("../lib/observability/reporter.js", {
  namedExports: {
    generateWeeklyReport: async () => {
      db.generateCalls += 1
      if (db.reporterThrows) throw new Error("reporter exploded")
      db.reports.push(makeReport({
        id: "99999999-9999-4999-8999-999999999999",
        summary: "Freshly generated",
        created_at: "2026-05-09T00:00:00Z",
      }))
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const reports = (await import(`../routes/reports.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(reports)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.reports = []
  db.recommendations = []
  db.generateCalls = 0
  db.nextWeeklyReportTime = null
  db.scheduleInfoThrows = false
  db.reporterThrows = false
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"

function makeRec(over: Partial<RecRow> = {}): RecRow {
  return {
    id: "rec-1", report_id: ID, title: "Bump model tier", rationale: "slow",
    category: "routing", severity: "warn", status: "pending",
    applied_notes: null, applied_at: null, rejected_at: null,
    created_at: "2026-05-08T00:00:00Z",
    ...over,
  }
}

// ── GET /v1/reports ─────────────────────────────────────────────────────────
test("GET /v1/reports - list with default paging + total", async () => {
  reset()
  db.reports.push(
    makeReport({ id: ID, created_at: "2026-05-08T00:00:00Z" }),
    makeReport({ id: ID2, created_at: "2026-05-01T00:00:00Z" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports`)
    assert.equal(res.status, 200)
    const body = await res.json() as { reports: Array<{ id: string }>; total: number }
    assert.equal(body.reports.length, 2)
    assert.equal(body.total, 2)
    // DESC by created_at → newest first
    assert.equal(body.reports[0].id, ID)
  } finally { await close() }
})

test("GET /v1/reports - honors limit + offset query params", async () => {
  reset()
  db.reports.push(
    makeReport({ id: ID, created_at: "2026-05-08T00:00:00Z" }),
    makeReport({ id: ID2, created_at: "2026-05-01T00:00:00Z" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { reports: Array<{ id: string }>; total: number }
    assert.equal(body.reports.length, 1)
    assert.equal(body.reports[0].id, ID2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/reports - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/reports/next-scheduled ────────────────────────────────────────────
test("GET /v1/reports/next-scheduled - returns next_run_at", async () => {
  reset()
  db.nextWeeklyReportTime = "2026-05-15T15:00:00.000Z"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/next-scheduled`)
    assert.equal(res.status, 200)
    const body = await res.json() as { next_run_at: string | null }
    assert.equal(body.next_run_at, "2026-05-15T15:00:00.000Z")
  } finally { await close() }
})

test("GET /v1/reports/next-scheduled - null next_run_at when not queued", async () => {
  reset()
  db.nextWeeklyReportTime = null
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/next-scheduled`)
    assert.equal(res.status, 200)
    const body = await res.json() as { next_run_at: string | null }
    assert.equal(body.next_run_at, null)
  } finally { await close() }
})

test("GET /v1/reports/next-scheduled - helper throws → 500", async () => {
  reset()
  db.scheduleInfoThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/next-scheduled`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "schedule info exploded")
  } finally { await close() }
})

// ── GET /v1/reports/:id ───────────────────────────────────────────────────────
test("GET /v1/reports/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/${BAD}`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid report ID")
  } finally { await close() }
})

test("GET /v1/reports/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/${ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Report not found")
  } finally { await close() }
})

test("GET /v1/reports/:id - success with recommendations", async () => {
  reset()
  db.reports.push(makeReport({ id: ID }))
  db.recommendations.push(
    makeRec({ id: "rec-1", report_id: ID, severity: "warn" }),
    makeRec({ id: "rec-2", report_id: ID, severity: "critical" }),
    makeRec({ id: "rec-3", report_id: ID2, severity: "info" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; summary: string; recommendations: Array<{ id: string }> }
    assert.equal(body.id, ID)
    assert.equal(body.summary, "All systems nominal")
    // only recs for this report_id are returned
    assert.equal(body.recommendations.length, 2)
  } finally { await close() }
})

test("GET /v1/reports/:id - success with empty recommendations", async () => {
  reset()
  db.reports.push(makeReport({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; recommendations: unknown[] }
    assert.equal(body.id, ID)
    assert.equal(body.recommendations.length, 0)
  } finally { await close() }
})

test("GET /v1/reports/:id - db error → 500", async () => {
  reset()
  db.reports.push(makeReport({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/${ID}`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── POST /v1/reports/generate ─────────────────────────────────────────────────
test("POST /v1/reports/generate - generates then returns latest report", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/generate`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; summary: string }
    assert.equal(db.generateCalls, 1)
    assert.equal(body.id, "99999999-9999-4999-8999-999999999999")
    assert.equal(body.summary, "Freshly generated")
    assert.equal(db.reports.length, 1)
  } finally { await close() }
})

test("POST /v1/reports/generate - reporter throws → 500", async () => {
  reset()
  db.reporterThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/reports/generate`, { method: "POST" })
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "reporter exploded")
    assert.equal(db.generateCalls, 1)
  } finally { await close() }
})

test("POST /v1/reports/generate - db error on latest fetch → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    // generateWeeklyReport runs (pushes a report), then the SELECT throws.
    db.throwNext = true
    const res = await fetch(`${baseUrl}/v1/reports/generate`, { method: "POST" })
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
    assert.equal(db.generateCalls, 1)
  } finally { await close() }
})
