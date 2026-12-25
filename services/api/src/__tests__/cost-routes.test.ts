/**
 * Cost route tests (services/api/src/routes/cost.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) - the route's only I/O dependency. The
 * pure helpers timeFilter + categorizeContext resolve REAL (the route
 * exercises categorizeContext live via the GET /v1/cost by_category roll-up,
 * and timeFilter live via every period the queries embed).
 *
 * Note on error semantics: getBudgets() swallows its own query error and
 * returns env defaults, so GET /v1/cost/budget never 500s. POST 500 is
 * reachable only when an INSERT actually fires (positive daily/monthly).
 * GET /v1/cost 500 is reachable because its 7-query Promise.all sits inside
 * the handler try/catch.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface MemoryRow { key: string; value: string }
interface CostLogRow {
  cost_usd: string
  input_tokens: number
  output_tokens: number
  model_name: string
  assistant_slug: string | null
  context: string | null
  model_provider: string | null
  cloud_equivalent_cost_usd: string | null
  status: string
}

function makeCostLog(over: Partial<CostLogRow> = {}): CostLogRow {
  return {
    cost_usd: "1.00",
    input_tokens: 100,
    output_tokens: 50,
    model_name: "gpt-4",
    assistant_slug: null,
    context: null,
    model_provider: "openai",
    cloud_equivalent_cost_usd: null,
    status: "success",
    ...over,
  }
}

const db = {
  memory: [] as MemoryRow[],
  logs: [] as CostLogRow[],
  inserted: [] as Array<{ key: string; value: string }>,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── getBudgets read ────────────────────────────────────────────
      if (s.startsWith("SELECT key, value FROM core_memory WHERE key IN")) {
        return { rows: db.memory.filter((m) => m.key === "budget_daily" || m.key === "budget_monthly") }
      }

      // ── POST /v1/cost/budget upserts ───────────────────────────────
      if (s.startsWith("INSERT INTO core_memory (key, value, category) VALUES ('budget_daily'")) {
        const [value] = params as [string]
        db.inserted.push({ key: "budget_daily", value })
        const existing = db.memory.find((m) => m.key === "budget_daily")
        if (existing) existing.value = value
        else db.memory.push({ key: "budget_daily", value })
        return { rows: [] }
      }
      if (s.startsWith("INSERT INTO core_memory (key, value, category) VALUES ('budget_monthly'")) {
        const [value] = params as [string]
        db.inserted.push({ key: "budget_monthly", value })
        const existing = db.memory.find((m) => m.key === "budget_monthly")
        if (existing) existing.value = value
        else db.memory.push({ key: "budget_monthly", value })
        return { rows: [] }
      }

      // ── GET /v1/cost aggregate queries ─────────────────────────────
      const successLogs = db.logs.filter((l) => l.status === "success")

      // total/input/output/call_count - the only SELECT with total_cost.
      if (s.startsWith("SELECT COALESCE(SUM(cost_usd), 0) as total_cost")) {
        const total = successLogs.reduce((a, l) => a + parseFloat(l.cost_usd), 0)
        const input = successLogs.reduce((a, l) => a + l.input_tokens, 0)
        const output = successLogs.reduce((a, l) => a + l.output_tokens, 0)
        return {
          rows: [{
            total_cost: String(total),
            total_input: String(input),
            total_output: String(output),
            call_count: String(successLogs.length),
          }],
        }
      }

      // by_model - GROUP BY model_name
      if (s.startsWith("SELECT model_name, COALESCE(SUM(cost_usd), 0) as cost")) {
        const byModel = new Map<string, { cost: number; calls: number }>()
        for (const l of successLogs) {
          const e = byModel.get(l.model_name) ?? { cost: 0, calls: 0 }
          e.cost += parseFloat(l.cost_usd); e.calls += 1
          byModel.set(l.model_name, e)
        }
        const rows = Array.from(byModel.entries())
          .map(([model_name, v]) => ({ model_name, cost: String(v.cost), calls: String(v.calls) }))
          .sort((a, b) => Number(b.cost) - Number(a.cost))
        return { rows }
      }

      // by_assistant - COALESCE(assistant_slug, 'system')
      if (s.startsWith("SELECT COALESCE(assistant_slug, 'system') as assistant")) {
        const byAsst = new Map<string, { cost: number; calls: number }>()
        for (const l of successLogs) {
          const key = l.assistant_slug ?? "system"
          const e = byAsst.get(key) ?? { cost: 0, calls: 0 }
          e.cost += parseFloat(l.cost_usd); e.calls += 1
          byAsst.set(key, e)
        }
        const rows = Array.from(byAsst.entries())
          .map(([assistant, v]) => ({ assistant, cost: String(v.cost), calls: String(v.calls) }))
          .sort((a, b) => Number(b.cost) - Number(a.cost))
        return { rows }
      }

      // by_context - SELECT context, ... GROUP BY context
      if (s.startsWith("SELECT context, COALESCE(SUM(cost_usd), 0) as cost")) {
        const byCtx = new Map<string | null, { cost: number; calls: number }>()
        for (const l of successLogs) {
          const e = byCtx.get(l.context) ?? { cost: 0, calls: 0 }
          e.cost += parseFloat(l.cost_usd); e.calls += 1
          byCtx.set(l.context, e)
        }
        const rows = Array.from(byCtx.entries())
          .map(([context, v]) => ({ context, cost: String(v.cost), calls: String(v.calls) }))
        return { rows }
      }

      // daily - interval '24 hours'
      if (s.startsWith("SELECT COALESCE(SUM(cost_usd), 0) as cost FROM cost_log WHERE status = 'success' AND created_at > NOW() - interval '24 hours'")) {
        const total = successLogs.reduce((a, l) => a + parseFloat(l.cost_usd), 0)
        return { rows: [{ cost: String(total) }] }
      }

      // monthly - date_trunc('month', NOW())
      if (s.startsWith("SELECT COALESCE(SUM(cost_usd), 0) as cost FROM cost_log WHERE status = 'success' AND created_at > date_trunc('month', NOW())")) {
        const total = successLogs.reduce((a, l) => a + parseFloat(l.cost_usd), 0)
        return { rows: [{ cost: String(total) }] }
      }

      // savings - model_provider = 'lm_studio'
      if (s.startsWith("SELECT COALESCE(SUM(cloud_equivalent_cost_usd), 0) as savings")) {
        const local = successLogs.filter((l) => l.model_provider === "lm_studio")
        const savings = local
          .filter((l) => l.cloud_equivalent_cost_usd !== null)
          .reduce((a, l) => a + parseFloat(l.cloud_equivalent_cost_usd as string), 0)
        const localCalls = local.filter((l) => l.cloud_equivalent_cost_usd !== null).length
        const ruleBreak = local.filter((l) => l.cloud_equivalent_cost_usd === null).length
        return { rows: [{ savings: String(savings), local_calls: String(localCalls), rule_break: String(ruleBreak) }] }
      }

      return { rows: [] }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const cost = (await import(`../routes/cost.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(cost)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.memory = []; db.logs = []; db.inserted = []; db.throwNext = false
}

const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

interface BudgetBody { daily: number; monthly: number }
interface CostBody {
  period: string
  total_cost: number
  total_input_tokens: number
  total_output_tokens: number
  call_count: number
  by_model: Array<{ model: string; cost: number; calls: number }>
  by_assistant: Array<{ assistant: string; cost: number; calls: number }>
  by_category: Array<{ category: string; cost: number; calls: number }>
  alerts: {
    daily: { threshold: number; current: number; exceeded: boolean }
    monthly: { threshold: number; current: number; exceeded: boolean }
  }
  local_first_savings: { amount: number; local_calls: number; unaudited_local_calls: number }
}

// ── GET /v1/cost/budget ───────────────────────────────────────────────────────
test("GET /v1/cost/budget - returns env defaults when no rows", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`)
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 10)
    assert.equal(body.monthly, 100)
  } finally { await close() }
})

test("GET /v1/cost/budget - returns stored budget rows", async () => {
  reset()
  db.memory.push({ key: "budget_daily", value: "25" }, { key: "budget_monthly", value: "300" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`)
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 25)
    assert.equal(body.monthly, 300)
  } finally { await close() }
})

test("GET /v1/cost/budget - db error swallowed → defaults (still 200)", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`)
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 10)
    assert.equal(body.monthly, 100)
  } finally { await close() }
})

test("GET /v1/cost/budget - non-numeric stored value falls back to default", async () => {
  reset()
  db.memory.push({ key: "budget_daily", value: "not-a-number" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`)
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 10)
  } finally { await close() }
})

// ── POST /v1/cost/budget ──────────────────────────────────────────────────────
test("POST /v1/cost/budget - sets daily + monthly, returns merged budget", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`, j({ daily: 42, monthly: 500 }))
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 42)
    assert.equal(body.monthly, 500)
    assert.equal(db.inserted.length, 2)
    assert.deepEqual(db.inserted.map((i) => i.key).sort(), ["budget_daily", "budget_monthly"])
  } finally { await close() }
})

test("POST /v1/cost/budget - only daily provided inserts once", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`, j({ daily: 15 }))
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 15)
    assert.equal(body.monthly, 100)
    assert.equal(db.inserted.length, 1)
    assert.equal(db.inserted[0].key, "budget_daily")
  } finally { await close() }
})

test("POST /v1/cost/budget - non-positive values skip inserts (no-op)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`, j({ daily: 0, monthly: -5 }))
    assert.equal(res.status, 200)
    const body = await res.json() as BudgetBody
    assert.equal(body.daily, 10)
    assert.equal(body.monthly, 100)
    assert.equal(db.inserted.length, 0)
  } finally { await close() }
})

test("POST /v1/cost/budget - empty body skips inserts", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`, j({}))
    assert.equal(res.status, 200)
    assert.equal(db.inserted.length, 0)
  } finally { await close() }
})

test("POST /v1/cost/budget - insert error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost/budget`, j({ daily: 20 }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/cost ──────────────────────────────────────────────────────────────
test("GET /v1/cost - default period (day) aggregates everything", async () => {
  reset()
  db.logs.push(
    makeCostLog({ cost_usd: "2.00", model_name: "gpt-4", assistant_slug: "alpha", context: "chat-main", input_tokens: 100, output_tokens: 40 }),
    makeCostLog({ cost_usd: "1.00", model_name: "claude", assistant_slug: null, context: "agent-runner", input_tokens: 30, output_tokens: 10 }),
    makeCostLog({ cost_usd: "0.50", model_name: "local", model_provider: "lm_studio", cloud_equivalent_cost_usd: "3.00", context: "voice-tts" }),
    makeCostLog({ cost_usd: "0.10", model_name: "local2", model_provider: "lm_studio", cloud_equivalent_cost_usd: null, context: null }),
    makeCostLog({ cost_usd: "9.99", status: "error" }), // excluded by status filter
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost`)
    assert.equal(res.status, 200)
    const body = await res.json() as CostBody
    assert.equal(body.period, "day")
    // 2 + 1 + 0.5 + 0.1 = 3.6 (error row excluded)
    assert.equal(body.total_cost, 3.6)
    assert.equal(body.call_count, 4)
    assert.ok(body.by_model.length >= 1)
    // by_model sorted desc → gpt-4 (2.0) first
    assert.equal(body.by_model[0].model, "gpt-4")
    // by_assistant: 'system' bucket from null slug present
    assert.ok(body.by_assistant.some((a) => a.assistant === "system"))
    assert.ok(body.by_assistant.some((a) => a.assistant === "alpha"))
    // categories rolled up: Chat, Agents, Voice, Uncategorized
    const cats = body.by_category.map((c) => c.category)
    assert.ok(cats.includes("Chat"))
    assert.ok(cats.includes("Agents"))
    assert.ok(cats.includes("Voice"))
    assert.ok(cats.includes("Uncategorized"))
    // savings: only the row with non-null cloud_equivalent counts toward amount
    assert.equal(body.local_first_savings.amount, 3)
    assert.equal(body.local_first_savings.local_calls, 1)
    assert.equal(body.local_first_savings.unaudited_local_calls, 1)
  } finally { await close() }
})

test("GET /v1/cost - explicit period=month surfaces budget exceed flags", async () => {
  reset()
  // 120 daily/monthly cost > default thresholds (10/100) → both exceeded
  db.logs.push(makeCostLog({ cost_usd: "120.00", model_name: "gpt-4", context: "orchestrator", assistant_slug: "beta" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost?period=month`)
    assert.equal(res.status, 200)
    const body = await res.json() as CostBody
    assert.equal(body.period, "month")
    assert.equal(body.alerts.daily.exceeded, true)
    assert.equal(body.alerts.monthly.exceeded, true)
    assert.equal(body.alerts.daily.threshold, 10)
    assert.equal(body.alerts.monthly.threshold, 100)
    const cats = body.by_category.map((c) => c.category)
    assert.ok(cats.includes("Orchestrator"))
  } finally { await close() }
})

test("GET /v1/cost - period=all + custom budget rows respected", async () => {
  reset()
  db.memory.push({ key: "budget_daily", value: "1000" }, { key: "budget_monthly", value: "5000" })
  db.logs.push(makeCostLog({ cost_usd: "5.00", model_name: "gpt-4", context: "workflow-x" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost?period=all`)
    assert.equal(res.status, 200)
    const body = await res.json() as CostBody
    assert.equal(body.period, "all")
    assert.equal(body.alerts.daily.threshold, 1000)
    assert.equal(body.alerts.monthly.threshold, 5000)
    assert.equal(body.alerts.daily.exceeded, false)
    assert.equal(body.alerts.monthly.exceeded, false)
    assert.ok(body.by_category.some((c) => c.category === "Workflows"))
  } finally { await close() }
})

test("GET /v1/cost - period=week with empty data → zeros", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost?period=week`)
    assert.equal(res.status, 200)
    const body = await res.json() as CostBody
    assert.equal(body.period, "week")
    assert.equal(body.total_cost, 0)
    assert.equal(body.call_count, 0)
    assert.equal(body.by_model.length, 0)
    assert.equal(body.by_category.length, 0)
    assert.equal(body.local_first_savings.amount, 0)
    assert.equal(body.local_first_savings.local_calls, 0)
  } finally { await close() }
})

test("GET /v1/cost - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/cost`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
