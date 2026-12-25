/**
 * Facts route tests (services/api/src/routes/facts.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), embeddings.js (generateEmbedding - it
 * hits LiteLLM over fetch), and memory/graph.js (getRelatedFacts /
 * getFactGraph - they run their own SQL). Uses the REAL validation.js
 * (UUID_REGEX is a pure regex) so the 400 branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface FactRow {
  id: string
  subject: string
  predicate: string
  object: string
  confidence: string
  valid_from: string
  valid_to: string | null
  superseded_by: string | null
  source_task_id: string | null
  project_id: string | null
}

function makeFact(over: Partial<FactRow> = {}): FactRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    subject: "Alex",
    predicate: "lives_in",
    object: "San Francisco",
    confidence: "0.9",
    valid_from: "2026-05-01T00:00:00Z",
    valid_to: null,
    superseded_by: null,
    source_task_id: null,
    project_id: null,
    ...over,
  }
}

const db = {
  facts: [] as FactRow[],
  projects: [] as Array<{ id: string; slug: string }>,
  // toggles driving the mocked sub-services
  embeddingVector: null as number[] | null, // generateEmbedding return
  relatedRows: [] as Array<{ id: string; subject: string; predicate: string; object: string; depth: number; relationship: string }>,
  graph: { nodes: [] as Array<{ id: string; label: string; type: string }>, edges: [] as Array<{ from: string; to: string; label: string }> },
  lastGraphProjectId: undefined as string | undefined,
  throwRelated: false, // drive getRelatedFacts into its catch branch
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── project slug → id lookup (graph endpoint) ──────────────────
      if (s.startsWith("SELECT id FROM projects WHERE slug = $1")) {
        const [slug] = params as [string]
        const p = db.projects.find((x) => x.slug === slug)
        return { rows: p ? [{ id: p.id }] : [] }
      }

      // ── main facts list select ─────────────────────────────────────
      if (s.startsWith("SELECT id, subject, predicate, object, confidence, valid_from, valid_to, superseded_by, source_task_id, project_id FROM facts")) {
        // crude filter emulation: respect valid_to IS NULL unless include_superseded
        let rows = [...db.facts]
        if (s.includes("valid_to IS NULL")) rows = rows.filter((f) => f.valid_to === null)
        return { rows }
      }

      // ── count select ───────────────────────────────────────────────
      if (s.startsWith("SELECT COUNT(*) as count FROM facts")) {
        let rows = [...db.facts]
        if (s.includes("valid_to IS NULL")) rows = rows.filter((f) => f.valid_to === null)
        return { rows: [{ count: String(rows.length) }] }
      }

      // ── bulk delete by source_task_id ──────────────────────────────
      if (s.startsWith("DELETE FROM facts WHERE source_task_id = $1")) {
        const [taskId] = params as [string]
        const before = db.facts.length
        db.facts = db.facts.filter((f) => f.source_task_id !== taskId)
        return { rows: [], rowCount: before - db.facts.length }
      }

      // ── soft delete by id ──────────────────────────────────────────
      if (s.startsWith("UPDATE facts SET valid_to = NOW() WHERE id = $1 AND valid_to IS NULL RETURNING id")) {
        const [id] = params as [string]
        const f = db.facts.find((x) => x.id === id && x.valid_to === null)
        if (!f) return { rows: [], rowCount: 0 }
        f.valid_to = "2026-05-02T00:00:00Z"
        return { rows: [{ id: f.id }], rowCount: 1 }
      }

      return { rows: [] }
    },
  },
})

// embeddings.js - generateEmbedding hits LiteLLM over fetch. Return a
// synthetic vector (or null to drive the fulltext fallback branch).
mock.module("../lib/embeddings.js", {
  namedExports: {
    generateEmbedding: async (_text: string): Promise<number[] | null> => db.embeddingVector,
  },
})

// memory/graph.js - both helpers run their own SQL; return synthetic
// shapes so the route's graph/related branches are exercised cleanly.
mock.module("../lib/memory/graph.js", {
  namedExports: {
    getRelatedFacts: async (_factId: string, _depth: number) => {
      if (db.throwRelated) { db.throwRelated = false; throw new Error("boom related") }
      return db.relatedRows
    },
    getFactGraph: async (projectId?: string) => {
      db.lastGraphProjectId = projectId
      return db.graph
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const facts = (await import(`../routes/facts.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(facts)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.facts = []
  db.projects = []
  db.embeddingVector = null
  db.relatedRows = []
  db.graph = { nodes: [], edges: [] }
  db.lastGraphProjectId = undefined
  db.throwRelated = false
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const TASK_ID = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"

// ── GET /v1/facts/graph ───────────────────────────────────────────────────────
test("GET /v1/facts/graph - returns graph (no project filter)", async () => {
  reset()
  db.graph = {
    nodes: [{ id: "Alex", label: "Alex", type: "entity" }],
    edges: [{ from: "Alex", to: "San Francisco", label: "lives_in" }],
  }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts/graph`)
    assert.equal(res.status, 200)
    const body = await res.json() as { nodes: unknown[]; edges: unknown[] }
    assert.equal(body.nodes.length, 1)
    assert.equal(body.edges.length, 1)
    assert.equal(db.lastGraphProjectId, undefined)
  } finally { await close() }
})

test("GET /v1/facts/graph - resolves project slug → id", async () => {
  reset()
  db.projects.push({ id: ID2, slug: "demo" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts/graph?project=demo`)
    assert.equal(res.status, 200)
    assert.equal(db.lastGraphProjectId, ID2)
  } finally { await close() }
})

test("GET /v1/facts/graph - unknown slug yields undefined project id", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts/graph?project=ghost`)
    assert.equal(res.status, 200)
    assert.equal(db.lastGraphProjectId, undefined)
  } finally { await close() }
})

test("GET /v1/facts/graph - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    // project lookup throws (slug supplied so the query runs)
    assert.equal((await fetch(`${baseUrl}/v1/facts/graph?project=demo`)).status, 500)
  } finally { await close() }
})

// ── GET /v1/facts ─────────────────────────────────────────────────────────────
test("GET /v1/facts - default list excludes superseded + numeric confidence", async () => {
  reset()
  db.facts.push(makeFact({ id: ID }))
  db.facts.push(makeFact({ id: ID2, valid_to: "2026-05-02T00:00:00Z" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts`)
    assert.equal(res.status, 200)
    const body = await res.json() as { facts: Array<{ id: string; confidence: number }>; total: number }
    assert.equal(body.facts.length, 1)
    assert.equal(body.total, 1)
    assert.equal(body.facts[0].confidence, 0.9)
    assert.equal(typeof body.facts[0].confidence, "number")
  } finally { await close() }
})

test("GET /v1/facts - include_superseded returns all", async () => {
  reset()
  db.facts.push(makeFact({ id: ID }))
  db.facts.push(makeFact({ id: ID2, valid_to: "2026-05-02T00:00:00Z" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts?include_superseded=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { facts: unknown[]; total: number }
    assert.equal(body.facts.length, 2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/facts - subject/predicate/project/source_task_id filters apply", async () => {
  reset()
  db.projects.push({ id: ID2, slug: "demo" })
  db.facts.push(makeFact({ id: ID, source_task_id: TASK_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts?subject=Alex&predicate=lives&project=demo&source_task_id=${TASK_ID}&limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json() as { facts: unknown[]; total: number }
    assert.equal(body.facts.length, 1)
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/facts - search with embedding (vector ORDER BY branch)", async () => {
  reset()
  db.embeddingVector = [0.1, 0.2, 0.3]
  db.facts.push(makeFact({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts?q=where%20does%20Alex%20live`)
    assert.equal(res.status, 200)
    const body = await res.json() as { facts: unknown[] }
    assert.equal(body.facts.length, 1)
  } finally { await close() }
})

test("GET /v1/facts - search without embedding (fulltext fallback branch)", async () => {
  reset()
  db.embeddingVector = null
  db.facts.push(makeFact({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts?q=alex`)
    assert.equal(res.status, 200)
    const body = await res.json() as { facts: unknown[] }
    assert.equal(body.facts.length, 1)
  } finally { await close() }
})

test("GET /v1/facts - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts`)).status, 500) } finally { await close() }
})

// ── GET /v1/facts/:id/related ─────────────────────────────────────────────────
test("GET /v1/facts/:id/related - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts/${BAD}/related`)).status, 400) } finally { await close() }
})

test("GET /v1/facts/:id/related - success returns related list", async () => {
  reset()
  db.relatedRows = [{ id: ID2, subject: "Alex", predicate: "works_at", object: "Acme", depth: 1, relationship: "supports" }]
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts/${ID}/related?depth=3`)
    assert.equal(res.status, 200)
    const body = await res.json() as { related: unknown[] }
    assert.equal(body.related.length, 1)
  } finally { await close() }
})

test("GET /v1/facts/:id/related - db error → 500", async () => {
  reset()
  db.throwRelated = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts/${ID}/related`)).status, 500) } finally { await close() }
})

// ── DELETE /v1/facts (bulk by source_task_id) ─────────────────────────────────
test("DELETE /v1/facts - missing source_task_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/facts - invalid source_task_id uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts?source_task_id=${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/facts - success returns deleted count", async () => {
  reset()
  db.facts.push(makeFact({ id: ID, source_task_id: TASK_ID }))
  db.facts.push(makeFact({ id: ID2, source_task_id: TASK_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts?source_task_id=${TASK_ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: number }
    assert.equal(body.deleted, 2)
    assert.equal(db.facts.length, 0)
  } finally { await close() }
})

test("DELETE /v1/facts - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts?source_task_id=${TASK_ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── DELETE /v1/facts/:id (soft delete) ────────────────────────────────────────
test("DELETE /v1/facts/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/facts/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/facts/:id - success soft-deletes → 200", async () => {
  reset()
  db.facts.push(makeFact({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/facts/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { message: string; id: string }
    assert.equal(body.id, ID)
    assert.equal(body.message, "Fact soft-deleted")
    assert.notEqual(db.facts[0].valid_to, null)
  } finally { await close() }
})

test("DELETE /v1/facts/:id - db error → 500", async () => {
  reset()
  db.facts.push(makeFact({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/facts/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})
