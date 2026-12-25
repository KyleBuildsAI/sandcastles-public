/**
 * KAIROS routes tests (services/api/src/routes/kairos.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and observability/logger.js (logEvent
 * no-op + call sink). Keeps the REAL validation.js (UUID_REGEX) and
 * kairos/config.js (validateDetectorConfig is pure) so those branches
 * are exercised live for free coverage.
 *
 * The handlers read an optional req.user ({ id?, sub?, email? }) for the
 * audit `actor` / acknowledged_by; we inject one before mounting so the
 * email-preferred branch is covered.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface AlertRow {
  id: string; detector_id: string; dedupe_key: string; severity: string;
  title: string; body: string; context: unknown;
  first_seen_at: string; last_seen_at: string; occurrence_count: number;
  acknowledged_at: string | null; acknowledged_by: string | null;
  resolved_at: string | null;
}

function makeAlert(over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    detector_id: "workflow-failure-streak", dedupe_key: "dk-1",
    severity: "warn", title: "t", body: "b", context: {},
    first_seen_at: "2026-05-01T00:00:00Z", last_seen_at: "2026-05-02T00:00:00Z",
    occurrence_count: 1, acknowledged_at: null, acknowledged_by: null,
    resolved_at: null,
    ...over,
  }
}

interface ConfigRow {
  detector_id: string; key: string; value: unknown;
  data_type: string; description: string | null; updated_at: string;
}

function makeConfig(over: Partial<ConfigRow> = {}): ConfigRow {
  return {
    detector_id: "workflow-failure-streak", key: "threshold_n", value: 3,
    data_type: "integer", description: null, updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  alerts: [] as AlertRow[],
  configs: [] as ConfigRow[],
  logEvents: [] as Array<{ level: string; component: string; message: string; metadata: Record<string, unknown> }>,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── alerts list (WHERE clause is interpolated; ORDER BY last_seen_at) ──
      if (s.startsWith("SELECT id, detector_id, dedupe_key") && s.includes("FROM alerts") && s.includes("ORDER BY last_seen_at DESC")) {
        let rows = [...db.alerts]
        // emulate the interpolated WHERE for severity + acknowledged filters
        let pIdx = 0
        if (s.includes("severity = $")) {
          const sev = params[pIdx++] as string
          rows = rows.filter((a) => a.severity === sev)
        }
        if (s.includes("acknowledged_at IS NOT NULL")) {
          rows = rows.filter((a) => a.acknowledged_at !== null)
        } else if (s.includes("acknowledged_at IS NULL")) {
          rows = rows.filter((a) => a.acknowledged_at === null)
        }
        rows = rows.sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
        return { rows, rowCount: rows.length }
      }

      // ── single alert probe for acknowledge ──
      if (s.startsWith("SELECT id, acknowledged_at FROM alerts WHERE id = $1")) {
        const [id] = params as [string]
        const a = db.alerts.find((x) => x.id === id)
        return { rows: a ? [{ id: a.id, acknowledged_at: a.acknowledged_at }] : [], rowCount: a ? 1 : 0 }
      }

      // ── acknowledge update ──
      if (s.startsWith("UPDATE alerts SET acknowledged_at = NOW()")) {
        const [ackedBy, id] = params as [string, string]
        const a = db.alerts.find((x) => x.id === id)
        if (!a) return { rows: [], rowCount: 0 }
        a.acknowledged_at = "2026-05-03T00:00:00Z"
        a.acknowledged_by = ackedBy
        return { rows: [{ ...a }], rowCount: 1 }
      }

      // ── config list ──
      if (s.startsWith("SELECT detector_id, key, value, data_type, description, updated_at FROM kairos_detector_config ORDER BY detector_id, key")) {
        const rows = [...db.configs].sort((a, b) =>
          a.detector_id.localeCompare(b.detector_id) || a.key.localeCompare(b.key))
        return { rows, rowCount: rows.length }
      }

      // ── config "before" read (PUT) ──
      if (s.startsWith("SELECT value FROM kairos_detector_config WHERE detector_id = $1 AND key = $2")) {
        const [detectorId, key] = params as [string, string]
        const row = db.configs.find((c) => c.detector_id === detectorId && c.key === key)
        return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 }
      }

      // ── config upsert (PUT) ──
      if (s.startsWith("INSERT INTO kairos_detector_config")) {
        const [detectorId, key, valueJson, dataType] = params as [string, string, string, string]
        const value = JSON.parse(valueJson) as unknown
        let row = db.configs.find((c) => c.detector_id === detectorId && c.key === key)
        if (row) {
          row.value = value
          row.updated_at = "2026-05-03T00:00:00Z"
        } else {
          row = makeConfig({ detector_id: detectorId, key, value, data_type: dataType, updated_at: "2026-05-03T00:00:00Z" })
          db.configs.push(row)
        }
        return { rows: [{ ...row }], rowCount: 1 }
      }

      // ── config delete ──
      if (s.startsWith("DELETE FROM kairos_detector_config")) {
        const [detectorId, key] = params as [string, string]
        const row = db.configs.find((c) => c.detector_id === detectorId && c.key === key)
        if (!row) return { rows: [], rowCount: 0 }
        db.configs = db.configs.filter((c) => !(c.detector_id === detectorId && c.key === key))
        return { rows: [{ value: row.value }], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// logger.js - logEvent is awaited inside PUT/DELETE config handlers. Record
// calls so we can assert the audit line fires; resolve immediately.
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: async (level: string, component: string, message: string, options?: { metadata?: Record<string, unknown> }): Promise<void> => {
      db.logEvents.push({ level, component, message, metadata: options?.metadata ?? {} })
    },
  },
})

const USER = { id: "user-1", sub: "sub-1", email: "alex@example.com" }

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const kairos = (await import(`../routes/kairos.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { (req as unknown as { user: typeof USER }).user = USER; next() })
  app.use(kairos)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.alerts = []; db.configs = []; db.logEvents = []; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/kairos/alerts ─────────────────────────────────────────────────────
test("GET /v1/kairos/alerts - lists all (no filters)", async () => {
  reset()
  db.alerts.push(
    makeAlert({ id: ID, severity: "warn", last_seen_at: "2026-05-02T00:00:00Z" }),
    makeAlert({ id: ID2, severity: "critical", last_seen_at: "2026-05-03T00:00:00Z" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts`)
    assert.equal(res.status, 200)
    const body = await res.json() as { alerts: AlertRow[] }
    assert.equal(body.alerts.length, 2)
    // ORDER BY last_seen_at DESC → ID2 first
    assert.equal(body.alerts[0].id, ID2)
  } finally { await close() }
})

test("GET /v1/kairos/alerts - severity filter (valid)", async () => {
  reset()
  db.alerts.push(
    makeAlert({ id: ID, severity: "warn" }),
    makeAlert({ id: ID2, severity: "critical" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts?severity=critical`)
    assert.equal(res.status, 200)
    const body = await res.json() as { alerts: AlertRow[] }
    assert.equal(body.alerts.length, 1)
    assert.equal(body.alerts[0].severity, "critical")
  } finally { await close() }
})

test("GET /v1/kairos/alerts - invalid severity is ignored (no WHERE clause)", async () => {
  reset()
  db.alerts.push(makeAlert({ id: ID, severity: "warn" }), makeAlert({ id: ID2, severity: "critical" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts?severity=bogus`)
    assert.equal(res.status, 200)
    const body = await res.json() as { alerts: AlertRow[] }
    assert.equal(body.alerts.length, 2)
  } finally { await close() }
})

test("GET /v1/kairos/alerts - acknowledged=true filter", async () => {
  reset()
  db.alerts.push(
    makeAlert({ id: ID, acknowledged_at: "2026-05-02T00:00:00Z" }),
    makeAlert({ id: ID2, acknowledged_at: null }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts?acknowledged=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { alerts: AlertRow[] }
    assert.equal(body.alerts.length, 1)
    assert.equal(body.alerts[0].id, ID)
  } finally { await close() }
})

test("GET /v1/kairos/alerts - acknowledged=false filter + severity combined", async () => {
  reset()
  db.alerts.push(
    makeAlert({ id: ID, severity: "warn", acknowledged_at: null }),
    makeAlert({ id: ID2, severity: "warn", acknowledged_at: "2026-05-02T00:00:00Z" }),
    makeAlert({ id: "33333333-3333-4333-8333-333333333333", severity: "info", acknowledged_at: null }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts?severity=warn&acknowledged=false`)
    assert.equal(res.status, 200)
    const body = await res.json() as { alerts: AlertRow[] }
    assert.equal(body.alerts.length, 1)
    assert.equal(body.alerts[0].id, ID)
  } finally { await close() }
})

test("GET /v1/kairos/alerts - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── POST /v1/kairos/alerts/:id/acknowledge ────────────────────────────────────
test("POST /v1/kairos/alerts/:id/acknowledge - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts/${BAD}/acknowledge`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid alert id")
  } finally { await close() }
})

test("POST /v1/kairos/alerts/:id/acknowledge - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts/${ID}/acknowledge`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Alert not found")
  } finally { await close() }
})

test("POST /v1/kairos/alerts/:id/acknowledge - already acknowledged → 409", async () => {
  reset()
  db.alerts.push(makeAlert({ id: ID, acknowledged_at: "2026-05-02T00:00:00Z" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts/${ID}/acknowledge`, { method: "POST" })
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Alert already acknowledged")
  } finally { await close() }
})

test("POST /v1/kairos/alerts/:id/acknowledge - success → 200 with acked_by from email", async () => {
  reset()
  db.alerts.push(makeAlert({ id: ID, acknowledged_at: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts/${ID}/acknowledge`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { alert: AlertRow }
    assert.equal(body.alert.id, ID)
    assert.equal(body.alert.acknowledged_by, USER.email)
    assert.notEqual(db.alerts[0].acknowledged_at, null)
  } finally { await close() }
})

test("POST /v1/kairos/alerts/:id/acknowledge - db error → 500", async () => {
  reset()
  db.alerts.push(makeAlert({ id: ID, acknowledged_at: null }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/alerts/${ID}/acknowledge`, { method: "POST" })
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/kairos/config ─────────────────────────────────────────────────────
test("GET /v1/kairos/config - groups rows by detector_id", async () => {
  reset()
  db.configs.push(
    makeConfig({ detector_id: "workflow-failure-streak", key: "threshold_n", value: 3 }),
    makeConfig({ detector_id: "workflow-failure-streak", key: "lookback_hours", value: 24 }),
    makeConfig({ detector_id: "litellm-error-spike", key: "min_calls", value: 5 }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config`)
    assert.equal(res.status, 200)
    const body = await res.json() as { detectors: Array<{ detector_id: string; knobs: ConfigRow[] }> }
    assert.equal(body.detectors.length, 2)
    const wfs = body.detectors.find((d) => d.detector_id === "workflow-failure-streak")
    assert.ok(wfs)
    assert.equal(wfs.knobs.length, 2)
    const lle = body.detectors.find((d) => d.detector_id === "litellm-error-spike")
    assert.ok(lle)
    assert.equal(lle.knobs.length, 1)
  } finally { await close() }
})

test("GET /v1/kairos/config - empty → empty detectors array", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config`)
    assert.equal(res.status, 200)
    const body = await res.json() as { detectors: unknown[] }
    assert.equal(body.detectors.length, 0)
  } finally { await close() }
})

test("GET /v1/kairos/config - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/kairos/config`)).status, 500) } finally { await close() }
})

// ── PUT /v1/kairos/config/:detector_id/:key ───────────────────────────────────
test("PUT config - invalid detector_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/Bad_Detector/threshold_n`, j({ value: 3 }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid detector_id")
  } finally { await close() }
})

test("PUT config - invalid key → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/Bad-Key`, j({ value: 3 }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid key")
  } finally { await close() }
})

test("PUT config - body missing 'value' → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, j({}, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Body must include 'value'")
  } finally { await close() }
})

test("PUT config - validateDetectorConfig rejects (unknown key) → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/unknown_knob`, j({ value: 3 }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("Unknown config key"))
  } finally { await close() }
})

test("PUT config - validateDetectorConfig rejects (out of range) → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, j({ value: 0 }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("threshold_n"))
  } finally { await close() }
})

test("PUT config - insert new knob → 200, logs audit with old=null", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, j({ value: 5 }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { knob: ConfigRow }
    assert.equal(body.knob.detector_id, "workflow-failure-streak")
    assert.equal(body.knob.key, "threshold_n")
    assert.equal(body.knob.value, 5)
    assert.equal(body.knob.data_type, "integer")
    assert.equal(db.configs.length, 1)
    assert.equal(db.logEvents.length, 1)
    assert.equal(db.logEvents[0].component, "kairos-config")
    assert.equal(db.logEvents[0].metadata.old, null)
    assert.equal(db.logEvents[0].metadata.new, 5)
    assert.equal(db.logEvents[0].metadata.actor, USER.email)
    assert.equal(db.logEvents[0].metadata.action, "update")
  } finally { await close() }
})

test("PUT config - update existing knob → 200, logs old value", async () => {
  reset()
  db.configs.push(makeConfig({ detector_id: "litellm-error-spike", key: "min_calls", value: 2, data_type: "integer" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/litellm-error-spike/min_calls`, j({ value: 10 }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { knob: ConfigRow }
    assert.equal(body.knob.value, 10)
    assert.equal(db.configs.length, 1)
    assert.equal(db.configs[0].value, 10)
    assert.equal(db.logEvents[0].metadata.old, 2)
    assert.equal(db.logEvents[0].metadata.new, 10)
  } finally { await close() }
})

test("PUT config - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, j({ value: 3 }, "PUT"))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── DELETE /v1/kairos/config/:detector_id/:key ────────────────────────────────
test("DELETE config - invalid detector_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/BAD_DET/threshold_n`, { method: "DELETE" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid detector_id")
  } finally { await close() }
})

test("DELETE config - invalid key → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/BAD-KEY`, { method: "DELETE" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid key")
  } finally { await close() }
})

test("DELETE config - no row → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, { method: "DELETE" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("No config row"))
  } finally { await close() }
})

test("DELETE config - success → 204, logs reset audit", async () => {
  reset()
  db.configs.push(makeConfig({ detector_id: "workflow-failure-streak", key: "threshold_n", value: 7 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, { method: "DELETE" })
    assert.equal(res.status, 204)
    assert.equal(db.configs.length, 0)
    assert.equal(db.logEvents.length, 1)
    assert.equal(db.logEvents[0].component, "kairos-config")
    assert.equal(db.logEvents[0].metadata.old, 7)
    assert.equal(db.logEvents[0].metadata.new, null)
    assert.equal(db.logEvents[0].metadata.action, "reset")
    assert.equal(db.logEvents[0].metadata.actor, USER.email)
  } finally { await close() }
})

test("DELETE config - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/kairos/config/workflow-failure-streak/threshold_n`, { method: "DELETE" })
    assert.equal(res.status, 500)
  } finally { await close() }
})
