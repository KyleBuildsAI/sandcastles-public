/**
 * Webhook route tests (services/api/src/routes/webhooks.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), workflows/executor.js (executeWorkflow),
 * and observability/logger.js (logEvent). Uses the REAL crypto
 * timingSafeEqual via the route's own safeEqual helper so the
 * secret-comparison branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface WebhookRow {
  id: string
  workflow_id: string
  trigger_node_id: string
  path: string
  secret: string | null
  enabled: boolean
}

function makeWebhook(over: Partial<WebhookRow> = {}): WebhookRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    workflow_id: "22222222-2222-4222-8222-222222222222",
    trigger_node_id: "node-1",
    path: "deploy",
    secret: null,
    enabled: true,
    ...over,
  }
}

interface LogCall {
  level: string
  component: string
  message: string
}

const db = {
  webhooks: [] as WebhookRow[],
  hitCounts: {} as Record<string, number>,
  logs: [] as LogCall[],
  executed: [] as Array<{ workflowId: string; payload: Record<string, unknown>; triggeredBy: string }>,
  executorThrows: false,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.startsWith("SELECT id, workflow_id, trigger_node_id, path, secret, enabled FROM workflow_webhooks WHERE path = $1")) {
        const [path] = params as [string]
        return { rows: db.webhooks.filter((w) => w.path === path) }
      }
      if (s.startsWith("UPDATE workflow_webhooks SET hit_count = hit_count + 1")) {
        const [id] = params as [string]
        db.hitCounts[id] = (db.hitCounts[id] ?? 0) + 1
        return { rows: [], rowCount: 1 }
      }
      return { rows: [] }
    },
  },
})

mock.module("../lib/workflows/executor.js", {
  namedExports: {
    executeWorkflow: async (
      workflowId: string,
      payload: Record<string, unknown>,
      triggeredBy: string,
    ) => {
      if (db.executorThrows) throw new Error("executor exploded")
      db.executed.push({ workflowId, payload, triggeredBy })
      return { runId: `run-${workflowId}`, status: "running" }
    },
  },
})

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string) => {
      db.logs.push({ level, component, message })
      return Promise.resolve()
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const webhooks = (await import(`../routes/webhooks.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(webhooks)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.webhooks = []
  db.hitCounts = {}
  db.logs = []
  db.executed = []
  db.executorThrows = false
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const WORKFLOW_ID = "22222222-2222-4222-8222-222222222222"
const SECRET = "s3cr3t-token"
const j = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
})

// ── POST /v1/webhooks/:path - not found ─────────────────────────────────────────
test("POST /v1/webhooks/:path - unknown path → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/nope`, j({ hello: "world" }))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "webhook not found")
  } finally { await close() }
})

// ── POST /v1/webhooks/:path - disabled ──────────────────────────────────────────
test("POST /v1/webhooks/:path - disabled webhook → 403", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy`, j({}))
    assert.equal(res.status, 403)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "webhook disabled")
    assert.equal(db.executed.length, 0)
  } finally { await close() }
})

// ── POST /v1/webhooks/:path - secret enforcement ────────────────────────────────
test("POST /v1/webhooks/:path - secret set, header missing → 401 + warn log", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", secret: SECRET }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy`, j({}))
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "invalid or missing X-SC-Webhook-Secret header")
    assert.equal(db.executed.length, 0)
    assert.equal(db.logs.length, 1)
    assert.equal(db.logs[0].level, "warn")
    assert.equal(db.logs[0].component, "workflow-webhook")
  } finally { await close() }
})

test("POST /v1/webhooks/:path - secret set, wrong header → 401", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", secret: SECRET }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy`, j({}, { "X-SC-Webhook-Secret": "wrong" }))
    assert.equal(res.status, 401)
    assert.equal(db.executed.length, 0)
    assert.equal(db.logs[0].level, "warn")
  } finally { await close() }
})

test("POST /v1/webhooks/:path - secret set, correct header → 202", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", secret: SECRET, workflow_id: WORKFLOW_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy`, j({ a: 1 }, { "X-SC-Webhook-Secret": SECRET }))
    assert.equal(res.status, 202)
    const body = await res.json() as { ok: boolean; workflow_run_id: string; status: string }
    assert.equal(body.ok, true)
    assert.equal(body.workflow_run_id, `run-${WORKFLOW_ID}`)
    assert.equal(body.status, "running")
    assert.equal(db.executed.length, 1)
    assert.equal(db.executed[0].workflowId, WORKFLOW_ID)
    assert.equal(db.executed[0].triggeredBy, "webhook")
    assert.equal(db.hitCounts[ID], 1)
  } finally { await close() }
})

// ── POST /v1/webhooks/:path - happy path, no secret ─────────────────────────────
test("POST /v1/webhooks/:path - no secret, success → 202 with payload forwarded", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", secret: null, workflow_id: WORKFLOW_ID, trigger_node_id: "trig-9" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy?foo=bar`, j({ ref: "main" }))
    assert.equal(res.status, 202)
    const body = await res.json() as { ok: boolean; workflow_run_id: string; status: string }
    assert.equal(body.ok, true)
    assert.equal(body.workflow_run_id, `run-${WORKFLOW_ID}`)
    assert.equal(db.executed.length, 1)
    const payload = db.executed[0].payload as {
      body: Record<string, unknown>
      query: Record<string, unknown>
      webhook_path: string
      trigger_node_id: string
    }
    assert.deepEqual(payload.body, { ref: "main" })
    assert.deepEqual(payload.query, { foo: "bar" })
    assert.equal(payload.webhook_path, "deploy")
    assert.equal(payload.trigger_node_id, "trig-9")
    assert.equal(db.hitCounts[ID], 1)
  } finally { await close() }
})

// ── POST /v1/webhooks/:path - executor failure → 500 ────────────────────────────
test("POST /v1/webhooks/:path - executor throws → 500 + error log", async () => {
  reset()
  db.webhooks.push(makeWebhook({ id: ID, path: "deploy", secret: null, workflow_id: WORKFLOW_ID }))
  db.executorThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/webhooks/deploy`, j({}))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "executor exploded")
    assert.equal(db.executed.length, 0)
    // hit_count is only bumped on success, so it stays unset on failure.
    assert.equal(db.hitCounts[ID], undefined)
    assert.equal(db.logs.length, 1)
    assert.equal(db.logs[0].level, "error")
    assert.equal(db.logs[0].component, "workflow-webhook")
  } finally { await close() }
})

// NOTE: The route's catch block wraps ONLY executeWorkflow + the hit_count
// UPDATE (lines 63-80). The initial `await query(... WHERE path = $1)` at
// line 27 is intentionally left UNwrapped, so a rejection there becomes an
// unhandled promise rejection under Express 4 (the request hangs rather than
// returning a clean 500). The genuine 500 path - executeWorkflow throwing -
// is covered above; we deliberately do not assert a 500 for the SELECT throw,
// since the route does not actually produce one.
