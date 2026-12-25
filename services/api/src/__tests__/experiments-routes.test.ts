/**
 * Experiment (A/B engine) route tests (services/api/src/routes/experiments.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and experiments/engine.js (all I/O).
 * Uses the REAL validation.js (pure UUID_REGEX) so the id-validation
 * branches are exercised against the actual regex.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ExperimentRow {
  id: string
  name: string
  description: string | null
  experiment_type: string
  target: string
  variant_a: unknown
  variant_b: unknown
  traffic_split: string
  min_samples: number
  status: string
  winner: string | null
  results: unknown
  created_at: string
  completed_at: string | null
}

function makeExperiment(over: Partial<ExperimentRow> = {}): ExperimentRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Routing test",
    description: null,
    experiment_type: "routing",
    target: "main",
    variant_a: { model: "a" },
    variant_b: { model: "b" },
    traffic_split: "0.2",
    min_samples: 20,
    status: "running",
    winner: null,
    results: null,
    created_at: "2026-05-01T00:00:00Z",
    completed_at: null,
    ...over,
  }
}

const db = {
  experiments: [] as ExperimentRow[],
  // call sinks for engine mock
  clearedCache: 0,
  promoted: [] as Array<{ id: string; winner: string }>,
  reverted: [] as string[],
  evaluated: [] as string[],
  // when set, engine functions throw
  engineThrow: false,
  // when set, evaluateExperiment throws (route swallows it)
  evalThrow: false,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── create: duplicate-running probe ────────────────────────────
      if (s.startsWith("SELECT id FROM experiments WHERE experiment_type = $1 AND target = $2 AND status = 'running'")) {
        const [type, target] = params as [string, string]
        const dupes = db.experiments.filter(
          (e) => e.experiment_type === type && e.target === target && e.status === "running",
        )
        return { rows: dupes.map((e) => ({ id: e.id })) }
      }

      // ── create: insert ─────────────────────────────────────────────
      if (s.startsWith("INSERT INTO experiments")) {
        const [name, description, type, target, va, vb, split, samples] =
          params as [string, string | null, string, string, string, string, number, number]
        const row = makeExperiment({
          id: `e-${db.experiments.length + 1}`,
          name,
          description,
          experiment_type: type,
          target,
          variant_a: JSON.parse(va),
          variant_b: JSON.parse(vb),
          traffic_split: String(split),
          min_samples: samples,
          status: "running",
        })
        db.experiments.push(row)
        return { rows: [{ id: row.id, status: row.status, created_at: row.created_at }] }
      }

      // ── list: main select ──────────────────────────────────────────
      if (s.startsWith("SELECT id, name, description, experiment_type, target, traffic_split, min_samples")) {
        // last two params are LIMIT/OFFSET; an optional status param precedes them.
        let rows = db.experiments.filter((e) => e.experiment_type !== "harness")
        if (params.length > 2) {
          const status = params[0] as string
          rows = rows.filter((e) => e.status === status)
        }
        const limit = params[params.length - 2] as number
        const offset = params[params.length - 1] as number
        const page = rows.slice(offset, offset + limit)
        return {
          rows: page.map((e) => ({
            id: e.id,
            name: e.name,
            description: e.description,
            experiment_type: e.experiment_type,
            target: e.target,
            traffic_split: e.traffic_split,
            min_samples: e.min_samples,
            status: e.status,
            winner: e.winner,
            results: e.results,
            created_at: e.created_at,
            completed_at: e.completed_at,
          })),
        }
      }

      // ── list: count ────────────────────────────────────────────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM experiments")) {
        let rows = db.experiments.filter((e) => e.experiment_type !== "harness")
        if (params.length > 0) {
          const status = params[0] as string
          rows = rows.filter((e) => e.status === status)
        }
        return { rows: [{ count: String(rows.length) }] }
      }

      // ── detail: single select ──────────────────────────────────────
      if (s.startsWith("SELECT id, name, description, experiment_type, target, variant_a, variant_b")) {
        const [id] = params as [string]
        const found = db.experiments.filter((e) => e.id === id)
        return {
          rows: found.map((e) => ({
            id: e.id,
            name: e.name,
            description: e.description,
            experiment_type: e.experiment_type,
            target: e.target,
            variant_a: e.variant_a,
            variant_b: e.variant_b,
            traffic_split: e.traffic_split,
            min_samples: e.min_samples,
            status: e.status,
            winner: e.winner,
            created_at: e.created_at,
            completed_at: e.completed_at,
          })),
        }
      }

      // ── pause ──────────────────────────────────────────────────────
      if (s.startsWith("UPDATE experiments SET status = 'paused' WHERE id = $1 AND status = 'running'")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id && x.status === "running")
        if (e) e.status = "paused"
        return { rows: [], rowCount: e ? 1 : 0 }
      }

      // ── resume ─────────────────────────────────────────────────────
      if (s.startsWith("UPDATE experiments SET status = 'running' WHERE id = $1 AND status = 'paused'")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id && x.status === "paused")
        if (e) e.status = "running"
        return { rows: [], rowCount: e ? 1 : 0 }
      }

      return { rows: [] }
    },
  },
})

// experiments/engine.js - all I/O (evaluate/promote/revert/clearCache)
mock.module("../lib/experiments/engine.js", {
  namedExports: {
    clearExperimentCache: () => { db.clearedCache += 1 },
    evaluateExperiment: async (id: string) => {
      db.evaluated.push(id)
      if (db.evalThrow) throw new Error("no assignments yet")
      return {
        a: { samples: 5, success_rate: 80, avg_latency_ms: 100, avg_cost_usd: 0.01, total_cost_usd: 0.05 },
        b: { samples: 5, success_rate: 90, avg_latency_ms: 120, avg_cost_usd: 0.02, total_cost_usd: 0.1 },
        recommendation: "b" as const,
      }
    },
    promoteExperiment: async (id: string, winner: "a" | "b") => {
      if (db.engineThrow) throw new Error("Experiment not found")
      db.promoted.push({ id, winner })
    },
    revertExperiment: async (id: string) => {
      if (db.engineThrow) throw new Error("Experiment not found")
      db.reverted.push(id)
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const experiments = (await import(`../routes/experiments.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(experiments)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.experiments = []
  db.clearedCache = 0
  db.promoted = []
  db.reverted = []
  db.evaluated = []
  db.engineThrow = false
  db.evalThrow = false
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/experiments ──────────────────────────────────────────────────────
test("POST /v1/experiments - success → 201 + clears cache", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "Routing test", experiment_type: "routing", target: "main",
      variant_a: { model: "a" }, variant_b: { model: "b" }, traffic_split: 0.3, min_samples: 10,
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { id: string; name: string; experiment_type: string; target: string; status: string; traffic_split: number; min_samples: number }
    assert.equal(body.name, "Routing test")
    assert.equal(body.experiment_type, "routing")
    assert.equal(body.target, "main")
    assert.equal(body.status, "running")
    assert.equal(body.traffic_split, 0.3)
    assert.equal(body.min_samples, 10)
    assert.equal(db.experiments.length, 1)
    assert.equal(db.clearedCache, 1)
  } finally { await close() }
})

test("POST /v1/experiments - defaults split + samples → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "Prompt test", experiment_type: "prompt", target: "main",
      variant_a: { system_prompt: "x" }, variant_b: { system_prompt: "y" },
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { traffic_split: number; min_samples: number }
    assert.equal(body.traffic_split, 0.2)
    assert.equal(body.min_samples, 20)
  } finally { await close() }
})

test("POST /v1/experiments - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({ name: "x", experiment_type: "routing" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("required"))
  } finally { await close() }
})

test("POST /v1/experiments - bad experiment_type → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "x", experiment_type: "nonsense", target: "main",
      variant_a: { a: 1 }, variant_b: { b: 2 },
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("routing"))
  } finally { await close() }
})

test("POST /v1/experiments - traffic_split out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "x", experiment_type: "skill", target: "main",
      variant_a: { a: 1 }, variant_b: { b: 2 }, traffic_split: 0.9,
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("traffic_split"))
  } finally { await close() }
})

test("POST /v1/experiments - min_samples < 1 → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "x", experiment_type: "skill", target: "main",
      variant_a: { a: 1 }, variant_b: { b: 2 }, min_samples: 0,
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("min_samples"))
  } finally { await close() }
})

test("POST /v1/experiments - duplicate running experiment → 409", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, experiment_type: "routing", target: "main", status: "running" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "x", experiment_type: "routing", target: "main",
      variant_a: { a: 1 }, variant_b: { b: 2 },
    }))
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("routing:main"))
  } finally { await close() }
})

test("POST /v1/experiments - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`, j({
      name: "x", experiment_type: "routing", target: "main",
      variant_a: { a: 1 }, variant_b: { b: 2 },
    }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/experiments ───────────────────────────────────────────────────────
test("GET /v1/experiments - lists with total + numeric split, excludes harness", async () => {
  reset()
  db.experiments.push(
    makeExperiment({ id: ID, experiment_type: "routing", target: "main", traffic_split: "0.25" }),
    makeExperiment({ id: ID2, experiment_type: "harness", target: "h", traffic_split: "0.1" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments`)
    assert.equal(res.status, 200)
    const body = await res.json() as { experiments: Array<{ id: string; traffic_split: number }>; total: number }
    assert.equal(body.experiments.length, 1)
    assert.equal(body.experiments[0].id, ID)
    assert.equal(body.experiments[0].traffic_split, 0.25)
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/experiments - status filter narrows results", async () => {
  reset()
  db.experiments.push(
    makeExperiment({ id: ID, status: "running" }),
    makeExperiment({ id: ID2, status: "promoted" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments?status=promoted`)
    assert.equal(res.status, 200)
    const body = await res.json() as { experiments: Array<{ id: string }>; total: number }
    assert.equal(body.experiments.length, 1)
    assert.equal(body.experiments[0].id, ID2)
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/experiments - limit/offset paginate", async () => {
  reset()
  db.experiments.push(
    makeExperiment({ id: "e-1" }),
    makeExperiment({ id: "e-2" }),
    makeExperiment({ id: "e-3" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { experiments: Array<{ id: string }>; total: number }
    assert.equal(body.experiments.length, 1)
    assert.equal(body.experiments[0].id, "e-2")
    assert.equal(body.total, 3)
  } finally { await close() }
})

test("GET /v1/experiments - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments`)).status, 500) } finally { await close() }
})

// ── GET /v1/experiments/:id ───────────────────────────────────────────────────
test("GET /v1/experiments/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${BAD}`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid experiment ID")
  } finally { await close() }
})

test("GET /v1/experiments/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Experiment not found")
  } finally { await close() }
})

test("GET /v1/experiments/:id - success with evaluation results", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, traffic_split: "0.35" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; traffic_split: number; results: { recommendation: string } | null }
    assert.equal(body.id, ID)
    assert.equal(body.traffic_split, 0.35)
    assert.ok(body.results)
    assert.equal(body.results?.recommendation, "b")
    assert.deepEqual(db.evaluated, [ID])
  } finally { await close() }
})

test("GET /v1/experiments/:id - evaluation failure swallowed → results null", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID }))
  db.evalThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; results: unknown }
    assert.equal(body.results, null)
  } finally { await close() }
})

test("GET /v1/experiments/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/experiments/:id/promote ──────────────────────────────────────────
test("POST /v1/experiments/:id/promote - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${BAD}/promote`, j({ winner: "a" }))).status, 400) } finally { await close() }
})

test("POST /v1/experiments/:id/promote - bad winner → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/promote`, j({ winner: "c" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("winner"))
  } finally { await close() }
})

test("POST /v1/experiments/:id/promote - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/promote`, j({ winner: "b" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; winner: string }
    assert.equal(body.status, "promoted")
    assert.equal(body.winner, "b")
    assert.deepEqual(db.promoted, [{ id: ID, winner: "b" }])
  } finally { await close() }
})

test("POST /v1/experiments/:id/promote - engine error → 400", async () => {
  reset()
  db.engineThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/promote`, j({ winner: "a" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Experiment not found")
  } finally { await close() }
})

// ── POST /v1/experiments/:id/revert ───────────────────────────────────────────
test("POST /v1/experiments/:id/revert - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${BAD}/revert`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/experiments/:id/revert - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/revert`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "reverted")
    assert.deepEqual(db.reverted, [ID])
  } finally { await close() }
})

test("POST /v1/experiments/:id/revert - engine error → 400", async () => {
  reset()
  db.engineThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/revert`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Experiment not found")
  } finally { await close() }
})

// ── POST /v1/experiments/:id/pause ────────────────────────────────────────────
test("POST /v1/experiments/:id/pause - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${BAD}/pause`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/experiments/:id/pause - not running → 400", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, status: "paused" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/pause`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("not running"))
  } finally { await close() }
})

test("POST /v1/experiments/:id/pause - success → 200 + clears cache", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, status: "running" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/pause`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "paused")
    assert.equal(db.experiments[0].status, "paused")
    assert.equal(db.clearedCache, 1)
  } finally { await close() }
})

test("POST /v1/experiments/:id/pause - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${ID}/pause`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/experiments/:id/resume ───────────────────────────────────────────
test("POST /v1/experiments/:id/resume - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${BAD}/resume`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/experiments/:id/resume - not paused → 400", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, status: "running" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/resume`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("not paused"))
  } finally { await close() }
})

test("POST /v1/experiments/:id/resume - success → 200 + clears cache", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, status: "paused" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/experiments/${ID}/resume`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "running")
    assert.equal(db.experiments[0].status, "running")
    assert.equal(db.clearedCache, 1)
  } finally { await close() }
})

test("POST /v1/experiments/:id/resume - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/experiments/${ID}/resume`, { method: "POST" })).status, 500) } finally { await close() }
})
