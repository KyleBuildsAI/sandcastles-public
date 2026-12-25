/**
 * Assistant route tests (services/api/src/routes/assistants.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * with an in-memory SQL-matching fake whose `pool.connect()` returns a
 * transactional client that delegates to the same matcher (the route
 * runs CREATE/UPDATE/MCP writes inside pool.connect() BEGIN/COMMIT).
 *
 * Uses the REAL lib/validation.js (pure UUID/SLUG regexes + MODEL_TIERS)
 * so validateAssistantInput is exercised against the genuine constants.
 * lib/avatar-gen.js is mocked so no real image-provider HTTP fires.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ──────────────────────────────────────────────────────────────
interface AssistantRow {
  id: string; name: string; slug: string; description: string;
  system_prompt: string; model: string; temperature: number; max_tokens: number;
  is_default: boolean; routing_tier: string; enabled: boolean;
  avatar_url: string | null; avatar_prompt: string | null;
  created_at: string; updated_at: string;
}
interface McpRow {
  id: string; name: string; description: string; category: string; enabled: boolean;
}

function makeAssistant(over: Partial<AssistantRow> = {}): AssistantRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Helper", slug: "helper", description: "A helpful assistant",
    system_prompt: "You are helpful.", model: "gpt-4o", temperature: 0.7,
    max_tokens: 8192, is_default: false, routing_tier: "balanced", enabled: true,
    avatar_url: null, avatar_prompt: null,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  assistants: [] as AssistantRow[],
  models: [] as string[],                       // model_registry names
  links: [] as Array<{ assistant_id: string; mcp_server_id: string }>,
  mcps: [] as McpRow[],
  seq: 0,
  throwNext: false,
}

// Shared SQL matcher used by BOTH the top-level query() and the
// pool.connect() client's query() (the route mixes the two paths).
function runSql(sql: string, params: unknown[]): { rows: unknown[]; rowCount?: number } {
  if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
  const s = sql.replace(/\s+/g, " ").trim()

  // Transaction control - no-ops.
  if (s === "BEGIN" || s === "COMMIT" || s === "ROLLBACK") return { rows: [] }

  // modelExists
  if (s.includes("FROM model_registry WHERE name = $1")) {
    const [name] = params as [string]
    return { rows: [{ exists: db.models.includes(name) }] }
  }

  // GET list
  if (s.startsWith("SELECT id, name, slug, description, model, is_default, enabled, routing_tier, avatar_url FROM assistants")) {
    const [includeDisabled] = params as [boolean]
    const rows = db.assistants
      .filter((a) => includeDisabled || a.enabled)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({
        id: a.id, name: a.name, slug: a.slug, description: a.description, model: a.model,
        is_default: a.is_default, enabled: a.enabled, routing_tier: a.routing_tier, avatar_url: a.avatar_url,
      }))
    return { rows }
  }

  // resolveAssistant - full row by id or slug
  if (s === "SELECT * FROM assistants WHERE id = $1") {
    const [id] = params as [string]
    return { rows: db.assistants.filter((a) => a.id === id) }
  }
  if (s === "SELECT * FROM assistants WHERE slug = $1") {
    const [slug] = params as [string]
    return { rows: db.assistants.filter((a) => a.slug === slug) }
  }

  // POST duplicate check
  if (s.startsWith("SELECT slug, name, enabled FROM assistants WHERE slug = $1 OR name = $2")) {
    const [slug, name] = params as [string, string]
    return {
      rows: db.assistants
        .filter((a) => a.slug === slug || a.name === name)
        .map((a) => ({ slug: a.slug, name: a.name, enabled: a.enabled })),
    }
  }

  // PUT name-conflict check
  if (s.startsWith("SELECT id FROM assistants WHERE name = $1 AND id != $2")) {
    const [name, id] = params as [string, string]
    return { rows: db.assistants.filter((a) => a.name === name && a.id !== id).map((a) => ({ id: a.id })) }
  }

  // avatar/generate row lookup (id or slug)
  if (s.startsWith("SELECT id, slug, name, description, avatar_prompt FROM assistants WHERE")) {
    const byId = s.includes("WHERE id = $1")
    const [val] = params as [string]
    const a = db.assistants.find((x) => (byId ? x.id === val : x.slug === val))
    return { rows: a ? [{ id: a.id, slug: a.slug, name: a.name, description: a.description, avatar_prompt: a.avatar_prompt }] : [] }
  }

  // mcps GET/PUT - assistant id lookup (id or slug)
  if (s.startsWith("SELECT id FROM assistants WHERE")) {
    const byId = s.includes("WHERE id = $1")
    const [val] = params as [string]
    const a = db.assistants.find((x) => (byId ? x.id === val : x.slug === val))
    return { rows: a ? [{ id: a.id }] : [] }
  }

  // is_default clearing
  if (s.startsWith("UPDATE assistants SET is_default = false WHERE is_default = true")) {
    let n = 0
    for (const a of db.assistants) { if (a.is_default) { a.is_default = false; n++ } }
    return { rows: [], rowCount: n }
  }

  // undelete UPDATE (by slug)
  if (s.startsWith("UPDATE assistants SET name = $1, description = $2, system_prompt = $3")) {
    const [name, description, system_prompt, model, temperature, max_tokens, routing_tier, is_default, slug] =
      params as [string, string, string, string, number, number, string, boolean, string]
    const a = db.assistants.find((x) => x.slug === slug)
    if (!a) return { rows: [] }
    Object.assign(a, { name, description, system_prompt, model, temperature, max_tokens, routing_tier, is_default, enabled: true })
    return { rows: [a] }
  }

  // INSERT assistant
  if (s.startsWith("INSERT INTO assistants")) {
    const [name, slug, description, system_prompt, model, temperature, max_tokens, routing_tier, is_default] =
      params as [string, string, string, string, string, number, number, string, boolean]
    const row = makeAssistant({
      id: `a-${++db.seq}`, name, slug, description, system_prompt, model,
      temperature, max_tokens, routing_tier, is_default, enabled: true,
    })
    db.assistants.push(row)
    return { rows: [row] }
  }

  // avatar clear (RETURNING id) - must precede the generic dynamic UPDATE
  if (s.startsWith("UPDATE assistants SET avatar_url = NULL, avatar_prompt = NULL")) {
    const byId = s.includes("WHERE id = $1")
    const [val] = params as [string]
    const a = db.assistants.find((x) => (byId ? x.id === val : x.slug === val))
    if (!a) return { rows: [] }
    a.avatar_url = null; a.avatar_prompt = null
    return { rows: [{ id: a.id }] }
  }

  // avatar set (avatar_url, avatar_prompt by id) - fixed-shape UPDATE
  if (s.startsWith("UPDATE assistants SET avatar_url = $1, avatar_prompt = $2")) {
    const [avatar_url, avatar_prompt, id] = params as [string, string, string]
    const a = db.assistants.find((x) => x.id === id)
    if (a) { a.avatar_url = avatar_url; a.avatar_prompt = avatar_prompt }
    return { rows: a ? [a] : [] }
  }

  // DELETE soft-delete (enabled = false)
  if (s.startsWith("UPDATE assistants SET enabled = false")) {
    const [id] = params as [string]
    const a = db.assistants.find((x) => x.id === id)
    if (!a) return { rows: [] }
    a.enabled = false
    return { rows: [a] }
  }

  // enable (enabled = true)
  if (s.startsWith("UPDATE assistants SET enabled = true")) {
    const [id] = params as [string]
    const a = db.assistants.find((x) => x.id === id)
    if (!a) return { rows: [] }
    a.enabled = true
    return { rows: [a] }
  }

  // PUT dynamic UPDATE - "UPDATE assistants SET <frags>, updated_at = NOW() WHERE id = $N RETURNING *"
  if (s.startsWith("UPDATE assistants SET") && s.includes("WHERE id = $") && s.includes("RETURNING")) {
    const id = params[params.length - 1] as string
    const a = db.assistants.find((x) => x.id === id)
    if (!a) return { rows: [] }
    const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
    for (const frag of setPart.split(",")) {
      const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
      if (m) (a as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
    }
    return { rows: [a] }
  }

  // MCP join list
  if (s.includes("FROM mcp_servers m") && s.includes("INNER JOIN assistant_mcp_servers am")) {
    const [assistantId] = params as [string]
    const ids = db.links.filter((l) => l.assistant_id === assistantId).map((l) => l.mcp_server_id)
    const rows = db.mcps
      .filter((m) => ids.includes(m.id))
      .map((m) => ({ id: m.id, name: m.name, description: m.description, category: m.category, enabled: m.enabled }))
    return { rows }
  }

  // MCP link delete
  if (s.startsWith("DELETE FROM assistant_mcp_servers WHERE assistant_id = $1")) {
    const [assistantId] = params as [string]
    const before = db.links.length
    db.links = db.links.filter((l) => l.assistant_id !== assistantId)
    return { rows: [], rowCount: before - db.links.length }
  }

  // MCP link insert
  if (s.startsWith("INSERT INTO assistant_mcp_servers")) {
    const [assistantId, mcpId] = params as [string, string]
    if (!db.links.some((l) => l.assistant_id === assistantId && l.mcp_server_id === mcpId)) {
      db.links.push({ assistant_id: assistantId, mcp_server_id: mcpId })
    }
    return { rows: [] }
  }

  return { rows: [] }
}

mock.module("../lib/db.js", {
  defaultExport: {
    end: async () => {},
    query: async (sql: string, params: unknown[] = []) => runSql(sql, params),
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => runSql(sql, params),
      release: () => {},
    }),
  },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => runSql(sql, params),
  },
})

// Mock avatar-gen so no real provider HTTP fires. AVATAR_MODELS is a
// synthetic list; generateAvatar returns a deterministic local URL.
mock.module("../lib/avatar-gen.js", {
  namedExports: {
    AVATAR_MODELS: [
      { id: "fast", name: "Fast", description: "free", promptAware: true, speed: "slow" },
      { id: "gemini", name: "Gemini", description: "paid", promptAware: true, speed: "fast", requiresKey: "google" },
    ],
    generateAvatar: async (slug: string) => ({ url: `/avatars/${slug}.png`, path: `/tmp/${slug}.png`, provider: "fast" }),
  },
})

// observability/logger is pulled in transitively; stub to a no-op.
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const assistants = (await import(`../routes/assistants.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(assistants)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.assistants = []; db.models = []; db.links = []; db.mcps = []; db.seq = 0; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const MCP_ID = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

const validCreate = {
  name: "Researcher", slug: "researcher", description: "Does research",
  system_prompt: "You research.", model: "gpt-4o", routing_tier: "frontier",
}

// ── GET /v1/assistants ────────────────────────────────────────────────────
test("GET /v1/assistants - lists only enabled by default", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, name: "Alpha", slug: "alpha", enabled: true }))
  db.assistants.push(makeAssistant({ id: ID2, name: "Beta", slug: "beta", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`)
    assert.equal(res.status, 200)
    const body = await res.json() as { assistants: Array<{ slug: string }> }
    assert.equal(body.assistants.length, 1)
    assert.equal(body.assistants[0].slug, "alpha")
  } finally { await close() }
})

test("GET /v1/assistants?include_disabled=true - includes disabled", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, name: "Alpha", slug: "alpha", enabled: true }))
  db.assistants.push(makeAssistant({ id: ID2, name: "Beta", slug: "beta", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const body = await (await fetch(`${baseUrl}/v1/assistants?include_disabled=true`)).json() as { assistants: unknown[] }
    assert.equal(body.assistants.length, 2)
  } finally { await close() }
})

test("GET /v1/assistants - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`)
    assert.equal(res.status, 500)
    assert.equal((await res.json() as { error: string }).error, "boom db")
  } finally { await close() }
})

// ── GET /v1/assistants/:idOrSlug ────────────────────────────────────────────
test("GET /v1/assistants/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`)
    assert.equal(res.status, 404)
    assert.equal((await res.json() as { error: string }).error, "assistant not found")
  } finally { await close() }
})

test("GET /v1/assistants/:idOrSlug - by uuid", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`)
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { slug: string }).slug, "helper")
  } finally { await close() }
})

test("GET /v1/assistants/:idOrSlug - by slug", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/helper`)
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { id: string }).id, ID)
  } finally { await close() }
})

test("GET /v1/assistants/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`)).status, 500)
  } finally { await close() }
})

// ── POST /v1/assistants ─────────────────────────────────────────────────────
test("POST /v1/assistants - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j({ name: "x" }))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /are required/)
  } finally { await close() }
})

test("POST /v1/assistants - invalid slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, slug: "Bad Slug" }))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /slug must be/)
  } finally { await close() }
})

test("POST /v1/assistants - invalid routing_tier → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, routing_tier: "ultra" }))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /routing_tier must be one of/)
  } finally { await close() }
})

test("POST /v1/assistants - temperature out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, temperature: 5 }))).status, 400)
  } finally { await close() }
})

test("POST /v1/assistants - max_tokens out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, max_tokens: 5 }))).status, 400)
  } finally { await close() }
})

test("POST /v1/assistants - model not in registry → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j(validCreate))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /does not exist in model_registry/)
  } finally { await close() }
})

test("POST /v1/assistants - success → 201 (default switch path)", async () => {
  reset()
  db.models.push("gpt-4o")
  db.assistants.push(makeAssistant({ id: ID, name: "Old Default", slug: "old-default", is_default: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, is_default: true }))
    assert.equal(res.status, 201)
    const body = await res.json() as { slug: string; is_default: boolean }
    assert.equal(body.slug, "researcher")
    assert.equal(body.is_default, true)
    // Previous default got cleared inside the transaction.
    assert.equal(db.assistants.find((a) => a.slug === "old-default")!.is_default, false)
    assert.equal(db.assistants.length, 2)
  } finally { await close() }
})

test("POST /v1/assistants - duplicate enabled slug → 409", async () => {
  reset()
  db.models.push("gpt-4o")
  db.assistants.push(makeAssistant({ id: ID, name: "Researcher", slug: "researcher", enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j(validCreate))
    assert.equal(res.status, 409)
    assert.match((await res.json() as { error: string }).error, /already exists/)
  } finally { await close() }
})

test("POST /v1/assistants - slug conflict on disabled row → undelete (200)", async () => {
  reset()
  db.models.push("gpt-4o")
  db.assistants.push(makeAssistant({ id: ID, name: "Old Name", slug: "researcher", enabled: false, description: "old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants`, j({ ...validCreate, is_default: true }))
    assert.equal(res.status, 200)
    const a = db.assistants.find((x) => x.slug === "researcher")!
    assert.equal(a.enabled, true)
    assert.equal(a.name, "Researcher")
    assert.equal(a.description, "Does research")
    assert.equal(a.is_default, true)
    // No new row created - same slug row was reused.
    assert.equal(db.assistants.length, 1)
  } finally { await close() }
})

test("POST /v1/assistants - db error → 500", async () => {
  reset()
  db.models.push("gpt-4o")
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants`, j(validCreate))).status, 500)
  } finally { await close() }
})

// ── PUT /v1/assistants/:idOrSlug ────────────────────────────────────────────
test("PUT /v1/assistants/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ name: "New" }, "PUT"))).status, 404)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - slug change rejected → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ slug: "different" }, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /slug cannot be changed/)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - invalid field value → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ temperature: 99 }, "PUT"))).status, 400)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - model not in registry → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ model: "ghost-model" }, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /does not exist in model_registry/)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - refuse to un-set default → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", is_default: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ is_default: false }, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /Cannot un-set default/)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - name conflict → 409", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, name: "Helper", slug: "helper" }))
  db.assistants.push(makeAssistant({ id: ID2, name: "Taken", slug: "taken" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ name: "Taken" }, "PUT"))
    assert.equal(res.status, 409)
    assert.match((await res.json() as { error: string }).error, /name already exists/)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - no fields to update → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({}, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /No fields to update/)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - updates fields + promotes default", async () => {
  reset()
  db.models.push("gpt-4o-mini")
  db.assistants.push(makeAssistant({ id: ID, name: "Helper", slug: "helper", description: "Old", is_default: false }))
  db.assistants.push(makeAssistant({ id: ID2, name: "Other", slug: "other", is_default: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ description: "New desc", model: "gpt-4o-mini", is_default: true }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { description: string; is_default: boolean }
    assert.equal(body.description, "New desc")
    assert.equal(body.is_default, true)
    assert.equal(db.assistants.find((a) => a.id === ID)!.model, "gpt-4o-mini")
    // Other assistant demoted.
    assert.equal(db.assistants.find((a) => a.id === ID2)!.is_default, false)
  } finally { await close() }
})

test("PUT /v1/assistants/:idOrSlug - db error → 500", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    db.throwNext = true
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`, j({ name: "New" }, "PUT"))).status, 500)
  } finally { await close() }
})

// ── DELETE /v1/assistants/:idOrSlug ─────────────────────────────────────────
test("DELETE /v1/assistants/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`, { method: "DELETE" })).status, 404)
  } finally { await close() }
})

test("DELETE /v1/assistants/:idOrSlug - cannot disable default → 400", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", is_default: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /Cannot disable the default/)
  } finally { await close() }
})

test("DELETE /v1/assistants/:idOrSlug - soft delete → enabled false", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { enabled: boolean }).enabled, false)
    assert.equal(db.assistants[0].enabled, false)
  } finally { await close() }
})

test("DELETE /v1/assistants/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}`, { method: "DELETE" })).status, 500)
  } finally { await close() }
})

// ── POST /v1/assistants/:idOrSlug/enable ────────────────────────────────────
test("POST /v1/assistants/:idOrSlug/enable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/enable`, { method: "POST" })).status, 404)
  } finally { await close() }
})

test("POST /v1/assistants/:idOrSlug/enable - re-enables", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/enable`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { enabled: boolean }).enabled, true)
    assert.equal(db.assistants[0].enabled, true)
  } finally { await close() }
})

test("POST /v1/assistants/:idOrSlug/enable - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/enable`, { method: "POST" })).status, 500)
  } finally { await close() }
})

// ── GET /v1/avatar/models ───────────────────────────────────────────────────
test("GET /v1/avatar/models - lists models + availability flags", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/avatar/models`)
    assert.equal(res.status, 200)
    const body = await res.json() as { models: unknown[]; available: { openai: boolean; google: boolean } }
    assert.ok(Array.isArray(body.models))
    assert.equal(body.models.length, 2)
    assert.equal(typeof body.available.openai, "boolean")
    assert.equal(typeof body.available.google, "boolean")
  } finally { await close() }
})

// ── POST /v1/assistants/:idOrSlug/avatar/generate ───────────────────────────
test("POST avatar/generate - assistant not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/avatar/generate`, j({ prompt: "robot" }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST avatar/generate - success persists versioned url", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", name: "Helper", description: "desc" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/avatar/generate`, j({ prompt: "blue robot", model: "fast" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { avatar_url: string; provider: string }
    assert.match(body.avatar_url, /^\/avatars\/helper\.png\?v=\d+$/)
    assert.equal(body.provider, "fast")
    assert.match(db.assistants[0].avatar_url ?? "", /\/avatars\/helper\.png\?v=/)
    assert.equal(db.assistants[0].avatar_prompt, "blue robot")
  } finally { await close() }
})

test("POST avatar/generate - by slug, falls back to default prompt", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", name: "Helper", description: "desc", avatar_prompt: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/helper/avatar/generate`, j({}))
    assert.equal(res.status, 200)
    // Default prompt is name+description when no explicit/saved prompt.
    assert.match(db.assistants[0].avatar_prompt ?? "", /AI assistant named "Helper"/)
  } finally { await close() }
})

test("POST avatar/generate - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/avatar/generate`, j({ prompt: "x" }))).status, 500)
  } finally { await close() }
})

// ── DELETE /v1/assistants/:idOrSlug/avatar ──────────────────────────────────
test("DELETE avatar - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/avatar`, { method: "DELETE" })).status, 404)
  } finally { await close() }
})

test("DELETE avatar - clears url + prompt", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper", avatar_url: "/avatars/helper.png?v=1", avatar_prompt: "old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/avatar`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { cleared: boolean }).cleared, true)
    assert.equal(db.assistants[0].avatar_url, null)
    assert.equal(db.assistants[0].avatar_prompt, null)
  } finally { await close() }
})

test("DELETE avatar - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/avatar`, { method: "DELETE" })).status, 500)
  } finally { await close() }
})

// ── GET /v1/assistants/:idOrSlug/mcps ───────────────────────────────────────
test("GET mcps - assistant not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`)).status, 404)
  } finally { await close() }
})

test("GET mcps - lists assigned servers", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  db.mcps.push({ id: MCP_ID, name: "Search", description: "web", category: "tools", enabled: true })
  db.links.push({ assistant_id: ID, mcp_server_id: MCP_ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`)
    assert.equal(res.status, 200)
    const body = await res.json() as { mcps: Array<{ id: string }> }
    assert.equal(body.mcps.length, 1)
    assert.equal(body.mcps[0].id, MCP_ID)
  } finally { await close() }
})

test("GET mcps - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`)).status, 500)
  } finally { await close() }
})

// ── PUT /v1/assistants/:idOrSlug/mcps ───────────────────────────────────────
test("PUT mcps - non-array body → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: "nope" }, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /must be an array/)
  } finally { await close() }
})

test("PUT mcps - invalid UUID in list → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: [BAD] }, "PUT"))
    assert.equal(res.status, 400)
    assert.match((await res.json() as { error: string }).error, /Invalid UUID/)
  } finally { await close() }
})

test("PUT mcps - assistant not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: [MCP_ID] }, "PUT"))).status, 404)
  } finally { await close() }
})

test("PUT mcps - replaces link set + returns updated list", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  db.mcps.push({ id: MCP_ID, name: "Search", description: "web", category: "tools", enabled: true })
  // Pre-existing link to a different server that should be wiped.
  db.links.push({ assistant_id: ID, mcp_server_id: "44444444-4444-4444-8444-444444444444" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: [MCP_ID] }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { mcps: Array<{ id: string }> }
    assert.equal(body.mcps.length, 1)
    assert.equal(body.mcps[0].id, MCP_ID)
    assert.equal(db.links.length, 1)
    assert.equal(db.links[0].mcp_server_id, MCP_ID)
  } finally { await close() }
})

test("PUT mcps - empty array clears links", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  db.links.push({ assistant_id: ID, mcp_server_id: MCP_ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: [] }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { mcps: unknown[] }).mcps.length, 0)
    assert.equal(db.links.length, 0)
  } finally { await close() }
})

test("PUT mcps - db error → 500", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "helper" }))
  const { baseUrl, close } = await startApp()
  try {
    db.throwNext = true
    assert.equal((await fetch(`${baseUrl}/v1/assistants/${ID}/mcps`, j({ mcp_ids: [MCP_ID] }, "PUT"))).status, 500)
  } finally { await close() }
})
