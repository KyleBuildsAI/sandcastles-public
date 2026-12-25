/**
 * Tools route tests (services/api/src/routes/tools.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and tools/registry.js (executeTool).
 * The route has no dynamic imports and no auth middleware.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ToolRow {
  name: string
  description: string
  enabled: boolean
}

interface AssistantRow {
  id: string
  slug: string
  enabled: boolean
}

function makeTool(over: Partial<ToolRow> = {}): ToolRow {
  return { name: "web-search", description: "Search the web", enabled: true, ...over }
}

const db = {
  tools: [] as ToolRow[],
  // tools that also carry an id for the execute lookup
  toolIds: {} as Record<string, string>,
  assistants: [] as AssistantRow[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/tools list ─────────────────────────────────────────
      if (s === "SELECT name, description, enabled FROM tools ORDER BY name") {
        return { rows: [...db.tools] }
      }

      // ── enable ─────────────────────────────────────────────────────
      if (s.startsWith("UPDATE tools SET enabled = true WHERE name = $1 RETURNING name, enabled")) {
        const [name] = params as [string]
        const tool = db.tools.find((t) => t.name === name)
        if (!tool) return { rows: [], rowCount: 0 }
        tool.enabled = true
        return { rows: [{ name: tool.name, enabled: tool.enabled }], rowCount: 1 }
      }

      // ── disable ────────────────────────────────────────────────────
      if (s.startsWith("UPDATE tools SET enabled = false WHERE name = $1 RETURNING name, enabled")) {
        const [name] = params as [string]
        const tool = db.tools.find((t) => t.name === name)
        if (!tool) return { rows: [], rowCount: 0 }
        tool.enabled = false
        return { rows: [{ name: tool.name, enabled: tool.enabled }], rowCount: 1 }
      }

      // ── execute: tool lookup (enabled only) ────────────────────────
      if (s.startsWith("SELECT id FROM tools WHERE name = $1 AND enabled = true")) {
        const [name] = params as [string]
        const tool = db.tools.find((t) => t.name === name && t.enabled)
        if (!tool) return { rows: [], rowCount: 0 }
        return { rows: [{ id: db.toolIds[tool.name] ?? "tool-id" }], rowCount: 1 }
      }

      // ── execute: assistant lookup (enabled only) ───────────────────
      if (s.startsWith("SELECT id FROM assistants WHERE slug = $1 AND enabled = true")) {
        const [slug] = params as [string]
        const a = db.assistants.find((x) => x.slug === slug && x.enabled)
        if (!a) return { rows: [], rowCount: 0 }
        return { rows: [{ id: a.id }], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// tools/registry.js - executeTool is statically imported by the route.
// Record the call and echo a synthetic result; the "explode" tool name
// throws so the 500 catch branch is reachable.
const executeCalls: Array<{
  toolName: string
  input: Record<string, unknown>
  ctx: { assistantId: string; workspaceDir: string }
}> = []

mock.module("../lib/tools/registry.js", {
  namedExports: {
    executeTool: async (
      toolName: string,
      input: Record<string, unknown>,
      ctx: { assistantId: string; workspaceDir: string },
    ) => {
      executeCalls.push({ toolName, input, ctx })
      if (toolName === "explode") throw new Error("tool blew up")
      return { ok: true, tool: toolName, output: "ran", assistantId: ctx.assistantId, workspaceDir: ctx.workspaceDir }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const tools = (await import(`../routes/tools.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(tools)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.tools = []
  db.toolIds = {}
  db.assistants = []
  db.throwNext = false
  executeCalls.length = 0
}

const j = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

// ── GET /v1/tools ─────────────────────────────────────────────────────────────
test("GET /v1/tools - lists tools ordered by name", async () => {
  reset()
  db.tools.push(makeTool({ name: "web-search" }), makeTool({ name: "calendar", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools`)
    assert.equal(res.status, 200)
    const body = await res.json() as { tools: ToolRow[] }
    assert.equal(body.tools.length, 2)
    assert.equal(body.tools[0].name, "web-search")
    assert.equal(body.tools[1].enabled, false)
  } finally { await close() }
})

test("GET /v1/tools - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── POST /v1/tools/:name/enable ──────────────────────────────────────────────
test("POST /v1/tools/:name/enable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/ghost/enable`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Tool not found")
  } finally { await close() }
})

test("POST /v1/tools/:name/enable - success → 200, flips enabled", async () => {
  reset()
  db.tools.push(makeTool({ name: "calendar", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/calendar/enable`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; enabled: boolean }
    assert.equal(body.name, "calendar")
    assert.equal(body.enabled, true)
    assert.equal(db.tools[0].enabled, true)
  } finally { await close() }
})

test("POST /v1/tools/:name/enable - db error → 500", async () => {
  reset()
  db.tools.push(makeTool({ name: "calendar", enabled: false }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/calendar/enable`, { method: "POST" })
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/tools/:name/disable ─────────────────────────────────────────────
test("POST /v1/tools/:name/disable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/ghost/disable`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Tool not found")
  } finally { await close() }
})

test("POST /v1/tools/:name/disable - success → 200, flips enabled", async () => {
  reset()
  db.tools.push(makeTool({ name: "web-search", enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/disable`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; enabled: boolean }
    assert.equal(body.name, "web-search")
    assert.equal(body.enabled, false)
    assert.equal(db.tools[0].enabled, false)
  } finally { await close() }
})

test("POST /v1/tools/:name/disable - db error → 500", async () => {
  reset()
  db.tools.push(makeTool({ name: "web-search", enabled: true }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/disable`, { method: "POST" })
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/tools/:name/execute ─────────────────────────────────────────────
test("POST /v1/tools/:name/execute - missing input → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ assistant: "researcher" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "input is required")
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - missing assistant → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ input: { query: "hi" } }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "assistant slug is required")
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - tool not found or disabled → 404", async () => {
  reset()
  // tool exists but disabled → enabled=true lookup misses
  db.tools.push(makeTool({ name: "web-search", enabled: false }))
  db.assistants.push({ id: "a-1", slug: "researcher", enabled: true })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ input: { query: "hi" }, assistant: "researcher" }))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Tool 'web-search' not found or disabled")
    assert.equal(executeCalls.length, 0)
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - assistant not found → 404", async () => {
  reset()
  db.tools.push(makeTool({ name: "web-search", enabled: true }))
  // no matching assistant
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ input: { query: "hi" }, assistant: "ghost" }))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Assistant 'ghost' not found")
    assert.equal(executeCalls.length, 0)
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - success → 200 invokes executeTool with context", async () => {
  reset()
  db.tools.push(makeTool({ name: "web-search", enabled: true }))
  db.toolIds["web-search"] = "tool-99"
  db.assistants.push({ id: "assistant-7", slug: "researcher", enabled: true })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ input: { query: "weather" }, assistant: "researcher" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; tool: string; assistantId: string; workspaceDir: string }
    assert.equal(body.ok, true)
    assert.equal(body.tool, "web-search")
    assert.equal(body.assistantId, "assistant-7")
    assert.equal(executeCalls.length, 1)
    assert.equal(executeCalls[0].toolName, "web-search")
    assert.deepEqual(executeCalls[0].input, { query: "weather" })
    assert.equal(executeCalls[0].ctx.assistantId, "assistant-7")
    // WORKSPACE_DIR unset in test → falls back to "/workspace"
    assert.equal(executeCalls[0].ctx.workspaceDir, process.env.WORKSPACE_DIR ?? "/workspace")
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - executeTool throws → 500", async () => {
  reset()
  db.tools.push(makeTool({ name: "explode", enabled: true }))
  db.assistants.push({ id: "a-1", slug: "researcher", enabled: true })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/explode/execute`, j({ input: { x: 1 }, assistant: "researcher" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "tool blew up")
  } finally { await close() }
})

test("POST /v1/tools/:name/execute - db error during lookup → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tools/web-search/execute`, j({ input: { x: 1 }, assistant: "researcher" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
