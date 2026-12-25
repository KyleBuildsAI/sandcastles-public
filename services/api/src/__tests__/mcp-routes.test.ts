/**
 * MCP server route tests (services/api/src/routes/mcp.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake). Uses the REAL validation.js (UUID_REGEX)
 * so the id-validation branches are exercised live - that helper is pure
 * and self-contained, so we let it resolve real for free coverage.
 *
 * The route only imports ../lib/db.js (I/O - mocked) and ../lib/validation.js
 * (pure regex - kept real). No websocket / logger / queue / auth / dynamic
 * imports exist in this module.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ServerRow {
  id: string; name: string; description: string; category: string;
  transport: string; install_command: string; source_url: string | null;
  env_vars: string; config: string; enabled: boolean; status: string;
  created_at: string; updated_at: string;
}

function makeServer(over: Partial<ServerRow> = {}): ServerRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "filesystem", description: "fs access", category: "utility",
    transport: "stdio", install_command: "npx fs-mcp", source_url: null,
    env_vars: "[]", config: "{}", enabled: true, status: "registered",
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  servers: [] as ServerRow[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/mcp/categories - grouped counts ─────────────────────
      if (s.startsWith("SELECT category AS name, COUNT(*) AS count FROM mcp_servers")) {
        const counts = new Map<string, number>()
        for (const row of db.servers) {
          counts.set(row.category, (counts.get(row.category) ?? 0) + 1)
        }
        const rows = [...counts.entries()]
          .map(([name, count]) => ({ name, count: String(count) }))
          .sort((a, b) => Number(b.count) - Number(a.count))
        return { rows, rowCount: rows.length }
      }

      // ── GET /v1/mcp - list with optional WHERE filters ──────────────
      if (s.startsWith("SELECT * FROM mcp_servers") && s.includes("ORDER BY category, name")) {
        let rows = [...db.servers]
        const whereStart = s.indexOf("WHERE")
        if (whereStart !== -1) {
          const wherePart = s.substring(whereStart + 5, s.indexOf("ORDER BY"))
          let paramIdx = 0
          for (const clause of wherePart.split(" AND ")) {
            const trimmed = clause.trim()
            if (/^category = \$\d+$/.test(trimmed)) {
              const value = params[paramIdx++] as string
              rows = rows.filter((r) => r.category === value)
            } else if (trimmed === "enabled = true") {
              rows = rows.filter((r) => r.enabled)
            } else if (trimmed === "enabled = false") {
              rows = rows.filter((r) => !r.enabled)
            }
          }
        }
        return { rows, rowCount: rows.length }
      }

      // ── GET /v1/mcp/:id - single by id ──────────────────────────────
      if (s.startsWith("SELECT * FROM mcp_servers WHERE id = $1")) {
        const [id] = params as [string]
        const rows = db.servers.filter((r) => r.id === id)
        return { rows, rowCount: rows.length }
      }

      // ── enable / disable updates ────────────────────────────────────
      if (s.startsWith("UPDATE mcp_servers SET enabled = true, status = 'registered'")) {
        const [id] = params as [string]
        const row = db.servers.find((r) => r.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        row.enabled = true
        row.status = "registered"
        return { rows: [row], rowCount: 1 }
      }
      if (s.startsWith("UPDATE mcp_servers SET enabled = false, status = 'disabled'")) {
        const [id] = params as [string]
        const row = db.servers.find((r) => r.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        row.enabled = false
        row.status = "disabled"
        return { rows: [row], rowCount: 1 }
      }

      // ── POST /v1/mcp - insert custom server ─────────────────────────
      if (s.startsWith("INSERT INTO mcp_servers")) {
        const [name, description, category, transport, install_command, source_url, env_vars, config] =
          params as [string, string, string, string, string, string | null, string, string]
        if (db.servers.some((r) => r.name === name)) {
          throw new Error('duplicate key value violates unique constraint "mcp_servers_name_key"')
        }
        const row = makeServer({
          id: `mcp-${db.servers.length + 1}`,
          name, description, category, transport, install_command,
          source_url, env_vars, config, enabled: false, status: "registered",
        })
        db.servers.push(row)
        return { rows: [row], rowCount: 1 }
      }

      // ── DELETE /v1/mcp/:id ──────────────────────────────────────────
      if (s.startsWith("DELETE FROM mcp_servers WHERE id = $1")) {
        const [id] = params as [string]
        const row = db.servers.find((r) => r.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        db.servers = db.servers.filter((r) => r.id !== id)
        return { rows: [{ id: row.id }], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const mcp = (await import(`../routes/mcp.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(mcp)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.servers = []; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/mcp/categories ──────────────────────────────────────────────────
test("GET /v1/mcp/categories - counts grouped by category", async () => {
  reset()
  db.servers.push(
    makeServer({ id: ID, category: "utility" }),
    makeServer({ id: ID2, name: "git", category: "development" }),
    makeServer({ id: "33333333-3333-4333-8333-333333333333", name: "gh", category: "development" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/categories`)
    assert.equal(res.status, 200)
    const body = await res.json() as { categories: Array<{ name: string; count: number }> }
    assert.equal(body.categories.length, 2)
    assert.equal(body.categories[0].name, "development")
    assert.equal(body.categories[0].count, 2)
    assert.equal(typeof body.categories[0].count, "number")
  } finally { await close() }
})

test("GET /v1/mcp/categories - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/categories`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/mcp ──────────────────────────────────────────────────────────────
test("GET /v1/mcp - lists all servers (no filter)", async () => {
  reset()
  db.servers.push(
    makeServer({ id: ID, category: "utility", enabled: true }),
    makeServer({ id: ID2, name: "git", category: "development", enabled: false }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`)
    assert.equal(res.status, 200)
    const body = await res.json() as { servers: ServerRow[] }
    assert.equal(body.servers.length, 2)
  } finally { await close() }
})

test("GET /v1/mcp - ?category= filter", async () => {
  reset()
  db.servers.push(
    makeServer({ id: ID, category: "utility" }),
    makeServer({ id: ID2, name: "git", category: "development" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp?category=development`)
    assert.equal(res.status, 200)
    const body = await res.json() as { servers: ServerRow[] }
    assert.equal(body.servers.length, 1)
    assert.equal(body.servers[0].category, "development")
  } finally { await close() }
})

test("GET /v1/mcp - ?enabled=true filter", async () => {
  reset()
  db.servers.push(
    makeServer({ id: ID, enabled: true }),
    makeServer({ id: ID2, name: "git", enabled: false }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp?enabled=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { servers: ServerRow[] }
    assert.equal(body.servers.length, 1)
    assert.equal(body.servers[0].enabled, true)
  } finally { await close() }
})

test("GET /v1/mcp - ?enabled=false filter + ?category= combined", async () => {
  reset()
  db.servers.push(
    makeServer({ id: ID, category: "development", enabled: false }),
    makeServer({ id: ID2, name: "git", category: "development", enabled: true }),
    makeServer({ id: "33333333-3333-4333-8333-333333333333", name: "fs", category: "utility", enabled: false }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp?category=development&enabled=false`)
    assert.equal(res.status, 200)
    const body = await res.json() as { servers: ServerRow[] }
    assert.equal(body.servers.length, 1)
    assert.equal(body.servers[0].id, ID)
  } finally { await close() }
})

test("GET /v1/mcp - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp`)).status, 500) } finally { await close() }
})

// ── GET /v1/mcp/:id ──────────────────────────────────────────────────────────
test("GET /v1/mcp/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${BAD}`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid ID")
  } finally { await close() }
})

test("GET /v1/mcp/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "MCP server not found")
  } finally { await close() }
})

test("GET /v1/mcp/:id - success returns the row", async () => {
  reset()
  db.servers.push(makeServer({ id: ID, name: "memory" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as ServerRow
    assert.equal(body.id, ID)
    assert.equal(body.name, "memory")
  } finally { await close() }
})

test("GET /v1/mcp/:id - db error → 500", async () => {
  reset()
  db.servers.push(makeServer({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/mcp/:id/enable ──────────────────────────────────────────────────
test("POST /v1/mcp/:id/enable - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${BAD}/enable`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/mcp/:id/enable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}/enable`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/mcp/:id/enable - success → 200 + flips enabled/status", async () => {
  reset()
  db.servers.push(makeServer({ id: ID, enabled: false, status: "disabled" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${ID}/enable`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as ServerRow
    assert.equal(body.enabled, true)
    assert.equal(db.servers[0].enabled, true)
    assert.equal(db.servers[0].status, "registered")
  } finally { await close() }
})

test("POST /v1/mcp/:id/enable - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}/enable`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/mcp/:id/disable ─────────────────────────────────────────────────
test("POST /v1/mcp/:id/disable - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${BAD}/disable`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/mcp/:id/disable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}/disable`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/mcp/:id/disable - success → 200 + flips enabled/status", async () => {
  reset()
  db.servers.push(makeServer({ id: ID, enabled: true, status: "registered" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${ID}/disable`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as ServerRow
    assert.equal(body.enabled, false)
    assert.equal(db.servers[0].enabled, false)
    assert.equal(db.servers[0].status, "disabled")
  } finally { await close() }
})

test("POST /v1/mcp/:id/disable - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}/disable`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/mcp ─────────────────────────────────────────────────────────────
test("POST /v1/mcp - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "x", description: "y" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "name, description, install_command required")
  } finally { await close() }
})

test("POST /v1/mcp - invalid category → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "x", description: "y", install_command: "npx z", category: "bogus" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.startsWith("Invalid category."))
  } finally { await close() }
})

test("POST /v1/mcp - invalid transport → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "x", description: "y", install_command: "npx z", transport: "carrier-pigeon" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid transport. Must be: stdio, sse, http")
  } finally { await close() }
})

test("POST /v1/mcp - success → 201 (defaults category=utility, transport=stdio)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "weather", description: "forecast", install_command: "npx weather-mcp" }))
    assert.equal(res.status, 201)
    const body = await res.json() as ServerRow
    assert.equal(body.name, "weather")
    assert.equal(body.category, "utility")
    assert.equal(body.transport, "stdio")
    assert.equal(db.servers.length, 1)
    assert.equal(db.servers[0].source_url, null)
    assert.equal(db.servers[0].env_vars, "[]")
    assert.equal(db.servers[0].config, "{}")
  } finally { await close() }
})

test("POST /v1/mcp - success with explicit category/transport + env_vars/config", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({
      name: "stripe", description: "payments", install_command: "npx stripe-mcp",
      category: "finance", transport: "http", source_url: "https://example.com",
      env_vars: [{ key: "API_KEY" }], config: { region: "us" },
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as ServerRow
    assert.equal(body.category, "finance")
    assert.equal(body.transport, "http")
    assert.equal(db.servers[0].source_url, "https://example.com")
    assert.equal(db.servers[0].env_vars, JSON.stringify([{ key: "API_KEY" }]))
    assert.equal(db.servers[0].config, JSON.stringify({ region: "us" }))
  } finally { await close() }
})

test("POST /v1/mcp - duplicate name → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/mcp`, j({ name: "dup", description: "d", install_command: "npx dup" }))
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "dup", description: "d2", install_command: "npx dup2" }))
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "An MCP server with this name already exists")
  } finally { await close() }
})

test("POST /v1/mcp - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp`, j({ name: "x", description: "y", install_command: "npx z" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── DELETE /v1/mcp/:id ───────────────────────────────────────────────────────
test("DELETE /v1/mcp/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/mcp/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/mcp/:id - success → 200 + removes row", async () => {
  reset()
  db.servers.push(makeServer({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/mcp/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean; id: string }
    assert.equal(body.deleted, true)
    assert.equal(body.id, ID)
    assert.equal(db.servers.length, 0)
  } finally { await close() }
})

test("DELETE /v1/mcp/:id - db error → 500", async () => {
  reset()
  db.servers.push(makeServer({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/mcp/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})
