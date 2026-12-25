/**
 * Approvals route tests (services/api/src/routes/approvals.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), approval.js (setPin/resolveApproval/
 * verifyPin), auth.js (checkRateLimit/recordLoginAttempt - also avoids
 * the module-level setInterval keeping the process alive) and the
 * observability logger. Uses the REAL validation.js (UUID_REGEX) so
 * that pure branch is exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ApprovalRow {
  id: string; subtask_id: string; task_id: string; tier: number;
  category: string; summary: string; pin_required: boolean;
  created_at: string
}

const db = {
  approvals: [] as ApprovalRow[],
  // number of rows currently in approval_config (0 = no PIN, >0 = PIN set)
  pinConfigCount: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/approvals/pending ──────────────────────────────────
      if (s.startsWith("SELECT ap.id, ap.subtask_id, s.task_id") && s.includes("FROM approvals ap")) {
        return { rows: db.approvals.map((a) => ({
          id: a.id, subtask_id: a.subtask_id, task_id: a.task_id,
          tier: a.tier, category: a.category, summary: a.summary,
          pin_required: a.pin_required, created_at: a.created_at,
        })), rowCount: db.approvals.length }
      }

      // ── PIN existence / status count ───────────────────────────────
      if (s.startsWith("SELECT COUNT(*)::text as count FROM approval_config")) {
        return { rows: [{ count: String(db.pinConfigCount) }], rowCount: 1 }
      }

      return { rows: [], rowCount: 0 }
    },
  },
})

// approval.js - statically imported by the route. setPin records the PIN
// (and marks the config as populated); verifyPin is flag-controlled;
// resolveApproval is flag-controlled to exercise the statusCode mapping
// (404 / 400 / 403 / generic 500) and the happy path for both decisions.
const approvalState = {
  setPinCalls: [] as string[],
  verifyPinOk: true,
  // null = resolve succeeds; otherwise throw an error with this statusCode
  resolveStatusCode: null as number | null,
  // when resolveStatusCode is null, this is the subtaskId returned
  resolvedSubtaskId: "sub-1",
}

mock.module("../lib/approval.js", {
  namedExports: {
    setPin: async (pin: string) => {
      approvalState.setPinCalls.push(pin)
      db.pinConfigCount = 1
    },
    verifyPin: async (_pin: string) => approvalState.verifyPinOk,
    resolveApproval: async (
      approvalId: string,
      decision: "approved" | "rejected",
      _pin?: string,
    ) => {
      if (approvalState.resolveStatusCode !== null) {
        const code = approvalState.resolveStatusCode
        const message =
          code === 404 ? "Approval not found"
            : code === 400 ? "Approval already resolved"
              : code === 403 ? "PIN required for Tier 3 approval"
                : "boom resolve"
        // A "generic" failure (no statusCode tag, e.g. a raw DB error
        // bubbling out of resolveApproval) is signalled with code 0 here;
        // it must surface WITHOUT a statusCode property so the route's
        // `?? 500` fallback is exercised. Tagged errors carry statusCode.
        throw code === 0
          ? new Error(message)
          : Object.assign(new Error(message), { statusCode: code })
      }
      void approvalId
      void decision
      return { subtaskId: approvalState.resolvedSubtaskId, taskId: "task-1" }
    },
  },
})

// auth.js - statically imported. Mocked to control the rate-limit branch
// deterministically and to avoid the real module's setInterval (which would
// keep the test runner process alive) and JWT/db side effects.
const authState = {
  rateAllowed: true,
  rateRetryAfter: 0,
  recorded: [] as Array<{ ip: string; success: boolean }>,
}

mock.module("../lib/auth.js", {
  namedExports: {
    checkRateLimit: (_ip: string) =>
      authState.rateAllowed
        ? { allowed: true }
        : { allowed: false, retryAfter: authState.rateRetryAfter },
    recordLoginAttempt: (ip: string, success: boolean) => {
      authState.recorded.push({ ip, success })
    },
  },
})

// observability logger - no-op (route fires logEvent on PIN config paths).
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: () => Promise.resolve(),
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const approvals = (await import(`../routes/approvals.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(approvals)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.approvals = []; db.pinConfigCount = 0; db.throwNext = false
  approvalState.setPinCalls = []
  approvalState.verifyPinOk = true
  approvalState.resolveStatusCode = null
  approvalState.resolvedSubtaskId = "sub-1"
  authState.rateAllowed = true
  authState.rateRetryAfter = 0
  authState.recorded = []
}

const ID = "11111111-1111-4111-8111-111111111111"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

function makeApproval(over: Partial<ApprovalRow> = {}): ApprovalRow {
  return {
    id: ID, subtask_id: "sub-1", task_id: "task-1", tier: 1,
    category: "fs", summary: "delete a file", pin_required: false,
    created_at: "2026-05-01T00:00:00Z", ...over,
  }
}

// ── GET /v1/approvals/pending ───────────────────────────────────────────────
test("GET /v1/approvals/pending - lists pending approvals", async () => {
  reset()
  db.approvals.push(makeApproval({ id: ID }), makeApproval({ id: "22222222-2222-4222-8222-222222222222", tier: 3, pin_required: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/pending`)
    assert.equal(res.status, 200)
    const body = await res.json() as { approvals: Array<{ id: string; tier: number; pin_required: boolean }> }
    assert.equal(body.approvals.length, 2)
    assert.equal(body.approvals[0].id, ID)
    assert.equal(body.approvals[1].pin_required, true)
  } finally { await close() }
})

test("GET /v1/approvals/pending - empty list", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/pending`)
    assert.equal(res.status, 200)
    const body = await res.json() as { approvals: unknown[] }
    assert.equal(body.approvals.length, 0)
  } finally { await close() }
})

test("GET /v1/approvals/pending - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/pending`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── POST /v1/approvals/:id ───────────────────────────────────────────────────
test("POST /v1/approvals/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${BAD}`, j({ decision: "approved" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid approval ID format")
  } finally { await close() }
})

test("POST /v1/approvals/:id - invalid decision → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "maybe" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "decision must be 'approved' or 'rejected'")
  } finally { await close() }
})

test("POST /v1/approvals/:id - missing decision → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({}))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/approvals/:id - approved → 200 with resume message", async () => {
  reset()
  approvalState.resolvedSubtaskId = "sub-42"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "approved", pin: "1234" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; subtask_id: string; message: string }
    assert.equal(body.status, "approved")
    assert.equal(body.subtask_id, "sub-42")
    assert.equal(body.message, "Approval resolved. Subtask will resume.")
  } finally { await close() }
})

test("POST /v1/approvals/:id - rejected → 200 with cancel message", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "rejected" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; message: string }
    assert.equal(body.status, "rejected")
    assert.equal(body.message, "Approval rejected. Task has been cancelled.")
  } finally { await close() }
})

test("POST /v1/approvals/:id - resolveApproval not found → 404", async () => {
  reset()
  approvalState.resolveStatusCode = 404
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "approved" }))
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Approval not found")
  } finally { await close() }
})

test("POST /v1/approvals/:id - already resolved → 400", async () => {
  reset()
  approvalState.resolveStatusCode = 400
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "approved" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Approval already resolved")
  } finally { await close() }
})

test("POST /v1/approvals/:id - PIN required → 403", async () => {
  reset()
  approvalState.resolveStatusCode = 403
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "approved" }))
    assert.equal(res.status, 403)
  } finally { await close() }
})

test("POST /v1/approvals/:id - resolveApproval generic error → 500", async () => {
  reset()
  approvalState.resolveStatusCode = 0 // falsy statusCode → falls back to 500
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/approvals/${ID}`, j({ decision: "rejected" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom resolve")
  } finally { await close() }
})

// ── GET /v1/config/pin/status ────────────────────────────────────────────────
test("GET /v1/config/pin/status - not configured → configured:false", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean }
    assert.equal(body.configured, false)
  } finally { await close() }
})

test("GET /v1/config/pin/status - configured → configured:true", async () => {
  reset()
  db.pinConfigCount = 1
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin/status`)
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean }
    assert.equal(body.configured, true)
  } finally { await close() }
})

test("GET /v1/config/pin/status - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin/status`)
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/config/pin ──────────────────────────────────────────────────────
test("POST /v1/config/pin - missing new_pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({}))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "new_pin is required")
  } finally { await close() }
})

test("POST /v1/config/pin - non-numeric pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "abcd" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "PIN must be 4-6 digits")
  } finally { await close() }
})

test("POST /v1/config/pin - initial setup uses `pin` synonym → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ pin: "1234" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { message: string }
    assert.equal(body.message, "PIN configured successfully")
    assert.deepEqual(approvalState.setPinCalls, ["1234"])
    assert.equal(db.pinConfigCount, 1)
  } finally { await close() }
})

test("POST /v1/config/pin - change requires current_pin → 400", async () => {
  reset()
  db.pinConfigCount = 1 // a PIN already exists → change mode
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "5678" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "current_pin is required to change an existing PIN")
  } finally { await close() }
})

test("POST /v1/config/pin - change with bad current_pin format → 400", async () => {
  reset()
  db.pinConfigCount = 1
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "5678", current_pin: "xx" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "PIN must be 4-6 digits")
  } finally { await close() }
})

test("POST /v1/config/pin - rate limited → 429", async () => {
  reset()
  db.pinConfigCount = 1
  authState.rateAllowed = false
  authState.rateRetryAfter = 42
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "5678", current_pin: "1234" }))
    assert.equal(res.status, 429)
    const body = await res.json() as { error: string; retry_after: number }
    assert.equal(body.error, "Too many attempts")
    assert.equal(body.retry_after, 42)
  } finally { await close() }
})

test("POST /v1/config/pin - change with wrong current_pin → 401", async () => {
  reset()
  db.pinConfigCount = 1
  approvalState.verifyPinOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "5678", current_pin: "0000" }))
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Current PIN is incorrect")
    assert.deepEqual(authState.recorded, [{ ip: authState.recorded[0]?.ip ?? "", success: false }])
  } finally { await close() }
})

test("POST /v1/config/pin - change with correct current_pin → 200", async () => {
  reset()
  db.pinConfigCount = 1
  approvalState.verifyPinOk = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "5678", current_pin: "1234" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { message: string }
    assert.equal(body.message, "PIN updated successfully")
    assert.deepEqual(approvalState.setPinCalls, ["5678"])
    assert.equal(authState.recorded.length, 1)
    assert.equal(authState.recorded[0].success, true)
  } finally { await close() }
})

test("POST /v1/config/pin - db error during existence check → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/config/pin`, j({ new_pin: "1234" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
