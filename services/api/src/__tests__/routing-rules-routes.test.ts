/**
 * Routing-rules route tests (services/api/src/routes/routing-rules.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and lets the REAL validation.js
 * (UUID_REGEX) resolve so the PUT id-validation branch runs live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface RuleRow {
  id: string
  name: string
  description: string | null
  priority: number
  condition: Record<string, unknown> | string
  action: Record<string, unknown> | string
  enabled: boolean
  created_at: string
  updated_at: string
}

function makeRule(over: Partial<RuleRow> = {}): RuleRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "rule-a",
    description: null,
    priority: 10,
    condition: { kind: "always" },
    action: { route: "fast" },
    enabled: true,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  rules: [] as RuleRow[],
  insSeq: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET list ────────────────────────────────────────────────────
      if (s.startsWith("SELECT id, name, description, priority, condition, action, enabled, created_at, updated_at FROM routing_rules ORDER BY priority ASC")) {
        return { rows: [...db.rules], rowCount: db.rules.length }
      }

      // ── POST insert ─────────────────────────────────────────────────
      if (s.startsWith("INSERT INTO routing_rules")) {
        const [name, description, priority, condition, action] =
          params as [string, string | null, number, string, string]
        db.insSeq += 1
        const row = makeRule({
          id: `rule-${db.insSeq}`,
          name,
          description,
          priority,
          condition: JSON.parse(condition) as Record<string, unknown>,
          action: JSON.parse(action) as Record<string, unknown>,
          enabled: true,
        })
        db.rules.push(row)
        return { rows: [row], rowCount: 1 }
      }

      // ── PUT dynamic update ──────────────────────────────────────────
      if (s.startsWith("UPDATE routing_rules SET") && s.includes("RETURNING *")) {
        const id = params[params.length - 1] as string
        const row = db.rules.find((x) => x.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) {
            const col = m[1]
            let value = params[parseInt(m[2], 10) - 1]
            if ((col === "condition" || col === "action") && typeof value === "string") {
              value = JSON.parse(value) as Record<string, unknown>
            }
            (row as unknown as Record<string, unknown>)[col] = value
          }
        }
        return { rows: [row], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const routingRules = (await import(`../routes/routing-rules.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(routingRules)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.rules = []
  db.insSeq = 0
  db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

// ── GET /v1/routing-rules ───────────────────────────────────────────────────
test("GET /v1/routing-rules - lists rules ordered by priority", async () => {
  reset()
  db.rules.push(makeRule({ id: ID, name: "rule-a", priority: 1 }))
  db.rules.push(makeRule({ id: "22222222-2222-4222-8222-222222222222", name: "rule-b", priority: 2 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`)
    assert.equal(res.status, 200)
    const body = await res.json() as { rules: Array<{ id: string; name: string }> }
    assert.equal(body.rules.length, 2)
    assert.equal(body.rules[0].name, "rule-a")
  } finally { await close() }
})

test("GET /v1/routing-rules - empty list", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`)
    assert.equal(res.status, 200)
    const body = await res.json() as { rules: unknown[] }
    assert.equal(body.rules.length, 0)
  } finally { await close() }
})

test("GET /v1/routing-rules - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── POST /v1/routing-rules ──────────────────────────────────────────────────
test("POST /v1/routing-rules - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "new-rule",
      description: "routes everything fast",
      priority: 5,
      condition: { kind: "always" },
      action: { route: "fast" },
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { name: string; priority: number; enabled: boolean; condition: Record<string, unknown> }
    assert.equal(body.name, "new-rule")
    assert.equal(body.priority, 5)
    assert.equal(body.enabled, true)
    assert.deepEqual(body.condition, { kind: "always" })
    assert.equal(db.rules.length, 1)
    assert.equal(db.rules[0].description, "routes everything fast")
  } finally { await close() }
})

test("POST /v1/routing-rules - success without description (null default)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "no-desc",
      priority: 0,
      condition: { kind: "tag" },
      action: { route: "balanced" },
    }))
    assert.equal(res.status, 201)
    assert.equal(db.rules.length, 1)
    assert.equal(db.rules[0].description, null)
  } finally { await close() }
})

test("POST /v1/routing-rules - missing name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      priority: 1, condition: { kind: "always" }, action: { route: "fast" },
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "name is required")
    assert.equal(db.rules.length, 0)
  } finally { await close() }
})

test("POST /v1/routing-rules - missing priority → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "x", condition: { kind: "always" }, action: { route: "fast" },
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "priority is required")
  } finally { await close() }
})

test("POST /v1/routing-rules - priority 0 is accepted (not treated as missing)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "zero", priority: 0, condition: { kind: "always" }, action: { route: "fast" },
    }))
    assert.equal(res.status, 201)
    assert.equal(db.rules.length, 1)
    assert.equal(db.rules[0].priority, 0)
  } finally { await close() }
})

test("POST /v1/routing-rules - missing condition → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "x", priority: 1, action: { route: "fast" },
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "condition is required")
  } finally { await close() }
})

test("POST /v1/routing-rules - missing action → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "x", priority: 1, condition: { kind: "always" },
    }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "action is required")
  } finally { await close() }
})

test("POST /v1/routing-rules - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules`, j({
      name: "x", priority: 1, condition: { kind: "always" }, action: { route: "fast" },
    }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── PUT /v1/routing-rules/:id ───────────────────────────────────────────────
test("PUT /v1/routing-rules/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${BAD}`, j({ priority: 1 }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid rule ID")
  } finally { await close() }
})

test("PUT /v1/routing-rules/:id - no fields to update → 400", async () => {
  reset()
  db.rules.push(makeRule({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${ID}`, j({}, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "No fields to update")
  } finally { await close() }
})

test("PUT /v1/routing-rules/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${ID}`, j({ priority: 3 }, "PUT"))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Rule not found")
  } finally { await close() }
})

test("PUT /v1/routing-rules/:id - updates all updatable fields → 200", async () => {
  reset()
  db.rules.push(makeRule({ id: ID, priority: 1, enabled: true, description: "old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${ID}`, j({
      priority: 99,
      condition: { kind: "tag", value: "urgent" },
      action: { route: "frontier" },
      enabled: false,
      description: "new desc",
    }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as {
      id: string; priority: number; enabled: boolean; description: string;
      condition: Record<string, unknown>; action: Record<string, unknown>;
    }
    assert.equal(body.id, ID)
    assert.equal(body.priority, 99)
    assert.equal(body.enabled, false)
    assert.equal(body.description, "new desc")
    assert.deepEqual(body.condition, { kind: "tag", value: "urgent" })
    assert.deepEqual(body.action, { route: "frontier" })
    // side-effects persisted in fake store
    assert.equal(db.rules[0].priority, 99)
    assert.equal(db.rules[0].enabled, false)
  } finally { await close() }
})

test("PUT /v1/routing-rules/:id - partial update (single field) → 200", async () => {
  reset()
  db.rules.push(makeRule({ id: ID, priority: 1 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${ID}`, j({ priority: 42 }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { priority: number }
    assert.equal(body.priority, 42)
    assert.equal(db.rules[0].priority, 42)
  } finally { await close() }
})

test("PUT /v1/routing-rules/:id - db error → 500", async () => {
  reset()
  db.rules.push(makeRule({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/routing-rules/${ID}`, j({ priority: 5 }, "PUT"))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
