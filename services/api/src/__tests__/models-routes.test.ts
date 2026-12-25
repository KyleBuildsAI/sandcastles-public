/**
 * Model Registry route tests (services/api/src/routes/models.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), model-health.js, model-config-sync.js
 * and queue.js. Uses the REAL model-capabilities.js (pure) so the
 * dynamic getUnsupportedSamplingParams import in /v1/models is exercised
 * against actual regex rules.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface ModelRow {
  id: string; name: string; provider: string; litellm_model: string; tier: string;
  capabilities: string[]; context_window: number; input_cost_per_million: string;
  output_cost_per_million: string; max_tokens: number; latency_tier: string;
  fallback: string | null; enabled: boolean; release_date: string | null;
  favorited: boolean;
  health_status: string | null;
  health_error_category: string | null;
  health_error_message: string | null;
  health_latency_ms: number | null;
  health_tested_at: string | null;
  context_health_overrides: Record<string, number> | null;
}

interface PendingRow {
  id: string; upstream_id: string; proposed_name: string; provider: string;
  proposed_tier: string; proposed_input_cost: string; proposed_output_cost: string;
  proposed_context_window: number; proposed_max_tokens: number;
  proposed_litellm_model: string; capabilities: string[];
  metadata: Record<string, unknown>; status: string; discovered_at: string;
  proposed_release_date: string | null;
}

function makeModel(over: Partial<ModelRow> = {}): ModelRow {
  return {
    id: "m-1", name: "claude-sonnet", provider: "anthropic",
    litellm_model: "claude-sonnet", tier: "balanced",
    capabilities: ["text"], context_window: 200000,
    input_cost_per_million: "3", output_cost_per_million: "15",
    max_tokens: 8192, latency_tier: "medium", fallback: null,
    enabled: true, release_date: null, favorited: false,
    health_status: null, health_error_category: null, health_error_message: null,
    health_latency_ms: null, health_tested_at: null, context_health_overrides: null,
    ...over,
  }
}

function makePending(over: Partial<PendingRow> = {}): PendingRow {
  return {
    id: "p-1", upstream_id: "google/gemini", proposed_name: "gemini-pro",
    provider: "openrouter", proposed_tier: "balanced",
    proposed_input_cost: "1.25", proposed_output_cost: "5",
    proposed_context_window: 1000000, proposed_max_tokens: 8192,
    proposed_litellm_model: "openrouter/google/gemini-pro",
    capabilities: ["text"], metadata: {}, status: "pending",
    discovered_at: "2026-05-01T00:00:00Z", proposed_release_date: "2026-04-01",
    ...over,
  }
}

const db = {
  models: [] as ModelRow[],
  pending: [] as PendingRow[],
  assistants: [] as Array<{ model: string; slug: string; name: string; is_default: boolean; enabled: boolean }>,
  routingRules: [] as Array<{ id: string; name: string; action: Record<string, unknown>; enabled: boolean; priority: number }>,
  costLog: [] as Array<{ model_name: string; calls: string; total_input: string; total_output: string; total_cost: string }>,
  priceHistory: [] as Array<{ model_name: string; prev_input: string; prev_output: string; new_input: string; new_output: string; changed_at: string; source: string }>,
  snapshot: null as null | { fetched_at: string; staged_count: number; skipped_count: number; model_count: number; price_updates: number },
  // call sinks for queue mock
  enqueued: [] as Array<{ name: string }>,
  removedDelayed: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── dashboard fan-out ──────────────────────────────────────────
      if (s === "SELECT * FROM model_registry ORDER BY favorited DESC, tier, name") {
        return { rows: [...db.models] }
      }
      if (s.startsWith("SELECT model, slug, name, is_default, enabled FROM assistants")) {
        return { rows: [...db.assistants] }
      }
      if (s.startsWith("SELECT id, name, action, enabled, priority FROM routing_rules")) {
        return { rows: [...db.routingRules] }
      }
      if (s.includes("FROM cost_log WHERE status = 'success'")) {
        return { rows: [...db.costLog] }
      }
      if (s.includes("FROM pending_models WHERE status = 'pending'") && s.includes("COUNT(*)")) {
        return { rows: [{ count: String(db.pending.filter((p) => p.status === "pending").length) }] }
      }
      if (s.includes("FROM openrouter_catalog_snapshot")) {
        return { rows: db.snapshot ? [db.snapshot] : [] }
      }
      if (s.includes("FROM model_price_history")) {
        return { rows: [...db.priceHistory] }
      }

      // ── /v1/models full list ───────────────────────────────────────
      if (s.startsWith("SELECT id, name, provider, litellm_model, tier, capabilities, context_window") && s.includes("FROM model_registry")) {
        return { rows: [...db.models] }
      }

      // ── pending list ───────────────────────────────────────────────
      if (s.startsWith("SELECT id, upstream_id, proposed_name") && s.includes("FROM pending_models")) {
        return { rows: db.pending.filter((p) => p.status === "pending") }
      }

      // ── approve: fetch pending row ─────────────────────────────────
      if (s.startsWith("SELECT * FROM pending_models WHERE id = $1 AND status = 'pending'")) {
        const [id] = params as [string]
        return { rows: db.pending.filter((p) => p.id === id && p.status === "pending") }
      }
      // ── approve: insert into registry ──────────────────────────────
      if (s.startsWith("INSERT INTO model_registry")) {
        const [name, provider, litellm, tier] = params as [string, string, string, string]
        if (!db.models.some((m) => m.name === name)) {
          db.models.push(makeModel({ id: `m-${db.models.length + 1}`, name, provider, litellm_model: litellm, tier }))
        }
        return { rows: [] }
      }
      // ── approve: mark approved ─────────────────────────────────────
      if (s.startsWith("UPDATE pending_models SET status = 'approved'")) {
        const [id] = params as [string]
        const p = db.pending.find((x) => x.id === id)
        if (p) p.status = "approved"
        return { rows: [] }
      }
      // ── reject ─────────────────────────────────────────────────────
      if (s.startsWith("UPDATE pending_models SET status = 'rejected'")) {
        const [id] = params as [string]
        const p = db.pending.find((x) => x.id === id && x.status === "pending")
        if (!p) return { rows: [] }
        p.status = "rejected"
        return { rows: [{ id: p.id }] }
      }

      // ── persistHealthResult ────────────────────────────────────────
      if (s.startsWith("UPDATE model_registry SET health_status = $1")) {
        const name = params[params.length - 1] as string
        const m = db.models.find((x) => x.name === name)
        if (m) {
          m.health_status = params[0] as string | null
          m.health_error_category = params[1] as string | null
          m.health_error_message = params[2] as string | null
          m.health_latency_ms = params[3] as number | null
        }
        return { rows: [] }
      }

      // ── PATCH dynamic update ───────────────────────────────────────
      if (s.startsWith("UPDATE model_registry SET") && s.includes("RETURNING name, enabled, favorited")) {
        const name = params[params.length - 1] as string
        const m = db.models.find((x) => x.name === name)
        if (!m) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const match = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (match) (m as unknown as Record<string, unknown>)[match[1]] = params[parseInt(match[2], 10) - 1]
        }
        return { rows: [{ name: m.name, enabled: m.enabled, favorited: m.favorited }] }
      }

      // ── PATCH disable: fallback-reference warning probe ────────────
      if (s.startsWith("SELECT name FROM model_registry WHERE fallback = $1 AND enabled = true")) {
        const [target] = params as [string]
        return { rows: db.models.filter((m) => m.fallback === target && m.enabled === true).map((m) => ({ name: m.name })) }
      }

      // ── bulk-toggle ────────────────────────────────────────────────
      if (s.startsWith("UPDATE model_registry SET enabled = $1, updated_at = NOW() WHERE provider = $2")) {
        const [enabled, provider] = params as [boolean, string]
        const affected = db.models.filter((m) => m.provider === provider)
        for (const m of affected) m.enabled = enabled
        return { rows: affected.map((m) => ({ name: m.name })) }
      }

      // ── single health-check: registry probe ────────────────────────
      if (s.startsWith("SELECT name, litellm_model, enabled FROM model_registry WHERE name = $1")) {
        const [name] = params as [string]
        const m = db.models.find((x) => x.name === name)
        return { rows: m ? [{ name: m.name, litellm_model: m.litellm_model, enabled: m.enabled }] : [] }
      }

      // ── health-check-all: candidate list ───────────────────────────
      if (s.startsWith("SELECT name, litellm_model FROM model_registry")) {
        let rows = [...db.models]
        if (s.includes("WHERE enabled = true AND favorited = true")) rows = rows.filter((m) => m.enabled && m.favorited)
        else if (s.includes("health_status = 'failed'")) rows = rows.filter((m) => m.enabled && m.health_status === "failed")
        else rows = rows.filter((m) => m.enabled)
        return { rows: rows.map((m) => ({ name: m.name, litellm_model: m.litellm_model })) }
      }

      return { rows: [] }
    },
  },
})

// model-health.js - statically imported by the route (testModelHealth / testManyModels)
mock.module("../lib/model-health.js", {
  namedExports: {
    categorizeError: () => "unknown_error",
    testModelHealth: async (modelName: string) => ({
      model: modelName, status: "working" as const, latency_ms: 42,
      error_category: null, error_message: null, prompt_tokens: 1, completion_tokens: 1,
    }),
    testManyModels: async (names: string[]) => names.map((n, i) => ({
      model: n,
      status: (i % 2 === 0 ? "working" : "failed") as "working" | "failed",
      latency_ms: 10 + i,
      error_category: i % 2 === 0 ? null : ("invalid_model_name" as const),
      error_message: i % 2 === 0 ? null : "no such model",
      prompt_tokens: i % 2 === 0 ? 1 : null,
      completion_tokens: i % 2 === 0 ? 1 : null,
    })),
  },
})

// model-config-sync.js - dynamically imported by /v1/models/sync-with-config
mock.module("../lib/model-config-sync.js", {
  namedExports: {
    syncRegistryWithLiteLLMConfig: async () => ({ checked: 3, marked_failed: 1, cleared: 0, details: [] }),
  },
})

// queue.js - dynamically imported by /v1/models/refresh-now
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      getDelayed: async () => [
        {
          name: "refresh-openrouter-catalog",
          remove: async () => { db.removedDelayed += 1 },
        },
        {
          name: "some-other-job",
          remove: async () => { db.removedDelayed += 100 },
        },
      ],
      add: async (name: string) => { db.enqueued.push({ name }) },
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const models = (await import(`../routes/models.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(models)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.models = []; db.pending = []; db.assistants = []; db.routingRules = []
  db.costLog = []; db.priceHistory = []; db.snapshot = null
  db.enqueued = []; db.removedDelayed = 0; db.throwNext = false
  // Point LiteLLM liveliness probe at an unroutable port so the dashboard
  // fetch reliably falls into the .catch(() => "error") branch.
  process.env.LITELLM_URL = "http://127.0.0.1:1"
}

const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/models/dashboard ─────────────────────────────────────────────────
test("GET /v1/models/dashboard - aggregated payload (favorites, aliases, free, usage, pending)", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "claude-opus", litellm_model: "claude-opus-4-7", tier: "frontier", favorited: true, input_cost_per_million: "15", output_cost_per_million: "75" }),
    makeModel({ id: "m-2", name: "claude-opus-4-7", litellm_model: "claude-opus-4-7", tier: "frontier" }),
    makeModel({ id: "m-3", name: "local-free", provider: "ollama", litellm_model: "local-free", input_cost_per_million: "0", output_cost_per_million: "0" }),
  )
  db.assistants.push({ model: "claude-opus", slug: "main", name: "Main", is_default: true, enabled: true })
  db.routingRules.push(
    { id: "r-1", name: "rule-with-model", action: { model: "claude-opus" }, enabled: true, priority: 1 },
    { id: "r-2", name: "rule-with-tier", action: { tier: "fast" }, enabled: true, priority: 2 },
    { id: "r-3", name: "rule-default", action: {}, enabled: false, priority: 3 },
  )
  db.costLog.push({ model_name: "claude-opus", calls: "5", total_input: "1000", total_output: "500", total_cost: "0.42" })
  db.priceHistory.push({ model_name: "claude-opus", prev_input: "10", prev_output: "50", new_input: "15", new_output: "75", changed_at: "2026-05-10T00:00:00Z", source: "openrouter" })
  db.snapshot = { fetched_at: "2026-05-20T00:00:00Z", staged_count: 2, skipped_count: 1, model_count: 100, price_updates: 3 }
  db.pending.push(makePending({ id: "p-1" }))

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/dashboard`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      models: Array<{ name: string; is_free: boolean; is_alias: boolean; input_cost_per_million: number }>
      assistants_by_model: Record<string, unknown[]>
      routing_rules_by_model: Record<string, unknown[]>
      usage_by_model: Record<string, { calls: number; cost_usd: number }>
      system_usage: unknown[]
      litellm_health: string
      pending_count: number
      last_catalog_refresh: { model_count: number } | null
      resolved_by_name: Record<string, string>
      recent_price_changes: Array<{ model_name: string; prev_input: number | null }>
    }
    assert.equal(body.models.length, 3)
    // claude-opus is an alias (litellm_model points at another row's name)
    const opus = body.models.find((m) => m.name === "claude-opus")!
    assert.equal(opus.is_alias, true)
    const free = body.models.find((m) => m.name === "local-free")!
    assert.equal(free.is_free, true)
    assert.ok(body.assistants_by_model["claude-opus"])
    assert.ok(body.routing_rules_by_model["claude-opus"])
    assert.ok(body.routing_rules_by_model["fast"])
    assert.ok(body.routing_rules_by_model["default"])
    assert.equal(body.usage_by_model["claude-opus"].calls, 5)
    assert.equal(body.usage_by_model["claude-opus"].cost_usd, 0.42)
    assert.ok(Array.isArray(body.system_usage) && body.system_usage.length > 0)
    assert.equal(body.litellm_health, "error")
    assert.equal(body.pending_count, 1)
    assert.equal(body.last_catalog_refresh?.model_count, 100)
    assert.equal(body.resolved_by_name["claude-opus"], "claude-opus-4-7")
    assert.equal(body.recent_price_changes[0].prev_input, 10)
  } finally { await close() }
})

test("GET /v1/models/dashboard - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/dashboard`)).status, 500) } finally { await close() }
})

// ── GET /v1/models ───────────────────────────────────────────────────────────
test("GET /v1/models - lists with is_free + unsupported_sampling_params (real model-capabilities)", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "claude-opus-4-7", litellm_model: "claude-opus-4-7", input_cost_per_million: "15", output_cost_per_million: "75" }),
    makeModel({ id: "m-2", name: "free-local", provider: "lm_studio", input_cost_per_million: "0", output_cost_per_million: "0" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      models: Array<{ name: string; is_free: boolean; unsupported_sampling_params: string[]; input_cost_per_million: number }>
    }
    assert.equal(body.models.length, 2)
    const opus = body.models.find((m) => m.name === "claude-opus-4-7")!
    // Real getUnsupportedSamplingParams flags temperature/top_p/top_k for opus-4-7
    assert.ok(opus.unsupported_sampling_params.includes("temperature"))
    // lm_studio at 0/0 is NOT marked free (special-cased in route)
    const local = body.models.find((m) => m.name === "free-local")!
    assert.equal(local.is_free, false)
    assert.deepEqual(local.unsupported_sampling_params, [])
  } finally { await close() }
})

test("GET /v1/models - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models`)).status, 500) } finally { await close() }
})

// ── GET /v1/models/pending ───────────────────────────────────────────────────
test("GET /v1/models/pending - lists pending with numeric costs", async () => {
  reset()
  db.pending.push(makePending({ id: "p-1", proposed_input_cost: "1.25", proposed_output_cost: "5" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/pending`)
    assert.equal(res.status, 200)
    const body = await res.json() as { pending: Array<{ id: string; proposed_input_cost: number; proposed_output_cost: number }> }
    assert.equal(body.pending.length, 1)
    assert.equal(body.pending[0].proposed_input_cost, 1.25)
    assert.equal(body.pending[0].proposed_output_cost, 5)
  } finally { await close() }
})

test("GET /v1/models/pending - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/pending`)).status, 500) } finally { await close() }
})

// ── POST /v1/models/pending/:id/approve ──────────────────────────────────────
test("POST /v1/models/pending/:id/approve - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/pending/p-missing/approve`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/models/pending/:id/approve - inserts into registry + marks approved", async () => {
  reset()
  db.pending.push(makePending({ id: "p-1", proposed_name: "gemini-pro", proposed_tier: "frontier" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/pending/p-1/approve`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { approved: boolean; name: string }
    assert.equal(body.approved, true)
    assert.equal(body.name, "gemini-pro")
    assert.equal(db.pending[0].status, "approved")
    assert.ok(db.models.some((m) => m.name === "gemini-pro"))
  } finally { await close() }
})

test("POST /v1/models/pending/:id/approve - db error → 500", async () => {
  reset()
  db.pending.push(makePending({ id: "p-1" }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/pending/p-1/approve`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/models/pending/:id/reject ───────────────────────────────────────
test("POST /v1/models/pending/:id/reject - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/pending/p-missing/reject`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/models/pending/:id/reject - marks rejected → 200", async () => {
  reset()
  db.pending.push(makePending({ id: "p-1" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/pending/p-1/reject`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { rejected: boolean }
    assert.equal(body.rejected, true)
    assert.equal(db.pending[0].status, "rejected")
  } finally { await close() }
})

test("POST /v1/models/pending/:id/reject - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/pending/p-1/reject`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── PATCH /v1/models/:name ───────────────────────────────────────────────────
test("PATCH /v1/models/:name - no updatable fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({}, "PATCH"))).status, 400) } finally { await close() }
})

test("PATCH /v1/models/:name - bad overrides ordering → 400", async () => {
  reset()
  db.models.push(makeModel({ name: "claude-sonnet" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ context_health_overrides: { green: 80, yellow: 20, red: 90 } }, "PATCH"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/models/:name - non-object overrides → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ context_health_overrides: "nonsense" }, "PATCH"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PATCH /v1/models/:name - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/ghost`, j({ enabled: false }, "PATCH"))).status, 404) } finally { await close() }
})

test("PATCH /v1/models/:name - favorited + valid overrides → 200", async () => {
  reset()
  db.models.push(makeModel({ name: "claude-sonnet", favorited: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ favorited: true, context_health_overrides: { green: 20, yellow: 50, red: 80 } }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; favorited: boolean; warnings: string[] }
    assert.equal(body.favorited, true)
    assert.deepEqual(body.warnings, [])
    assert.equal(db.models[0].favorited, true)
    assert.deepEqual(db.models[0].context_health_overrides, { green: 20, yellow: 50, red: 80 })
  } finally { await close() }
})

test("PATCH /v1/models/:name - null overrides clears column → 200", async () => {
  reset()
  db.models.push(makeModel({ name: "claude-sonnet", context_health_overrides: { green: 1, yellow: 2, red: 3 } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ context_health_overrides: null }, "PATCH"))
    assert.equal(res.status, 200)
    assert.equal(db.models[0].context_health_overrides, null)
  } finally { await close() }
})

test("PATCH /v1/models/:name - disabling surfaces fallback-reference warning", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "claude-sonnet", enabled: true }),
    makeModel({ id: "m-2", name: "dependent", enabled: true, fallback: "claude-sonnet" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ enabled: false }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { enabled: boolean; warnings: string[] }
    assert.equal(body.enabled, false)
    assert.equal(body.warnings.length, 1)
    assert.ok(body.warnings[0].includes("dependent"))
    assert.equal(db.models[0].enabled, false)
  } finally { await close() }
})

test("PATCH /v1/models/:name - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/claude-sonnet`, j({ enabled: true }, "PATCH"))).status, 500) } finally { await close() }
})

// ── POST /v1/models/bulk-toggle ──────────────────────────────────────────────
test("POST /v1/models/bulk-toggle - missing provider → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/bulk-toggle`, j({ enabled: true }))).status, 400) } finally { await close() }
})

test("POST /v1/models/bulk-toggle - non-boolean enabled → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/bulk-toggle`, j({ provider: "anthropic", enabled: "yes" }))).status, 400) } finally { await close() }
})

test("POST /v1/models/bulk-toggle - toggles all rows for provider → 200", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "a", provider: "anthropic", enabled: true }),
    makeModel({ id: "m-2", name: "b", provider: "anthropic", enabled: true }),
    makeModel({ id: "m-3", name: "c", provider: "openai", enabled: true }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/bulk-toggle`, j({ provider: "anthropic", enabled: false }))
    assert.equal(res.status, 200)
    const body = await res.json() as { provider: string; enabled: boolean; affected: number; names: string[] }
    assert.equal(body.affected, 2)
    assert.deepEqual(body.names.sort(), ["a", "b"])
    assert.equal(db.models.find((m) => m.name === "a")!.enabled, false)
    assert.equal(db.models.find((m) => m.name === "c")!.enabled, true)
  } finally { await close() }
})

test("POST /v1/models/bulk-toggle - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/bulk-toggle`, j({ provider: "anthropic", enabled: false }))).status, 500) } finally { await close() }
})

// ── POST /v1/models/refresh-now ──────────────────────────────────────────────
test("POST /v1/models/refresh-now - removes matching delayed jobs + enqueues fresh run", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/refresh-now`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { enqueued: boolean }
    assert.equal(body.enqueued, true)
    // Only the matching job got removed (1, not 100)
    assert.equal(db.removedDelayed, 1)
    assert.equal(db.enqueued.length, 1)
    assert.equal(db.enqueued[0].name, "refresh-openrouter-catalog")
  } finally { await close() }
})

// ── POST /v1/models/:name/health-check ───────────────────────────────────────
test("POST /v1/models/:name/health-check - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/ghost/health-check`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/models/:name/health-check - disabled model → 400", async () => {
  reset()
  db.models.push(makeModel({ name: "claude-sonnet", enabled: false }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/claude-sonnet/health-check`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/models/:name/health-check - runs + persists result → 200", async () => {
  reset()
  db.models.push(makeModel({ name: "claude-sonnet", litellm_model: "claude-sonnet", enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/claude-sonnet/health-check`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; status: string; latency_ms: number }
    assert.equal(body.name, "claude-sonnet")
    assert.equal(body.status, "working")
    assert.equal(db.models[0].health_status, "working")
  } finally { await close() }
})

test("POST /v1/models/:name/health-check - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/claude-sonnet/health-check`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/models/health-check-all ─────────────────────────────────────────
test("POST /v1/models/health-check-all - no candidates → tested 0", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/health-check-all`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { tested: number; results: unknown[]; summary: { working: number; failed: number } }
    assert.equal(body.tested, 0)
    assert.deepEqual(body.summary, { working: 0, failed: 0 })
  } finally { await close() }
})

test("POST /v1/models/health-check-all - default scope tests enabled + persists", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "a", litellm_model: "a", enabled: true }),
    makeModel({ id: "m-2", name: "b", litellm_model: "b", enabled: true }),
    makeModel({ id: "m-3", name: "c", litellm_model: "c", enabled: false }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/health-check-all`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as {
      tested: number
      results: Array<{ model: string; registry_name: string; status: string }>
      summary: { working: number; failed: number }
    }
    assert.equal(body.tested, 2) // only enabled a + b
    assert.equal(body.summary.working + body.summary.failed, 2)
    assert.ok(body.results.every((r) => typeof r.registry_name === "string"))
    // testManyModels alternates working/failed → first persisted as working
    assert.equal(db.models.find((m) => m.name === "a")!.health_status, "working")
  } finally { await close() }
})

test("POST /v1/models/health-check-all - favorited scope filters", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "fav", litellm_model: "fav", enabled: true, favorited: true }),
    makeModel({ id: "m-2", name: "plain", litellm_model: "plain", enabled: true, favorited: false }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/health-check-all`, j({ scope: "favorited" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { tested: number; results: Array<{ registry_name: string }> }
    assert.equal(body.tested, 1)
    assert.equal(body.results[0].registry_name, "fav")
  } finally { await close() }
})

test("POST /v1/models/health-check-all - failed scope filters", async () => {
  reset()
  db.models.push(
    makeModel({ id: "m-1", name: "broken", litellm_model: "broken", enabled: true, health_status: "failed" }),
    makeModel({ id: "m-2", name: "ok", litellm_model: "ok", enabled: true, health_status: "working" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/health-check-all`, j({ scope: "failed" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { tested: number }
    assert.equal(body.tested, 1)
  } finally { await close() }
})

test("POST /v1/models/health-check-all - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/models/health-check-all`, j({}))).status, 500) } finally { await close() }
})

// ── POST /v1/models/sync-with-config ─────────────────────────────────────────
test("POST /v1/models/sync-with-config - returns sync result → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/models/sync-with-config`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { checked: number; marked_failed: number }
    assert.equal(body.checked, 3)
    assert.equal(body.marked_failed, 1)
  } finally { await close() }
})
