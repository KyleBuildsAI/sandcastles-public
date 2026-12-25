/**
 * Meta-harness route tests (services/api/src/routes/meta-harness.ts).
 *
 * Harness mirrors wallets-routes.test.ts / schedules-routes.test.ts: mount the
 * Router on a bare Express app, hit it with native fetch on a random port.
 *
 * Mocks:
 *   - ../lib/db.js                          in-memory SQL-matching fake
 *   - ../lib/observability/logger.js        no-op logEvent (used statically by
 *                                           the route AND by the REAL
 *                                           context-health-calibration helper)
 *   - ../lib/llm.js                         synthetic chatCompletion so the REAL
 *                                           runCalibration background path never
 *                                           does cloud I/O and always terminates
 *   - ../lib/observability/reporter.js      getMetaHarnessRunStatus /
 *                                           runMetaHarnessImprovementNow
 *                                           (dynamically imported in handlers)
 *   - ../lib/observability/schedule-info.js getNextWeeklyReportTime
 *                                           (dynamically imported in handler)
 *
 * Kept REAL (pure → free coverage):
 *   - ../lib/validation.js                  UUID_REGEX
 *   - ../lib/context-health-calibration.js  estimateCost (pure) + runCalibration
 *                                           (driven via the mocked llm.js)
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ChangeRow {
  id: string
  report_id: string | null
  title: string
  rationale: string | null
  category: string | null
  severity: string | null
  risk_level: string | null
  status: string
  applied_notes: string | null
  applied_at: string | null
  rejected_at: string | null
  created_at: string
  updated_at: string
  action: { type: string; params: Record<string, unknown> } | null
  executed_at: string | null
  execution_result: unknown | null
}

function makeChange(over: Partial<ChangeRow> = {}): ChangeRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    report_id: null,
    title: "Tune retrieval",
    rationale: "because",
    category: "retrieval",
    severity: "warn",
    risk_level: "low",
    status: "pending",
    applied_notes: null,
    applied_at: null,
    rejected_at: null,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    action: null,
    executed_at: null,
    execution_result: null,
    ...over,
  }
}

interface ReportRow {
  id: string
  created_at: string
  report_type: string
}

interface CalibrationRow {
  id: string
  model_name: string
  status: string
  test_size_tokens_low: number
  test_size_tokens_high: number
  trials_per_size: number
  accuracy_low: number | null
  accuracy_high: number | null
  cost_estimate_usd: number
  cost_actual_usd: number | null
  error_message: string | null
  raw_results: unknown | null
  completed_at: string | null
  created_at: string
}

interface ModelRow {
  name: string
  context_window: number
  input_cost_per_million: string
  output_cost_per_million: string
}

const db = {
  changes: [] as ChangeRow[],
  reports: [] as ReportRow[],
  calibrations: [] as CalibrationRow[],
  models: [] as ModelRow[],
  // reporter.js mock state
  reporterRunning: false,
  reporterThrowNow: false,
  // llm.js mock state - force calibration background path to error
  llmThrow: false,
  calibSeq: 0,
  throwNext: false,
  // skills fixture for action-executor tests
  skills: [] as Array<{ slug: string; enabled: boolean }>,
  // meta-harness/schedule.js mock state
  nextScanAt: "2026-05-03T00:00:00Z" as string | null,
  metaConfig: {
    schedule_enabled: true,
    interval_hours: 24,
    auto_apply_low_risk: false,
    last_scan_at: null as string | null,
    updated_at: "2026-05-01T00:00:00Z",
  },
  metaConfigPatches: [] as Array<Record<string, unknown>>,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET recommendations (LEFT JOIN reports) ──────────────────────
      if (s.startsWith("SELECT mhc.id, mhc.report_id") && s.includes("FROM meta_harness_changes mhc")) {
        let rows = db.changes.map((c) => ({
          ...c,
          period_start: null as string | null,
          period_end: null as string | null,
        }))
        if (s.includes("WHERE mhc.status = $1")) {
          const [status] = params as [string]
          rows = rows.filter((r) => r.status === status)
        }
        return { rows }
      }

      // ── summary GROUP BY ─────────────────────────────────────────────
      if (s.startsWith("SELECT status, severity, risk_level, category, COUNT(*)::text AS cnt")) {
        const buckets = new Map<string, { status: string; severity: string | null; risk_level: string | null; category: string | null; cnt: string }>()
        for (const c of db.changes) {
          const key = `${c.status}|${c.severity}|${c.risk_level}|${c.category}`
          const existing = buckets.get(key)
          if (existing) {
            existing.cnt = String(parseInt(existing.cnt, 10) + 1)
          } else {
            buckets.set(key, { status: c.status, severity: c.severity, risk_level: c.risk_level, category: c.category, cnt: "1" })
          }
        }
        return { rows: [...buckets.values()] }
      }

      // ── bulk-apply candidates ────────────────────────────────────────
      if (s.startsWith("SELECT id, status, risk_level, title, action FROM meta_harness_changes")) {
        let rows = db.changes.map((c) => ({ id: c.id, status: c.status, risk_level: c.risk_level, title: c.title, action: c.action }))
        if (s.includes("WHERE id = ANY($1::uuid[])")) {
          const [ids] = params as [string[]]
          rows = rows.filter((r) => ids.includes(r.id))
        }
        return { rows }
      }

      // ── executions audit trail ───────────────────────────────────────
      if (s.startsWith("SELECT id, title, category, risk_level, status, action, executed_at")) {
        const rows = db.changes
          .filter((c) => c.action !== null && c.execution_result !== null)
          .map((c) => ({
            id: c.id, title: c.title, category: c.category, risk_level: c.risk_level,
            status: c.status, action: c.action, executed_at: c.executed_at,
            execution_result: c.execution_result, applied_notes: c.applied_notes, updated_at: c.updated_at,
          }))
        return { rows }
      }

      // ── apply preflight: load status + action ────────────────────────
      if (s.startsWith("SELECT id, status, action FROM meta_harness_changes")) {
        const [id] = params as [string]
        const row = db.changes.find((c) => c.id === id)
        return { rows: row ? [{ id: row.id, status: row.status, action: row.action }] : [] }
      }
      if (s.startsWith("SELECT * FROM meta_harness_changes WHERE id = $1")) {
        const [id] = params as [string]
        const row = db.changes.find((c) => c.id === id)
        return { rows: row ? [{ ...row }] : [] }
      }

      // ── actioned apply: execute-then-mark (executed_at present) ──────
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'applied'") && s.includes("executed_at = NOW()") && s.includes("RETURNING *")) {
        const [execution, notes, id] = params as [string, string | null, string]
        const row = db.changes.find((c) => c.id === id)
        if (!row) return { rows: [] }
        row.status = "applied"
        row.applied_at = "2026-05-02T00:00:00Z"
        row.executed_at = "2026-05-02T00:00:00Z"
        row.execution_result = JSON.parse(execution)
        row.applied_notes = notes
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [{ ...row }] }
      }
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'applied'") && s.includes("executed_at = NOW()") && s.includes("AND status = 'pending'")) {
        const [execution, notes, id] = params as [string, string | null, string]
        const row = db.changes.find((c) => c.id === id)
        if (!row || row.status !== "pending") return { rows: [], rowCount: 0 }
        row.status = "applied"
        row.applied_at = "2026-05-02T00:00:00Z"
        row.executed_at = "2026-05-02T00:00:00Z"
        row.execution_result = JSON.parse(execution)
        if (notes !== null) row.applied_notes = notes
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [], rowCount: 1 }
      }

      // ── record failed execution attempt ──────────────────────────────
      if (s.startsWith("UPDATE meta_harness_changes SET execution_result = $1")) {
        const [execution, id] = params as [string, string]
        const row = db.changes.find((c) => c.id === id)
        if (row) {
          row.execution_result = JSON.parse(execution)
          row.updated_at = "2026-05-02T00:00:00Z"
        }
        return { rows: [], rowCount: row ? 1 : 0 }
      }

      // ── action executors (real actions.ts runs under these mocks) ────
      if (s.startsWith("UPDATE skills SET enabled = $1")) {
        const [enabled, slug] = params as [boolean, string]
        const skill = db.skills.find((x) => x.slug === slug)
        if (!skill) return { rows: [] }
        skill.enabled = enabled
        return { rows: [{ slug: skill.slug, enabled: skill.enabled }] }
      }
      if (s.startsWith("UPDATE model_registry SET enabled = $1")) {
        const [enabled, name] = params as [boolean, string]
        const m = db.models.find((x) => x.name === name)
        if (!m) return { rows: [] }
        return { rows: [{ name, enabled }] }
      }

      // ── apply / reject / reset / bulk-apply update on meta_harness_changes ─
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'applied'") && s.includes("RETURNING *")) {
        const [notes, id] = params as [string | null, string]
        const row = db.changes.find((c) => c.id === id)
        if (!row) return { rows: [] }
        row.status = "applied"
        row.applied_at = "2026-05-02T00:00:00Z"
        row.applied_notes = notes
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [{ ...row }] }
      }
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'rejected'") && s.includes("RETURNING *")) {
        const [notes, id] = params as [string | null, string]
        const row = db.changes.find((c) => c.id === id)
        if (!row) return { rows: [] }
        row.status = "rejected"
        row.rejected_at = "2026-05-02T00:00:00Z"
        row.applied_notes = notes
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [{ ...row }] }
      }
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'pending'") && s.includes("RETURNING *")) {
        const [id] = params as [string]
        const row = db.changes.find((c) => c.id === id)
        if (!row) return { rows: [] }
        row.status = "pending"
        row.applied_at = null
        row.rejected_at = null
        row.applied_notes = null
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [{ ...row }] }
      }
      if (s.startsWith("UPDATE meta_harness_changes SET status = 'applied'") && s.includes("AND status = 'pending'")) {
        const [notes, id] = params as [string | null, string]
        const row = db.changes.find((c) => c.id === id)
        if (!row || row.status !== "pending") return { rows: [], rowCount: 0 }
        row.status = "applied"
        row.applied_at = "2026-05-02T00:00:00Z"
        if (notes !== null) row.applied_notes = notes
        row.updated_at = "2026-05-02T00:00:00Z"
        return { rows: [], rowCount: 1 }
      }

      // ── status: last manual/weekly report ────────────────────────────
      if (s.startsWith("SELECT id, created_at, report_type FROM reports")) {
        const sorted = [...db.reports].sort((a, b) => b.created_at.localeCompare(a.created_at))
        return { rows: sorted.slice(0, 1) }
      }

      // ── model_registry lookup (estimate / calibration) ───────────────
      if (s.startsWith("SELECT context_window, input_cost_per_million, output_cost_per_million FROM model_registry")) {
        const [name] = params as [string]
        const m = db.models.find((x) => x.name === name)
        return { rows: m ? [{ context_window: m.context_window, input_cost_per_million: m.input_cost_per_million, output_cost_per_million: m.output_cost_per_million }] : [] }
      }

      // ── calibration insert ───────────────────────────────────────────
      if (s.startsWith("INSERT INTO context_health_calibration_runs")) {
        const [model_name, low, high, trials, costEst] = params as [string, number, number, number, number]
        db.calibSeq += 1
        const id = `cal-${db.calibSeq}`
        db.calibrations.push({
          id,
          model_name,
          status: "pending",
          test_size_tokens_low: low,
          test_size_tokens_high: high,
          trials_per_size: trials,
          accuracy_low: null,
          accuracy_high: null,
          cost_estimate_usd: costEst,
          cost_actual_usd: null,
          error_message: null,
          raw_results: null,
          completed_at: null,
          created_at: "2026-05-02T00:00:00Z",
        })
        return { rows: [{ id }] }
      }

      // ── calibration background state transitions ─────────────────────
      if (s.startsWith("UPDATE context_health_calibration_runs SET status = 'running'")) {
        const [id] = params as [string]
        const row = db.calibrations.find((c) => c.id === id)
        if (row) row.status = "running"
        return { rows: [] }
      }
      if (s.startsWith("UPDATE context_health_calibration_runs SET status = 'complete'")) {
        const [accLow, accHigh, costActual, raw, id] = params as [number, number, number, string, string]
        const row = db.calibrations.find((c) => c.id === id)
        if (row) {
          row.status = "complete"
          row.accuracy_low = accLow
          row.accuracy_high = accHigh
          row.cost_actual_usd = costActual
          row.raw_results = raw
          row.completed_at = "2026-05-02T00:00:00Z"
        }
        return { rows: [] }
      }
      if (s.startsWith("UPDATE context_health_calibration_runs SET status = 'error'")) {
        const [message, id] = params as [string, string]
        const row = db.calibrations.find((c) => c.id === id)
        if (row) {
          row.status = "error"
          row.error_message = message
          row.completed_at = "2026-05-02T00:00:00Z"
        }
        return { rows: [] }
      }

      // ── calibration list ─────────────────────────────────────────────
      if (s.startsWith("SELECT id, model_name, status, test_size_tokens_low")) {
        let rows = db.calibrations.map((c) => ({ ...c }))
        if (s.includes("WHERE model_name = $1")) {
          const [name] = params as [string]
          rows = rows.filter((r) => r.model_name === name)
        }
        return { rows }
      }

      // ── single calibration ───────────────────────────────────────────
      if (s.startsWith("SELECT * FROM context_health_calibration_runs WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.calibrations.filter((c) => c.id === id).map((c) => ({ ...c })) }
      }

      // ── log_entries insert from logEvent (should be mocked away, but
      //    accept it harmlessly if the real path ever fires) ────────────
      if (s.startsWith("INSERT INTO log_entries")) return { rows: [] }

      return { rows: [] }
    },
  },
})

// observability/logger.js - statically imported by the route AND by the REAL
// context-health-calibration helper. No-op so background runs never touch db.
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: async () => {},
  },
})

// llm.js - used by the REAL runCalibration background path. Synthetic reply
// that always terminates; `llmThrow` forces the calibration error branch.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async () => {
      if (db.llmThrow) throw new Error("llm exploded")
      return {
        content: "11111111-1111-4111-8111-111111111111",
        model: "test-model",
        input_tokens: 10,
        output_tokens: 5,
        cost_usd: 0,
      }
    },
  },
})

// observability/reporter.js - dynamically imported in /status and /run-now.
mock.module("../lib/observability/reporter.js", {
  namedExports: {
    getMetaHarnessRunStatus: () => ({
      running: db.reporterRunning,
      started_at: db.reporterRunning ? "2026-05-02T00:00:00Z" : null,
    }),
    runMetaHarnessImprovementNow: async () => {
      if (db.reporterThrowNow) throw new Error("run failed")
      return {
        report_id: "rep-1",
        recommendations_added: 2,
        duration_ms: 1234,
        started_at: "2026-05-02T00:00:00Z",
        finished_at: "2026-05-02T00:01:00Z",
      }
    },
  },
})

// observability/schedule-info.js - dynamically imported in /status.
mock.module("../lib/observability/schedule-info.js", {
  namedExports: {
    getNextWeeklyReportTime: async () => "2026-05-09T16:00:00Z",
    getNextRepeatableRun: async () => null,
  },
})

// meta-harness/schedule.js - dynamically imported in /status and /config.
mock.module("../lib/meta-harness/schedule.js", {
  namedExports: {
    getNextScanTime: async () => db.nextScanAt,
    getMetaHarnessConfig: async () => ({ ...db.metaConfig }),
    updateMetaHarnessConfig: async (patch: Record<string, unknown>) => {
      db.metaConfigPatches.push(patch)
      Object.assign(db.metaConfig, patch)
      db.metaConfig.updated_at = "2026-05-02T00:00:00Z"
      return { ...db.metaConfig }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const metaHarness = (await import(`../routes/meta-harness.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(metaHarness)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.changes = []
  db.reports = []
  db.calibrations = []
  db.models = []
  db.reporterRunning = false
  db.reporterThrowNow = false
  db.llmThrow = false
  db.calibSeq = 0
  db.throwNext = false
  db.skills = []
  db.nextScanAt = "2026-05-03T00:00:00Z"
  db.metaConfig = {
    schedule_enabled: true,
    interval_hours: 24,
    auto_apply_low_risk: false,
    last_scan_at: null,
    updated_at: "2026-05-01T00:00:00Z",
  }
  db.metaConfigPatches = []
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

function makeModel(over: Partial<ModelRow> = {}): ModelRow {
  return {
    name: "test-model",
    context_window: 200_000,
    input_cost_per_million: "3",
    output_cost_per_million: "15",
    ...over,
  }
}

// ── GET /v1/meta-harness/recommendations ──────────────────────────────────────
test("GET recommendations - lists all", async () => {
  reset()
  db.changes.push(makeChange({ id: ID }), makeChange({ id: ID2, status: "applied" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations`)
    assert.equal(res.status, 200)
    const body = await res.json() as { recommendations: unknown[] }
    assert.equal(body.recommendations.length, 2)
  } finally { await close() }
})

test("GET recommendations - valid status filter narrows results", async () => {
  reset()
  db.changes.push(makeChange({ id: ID, status: "pending" }), makeChange({ id: ID2, status: "applied" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations?status=applied&limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json() as { recommendations: Array<{ status: string }> }
    assert.equal(body.recommendations.length, 1)
    assert.equal(body.recommendations[0].status, "applied")
  } finally { await close() }
})

test("GET recommendations - invalid status filter → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations?status=bogus`)).status, 400) } finally { await close() }
})

test("GET recommendations - non-positive limit falls back to default (200)", async () => {
  reset()
  db.changes.push(makeChange({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations?limit=-5`)
    assert.equal(res.status, 200)
    const body = await res.json() as { recommendations: unknown[] }
    assert.equal(body.recommendations.length, 1)
  } finally { await close() }
})

test("GET recommendations - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations`)).status, 500) } finally { await close() }
})

// ── POST /v1/meta-harness/recommendations/:id/apply ───────────────────────────
test("POST apply - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${BAD}/apply`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST apply - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/apply`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST apply - success marks applied with notes", async () => {
  reset()
  db.changes.push(makeChange({ id: ID, status: "pending" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/apply`, j({ notes: "did it" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; applied_notes: string }
    assert.equal(body.status, "applied")
    assert.equal(body.applied_notes, "did it")
    assert.equal(db.changes[0].status, "applied")
  } finally { await close() }
})

test("POST apply - db error → 500", async () => {
  reset()
  db.changes.push(makeChange({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/apply`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/meta-harness/recommendations/:id/reject ──────────────────────────
test("POST reject - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${BAD}/reject`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST reject - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/reject`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST reject - success marks rejected (no notes → null)", async () => {
  reset()
  db.changes.push(makeChange({ id: ID, status: "pending" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/reject`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; applied_notes: string | null }
    assert.equal(body.status, "rejected")
    assert.equal(body.applied_notes, null)
  } finally { await close() }
})

// ── GET /v1/meta-harness/summary ──────────────────────────────────────────────
test("GET summary - counts + pending breakdowns", async () => {
  reset()
  db.changes.push(
    makeChange({ id: ID, status: "pending", severity: "critical", risk_level: "high", category: "retrieval" }),
    makeChange({ id: ID2, status: "pending", severity: "warn", risk_level: "medium", category: null }),
    makeChange({ id: "33333333-3333-4333-8333-333333333333", status: "applied", severity: "info", risk_level: "low", category: "x" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/summary`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      counts: Record<string, number>
      pending_by_severity: Record<string, number>
      pending_by_risk: Record<string, number>
      pending_by_category: Record<string, number>
      total_pending: number
    }
    assert.equal(body.counts.pending, 2)
    assert.equal(body.counts.applied, 1)
    assert.equal(body.total_pending, 2)
    assert.equal(body.pending_by_severity.critical, 1)
    assert.equal(body.pending_by_severity.warn, 1)
    assert.equal(body.pending_by_risk.high, 1)
    assert.equal(body.pending_by_risk.medium, 1)
    // null category folds into "general"
    assert.equal(body.pending_by_category.general, 1)
    assert.equal(body.pending_by_category.retrieval, 1)
  } finally { await close() }
})

test("GET summary - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/summary`)).status, 500) } finally { await close() }
})

// ── POST /v1/meta-harness/recommendations/bulk-apply ──────────────────────────
test("bulk-apply - default risk levels apply low/medium pending, skip high + non-pending", async () => {
  reset()
  db.changes.push(
    makeChange({ id: ID, status: "pending", risk_level: "low" }),
    makeChange({ id: ID2, status: "pending", risk_level: "high" }),
    makeChange({ id: "33333333-3333-4333-8333-333333333333", status: "applied", risk_level: "low" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({ notes: "batch" }))
    assert.equal(res.status, 200)
    const body = await res.json() as {
      applied: Array<{ id: string }>
      skipped: Array<{ id: string; reason: string }>
      summary: { applied_count: number; skipped_count: number; failed_count: number }
    }
    assert.equal(body.summary.applied_count, 1)
    assert.equal(body.applied[0].id, ID)
    assert.equal(body.summary.skipped_count, 2)
    assert.equal(body.summary.failed_count, 0)
    const reasons = body.skipped.map((x) => x.reason)
    assert.ok(reasons.some((r) => r.includes("risk=high")))
    assert.ok(reasons.some((r) => r.includes("already applied")))
  } finally { await close() }
})

test("bulk-apply - explicit include_risk_levels with high applies high-risk", async () => {
  reset()
  db.changes.push(makeChange({ id: ID, status: "pending", risk_level: "high" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({ include_risk_levels: ["high"] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { summary: { applied_count: number } }
    assert.equal(body.summary.applied_count, 1)
  } finally { await close() }
})

test("bulk-apply - empty/invalid include_risk_levels → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({ include_risk_levels: ["bogus"] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("bulk-apply - recommendation_ids filter restricts candidates", async () => {
  reset()
  db.changes.push(
    makeChange({ id: ID, status: "pending", risk_level: "low" }),
    makeChange({ id: ID2, status: "pending", risk_level: "low" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({ recommendation_ids: [ID] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { applied: Array<{ id: string }>; summary: { applied_count: number } }
    assert.equal(body.summary.applied_count, 1)
    assert.equal(body.applied[0].id, ID)
    // the other one was never a candidate
    assert.equal(db.changes.find((c) => c.id === ID2)?.status, "pending")
  } finally { await close() }
})

test("bulk-apply - recommendation_ids with no valid UUIDs → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({ recommendation_ids: [BAD, 123] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("bulk-apply - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({}))).status, 500) } finally { await close() }
})

// ── GET /v1/meta-harness/status ───────────────────────────────────────────────
test("GET status - running flag + last run + next scheduled", async () => {
  reset()
  db.reporterRunning = true
  db.reports.push({ id: "rep-9", created_at: "2026-05-01T00:00:00Z", report_type: "manual_improvement" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      running: boolean
      last_run_id: string | null
      last_run_type: string | null
      next_scheduled_at: string | null
    }
    assert.equal(body.running, true)
    assert.equal(body.last_run_id, "rep-9")
    assert.equal(body.last_run_type, "manual_improvement")
    assert.equal(body.next_scheduled_at, "2026-05-09T16:00:00Z")
  } finally { await close() }
})

test("GET status - no prior runs → nulls", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as { last_run_id: string | null; running: boolean }
    assert.equal(body.last_run_id, null)
    assert.equal(body.running, false)
  } finally { await close() }
})

test("GET status - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/status`)).status, 500) } finally { await close() }
})

// ── GET/PUT /v1/meta-harness/config ───────────────────────────────────────────
test("GET config - returns config + next_scan_at", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/config`)
    assert.equal(res.status, 200)
    const body = await res.json() as { interval_hours: number; schedule_enabled: boolean; next_scan_at: string | null }
    assert.equal(body.schedule_enabled, true)
    assert.equal(body.interval_hours, 24)
    assert.equal(body.next_scan_at, "2026-05-03T00:00:00Z")
  } finally { await close() }
})

test("PUT config - updates interval and returns new config", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/config`, j({ interval_hours: 6 }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { interval_hours: number }
    assert.equal(body.interval_hours, 6)
    assert.deepEqual(db.metaConfigPatches, [{ interval_hours: 6 }])
  } finally { await close() }
})

test("PUT config - accepts booleans for enable + auto-apply", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/config`, j({ schedule_enabled: false, auto_apply_low_risk: true }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { schedule_enabled: boolean; auto_apply_low_risk: boolean }
    assert.equal(body.schedule_enabled, false)
    assert.equal(body.auto_apply_low_risk, true)
  } finally { await close() }
})

test("PUT config - interval out of range → 400, no patch applied", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({ interval_hours: 0 }, "PUT"))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({ interval_hours: 721 }, "PUT"))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({ interval_hours: 1.5 }, "PUT"))).status, 400)
    assert.equal(db.metaConfigPatches.length, 0)
  } finally { await close() }
})

test("PUT config - non-boolean toggle → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({ schedule_enabled: "yes" }, "PUT"))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({ auto_apply_low_risk: 1 }, "PUT"))).status, 400)
    assert.equal(db.metaConfigPatches.length, 0)
  } finally { await close() }
})

test("PUT config - empty body → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/meta-harness/config`, j({}, "PUT"))).status, 400)
  } finally { await close() }
})

// ── executable actions (migration 119) ───────────────────────────────────────
test("GET actions - lists the whitelisted registry with risk floors", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/actions`)
    assert.equal(res.status, 200)
    const body = await res.json() as { actions: Array<{ type: string; risk_floor: string }> }
    const types = body.actions.map((a) => a.type).sort()
    assert.deepEqual(types, [
      "kairos.set_detector_param",
      "meta_harness.set_interval",
      "model.set_enabled",
      "routing_rule.create",
      "routing_rule.set_enabled",
      "skill.set_enabled",
    ])
    assert.equal(body.actions.find((a) => a.type === "model.set_enabled")!.risk_floor, "high")
    assert.equal(body.actions.find((a) => a.type === "routing_rule.create")!.risk_floor, "high")
  } finally { await close() }
})

test("POST apply - actioned rec executes the action, then marks applied", async () => {
  reset()
  db.skills.push({ slug: "broken-skill", enabled: true })
  db.changes.push(makeChange({
    id: ID,
    action: { type: "skill.set_enabled", params: { slug: "broken-skill", enabled: false } },
  }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/apply`, j({ notes: "auto" }))
    assert.equal(res.status, 200)
    const body = await res.json() as ChangeRow
    assert.equal(body.status, "applied")
    assert.ok(body.executed_at)
    assert.equal((body.execution_result as { ok: boolean }).ok, true)
    // The change actually happened, not just bookkeeping:
    assert.equal(db.skills[0].enabled, false)
  } finally { await close() }
})

test("POST apply - failing action → 422 and the rec stays pending", async () => {
  reset()
  db.changes.push(makeChange({
    id: ID,
    action: { type: "skill.set_enabled", params: { slug: "ghost", enabled: false } },
  }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/apply`, j({}))
    assert.equal(res.status, 422)
    assert.equal(db.changes[0].status, "pending")
    assert.equal((db.changes[0].execution_result as { ok: boolean }).ok, false)
  } finally { await close() }
})

test("GET executions - returns only recs whose action ran or was attempted", async () => {
  reset()
  db.changes.push(
    makeChange({ id: ID }), // advisory, never executed - excluded
    makeChange({
      id: ID2,
      status: "applied",
      action: { type: "skill.set_enabled", params: { slug: "x", enabled: false } },
      executed_at: "2026-05-02T00:00:00Z",
      execution_result: { ok: true, detail: { slug: "x", enabled: false } },
    }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/executions`)
    assert.equal(res.status, 200)
    const body = await res.json() as { executions: Array<{ id: string }> }
    assert.deepEqual(body.executions.map((e) => e.id), [ID2])
  } finally { await close() }
})

test("POST bulk-apply - executes actioned recs; failures land in failed bucket", async () => {
  reset()
  db.skills.push({ slug: "ok-skill", enabled: true })
  db.changes.push(
    makeChange({ id: ID, action: { type: "skill.set_enabled", params: { slug: "ok-skill", enabled: false } } }),
    makeChange({ id: ID2, action: { type: "skill.set_enabled", params: { slug: "ghost", enabled: false } } }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/bulk-apply`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { applied: Array<{ id: string }>; failed: Array<{ id: string }> }
    assert.deepEqual(body.applied.map((r) => r.id), [ID])
    assert.deepEqual(body.failed.map((r) => r.id), [ID2])
    assert.equal(db.skills[0].enabled, false)
    assert.equal(db.changes[1].status, "pending")
  } finally { await close() }
})

// ── POST /v1/meta-harness/run-now ─────────────────────────────────────────────
test("POST run-now - success → result", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/run-now`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { report_id: string; recommendations_added: number }
    assert.equal(body.report_id, "rep-1")
    assert.equal(body.recommendations_added, 2)
  } finally { await close() }
})

test("POST run-now - already running → 409", async () => {
  reset()
  db.reporterRunning = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/run-now`, { method: "POST" })
    assert.equal(res.status, 409)
    const body = await res.json() as { running: boolean }
    assert.equal(body.running, true)
  } finally { await close() }
})

test("POST run-now - error → 500", async () => {
  reset()
  db.reporterThrowNow = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/run-now`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/meta-harness/recommendations/:id/reset ───────────────────────────
test("POST reset - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${BAD}/reset`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST reset - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/reset`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST reset - success clears status back to pending", async () => {
  reset()
  db.changes.push(makeChange({ id: ID, status: "applied", applied_at: "2026-05-02T00:00:00Z", applied_notes: "x" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/reset`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; applied_at: string | null }
    assert.equal(body.status, "pending")
    assert.equal(body.applied_at, null)
    assert.equal(db.changes[0].status, "pending")
  } finally { await close() }
})

test("POST reset - db error → 500", async () => {
  reset()
  db.changes.push(makeChange({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/recommendations/${ID}/reset`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/meta-harness/context-health-calibration/estimate ─────────────────
test("estimate - missing model_name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("estimate - bad size ordering (high <= low) → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 5000, test_size_high: 1000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("estimate - high exceeds MAX_TEST_SIZE_TOKENS → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 300000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("estimate - trials out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 99 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("estimate - model not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "ghost", test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("estimate - high exceeds model context window → 400", async () => {
  reset()
  db.models.push(makeModel({ name: "test-model", context_window: 4000 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("estimate - success returns cost estimate (real estimateCost)", async () => {
  reset()
  db.models.push(makeModel())
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 3 }))
    assert.equal(res.status, 200)
    const body = await res.json() as { estimated_input_tokens: number; estimated_output_tokens: number; estimated_cost_usd: number }
    // (1000+5000)*3 = 18000 input; 3*2*50 = 300 output
    assert.equal(body.estimated_input_tokens, 18000)
    assert.equal(body.estimated_output_tokens, 300)
    assert.ok(body.estimated_cost_usd >= 0)
  } finally { await close() }
})

test("estimate - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/meta-harness/context-health-calibration (start run) ──────────────
test("calibration start - missing model_name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - bad size ordering → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 5000, test_size_high: 1000, acknowledged_cost_usd: 1 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - high exceeds max → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 300000, acknowledged_cost_usd: 1 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - trials out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 0, acknowledged_cost_usd: 1 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - missing acknowledged_cost_usd → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - model not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "ghost", test_size_low: 1000, test_size_high: 5000, acknowledged_cost_usd: 0 }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("calibration start - high exceeds model window → 400", async () => {
  reset()
  db.models.push(makeModel({ context_window: 4000 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, acknowledged_cost_usd: 0 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("calibration start - acknowledged cost mismatch → 400", async () => {
  reset()
  db.models.push(makeModel())
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 3, acknowledged_cost_usd: 999 }))
    assert.equal(res.status, 400)
    const body = await res.json() as { current_estimate: { estimated_cost_usd: number } }
    assert.ok(body.current_estimate)
  } finally { await close() }
})

test("calibration start - success → 202 (run inserted, background completes)", async () => {
  reset()
  db.models.push(makeModel())
  const { baseUrl, close } = await startApp()
  try {
    // First fetch the true estimate so the acknowledged cost matches.
    const est = await (await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 1 }))).json() as { estimated_cost_usd: number }
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 1, acknowledged_cost_usd: est.estimated_cost_usd }))
    assert.equal(res.status, 202)
    const body = await res.json() as { id: string; status: string; cost_estimate_usd: number }
    assert.equal(body.status, "pending")
    assert.ok(body.id)
    assert.equal(db.calibrations.length, 1)
    // Drain the fire-and-forget background calibration to a terminal state so
    // it doesn't leak across tests / hang the runner.
    for (let i = 0; i < 100 && db.calibrations[0].status !== "complete" && db.calibrations[0].status !== "error"; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(db.calibrations[0].status, "complete")
  } finally { await close() }
})

test("calibration start - background error branch when llm throws", async () => {
  reset()
  db.models.push(makeModel())
  db.llmThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const est = await (await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/estimate`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 1 }))).json() as { estimated_cost_usd: number }
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, trials_per_size: 1, acknowledged_cost_usd: est.estimated_cost_usd }))
    assert.equal(res.status, 202)
    // runCalibration swallows per-trial errors (returns accuracy 0), so the
    // background path still reaches the 'complete' update - drive it to a
    // terminal state either way.
    for (let i = 0; i < 100 && db.calibrations[0].status !== "complete" && db.calibrations[0].status !== "error"; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.ok(db.calibrations[0].status === "complete" || db.calibrations[0].status === "error")
  } finally { await close() }
})

test("calibration start - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`, j({ model_name: "test-model", test_size_low: 1000, test_size_high: 5000, acknowledged_cost_usd: 0 }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/meta-harness/context-health-calibration (list) ────────────────────
test("calibration list - all + model filter", async () => {
  reset()
  db.calibrations.push(
    { id: "cal-a", model_name: "m1", status: "complete", test_size_tokens_low: 1, test_size_tokens_high: 2, trials_per_size: 1, accuracy_low: 1, accuracy_high: 1, cost_estimate_usd: 0, cost_actual_usd: 0, error_message: null, raw_results: null, completed_at: null, created_at: "2026-05-02T00:00:00Z" },
    { id: "cal-b", model_name: "m2", status: "complete", test_size_tokens_low: 1, test_size_tokens_high: 2, trials_per_size: 1, accuracy_low: 1, accuracy_high: 1, cost_estimate_usd: 0, cost_actual_usd: 0, error_message: null, raw_results: null, completed_at: null, created_at: "2026-05-02T00:00:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`)).json() as { runs: unknown[] }
    assert.equal(all.runs.length, 2)
    const filtered = await (await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration?model=m1`)).json() as { runs: Array<{ model_name: string }> }
    assert.equal(filtered.runs.length, 1)
    assert.equal(filtered.runs[0].model_name, "m1")
  } finally { await close() }
})

test("calibration list - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration`)).status, 500) } finally { await close() }
})

// ── GET /v1/meta-harness/context-health-calibration/:id ───────────────────────
test("calibration single - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/${BAD}`)).status, 400) } finally { await close() }
})

test("calibration single - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/${ID}`)).status, 404) } finally { await close() }
})

test("calibration single - success returns row", async () => {
  reset()
  db.calibrations.push({ id: ID, model_name: "test-model", status: "complete", test_size_tokens_low: 1000, test_size_tokens_high: 5000, trials_per_size: 1, accuracy_low: 1, accuracy_high: 0.5, cost_estimate_usd: 0.1, cost_actual_usd: 0.09, error_message: null, raw_results: { ok: true }, completed_at: "2026-05-02T00:00:00Z", created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; status: string }
    assert.equal(body.id, ID)
    assert.equal(body.status, "complete")
  } finally { await close() }
})

test("calibration single - db error → 500", async () => {
  reset()
  db.calibrations.push({ id: ID, model_name: "m", status: "complete", test_size_tokens_low: 1, test_size_tokens_high: 2, trials_per_size: 1, accuracy_low: 1, accuracy_high: 1, cost_estimate_usd: 0, cost_actual_usd: 0, error_message: null, raw_results: null, completed_at: null, created_at: "2026-05-02T00:00:00Z" })
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/meta-harness/context-health-calibration/${ID}`)).status, 500) } finally { await close() }
})
