/**
 * Auth route tests (services/api/src/routes/auth.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake - the route only runs the approval_config
 * COUNT query), the observability logger (no-op so it never touches the
 * db), approval.js (verifyPin / setPin), and auth.js (signToken /
 * verifyToken / checkRateLimit / recordLoginAttempt) so every rate-limit,
 * PIN, JWT-sign, and JWT-verify branch is deterministic.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

const db = {
  pinCount: 0,
  // verifyPin outcome toggle
  pinValid: true,
  // signToken / setPin failure toggles
  signThrows: false,
  setPinThrows: false,
  // verifyToken outcome toggle (false => throw "expired")
  tokenValid: true,
  tokenExp: 4102444800, // 2100-01-01T00:00:00Z (seconds)
  // checkRateLimit toggle
  rateAllowed: true,
  rateRetryAfter: 42,
  // call sinks
  recorded: [] as Array<{ ip: string; success: boolean }>,
  setPins: [] as string[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, _params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.startsWith("SELECT COUNT(*) as count FROM approval_config")) {
        return { rows: [{ count: String(db.pinCount) }], rowCount: 1 }
      }
      return { rows: [] }
    },
  },
})

// observability logger - no-op so the route's fire-and-forget logging
// never reaches the db mock.
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: () => Promise.resolve(),
  },
})

// approval.js - verifyPin / setPin under our control.
mock.module("../lib/approval.js", {
  namedExports: {
    verifyPin: async (_pin: string) => db.pinValid,
    setPin: async (pin: string) => {
      if (db.setPinThrows) throw new Error("set pin boom")
      db.setPins.push(pin)
    },
    createApproval: async () => "approval-id",
    resolveApproval: async () => ({ subtaskId: "s", taskId: "t" }),
  },
})

// auth.js - signToken / verifyToken / checkRateLimit / recordLoginAttempt
// fully controlled so JWT_SECRET and the in-memory limiter are irrelevant.
mock.module("../lib/auth.js", {
  namedExports: {
    signToken: () => {
      if (db.signThrows) throw new Error("sign boom")
      return "signed.jwt.token"
    },
    verifyToken: (_token: string) => {
      if (!db.tokenValid) throw new Error("jwt expired")
      return { user: "admin", exp: db.tokenExp }
    },
    checkRateLimit: (_ip: string) =>
      db.rateAllowed ? { allowed: true } : { allowed: false, retryAfter: db.rateRetryAfter },
    recordLoginAttempt: (ip: string, success: boolean) => { db.recorded.push({ ip, success }) },
    isAuthEnabled: () => true,
    authMiddleware: (_req: unknown, _res: unknown, next: () => void) => { next() },
    checkAuthState: async () => true,
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const auth = (await import(`../routes/auth.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(auth)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.pinCount = 0
  db.pinValid = true
  db.signThrows = false
  db.setPinThrows = false
  db.tokenValid = true
  db.tokenExp = 4102444800
  db.rateAllowed = true
  db.rateRetryAfter = 42
  db.recorded = []
  db.setPins = []
  db.throwNext = false
}

const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/auth/login ─────────────────────────────────────────────────────
test("POST /v1/auth/login - missing pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({}))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "PIN must be 4-6 digits")
  } finally { await close() }
})

test("POST /v1/auth/login - non-numeric pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "abcd" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/auth/login - non-string pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: 1234 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/auth/login - rate limited → 429 with retry_after", async () => {
  reset()
  db.rateAllowed = false
  db.rateRetryAfter = 99
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "1234" }))
    assert.equal(res.status, 429)
    const body = await res.json() as { error: string; retry_after: number }
    assert.equal(body.retry_after, 99)
  } finally { await close() }
})

test("POST /v1/auth/login - no PIN configured → 503", async () => {
  reset()
  db.pinCount = 0
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "1234" }))
    assert.equal(res.status, 503)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("No PIN configured"))
  } finally { await close() }
})

test("POST /v1/auth/login - invalid PIN → 401 (records failure)", async () => {
  reset()
  db.pinCount = 1
  db.pinValid = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "123456" }))
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid PIN")
    assert.equal(db.recorded.length, 1)
    assert.equal(db.recorded[0].success, false)
  } finally { await close() }
})

test("POST /v1/auth/login - success → 200 token + cookie (records success)", async () => {
  reset()
  db.pinCount = 1
  db.pinValid = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "1234" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { token: string; expires_in: string }
    assert.equal(body.token, "signed.jwt.token")
    assert.equal(body.expires_in, "24h")
    const setCookie = res.headers.get("set-cookie")
    assert.ok(setCookie && setCookie.includes("sandcastles_token="), "sets httpOnly cookie")
    assert.equal(db.recorded.length, 1)
    assert.equal(db.recorded[0].success, true)
  } finally { await close() }
})

test("POST /v1/auth/login - signToken throws → 500", async () => {
  reset()
  db.pinCount = 1
  db.pinValid = true
  db.signThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/login`, j({ pin: "1234" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "sign boom")
  } finally { await close() }
})

// Note on db-error 500s: the login handler's COUNT query is NOT wrapped in
// a try/catch (only the signToken block is), so a db throw there becomes an
// unhandled rejection that hangs the request under bare Express rather than
// mapping to 500. The two real catchable 500 paths in this route are
// signToken-throws (login) and setPin-throws (rotate-pin), both covered above.

// ── POST /v1/auth/logout ────────────────────────────────────────────────────
test("POST /v1/auth/logout - clears cookie → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/logout`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    const setCookie = res.headers.get("set-cookie")
    assert.ok(setCookie && setCookie.includes("sandcastles_token="), "clears cookie")
  } finally { await close() }
})

// ── POST /v1/auth/rotate-pin ────────────────────────────────────────────────
test("POST /v1/auth/rotate-pin - bad current_pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "abc", new_pin: "1234" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("current_pin"))
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - bad new_pin → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "x" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("new_pin"))
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - new equals current → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "1234" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("must differ"))
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - rate limited → 429", async () => {
  reset()
  db.rateAllowed = false
  db.rateRetryAfter = 7
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "5678" }))
    assert.equal(res.status, 429)
    const body = await res.json() as { retry_after: number }
    assert.equal(body.retry_after, 7)
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - invalid current PIN → 401 (records failure)", async () => {
  reset()
  db.pinValid = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "5678" }))
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid current PIN")
    assert.equal(db.recorded.length, 1)
    assert.equal(db.recorded[0].success, false)
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - success → 200 (sets new pin, records success)", async () => {
  reset()
  db.pinValid = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "5678" }))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.deepEqual(db.setPins, ["5678"])
    assert.equal(db.recorded.length, 1)
    assert.equal(db.recorded[0].success, true)
  } finally { await close() }
})

test("POST /v1/auth/rotate-pin - setPin throws → 500", async () => {
  reset()
  db.pinValid = true
  db.setPinThrows = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/rotate-pin`, j({ current_pin: "1234", new_pin: "5678" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "set pin boom")
  } finally { await close() }
})

// ── POST /v1/auth/verify ────────────────────────────────────────────────────
test("POST /v1/auth/verify - no Bearer token → 401", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/verify`, { method: "POST" })
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "No token provided")
  } finally { await close() }
})

test("POST /v1/auth/verify - valid token → 200 with expires_at", async () => {
  reset()
  db.tokenValid = true
  db.tokenExp = 4102444800
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/verify`, {
      method: "POST",
      headers: { authorization: "Bearer good.token" },
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { valid: boolean; expires_at: string }
    assert.equal(body.valid, true)
    assert.equal(body.expires_at, new Date(4102444800 * 1000).toISOString())
  } finally { await close() }
})

test("POST /v1/auth/verify - valid token with no exp → expires_at unknown", async () => {
  reset()
  db.tokenValid = true
  db.tokenExp = 0
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/verify`, {
      method: "POST",
      headers: { authorization: "Bearer good.token" },
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { valid: boolean; expires_at: string }
    assert.equal(body.expires_at, "unknown")
  } finally { await close() }
})

test("POST /v1/auth/verify - invalid/expired token → 401", async () => {
  reset()
  db.tokenValid = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/auth/verify`, {
      method: "POST",
      headers: { authorization: "Bearer bad.token" },
    })
    assert.equal(res.status, 401)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Invalid or expired token")
  } finally { await close() }
})
