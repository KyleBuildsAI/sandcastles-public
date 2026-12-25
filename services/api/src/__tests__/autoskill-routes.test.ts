/**
 * AutoSkill route tests (services/api/src/routes/autoskill.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and autoskill/approver.js (approveCandidate /
 * rejectCandidate, which do their own fs + db + skills-sync I/O). Uses the
 * REAL validation.js (UUID_REGEX) so the uuid-guard branches run live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface CandidateRow {
  id: string; name: string; slug: string; description: string;
  category: string | null; status: string; test_passed: boolean | null;
  test_results: unknown; created_at: string;
  instructions: string; required_tools: string[]; model_tier: string;
  examples: unknown; yaml_content: string; rejection_reason: string | null;
  pattern_id: string;
}

interface PatternRow {
  id: string; pattern_description: string | null; task_count: number;
  status: string; created_at: string;
}

function makeCandidate(over: Partial<CandidateRow> = {}): CandidateRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Summarize Inbox", slug: "summarize-inbox",
    description: "Summarizes the inbox", category: "productivity",
    status: "pending_review", test_passed: true, test_results: { passed: 3 },
    created_at: "2026-05-01T00:00:00Z",
    instructions: "do it", required_tools: ["gmail"], model_tier: "balanced",
    examples: [{ in: "a", out: "b" }], yaml_content: "name: x",
    rejection_reason: null, pattern_id: "33333333-3333-4333-8333-333333333333",
    ...over,
  }
}

function makePattern(over: Partial<PatternRow> = {}): PatternRow {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    pattern_description: "repeated summary requests", task_count: 7,
    status: "active", created_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  candidates: [] as CandidateRow[],
  patterns: [] as PatternRow[],
  // call sinks for approver.js mock
  approved: [] as string[],
  rejected: [] as Array<{ id: string; reason?: string }>,
  throwNext: false,
  // toggle approver/rejecter to throw (drives the route's 400 catch branch)
  approveThrows: false,
  rejectThrows: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    testConnection: async () => {},
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── candidate detail (must precede the list SELECT; uses sc.*) ──
      if (s.startsWith("SELECT sc.*, pp.task_count, pp.pattern_description FROM skill_candidates sc JOIN prompt_patterns pp ON sc.pattern_id = pp.id WHERE sc.id = $1")) {
        const [id] = params as [string]
        const c = db.candidates.find((x) => x.id === id)
        if (!c) return { rows: [] }
        const pat = db.patterns.find((p) => p.id === c.pattern_id)
        return {
          rows: [{
            ...c,
            task_count: pat?.task_count ?? 0,
            pattern_description: pat?.pattern_description ?? null,
          }],
        }
      }

      // ── candidates list (SELECT sc.id, ... JOIN prompt_patterns) ───
      if (s.startsWith("SELECT sc.id, sc.name, sc.slug, sc.description, sc.category, sc.status,")) {
        // last two params are limit, offset; an optional status filter is $1
        let rows = [...db.candidates]
        if (s.includes("WHERE sc.status = $1")) {
          const status = params[0] as string
          rows = rows.filter((c) => c.status === status)
        }
        const offset = params[params.length - 1] as number
        const limit = params[params.length - 2] as number
        const page = rows.slice(offset, offset + limit)
        return {
          rows: page.map((c) => {
            const pat = db.patterns.find((p) => p.id === c.pattern_id)
            return {
              id: c.id, name: c.name, slug: c.slug, description: c.description,
              category: c.category, status: c.status, test_passed: c.test_passed,
              test_results: c.test_results, created_at: c.created_at,
              task_count: pat?.task_count ?? 0,
              pattern_description: pat?.pattern_description ?? null,
            }
          }),
        }
      }

      // ── candidates count ───────────────────────────────────────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM skill_candidates sc")) {
        let rows = [...db.candidates]
        if (s.includes("WHERE sc.status = $1")) {
          const status = params[0] as string
          rows = rows.filter((c) => c.status === status)
        }
        return { rows: [{ count: String(rows.length) }] }
      }

      // ── patterns list ──────────────────────────────────────────────
      if (s.startsWith("SELECT id, pattern_description, task_count, status, created_at FROM prompt_patterns ORDER BY created_at DESC LIMIT $1 OFFSET $2")) {
        const [limit, offset] = params as [number, number]
        const page = db.patterns.slice(offset, offset + limit)
        return { rows: page.map((p) => ({ ...p })) }
      }

      // ── patterns count ─────────────────────────────────────────────
      if (s.startsWith("SELECT COUNT(*) AS count FROM prompt_patterns")) {
        return { rows: [{ count: String(db.patterns.length) }] }
      }

      // ── pattern dismiss ────────────────────────────────────────────
      if (s.startsWith("UPDATE prompt_patterns SET status = 'dismissed', updated_at = NOW() WHERE id = $1")) {
        const [id] = params as [string]
        const p = db.patterns.find((x) => x.id === id)
        if (!p) return { rows: [], rowCount: 0 }
        p.status = "dismissed"
        return { rows: [], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// approver.js - statically imported by the route. The two writer fns
// do their own fs + db + syncSkills I/O in real life; here they record
// the call and optionally throw to drive the route's 400 catch branch.
mock.module("../lib/autoskill/approver.js", {
  namedExports: {
    approveCandidate: async (id: string) => {
      if (db.approveThrows) throw new Error("Candidate not found")
      db.approved.push(id)
    },
    rejectCandidate: async (id: string, reason?: string) => {
      if (db.rejectThrows) throw new Error("Candidate not found")
      db.rejected.push({ id, reason })
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const autoskill = (await import(`../routes/autoskill.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(autoskill)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.candidates = []; db.patterns = []
  db.approved = []; db.rejected = []
  db.throwNext = false; db.approveThrows = false; db.rejectThrows = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const PATTERN_ID = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/autoskill/candidates ──────────────────────────────────────────────
test("GET /v1/autoskill/candidates - lists with pattern + total", async () => {
  reset()
  db.patterns.push(makePattern())
  db.candidates.push(makeCandidate({ id: ID }), makeCandidate({ id: ID2, slug: "second", status: "approved" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      candidates: Array<{ id: string; pattern: { task_count: number; pattern_description: string | null } }>
      total: number
    }
    assert.equal(body.candidates.length, 2)
    assert.equal(body.total, 2)
    assert.equal(body.candidates[0].pattern.task_count, 7)
    assert.equal(body.candidates[0].pattern.pattern_description, "repeated summary requests")
  } finally { await close() }
})

test("GET /v1/autoskill/candidates - status filter narrows + total reflects filter", async () => {
  reset()
  db.patterns.push(makePattern())
  db.candidates.push(
    makeCandidate({ id: ID, status: "pending_review" }),
    makeCandidate({ id: ID2, slug: "second", status: "approved" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates?status=pending_review`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidates: Array<{ status: string }>; total: number }
    assert.equal(body.candidates.length, 1)
    assert.equal(body.total, 1)
    assert.equal(body.candidates[0].status, "pending_review")
  } finally { await close() }
})

test("GET /v1/autoskill/candidates - limit/offset paginate", async () => {
  reset()
  db.patterns.push(makePattern())
  db.candidates.push(
    makeCandidate({ id: ID, slug: "a" }),
    makeCandidate({ id: ID2, slug: "b" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidates: Array<{ id: string }>; total: number }
    assert.equal(body.candidates.length, 1)
    assert.equal(body.candidates[0].id, ID2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/autoskill/candidates - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/autoskill/candidates/:id ──────────────────────────────────────────
test("GET /v1/autoskill/candidates/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${BAD}`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid candidate ID")
  } finally { await close() }
})

test("GET /v1/autoskill/candidates/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Candidate not found")
  } finally { await close() }
})

test("GET /v1/autoskill/candidates/:id - success with full detail + pattern", async () => {
  reset()
  db.patterns.push(makePattern({ id: PATTERN_ID }))
  db.candidates.push(makeCandidate({ id: ID, pattern_id: PATTERN_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      id: string; instructions: string; required_tools: string[]; model_tier: string
      yaml_content: string; status: string
      pattern: { id: string; task_count: number; pattern_description: string | null }
    }
    assert.equal(body.id, ID)
    assert.equal(body.instructions, "do it")
    assert.deepEqual(body.required_tools, ["gmail"])
    assert.equal(body.model_tier, "balanced")
    assert.equal(body.yaml_content, "name: x")
    assert.equal(body.status, "pending_review")
    assert.equal(body.pattern.id, PATTERN_ID)
    assert.equal(body.pattern.task_count, 7)
    assert.equal(body.pattern.pattern_description, "repeated summary requests")
  } finally { await close() }
})

test("GET /v1/autoskill/candidates/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}`)
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/autoskill/candidates/:id/approve ─────────────────────────────────
test("POST /v1/autoskill/candidates/:id/approve - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${BAD}/approve`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid candidate ID")
  } finally { await close() }
})

test("POST /v1/autoskill/candidates/:id/approve - success → 200 (calls approver)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}/approve`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; message: string }
    assert.equal(body.status, "approved")
    assert.equal(body.message, "Skill deployed to library")
    assert.deepEqual(db.approved, [ID])
  } finally { await close() }
})

test("POST /v1/autoskill/candidates/:id/approve - approver throws → 400", async () => {
  reset()
  db.approveThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}/approve`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Candidate not found")
  } finally { await close() }
})

// ── POST /v1/autoskill/candidates/:id/reject ──────────────────────────────────
test("POST /v1/autoskill/candidates/:id/reject - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${BAD}/reject`, j({ reason: "x" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid candidate ID")
  } finally { await close() }
})

test("POST /v1/autoskill/candidates/:id/reject - success with reason → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}/reject`, j({ reason: "duplicate" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; message: string }
    assert.equal(body.status, "rejected")
    assert.equal(body.message, "Candidate rejected")
    assert.equal(db.rejected.length, 1)
    assert.equal(db.rejected[0].id, ID)
    assert.equal(db.rejected[0].reason, "duplicate")
  } finally { await close() }
})

test("POST /v1/autoskill/candidates/:id/reject - success with no body → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}/reject`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.rejected.length, 1)
    assert.equal(db.rejected[0].reason, undefined)
  } finally { await close() }
})

test("POST /v1/autoskill/candidates/:id/reject - rejecter throws → 400", async () => {
  reset()
  db.rejectThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/candidates/${ID}/reject`, j({ reason: "x" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Candidate not found")
  } finally { await close() }
})

// ── GET /v1/autoskill/patterns ────────────────────────────────────────────────
test("GET /v1/autoskill/patterns - lists with total", async () => {
  reset()
  db.patterns.push(makePattern({ id: PATTERN_ID }), makePattern({ id: ID2, pattern_description: "another" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns`)
    assert.equal(res.status, 200)
    const body = await res.json() as { patterns: Array<{ id: string }>; total: number }
    assert.equal(body.patterns.length, 2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/autoskill/patterns - limit/offset paginate", async () => {
  reset()
  db.patterns.push(makePattern({ id: PATTERN_ID }), makePattern({ id: ID2, pattern_description: "another" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns?limit=1&offset=1`)
    assert.equal(res.status, 200)
    const body = await res.json() as { patterns: Array<{ id: string }>; total: number }
    assert.equal(body.patterns.length, 1)
    assert.equal(body.patterns[0].id, ID2)
    assert.equal(body.total, 2)
  } finally { await close() }
})

test("GET /v1/autoskill/patterns - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns`)
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/autoskill/patterns/:id/dismiss ───────────────────────────────────
test("POST /v1/autoskill/patterns/:id/dismiss - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns/${BAD}/dismiss`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid pattern ID")
  } finally { await close() }
})

test("POST /v1/autoskill/patterns/:id/dismiss - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns/${PATTERN_ID}/dismiss`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Pattern not found")
  } finally { await close() }
})

test("POST /v1/autoskill/patterns/:id/dismiss - success → 200 (updates status)", async () => {
  reset()
  db.patterns.push(makePattern({ id: PATTERN_ID, status: "active" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns/${PATTERN_ID}/dismiss`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "dismissed")
    assert.equal(db.patterns[0].status, "dismissed")
  } finally { await close() }
})

test("POST /v1/autoskill/patterns/:id/dismiss - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/autoskill/patterns/${PATTERN_ID}/dismiss`, { method: "POST" })
    assert.equal(res.status, 500)
  } finally { await close() }
})
