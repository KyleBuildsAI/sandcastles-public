/**
 * Feedback route tests (services/api/src/routes/feedback.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and observability/logger.js (no-op).
 * Uses the REAL UUID_RE in the route for free validation coverage.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface FeedbackRow {
  id: string
  message_id: string
  task_id: string | null
  rating: string
  note: string | null
  model_used: string | null
  assistant_slug: string | null
  created_at: string
}

const db = {
  feedback: [] as FeedbackRow[],
  seq: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.startsWith("INSERT INTO message_feedback") && s.includes("RETURNING id")) {
        const [message_id, task_id, rating, note, model_used, assistant_slug] =
          params as [string, string | null, string, string | null, string | null, string | null]
        db.seq += 1
        const row: FeedbackRow = {
          id: `fb-${db.seq}`,
          message_id, task_id, rating, note, model_used, assistant_slug,
          created_at: "2026-05-02T00:00:00Z",
        }
        db.feedback.push(row)
        return { rows: [{ id: row.id }] }
      }

      if (s.startsWith("SELECT id, message_id, task_id, rating, note, model_used, assistant_slug, created_at FROM message_feedback")) {
        const [limit] = params as [number]
        const ordered = [...db.feedback].reverse()
        return { rows: ordered.slice(0, limit), rowCount: Math.min(ordered.length, limit) }
      }

      return { rows: [] }
    },
  },
})

// observability/logger.js - fire-and-forget audit; mocked to a no-op so
// the handler's logEvent call neither hits the db nor throws.
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: async () => {},
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const feedback = (await import(`../routes/feedback.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(feedback)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.feedback = []; db.seq = 0; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const BAD = "not-a-uuid"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/messages/:id/feedback ───────────────────────────────────────────
test("POST /v1/messages/:id/feedback - invalid message id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${BAD}/feedback`, j({ rating: "up" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid message ID")
    assert.equal(db.feedback.length, 0)
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - missing rating → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({ note: "nice" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "rating must be 'up' or 'down'")
    assert.equal(db.feedback.length, 0)
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - invalid rating value → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({ rating: "sideways" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - thumbs up with full payload → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({
      rating: "up", note: "great answer", task_id: "task-7",
      model_used: "claude-opus", assistant_slug: "researcher",
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { id: string; rating: string; note: string }
    assert.equal(body.rating, "up")
    assert.equal(body.note, "great answer")
    assert.equal(body.id, "fb-1")
    assert.equal(db.feedback.length, 1)
    assert.equal(db.feedback[0].message_id, ID)
    assert.equal(db.feedback[0].task_id, "task-7")
    assert.equal(db.feedback[0].model_used, "claude-opus")
    assert.equal(db.feedback[0].assistant_slug, "researcher")
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - thumbs down with no note nulls optionals → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({ rating: "down" }))
    assert.equal(res.status, 201)
    const body = await res.json() as { rating: string; note: string | undefined }
    assert.equal(body.rating, "down")
    assert.equal(db.feedback.length, 1)
    assert.equal(db.feedback[0].task_id, null)
    assert.equal(db.feedback[0].note, null)
    assert.equal(db.feedback[0].model_used, null)
    assert.equal(db.feedback[0].assistant_slug, null)
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - long note truncated in log, still persisted → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const longNote = "x".repeat(250)
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({ rating: "up", note: longNote }))
    assert.equal(res.status, 201)
    assert.equal(db.feedback[0].note, longNote)
  } finally { await close() }
})

test("POST /v1/messages/:id/feedback - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/messages/${ID}/feedback`, j({ rating: "up" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
    assert.equal(db.feedback.length, 0)
  } finally { await close() }
})

// ── GET /v1/feedback ──────────────────────────────────────────────────────────
test("GET /v1/feedback - lists recent feedback (default limit)", async () => {
  reset()
  db.feedback.push(
    { id: "fb-1", message_id: ID, task_id: null, rating: "up", note: "a", model_used: null, assistant_slug: null, created_at: "2026-05-01T00:00:00Z" },
    { id: "fb-2", message_id: ID, task_id: null, rating: "down", note: "b", model_used: null, assistant_slug: null, created_at: "2026-05-02T00:00:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/feedback`)
    assert.equal(res.status, 200)
    const body = await res.json() as { feedback: FeedbackRow[] }
    assert.equal(body.feedback.length, 2)
    // newest first (reverse insertion order)
    assert.equal(body.feedback[0].id, "fb-2")
  } finally { await close() }
})

test("GET /v1/feedback - honors explicit limit query param", async () => {
  reset()
  for (let i = 0; i < 5; i++) {
    db.feedback.push({ id: `fb-${i}`, message_id: ID, task_id: null, rating: "up", note: null, model_used: null, assistant_slug: null, created_at: "2026-05-01T00:00:00Z" })
  }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/feedback?limit=2`)
    assert.equal(res.status, 200)
    const body = await res.json() as { feedback: FeedbackRow[] }
    assert.equal(body.feedback.length, 2)
  } finally { await close() }
})

test("GET /v1/feedback - caps limit at 200 when over the max", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    // Limit 9999 is clamped to 200 by Math.min; with no rows we just
    // assert the request succeeds and the clamp branch executes.
    const res = await fetch(`${baseUrl}/v1/feedback?limit=9999`)
    assert.equal(res.status, 200)
    const body = await res.json() as { feedback: FeedbackRow[] }
    assert.equal(body.feedback.length, 0)
  } finally { await close() }
})

test("GET /v1/feedback - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/feedback`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
