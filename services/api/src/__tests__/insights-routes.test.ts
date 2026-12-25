/**
 * Insights route tests (services/api/src/routes/insights.ts).
 *
 * Harness mirrors wallets-routes.test.ts / models-routes.test.ts: mount the
 * Router on a bare Express app, hit it with native fetch on a random port.
 * Mocks db.js (in-memory SQL-matching fake) and observability/logger.js.
 * Uses the REAL pure helpers in the route (FREE_TIER classification, ratio
 * math, notes/perf-warning derivation) so generateInsights is exercised end
 * to end against synthetic rows.
 *
 * The route exposes a single endpoint, GET /v1/insights, but fans out into
 * seven distinct SQL statements across five timed sections. Each statement is
 * matched by its EXACT normalised SQL and backed by in-memory arrays.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface CostLogRow {
  cost_usd: string
  model_name: string
  model_provider: string | null
  input_tokens: string
  output_tokens: string
  status: string
}

interface ConversationAggRow {
  conversation_id: string
  title: string | null
  cost_usd: string
  message_count: string
  first_activity: string
  last_activity: string
}

interface DayAggRow {
  date: string
  cost_usd: string
  call_count: string
}

const db = {
  // cost_log aggregates fed to getCostSummary / getTokenUsage
  costLog: [] as CostLogRow[],
  // pre-aggregated rows for the messages/conversations join queries
  topByCost: [] as ConversationAggRow[],
  topByActivity: [] as Array<{ conversation_id: string; title: string | null; message_count: string; last_activity: string }>,
  costByDay: [] as DayAggRow[],
  throwNext: false,
}

function sumCost(): number {
  return db.costLog.reduce((acc, row) => acc + parseFloat(row.cost_usd), 0)
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()
      void params

      // ── getCostSummary: totals ───────────────────────────────────────────
      if (s.startsWith("SELECT COALESCE(SUM(cost_usd), 0)::text AS total_cost") && s.includes("COUNT(*)::text AS total_calls")) {
        return {
          rows: [{ total_cost: String(sumCost()), total_calls: String(db.costLog.length) }],
        }
      }

      // ── getCostSummary: by provider ──────────────────────────────────────
      if (s.startsWith("SELECT COALESCE(model_provider, 'unknown') AS provider")) {
        const byProvider = new Map<string, { cost: number; count: number }>()
        for (const row of db.costLog) {
          const provider = row.model_provider ?? "unknown"
          const agg = byProvider.get(provider) ?? { cost: 0, count: 0 }
          agg.cost += parseFloat(row.cost_usd)
          agg.count += 1
          byProvider.set(provider, agg)
        }
        return {
          rows: [...byProvider.entries()].map(([provider, agg]) => ({
            provider,
            cost_usd: String(agg.cost),
            call_count: String(agg.count),
          })),
        }
      }

      // ── getCostSummary: by model (LIMIT 20) ──────────────────────────────
      if (s.startsWith("SELECT model_name, model_provider AS provider")) {
        const byModel = new Map<string, { provider: string | null; cost: number; count: number; input: number; output: number }>()
        for (const row of db.costLog) {
          const agg = byModel.get(row.model_name) ?? { provider: row.model_provider, cost: 0, count: 0, input: 0, output: 0 }
          agg.cost += parseFloat(row.cost_usd)
          agg.count += 1
          agg.input += parseFloat(row.input_tokens)
          agg.output += parseFloat(row.output_tokens)
          byModel.set(row.model_name, agg)
        }
        return {
          rows: [...byModel.entries()].map(([model_name, agg]) => ({
            model_name,
            provider: agg.provider,
            cost_usd: String(agg.cost),
            call_count: String(agg.count),
            input_tokens: String(agg.input),
            output_tokens: String(agg.output),
          })),
        }
      }

      // ── getTokenUsage ────────────────────────────────────────────────────
      if (s.startsWith("SELECT COALESCE(SUM(input_tokens), 0)::text AS input_tokens") && s.includes("FROM cost_log")) {
        const input = db.costLog.reduce((acc, row) => acc + parseFloat(row.input_tokens), 0)
        const output = db.costLog.reduce((acc, row) => acc + parseFloat(row.output_tokens), 0)
        return { rows: [{ input_tokens: String(input), output_tokens: String(output) }] }
      }

      // ── getTopConversationsByCost (messages JOIN cost_log) ───────────────
      if (s.startsWith("SELECT m.conversation_id, c.title, COALESCE(SUM(cl.cost_usd), 0)::text AS cost_usd")) {
        return { rows: [...db.topByCost] }
      }

      // ── getTopConversationsByActivity (messages JOIN conversations) ──────
      if (s.startsWith("SELECT m.conversation_id, c.title, COUNT(*)::text AS message_count")) {
        return { rows: [...db.topByActivity] }
      }

      // ── getCostByDay ─────────────────────────────────────────────────────
      if (s.startsWith("SELECT to_char(date_trunc('day', created_at)")) {
        return { rows: [...db.costByDay] }
      }

      return { rows: [] }
    },
  },
})

// observability/logger.js - fire-and-forget audit; route awaits nothing here.
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const insights = (await import(`../routes/insights.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(insights)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.costLog = []; db.topByCost = []; db.topByActivity = []; db.costByDay = []
  db.throwNext = false
}

interface InsightsBody {
  days: number
  window_start: string
  generated_at: string
  query_latency_ms: Record<string, number>
  cost_summary: {
    total_cost_usd: number
    total_calls: number
    by_provider: Array<{ provider: string; cost_usd: number; call_count: number; is_free_tier: boolean }>
    by_model: Array<{ model_name: string; provider: string | null; cost_usd: number; call_count: number; input_tokens: number; output_tokens: number }>
  }
  token_usage: { input_tokens: number; output_tokens: number; ratio_output_over_input: number | null }
  top_conversations_by_cost: Array<{ conversation_id: string; title: string | null; cost_usd: number; message_count: number }>
  top_conversations_by_activity: Array<{ conversation_id: string; title: string | null; message_count: number; last_activity: string }>
  cost_by_day: Array<{ date: string; cost_usd: number; call_count: number }>
  notes: string[]
  deferred_sections: string[]
  perf_warning?: string
}

// ── GET /v1/insights - happy path ────────────────────────────────────────────
test("GET /v1/insights - default window aggregates cost, tokens, conversations, days", async () => {
  reset()
  db.costLog.push(
    { cost_usd: "0.40", model_name: "claude-opus", model_provider: "anthropic", input_tokens: "1000", output_tokens: "500", status: "success" },
    { cost_usd: "0.10", model_name: "claude-opus", model_provider: "anthropic", input_tokens: "200", output_tokens: "100", status: "success" },
    { cost_usd: "0", model_name: "gemini-pro", model_provider: "google", input_tokens: "50", output_tokens: "0", status: "success" },
  )
  db.topByCost.push({
    conversation_id: "c-1", title: "Pricey chat", cost_usd: "0.50", message_count: "12",
    first_activity: "2026-05-01T00:00:00Z", last_activity: "2026-05-02T00:00:00Z",
  })
  db.topByActivity.push({ conversation_id: "c-1", title: "Busy chat", message_count: "30", last_activity: "2026-05-02T00:00:00Z" })
  db.costByDay.push({ date: "2026-05-01", cost_usd: "0.50", call_count: "3" })

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights`)
    assert.equal(res.status, 200)
    const body = await res.json() as InsightsBody

    // window/default
    assert.equal(body.days, 7)
    assert.equal(typeof body.window_start, "string")
    assert.equal(typeof body.generated_at, "string")

    // cost summary totals
    assert.equal(body.cost_summary.total_cost_usd, 0.5)
    assert.equal(body.cost_summary.total_calls, 3)

    // by provider: google flagged as free-tier
    const google = body.cost_summary.by_provider.find((p) => p.provider === "google")!
    assert.equal(google.is_free_tier, true)
    assert.equal(google.cost_usd, 0)
    const anthropic = body.cost_summary.by_provider.find((p) => p.provider === "anthropic")!
    assert.equal(anthropic.is_free_tier, false)

    // by model aggregation
    const opus = body.cost_summary.by_model.find((m) => m.model_name === "claude-opus")!
    assert.equal(opus.cost_usd, 0.5)
    assert.equal(opus.call_count, 2)
    assert.equal(opus.input_tokens, 1200)
    assert.equal(opus.output_tokens, 600)

    // token usage + ratio (600 / 1250 = 0.48)
    assert.equal(body.token_usage.input_tokens, 1250)
    assert.equal(body.token_usage.output_tokens, 600)
    assert.equal(body.token_usage.ratio_output_over_input, 0.48)

    // top-N sections + per-day
    assert.equal(body.top_conversations_by_cost.length, 1)
    assert.equal(body.top_conversations_by_cost[0].cost_usd, 0.5)
    assert.equal(body.top_conversations_by_cost[0].message_count, 12)
    assert.equal(body.top_conversations_by_activity.length, 1)
    assert.equal(body.top_conversations_by_activity[0].message_count, 30)
    assert.equal(body.cost_by_day.length, 1)
    assert.equal(body.cost_by_day[0].call_count, 3)

    // latency map has all five timed sections
    assert.deepEqual(
      Object.keys(body.query_latency_ms).sort(),
      ["cost_by_day", "cost_summary", "token_usage", "top_by_activity", "top_by_cost"],
    )

    // free-tier note fires (google at $0)
    assert.ok(body.notes.some((n) => n.includes("free-tier")))
    // wide-window note does NOT fire for 7 days
    assert.ok(!body.notes.some((n) => n.includes("Wide windows")))

    // deferred sections are the fixed reserved set
    assert.deepEqual(body.deferred_sections, ["recall_usage", "skill_usage", "memory_activity", "errors_and_stalls"])
  } finally { await close() }
})

// ── GET /v1/insights - empty dataset yields zeros + null ratio ───────────────
test("GET /v1/insights - no rows → zero totals, null ratio, no free-tier note", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights?days=30`)
    assert.equal(res.status, 200)
    const body = await res.json() as InsightsBody
    assert.equal(body.days, 30)
    assert.equal(body.cost_summary.total_cost_usd, 0)
    assert.equal(body.cost_summary.total_calls, 0)
    assert.deepEqual(body.cost_summary.by_provider, [])
    assert.deepEqual(body.cost_summary.by_model, [])
    assert.equal(body.token_usage.input_tokens, 0)
    assert.equal(body.token_usage.output_tokens, 0)
    assert.equal(body.token_usage.ratio_output_over_input, null)
    assert.deepEqual(body.top_conversations_by_cost, [])
    assert.deepEqual(body.cost_by_day, [])
    assert.deepEqual(body.notes, [])
  } finally { await close() }
})

// ── GET /v1/insights - wide window adds the older-data note ──────────────────
test("GET /v1/insights - days >= 365 adds wide-window note", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights?days=365`)
    assert.equal(res.status, 200)
    const body = await res.json() as InsightsBody
    assert.equal(body.days, 365)
    assert.ok(body.notes.some((n) => n.includes("Wide windows")))
  } finally { await close() }
})

// ── GET /v1/insights - free-tier provider WITH cost does not trigger note ────
test("GET /v1/insights - free-tier provider with nonzero cost suppresses free-tier note", async () => {
  reset()
  db.costLog.push(
    { cost_usd: "1.20", model_name: "gemini-pro", model_provider: "gemini", input_tokens: "10", output_tokens: "5", status: "success" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights`)
    assert.equal(res.status, 200)
    const body = await res.json() as InsightsBody
    const gemini = body.cost_summary.by_provider.find((p) => p.provider === "gemini")!
    assert.equal(gemini.is_free_tier, true)
    assert.equal(gemini.cost_usd, 1.2)
    // note only fires when a free-tier provider is at exactly $0
    assert.ok(!body.notes.some((n) => n.includes("free-tier")))
  } finally { await close() }
})

// ── GET /v1/insights - validation: non-numeric days → 400 ────────────────────
test("GET /v1/insights - non-numeric days → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights?days=abc`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("positive integer"))
  } finally { await close() }
})

// ── GET /v1/insights - validation: days < 1 → 400 ────────────────────────────
test("GET /v1/insights - days below minimum → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights?days=0`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("positive integer"))
  } finally { await close() }
})

// ── GET /v1/insights - validation: days > 3650 → 400 ─────────────────────────
test("GET /v1/insights - days above maximum → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights?days=4000`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("3650 or less"))
  } finally { await close() }
})

// ── GET /v1/insights - db error → 500 ────────────────────────────────────────
test("GET /v1/insights - db error → 500 with message", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/insights`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
