/**
 * Multi-Agent run route tests (services/api/src/routes/multi-agents.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), queue.js (records enqueued jobs), and
 * model-validation.js (validateModelForExecution toggle). Uses the REAL
 * validation.js (UUID_REGEX) so the UUID branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface RunRow {
  id: string
  conversation_id: string | null
  tier: string
  orchestrator_model: string
  planner_model: string | null
  builder_model: string
  status: string
  revision_count: number
  max_duration_seconds: number
  user_prompt: string
  final_output: string | null
  error: string | null
  started_at: string
  completed_at: string | null
}

function makeRun(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    conversation_id: null,
    tier: "two_agent",
    orchestrator_model: "claude-orch",
    planner_model: null,
    builder_model: "claude-build",
    status: "running",
    revision_count: 0,
    max_duration_seconds: 1800,
    user_prompt: "do the thing",
    final_output: null,
    error: null,
    started_at: "2026-05-01T00:00:00Z",
    completed_at: null,
    ...over,
  }
}

interface MessageRow {
  id: string
  run_id: string
  role: string
  direction: string
  content: string
  model_used: string
  cost_usd: string
  tokens_in: number
  tokens_out: number
  created_at: string
}

const db = {
  runs: [] as RunRow[],
  messages: [] as MessageRow[],
  conversations: [] as Array<{ id: string }>,
  enqueued: [] as Array<{ name: string; data: { runId: string } }>,
  insertSeq: 0,
  throwNext: false,
  // validateModelForExecution outcome toggle
  modelValidationOk: true,
}

// Attach the same rollups (total_cost_usd, message_count) the real list SELECT
// computes via scalar subqueries, so the shaped list rows match the route.
function withRollups(r: RunRow): RunRow & { total_cost_usd: number; message_count: number } {
  const msgs = db.messages.filter((m) => m.run_id === r.id)
  return {
    ...r,
    total_cost_usd: msgs.reduce((a, m) => a + parseFloat(m.cost_usd), 0),
    message_count: msgs.length,
  }
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── conversation FK existence probe ────────────────────────────
      if (s.startsWith("SELECT 1 FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.conversations.filter((c) => c.id === id).map(() => ({ "?column?": 1 })) }
      }

      // ── insert a new run ───────────────────────────────────────────
      if (s.startsWith("INSERT INTO multi_agent_runs")) {
        const [conversationId, tier, orchestrator, planner, builder, prompt, maxDuration] =
          params as [string | null, string, string, string | null, string, string, number]
        db.insertSeq += 1
        const row = makeRun({
          id: `run-${db.insertSeq}`,
          conversation_id: conversationId,
          tier,
          orchestrator_model: orchestrator,
          planner_model: planner,
          builder_model: builder,
          user_prompt: prompt,
          max_duration_seconds: maxDuration,
        })
        db.runs.push(row)
        return { rows: [{ id: row.id, conversation_id: row.conversation_id }] }
      }

      // ── list runs filtered by conversation ─────────────────────────
      if (s.includes("FROM multi_agent_runs") && s.includes("WHERE conversation_id = $1")) {
        const [cid] = params as [string]
        return { rows: db.runs.filter((r) => r.conversation_id === cid).map(withRollups) }
      }

      // ── list all runs ──────────────────────────────────────────────
      // The list SELECT now carries scalar-subquery rollups containing
      // "WHERE run_id = ...", so keying off `!includes("WHERE")` no longer
      // works - distinguish list-all from the conversation filter instead.
      if (s.includes("FROM multi_agent_runs") && s.includes("ORDER BY started_at DESC") && !s.includes("conversation_id = $1")) {
        return { rows: [...db.runs].map(withRollups) }
      }

      // ── single run by id ───────────────────────────────────────────
      if (s.includes("FROM multi_agent_runs WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.runs.filter((r) => r.id === id) }
      }

      // ── totals for a run (must precede the generic messages select) ─
      if (s.includes("SUM(cost_usd)") && s.includes("FROM multi_agent_messages")) {
        const [rid] = params as [string]
        const msgs = db.messages.filter((m) => m.run_id === rid)
        const cost = msgs.reduce((a, m) => a + parseFloat(m.cost_usd), 0)
        const tin = msgs.reduce((a, m) => a + m.tokens_in, 0)
        const tout = msgs.reduce((a, m) => a + m.tokens_out, 0)
        return { rows: [{ total_cost: String(cost), total_in: String(tin), total_out: String(tout) }] }
      }

      // ── ordered messages for a run ─────────────────────────────────
      if (s.includes("FROM multi_agent_messages") && s.includes("WHERE run_id = $1")) {
        const [rid] = params as [string]
        return { rows: db.messages.filter((m) => m.run_id === rid) }
      }

      // ── cancel: conditional update ─────────────────────────────────
      if (s.startsWith("UPDATE multi_agent_runs") && s.includes("SET status = 'failed'")) {
        const [id] = params as [string]
        const row = db.runs.find((r) => r.id === id)
        const cancellable = new Set(["running", "verifying", "revising", "blocked"])
        if (!row || !cancellable.has(row.status)) return { rows: [] }
        row.status = "failed"
        row.error = row.error ?? "Cancelled by user"
        row.completed_at = "2026-05-02T00:00:00Z"
        return { rows: [{ id: row.id, status: row.status }] }
      }

      return { rows: [] }
    },
  },
})

// queue.js - taskQueue.add records the enqueued job. createWorker /
// kairosQueue / connection are stubbed for module-load completeness.
mock.module("../lib/queue.js", {
  namedExports: {
    connection: {},
    taskQueue: { add: async (name: string, data: { runId: string }) => { db.enqueued.push({ name, data }) } },
    kairosQueue: { add: async () => {} },
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
  },
})

// model-validation.js - statically imported by the route. The toggle
// flips between an ok outcome and a "disabled" rejection.
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (modelName: string) =>
      db.modelValidationOk
        ? { ok: true, name: modelName, provider: "anthropic", litellm_model: modelName }
        : { ok: false, reason: "disabled", message: `${modelName} is disabled`, details: { category: "x" } },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const multiAgents = (await import(`../routes/multi-agents.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(multiAgents)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.runs = []; db.messages = []; db.conversations = []; db.enqueued = []
  db.insertSeq = 0; db.throwNext = false; db.modelValidationOk = true
}

const ID = "11111111-1111-4111-8111-111111111111"
const CONV_ID = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/multi-agents/run ──────────────────────────────────────────────────
test("POST /v1/multi-agents/run - missing/invalid tier → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/multi-agents/run`, j({ prompt: "p" }))).status, 400)
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "five_agent", prompt: "p" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("tier must be"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - missing/blank/oversized prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "two_agent" }))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "two_agent", prompt: "   " }))).status, 400)
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "two_agent", prompt: "x".repeat(10001) }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("prompt is required"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - two_agent with planner_model → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "p", planner_model: "claude-plan",
      orchestrator_model: "o", builder_model: "b",
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("planner_model must be omitted"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - three_agent without planner_model → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "three_agent", prompt: "p", orchestrator_model: "o", builder_model: "b",
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("planner_model is required"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - missing orchestrator_model → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "two_agent", prompt: "p", builder_model: "b" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("orchestrator_model is required"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - missing builder_model → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({ tier: "two_agent", prompt: "p", orchestrator_model: "o" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("builder_model is required"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - rejected model → 400 with reason", async () => {
  reset()
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "p", orchestrator_model: "o", builder_model: "b",
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string; reason: string }
    assert.equal(body.reason, "disabled")
    assert.ok(body.error.startsWith("orchestrator_model:"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - conversation_id not a UUID → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "p", orchestrator_model: "o", builder_model: "b", conversation_id: BAD,
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("conversation_id must be a UUID"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - conversation_id not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "p", orchestrator_model: "o", builder_model: "b", conversation_id: CONV_ID,
    }))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("conversation_id not found"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - bad max_duration_seconds → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "p", orchestrator_model: "o", builder_model: "b", max_duration_seconds: 10,
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("max_duration_seconds"))
  } finally { await close() }
})

test("POST /v1/multi-agents/run - two_agent success → enqueues + 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "two_agent", prompt: "build it", orchestrator_model: "o", builder_model: "b",
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { run_id: string; conversation_id: string | null }
    assert.equal(body.run_id, "run-1")
    assert.equal(body.conversation_id, null)
    assert.equal(db.runs.length, 1)
    assert.equal(db.runs[0].planner_model, null)
    assert.equal(db.runs[0].max_duration_seconds, 1800)
    assert.equal(db.enqueued.length, 1)
    assert.equal(db.enqueued[0].name, "multi-agent-run")
    assert.equal(db.enqueued[0].data.runId, "run-1")
  } finally { await close() }
})

test("POST /v1/multi-agents/run - three_agent success with conversation + custom duration → 200", async () => {
  reset()
  db.conversations.push({ id: CONV_ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/run`, j({
      tier: "three_agent", prompt: "plan it", orchestrator_model: "o", planner_model: "pl",
      builder_model: "b", conversation_id: CONV_ID, max_duration_seconds: 600,
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { run_id: string; conversation_id: string | null }
    assert.equal(body.conversation_id, CONV_ID)
    assert.equal(db.runs[0].planner_model, "pl")
    assert.equal(db.runs[0].max_duration_seconds, 600)
    assert.equal(db.enqueued.length, 1)
  } finally { await close() }
})

// NOTE: this route's handlers have NO try/catch and Express 4 does not
// auto-forward async-handler rejections to error middleware, so a thrown
// db error surfaces as an unhandled rejection (the request hangs) rather
// than a 500. We therefore do NOT assert a 500 on db failures here - that
// would assert behaviour the source does not exhibit.

// ── GET /v1/multi-agents/runs ──────────────────────────────────────────────────
test("GET /v1/multi-agents/runs - lists all with per-run cost + message-count rollups", async () => {
  reset()
  db.runs.push(makeRun({ id: "run-a" }), makeRun({ id: "run-b" }))
  db.messages.push(
    { id: "m1", run_id: "run-a", role: "orchestrator", direction: "out", content: "x", model_used: "o", cost_usd: "0.50", tokens_in: 1, tokens_out: 2, created_at: "2026-05-01T00:00:00Z" },
    { id: "m2", run_id: "run-a", role: "builder", direction: "out", content: "y", model_used: "b", cost_usd: "0.25", tokens_in: 1, tokens_out: 2, created_at: "2026-05-01T00:01:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/runs`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: Array<{ id: string; total_cost_usd: number; message_count: number }> }
    assert.equal(body.runs.length, 2)
    const a = body.runs.find((r) => r.id === "run-a")!
    assert.equal(a.total_cost_usd, 0.75)
    assert.equal(a.message_count, 2)
    const b = body.runs.find((r) => r.id === "run-b")!
    assert.equal(b.total_cost_usd, 0)
    assert.equal(b.message_count, 0)
  } finally { await close() }
})

test("GET /v1/multi-agents/runs - invalid conversation_id filter → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs?conversation_id=${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/multi-agents/runs - filtered by conversation_id", async () => {
  reset()
  db.runs.push(makeRun({ id: "run-a", conversation_id: CONV_ID }), makeRun({ id: "run-b", conversation_id: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/runs?conversation_id=${CONV_ID}&limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: Array<{ id: string }> }
    assert.equal(body.runs.length, 1)
    assert.equal(body.runs[0].id, "run-a")
  } finally { await close() }
})

// ── GET /v1/multi-agents/runs/:id ──────────────────────────────────────────────
test("GET /v1/multi-agents/runs/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/multi-agents/runs/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/multi-agents/runs/:id - success with messages + computed totals", async () => {
  reset()
  db.runs.push(makeRun({ id: ID }))
  db.messages.push(
    { id: "m-1", run_id: ID, role: "orchestrator", direction: "out", content: "hi", model_used: "o", cost_usd: "1.25", tokens_in: 10, tokens_out: 20, created_at: "2026-05-02T00:00:00Z" },
    { id: "m-2", run_id: ID, role: "builder", direction: "in", content: "ok", model_used: "b", cost_usd: "0.75", tokens_in: 5, tokens_out: 7, created_at: "2026-05-02T00:01:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/runs/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      run: { id: string }
      messages: unknown[]
      totals: { cost_usd: number; tokens_in: number; tokens_out: number }
    }
    assert.equal(body.run.id, ID)
    assert.equal(body.messages.length, 2)
    assert.equal(body.totals.cost_usd, 2)
    assert.equal(body.totals.tokens_in, 15)
    assert.equal(body.totals.tokens_out, 27)
  } finally { await close() }
})

// ── POST /v1/multi-agents/runs/:id/cancel ──────────────────────────────────────
test("POST /v1/multi-agents/runs/:id/cancel - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs/${BAD}/cancel`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/multi-agents/runs/:id/cancel - not cancellable / missing → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    // missing entirely
    assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs/${ID}/cancel`, { method: "POST" })).status, 409)
    // present but already completed
    db.runs.push(makeRun({ id: ID, status: "completed" }))
    assert.equal((await fetch(`${baseUrl}/v1/multi-agents/runs/${ID}/cancel`, { method: "POST" })).status, 409)
  } finally { await close() }
})

test("POST /v1/multi-agents/runs/:id/cancel - running run cancelled → 200", async () => {
  reset()
  db.runs.push(makeRun({ id: ID, status: "running" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/multi-agents/runs/${ID}/cancel`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { run_id: string; status: string }
    assert.equal(body.run_id, ID)
    assert.equal(body.status, "failed")
    assert.equal(db.runs[0].status, "failed")
    assert.equal(db.runs[0].error, "Cancelled by user")
  } finally { await close() }
})
