/**
 * Integrations route tests (services/api/src/routes/integrations.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake). The only other dependency is the
 * `existsSync` builtin used inside the pure getCalendarStatus/getGmailStatus
 * helpers - those are kept REAL and driven through env vars + a real temp
 * file, so the connected / not_configured branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import { writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ToolRow { name: string; enabled: boolean }
interface CredentialRow { service: string; credential_type: string; created_at: string }

const db = {
  calendarTools: [] as ToolRow[],
  emailTools: [] as ToolRow[],
  credentials: [] as CredentialRow[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, _params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s === "SELECT name, enabled FROM tools WHERE handler = 'calendar' ORDER BY name") {
        return { rows: [...db.calendarTools], rowCount: db.calendarTools.length }
      }
      if (s === "SELECT name, enabled FROM tools WHERE handler = 'email' ORDER BY name") {
        return { rows: [...db.emailTools], rowCount: db.emailTools.length }
      }
      if (s === "SELECT service, credential_type, created_at FROM credentials ORDER BY service") {
        return { rows: [...db.credentials], rowCount: db.credentials.length }
      }
      return { rows: [], rowCount: 0 }
    },
  },
})

// A real file that exists on disk so the "connected" calendar branch
// (existsSync returns true) is reachable without mocking node:fs.
const EXISTING_SA_PATH = join(tmpdir(), `integrations-fake-sa-${process.pid}.json`)
writeFileSync(EXISTING_SA_PATH, "fake-service-account")
const MISSING_SA_PATH = join(tmpdir(), `integrations-missing-sa-${process.pid}.json`)

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const integrations = (await import(`../routes/integrations.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(integrations)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.calendarTools = []; db.emailTools = []; db.credentials = []; db.throwNext = false
  delete process.env.GOOGLE_SERVICE_ACCOUNT_PATH
  delete process.env.GOOGLE_CALENDAR_ID
  delete process.env.GMAIL_ADDRESS
  delete process.env.GMAIL_APP_PASSWORD
}

// ── GET /v1/integrations ──────────────────────────────────────────────────────
test("GET /v1/integrations - not_configured when no env set, lists tools", async () => {
  reset()
  db.calendarTools.push({ name: "calendar.list", enabled: true })
  db.emailTools.push({ name: "email.send", enabled: false })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      integrations: Array<{ service: string; display_name: string; status: string; details: Record<string, string>; tools: ToolRow[] }>
    }
    assert.equal(body.integrations.length, 2)
    const cal = body.integrations[0]
    assert.equal(cal.service, "google_calendar")
    assert.equal(cal.display_name, "Google Calendar")
    assert.equal(cal.status, "not_configured")
    assert.equal(cal.details.reason, "Service account key not found")
    assert.equal(cal.tools.length, 1)
    assert.equal(cal.tools[0].name, "calendar.list")
    const gmail = body.integrations[1]
    assert.equal(gmail.service, "gmail")
    assert.equal(gmail.status, "not_configured")
    assert.equal(gmail.details.reason, "GMAIL_ADDRESS or GMAIL_APP_PASSWORD not set")
    assert.equal(gmail.tools.length, 1)
    assert.equal(gmail.tools[0].name, "email.send")
  } finally { await close() }
})

test("GET /v1/integrations - not_configured when SA path set but file missing", async () => {
  reset()
  process.env.GOOGLE_SERVICE_ACCOUNT_PATH = MISSING_SA_PATH
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 200)
    const body = await res.json() as { integrations: Array<{ status: string }> }
    assert.equal(body.integrations[0].status, "not_configured")
  } finally { await close() }
})

test("GET /v1/integrations - connected when SA file exists + gmail creds set", async () => {
  reset()
  process.env.GOOGLE_SERVICE_ACCOUNT_PATH = EXISTING_SA_PATH
  process.env.GOOGLE_CALENDAR_ID = "work@example.com"
  process.env.GMAIL_ADDRESS = "user@example.com"
  process.env.GMAIL_APP_PASSWORD = "app-pass-123"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      integrations: Array<{ status: string; details: Record<string, string> }>
    }
    const cal = body.integrations[0]
    assert.equal(cal.status, "connected")
    assert.equal(cal.details.calendar_id, "work@example.com")
    assert.equal(cal.details.key_path, EXISTING_SA_PATH)
    const gmail = body.integrations[1]
    assert.equal(gmail.status, "connected")
    assert.equal(gmail.details.address, "user@example.com")
  } finally { await close() }
})

test("GET /v1/integrations - connected calendar defaults calendar_id to primary", async () => {
  reset()
  process.env.GOOGLE_SERVICE_ACCOUNT_PATH = EXISTING_SA_PATH
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 200)
    const body = await res.json() as { integrations: Array<{ status: string; details: Record<string, string> }> }
    assert.equal(body.integrations[0].status, "connected")
    assert.equal(body.integrations[0].details.calendar_id, "primary")
  } finally { await close() }
})

test("GET /v1/integrations - gmail not_configured when only address set", async () => {
  reset()
  process.env.GMAIL_ADDRESS = "user@example.com"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 200)
    const body = await res.json() as { integrations: Array<{ status: string }> }
    assert.equal(body.integrations[1].status, "not_configured")
  } finally { await close() }
})

test("GET /v1/integrations - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/integrations`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/credentials ───────────────────────────────────────────────────────
test("GET /v1/credentials - lists db rows + appended synthetic entries (unconfigured)", async () => {
  reset()
  db.credentials.push({ service: "openai", credential_type: "api_key", created_at: "2026-05-01T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/credentials`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      credentials: Array<{ service: string; type: string; configured: boolean; created_at?: string }>
    }
    assert.equal(body.credentials.length, 3)
    const row = body.credentials[0]
    assert.equal(row.service, "openai")
    assert.equal(row.type, "api_key")
    assert.equal(row.configured, true)
    assert.equal(row.created_at, "2026-05-01T00:00:00Z")
    const calRow = body.credentials.find((c) => c.service === "google_calendar")
    assert.ok(calRow)
    assert.equal(calRow.type, "service_account")
    assert.equal(calRow.configured, false)
    const gmailRow = body.credentials.find((c) => c.service === "gmail")
    assert.ok(gmailRow)
    assert.equal(gmailRow.type, "app_password")
    assert.equal(gmailRow.configured, false)
  } finally { await close() }
})

test("GET /v1/credentials - synthetic entries configured when env set", async () => {
  reset()
  process.env.GOOGLE_SERVICE_ACCOUNT_PATH = EXISTING_SA_PATH
  process.env.GMAIL_ADDRESS = "user@example.com"
  process.env.GMAIL_APP_PASSWORD = "app-pass-123"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/credentials`)
    assert.equal(res.status, 200)
    const body = await res.json() as { credentials: Array<{ service: string; configured: boolean }> }
    assert.equal(body.credentials.length, 2)
    const calRow = body.credentials.find((c) => c.service === "google_calendar")
    assert.ok(calRow)
    assert.equal(calRow.configured, true)
    const gmailRow = body.credentials.find((c) => c.service === "gmail")
    assert.ok(gmailRow)
    assert.equal(gmailRow.configured, true)
  } finally { await close() }
})

test("GET /v1/credentials - gmail unconfigured when only password set", async () => {
  reset()
  process.env.GMAIL_APP_PASSWORD = "app-pass-123"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/credentials`)
    assert.equal(res.status, 200)
    const body = await res.json() as { credentials: Array<{ service: string; configured: boolean }> }
    const gmailRow = body.credentials.find((c) => c.service === "gmail")
    assert.ok(gmailRow)
    assert.equal(gmailRow.configured, false)
  } finally { await close() }
})

test("GET /v1/credentials - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/credentials`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})
