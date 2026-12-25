/**
 * Drawings route tests (services/api/src/routes/drawings.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), plus the dynamically-imported
 * model-validation.js and llm.js so the /v1/drawings/generate handler
 * never touches the network. Uses the REAL validation.js (pure UUID_REGEX)
 * and the REAL extractMermaid helper so they get free coverage.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface DrawingRow {
  id: string; name: string; slug: string; description: string | null;
  elements: unknown; app_state: unknown; files: unknown; thumbnail: string | null;
  project_id: string | null; created_at: string; updated_at: string;
}

function makeDrawing(over: Partial<DrawingRow> = {}): DrawingRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Diagram", slug: "diagram",
    description: null, elements: [], app_state: {}, files: {},
    thumbnail: null, project_id: null,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  drawings: [] as DrawingRow[],
  // model-validation control: when set, validateModelForExecution returns this outcome.
  validation: { ok: true } as
    | { ok: true; name: string; provider: string; litellm_model: string }
    | { ok: false; reason: "unknown" | "disabled" | "health_failed"; message: string; details?: Record<string, unknown> }
    | { ok: true },
  // llm control
  llmThrow: false,
  llmContent: "```mermaid\nflowchart TD\n    A(Start) --> B[End]\n```",
  lastModel: "" as string,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/drawings - list with element_count ─────────────────
      if (s.startsWith("SELECT d.id, d.name, d.slug") && s.includes("FROM drawings d ORDER BY d.updated_at DESC")) {
        return {
          rows: [...db.drawings].map((d) => ({
            id: d.id, name: d.name, slug: d.slug, description: d.description,
            thumbnail: d.thumbnail, created_at: d.created_at, updated_at: d.updated_at,
            element_count: String(Array.isArray(d.elements) ? d.elements.length : 0),
          })),
        }
      }

      // ── GET /v1/drawings/:idOrSlug - fetch by id or slug ───────────
      if (s.startsWith("SELECT * FROM drawings WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.drawings.filter((d) => d.id === id) }
      }
      if (s.startsWith("SELECT * FROM drawings WHERE slug = $1")) {
        const [slug] = params as [string]
        return { rows: db.drawings.filter((d) => d.slug === slug) }
      }

      // ── POST /v1/drawings - insert ─────────────────────────────────
      if (s.startsWith("INSERT INTO drawings")) {
        const [name, slug, description, elements, app_state, files, thumbnail] =
          params as [string, string, string | null, string, string, string, string | null]
        if (db.drawings.some((d) => d.slug === slug)) {
          throw new Error('duplicate key value violates unique constraint "drawings_slug_key"')
        }
        const row = makeDrawing({
          id: `d-${db.drawings.length + 1}`, name, slug, description,
          elements: JSON.parse(elements), app_state: JSON.parse(app_state),
          files: JSON.parse(files), thumbnail,
        })
        db.drawings.push(row)
        return { rows: [row] }
      }

      // ── PUT /v1/drawings/:idOrSlug - dynamic UPDATE ────────────────
      if (s.startsWith("UPDATE drawings SET") && s.includes("RETURNING *")) {
        const col = s.includes("WHERE id = $") ? "id" : "slug"
        const target = params[params.length - 1] as string
        const d = db.drawings.find((row) => (col === "id" ? row.id === target : row.slug === target))
        if (!d) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) {
            const value = params[parseInt(m[2], 10) - 1]
            const key = m[1]
            if (key === "elements" || key === "app_state" || key === "files") {
              (d as unknown as Record<string, unknown>)[key] = JSON.parse(value as string)
            } else {
              (d as unknown as Record<string, unknown>)[key] = value
            }
          }
        }
        return { rows: [d] }
      }

      // ── DELETE /v1/drawings/:idOrSlug ──────────────────────────────
      if (s.startsWith("DELETE FROM drawings WHERE id = $1")) {
        const [id] = params as [string]
        const hit = db.drawings.find((d) => d.id === id)
        db.drawings = db.drawings.filter((d) => d.id !== id)
        return { rows: hit ? [{ id: hit.id }] : [] }
      }
      if (s.startsWith("DELETE FROM drawings WHERE slug = $1")) {
        const [slug] = params as [string]
        const hit = db.drawings.find((d) => d.slug === slug)
        db.drawings = db.drawings.filter((d) => d.slug !== slug)
        return { rows: hit ? [{ id: hit.id }] : [] }
      }

      return { rows: [] }
    },
  },
})

// model-validation.js - dynamically imported inside /v1/drawings/generate
// only when an explicit non-default model override is passed.
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (_modelName: string) => db.validation,
  },
})

// llm.js - dynamically imported inside /v1/drawings/generate. Returns a
// synthetic response so the REAL extractMermaid runs against it.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      _messages: unknown,
      model: string,
    ) => {
      db.lastModel = model
      if (db.llmThrow) throw new Error("llm exploded")
      return {
        content: db.llmContent,
        model,
        input_tokens: 12,
        output_tokens: 34,
        cost_usd: 0.0009,
        routing_reason: "direct",
        fallback_used: false,
        tool_call_count: 0,
      }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const drawings = (await import(`../routes/drawings.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(drawings)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.drawings = []
  db.validation = { ok: true, name: "x", provider: "anthropic", litellm_model: "x" }
  db.llmThrow = false
  db.llmContent = "```mermaid\nflowchart TD\n    A(Start) --> B[End]\n```"
  db.lastModel = ""
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/drawings ───────────────────────────────────────────────────────────
test("GET /v1/drawings - lists with numeric element_count", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "a", elements: [{}, {}, {}] }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings`)
    assert.equal(res.status, 200)
    const body = await res.json() as { drawings: Array<{ id: string; element_count: number }> }
    assert.equal(body.drawings.length, 1)
    assert.equal(body.drawings[0].element_count, 3)
    assert.equal(typeof body.drawings[0].element_count, "number")
  } finally { await close() }
})

test("GET /v1/drawings - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/drawings/:idOrSlug ───────────────────────────────────────────────────
test("GET /v1/drawings/:idOrSlug - lookup by uuid → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "by-id" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string; slug: string }
    assert.equal(body.id, ID)
    assert.equal(body.slug, "by-id")
  } finally { await close() }
})

test("GET /v1/drawings/:idOrSlug - lookup by slug → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "my-slug" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/my-slug`)
    assert.equal(res.status, 200)
    const body = await res.json() as { slug: string }
    assert.equal(body.slug, "my-slug")
  } finally { await close() }
})

test("GET /v1/drawings/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Drawing not found")
  } finally { await close() }
})

test("GET /v1/drawings/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/drawings ─────────────────────────────────────────────────────────
test("POST /v1/drawings - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings`, j({ name: "Flow", slug: "flow", elements: [{ a: 1 }], thumbnail: "data:abc" }))
    assert.equal(res.status, 201)
    const body = await res.json() as { name: string; slug: string }
    assert.equal(body.name, "Flow")
    assert.equal(body.slug, "flow")
    assert.equal(db.drawings.length, 1)
    assert.deepEqual(db.drawings[0].elements, [{ a: 1 }])
  } finally { await close() }
})

test("POST /v1/drawings - missing name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings`, j({ slug: "flow" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "name and slug are required")
  } finally { await close() }
})

test("POST /v1/drawings - missing slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings`, j({ name: "Flow" }))).status, 400) } finally { await close() }
})

test("POST /v1/drawings - duplicate slug → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/drawings`, j({ name: "One", slug: "dup" }))
    const res = await fetch(`${baseUrl}/v1/drawings`, j({ name: "Two", slug: "dup" }))
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "A drawing with this slug already exists")
  } finally { await close() }
})

test("POST /v1/drawings - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings`, j({ name: "Flow", slug: "flow" }))).status, 500) } finally { await close() }
})

// ── PUT /v1/drawings/:idOrSlug ───────────────────────────────────────────────────
test("PUT /v1/drawings/:idOrSlug - updates fields by uuid → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "edit-me", name: "Old", description: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID}`, j({ name: "New", description: "desc", elements: [{ x: 1 }], app_state: { z: 2 }, files: { f: 3 }, thumbnail: "tn" }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; description: string | null }
    assert.equal(body.name, "New")
    assert.equal(db.drawings[0].name, "New")
    assert.equal(db.drawings[0].description, "desc")
    assert.deepEqual(db.drawings[0].elements, [{ x: 1 }])
    assert.equal(db.drawings[0].thumbnail, "tn")
  } finally { await close() }
})

test("PUT /v1/drawings/:idOrSlug - updates by slug → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "by-slug", name: "Old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/by-slug`, j({ name: "Renamed" }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal(db.drawings[0].name, "Renamed")
  } finally { await close() }
})

test("PUT /v1/drawings/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID}`, j({ name: "x" }, "PUT"))
    assert.equal(res.status, 404)
    assert.equal(((await res.json()) as { error: string }).error, "Drawing not found")
  } finally { await close() }
})

test("PUT /v1/drawings/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings/${ID}`, j({ name: "x" }, "PUT"))).status, 500) } finally { await close() }
})

// ── DELETE /v1/drawings/:idOrSlug ─────────────────────────────────────────────────
test("DELETE /v1/drawings/:idOrSlug - by uuid → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "kill-me" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { deleted: true })
    assert.equal(db.drawings.length, 0)
  } finally { await close() }
})

test("DELETE /v1/drawings/:idOrSlug - by slug → 200", async () => {
  reset()
  db.drawings.push(makeDrawing({ id: ID, slug: "kill-slug" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/kill-slug`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.equal(db.drawings.length, 0)
  } finally { await close() }
})

test("DELETE /v1/drawings/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/${ID2}`, { method: "DELETE" })
    assert.equal(res.status, 404)
    assert.equal(((await res.json()) as { error: string }).error, "Drawing not found")
  } finally { await close() }
})

test("DELETE /v1/drawings/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── POST /v1/drawings/generate ────────────────────────────────────────────────────
test("POST /v1/drawings/generate - missing description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({}))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "description is required")
  } finally { await close() }
})

test("POST /v1/drawings/generate - blank description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "   " }))).status, 400) } finally { await close() }
})

test("POST /v1/drawings/generate - description too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "x".repeat(501) }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "description too long (max 500 chars)")
  } finally { await close() }
})

test("POST /v1/drawings/generate - default model, extracts fenced mermaid → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "login flow" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { mermaid: string; cost_usd: number; tokens: { input: number; output: number } }
    assert.equal(body.mermaid, "flowchart TD\n    A(Start) --> B[End]")
    assert.equal(body.cost_usd, 0.0009)
    assert.equal(body.tokens.input, 12)
    assert.equal(body.tokens.output, 34)
    // default model is used (no override → no validation import)
    assert.equal(db.lastModel, "claude-sonnet-4-6")
  } finally { await close() }
})

test("POST /v1/drawings/generate - model override passes validation → 200 with retry", async () => {
  reset()
  db.validation = { ok: true, name: "claude-opus", provider: "anthropic", litellm_model: "claude-opus" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "deploy decision", model: "claude-opus", retry: true }))
    assert.equal(res.status, 200)
    const body = await res.json() as { mermaid: string }
    assert.ok(body.mermaid.includes("flowchart"))
    assert.equal(db.lastModel, "claude-opus")
  } finally { await close() }
})

test("POST /v1/drawings/generate - model override fails validation → 400", async () => {
  reset()
  db.validation = { ok: false, reason: "disabled", message: "claude-ghost is disabled.", details: { foo: "bar" } }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "anything", model: "claude-ghost" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string; reason: string; details: Record<string, unknown> }
    assert.equal(body.error, "claude-ghost is disabled.")
    assert.equal(body.reason, "disabled")
    assert.deepEqual(body.details, { foo: "bar" })
    // LLM never called when validation rejects
    assert.equal(db.lastModel, "")
  } finally { await close() }
})

test("POST /v1/drawings/generate - override equal to default skips validation → 200", async () => {
  reset()
  // If validation WERE consulted it would reject; proving it is skipped.
  db.validation = { ok: false, reason: "unknown", message: "should not be used" }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "flow", model: "claude-sonnet-4-6" }))
    assert.equal(res.status, 200)
    assert.equal(db.lastModel, "claude-sonnet-4-6")
  } finally { await close() }
})

test("POST /v1/drawings/generate - unfenced mermaid uses fallback extractor → 200", async () => {
  reset()
  db.llmContent = "Here is your diagram:\nflowchart LR\n    A --> B\n    B --> C"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "pipeline" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { mermaid: string }
    // Real extractMermaid strips the leading prose line and keeps from `flowchart`.
    assert.equal(body.mermaid, "flowchart LR\n    A --> B\n    B --> C")
  } finally { await close() }
})

test("POST /v1/drawings/generate - llm throws → 500", async () => {
  reset()
  db.llmThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/drawings/generate`, j({ description: "boom" }))
    assert.equal(res.status, 500)
    assert.equal(((await res.json()) as { error: string }).error, "llm exploded")
  } finally { await close() }
})
