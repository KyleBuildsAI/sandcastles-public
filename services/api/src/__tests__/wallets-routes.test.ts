/**
 * Wallet Guard route tests (services/api/src/routes/wallets.ts).
 *
 * Harness mirrors lifecycle-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and wallet/alerts.js. Uses the REAL
 * wallet/math.js (pure) so computeWalletState is exercised too.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface WalletRow {
  id: string; provider_name: string; account_label: string;
  starting_balance_usd: string; warning_threshold_usd: string;
  low_threshold_usd: string; critical_threshold_usd: string;
  auto_pause_enabled: boolean; is_active: boolean;
  last_synced_at: string | null; created_at: string; updated_at: string;
}

function makeWallet(over: Partial<WalletRow> = {}): WalletRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    provider_name: "openai", account_label: "Main",
    starting_balance_usd: "100", warning_threshold_usd: "10",
    low_threshold_usd: "5", critical_threshold_usd: "1",
    auto_pause_enabled: false, is_active: true, last_synced_at: null,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  wallets: [] as WalletRow[],
  topups: [] as Array<{ id: string; wallet_id: string; amount_usd: string; note: string | null; created_at: string }>,
  snapshots: [] as Array<{ id: string; provider_name: string; period_start: string; period_end: string; provider_reported_cost_usd: string; source: string; created_at: string }>,
  alerts: [] as Array<{ id: string; wallet_id: string; severity: string; title: string; message: string; is_read: boolean; created_at: string }>,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      if (s.includes("SUM(amount_usd)") && s.includes("FROM api_wallet_topups")) {
        const [wid] = params as [string]
        const total = db.topups.filter((t) => t.wallet_id === wid).reduce((a, t) => a + parseFloat(t.amount_usd), 0)
        return { rows: [{ total: String(total) }] }
      }
      if (s.includes("FROM cost_log")) return { rows: [{ total: "0", daily7: "0" }] }
      if (s.includes("FROM provider_cost_snapshots") && s.includes("LIMIT 1")) {
        const [pn] = params as [string]
        const snaps = db.snapshots.filter((x) => x.provider_name.toLowerCase() === String(pn).toLowerCase())
          .sort((a, b) => b.period_end.localeCompare(a.period_end))
        return { rows: snaps.slice(0, 1) }
      }
      if (s.includes("FROM provider_cost_snapshots") && s.includes("LIMIT 20")) {
        const [pn] = params as [string]
        return { rows: db.snapshots.filter((x) => x.provider_name.toLowerCase() === String(pn).toLowerCase()) }
      }
      if (s.startsWith("SELECT * FROM api_wallets ORDER BY")) return { rows: [...db.wallets] }
      if (s.startsWith("SELECT * FROM api_wallets WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.wallets.filter((w) => w.id === id) }
      }
      if (s.startsWith("SELECT provider_name FROM api_wallets WHERE id = $1")) {
        const [id] = params as [string]
        const w = db.wallets.find((x) => x.id === id)
        return { rows: w ? [{ provider_name: w.provider_name }] : [] }
      }
      if (s.startsWith("INSERT INTO api_wallets")) {
        const [provider_name, account_label, starting, warn, low, crit, auto] =
          params as [string, string, number, number, number, number, boolean]
        if (db.wallets.some((w) => w.provider_name === provider_name && w.account_label === account_label)) {
          throw new Error('duplicate key value violates unique constraint "api_wallets_provider_name_account_label_key"')
        }
        const row = makeWallet({
          id: `w-${db.wallets.length + 1}`, provider_name, account_label,
          starting_balance_usd: String(starting), warning_threshold_usd: String(warn),
          low_threshold_usd: String(low), critical_threshold_usd: String(crit), auto_pause_enabled: auto,
        })
        db.wallets.push(row)
        return { rows: [row] }
      }
      if (s.startsWith("UPDATE api_wallets SET") && s.includes("RETURNING")) {
        const id = params[params.length - 1] as string
        const w = db.wallets.find((x) => x.id === id)
        if (!w) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (w as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
        }
        return { rows: [w] }
      }
      if (s.startsWith("UPDATE api_wallets SET last_synced_at")) return { rows: [] }
      if (s.startsWith("DELETE FROM api_wallets WHERE id = $1")) {
        const [id] = params as [string]
        const before = db.wallets.length
        db.wallets = db.wallets.filter((w) => w.id !== id)
        return { rows: [], rowCount: before - db.wallets.length }
      }
      if (s.startsWith("INSERT INTO api_wallet_topups")) {
        const [wid, amount, note] = params as [string, number, string | null]
        const row = { id: `t-${db.topups.length + 1}`, wallet_id: wid, amount_usd: String(amount), note, created_at: "2026-05-02T00:00:00Z" }
        db.topups.push(row)
        return { rows: [row] }
      }
      if (s.startsWith("SELECT id, amount_usd, note, created_at FROM api_wallet_topups")) {
        const [wid] = params as [string]
        return { rows: db.topups.filter((t) => t.wallet_id === wid) }
      }
      if (s.startsWith("INSERT INTO provider_cost_snapshots")) {
        const [pn, ps, pe, cost, source] = params as [string, string, string, number, string]
        const row = { id: `s-${db.snapshots.length + 1}`, provider_name: pn, period_start: ps, period_end: pe, provider_reported_cost_usd: String(cost), source, created_at: "2026-05-02T00:00:00Z" }
        db.snapshots.push(row)
        return { rows: [{ id: row.id, period_start: ps, period_end: pe, provider_reported_cost_usd: String(cost), source, created_at: row.created_at }] }
      }
      if (s.includes("FROM wallet_alerts")) {
        let rows = db.alerts.map((a) => ({ ...a, provider_name: "openai", account_label: "Main" }))
        if (s.includes("WHERE is_read = false")) rows = rows.filter((a) => !a.is_read)
        return { rows }
      }
      return { rows: [] }
    },
  },
})

mock.module("../lib/wallet/alerts.js", {
  namedExports: {
    evaluateWalletAlerts: async () => {},
    markAlertRead: async (id: string) => db.alerts.find((a) => a.id === id) ?? null,
    markAllAlertsRead: async () => { const n = db.alerts.filter((a) => !a.is_read).length; db.alerts.forEach((a) => { a.is_read = true }); return n },
    clearReadAlerts: async () => { const n = db.alerts.filter((a) => a.is_read).length; db.alerts = db.alerts.filter((a) => !a.is_read); return n },
    unreadAlertCount: async () => db.alerts.filter((a) => !a.is_read).length,
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const wallets = (await import(`../routes/wallets.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(wallets)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.wallets = []; db.topups = []; db.snapshots = []; db.alerts = []; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ALERT_ID = "aaaaaaaa-1111-4111-8111-111111111111"
const BAD = "not-a-uuid"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/wallets ─────────────────────────────────────────────────────────
test("GET /v1/wallets - list with computed state + unread count", async () => {
  reset()
  db.wallets.push(makeWallet({ id: ID }))
  db.alerts.push({ id: ALERT_ID, wallet_id: ID, severity: "warning", title: "t", message: "m", is_read: false, created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets`)
    assert.equal(res.status, 200)
    const body = await res.json() as { wallets: Array<{ id: string; state: unknown }>; unread_alert_count: number }
    assert.equal(body.wallets.length, 1)
    assert.ok(body.wallets[0].state, "computed wallet state present")
    assert.equal(body.unread_alert_count, 1)
  } finally { await close() }
})

test("GET /v1/wallets - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets`)
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/wallets/:id ──────────────────────────────────────────────────────
test("GET /v1/wallets/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/wallets/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/wallets/:id - success with topups + snapshots", async () => {
  reset()
  db.wallets.push(makeWallet({ id: ID }))
  db.topups.push({ id: "t-1", wallet_id: ID, amount_usd: "50", note: null, created_at: "2026-05-02T00:00:00Z" })
  db.snapshots.push({ id: "s-1", provider_name: "openai", period_start: "2026-05-01", period_end: "2026-05-02", provider_reported_cost_usd: "12.5", source: "manual", created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { wallet: { total_topups_usd: number; provider_reported_spend_usd: number | null }; topups: unknown[]; snapshots: unknown[] }
    assert.equal(body.wallet.total_topups_usd, 50)
    assert.equal(body.wallet.provider_reported_spend_usd, 12.5)
    assert.equal(body.topups.length, 1)
    assert.equal(body.snapshots.length, 1)
  } finally { await close() }
})

// ── POST /v1/wallets ─────────────────────────────────────────────────────────
test("POST /v1/wallets - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets`, j({ provider_name: "anthropic", account_label: "Team", starting_balance_usd: 200 }))
    assert.equal(res.status, 201)
    const body = await res.json() as { wallet: { provider_name: string } }
    assert.equal(body.wallet.provider_name, "anthropic")
    assert.equal(db.wallets.length, 1)
  } finally { await close() }
})

test("POST /v1/wallets - missing provider_name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets`, j({ account_label: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/wallets - missing account_label → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets`, j({ provider_name: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/wallets - bad threshold ordering → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets`, j({ provider_name: "x", account_label: "y", warning_threshold_usd: 1, low_threshold_usd: 5, critical_threshold_usd: 1 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/wallets - duplicate provider+label → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/wallets`, j({ provider_name: "dup", account_label: "same" }))
    const res = await fetch(`${baseUrl}/v1/wallets`, j({ provider_name: "dup", account_label: "same" }))
    assert.equal(res.status, 409)
  } finally { await close() }
})

// ── PATCH /v1/wallets/:id ────────────────────────────────────────────────────
test("PATCH /v1/wallets/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${BAD}`, { ...j({ account_label: "z" }), method: "PATCH" })).status, 400) } finally { await close() }
})

test("PATCH /v1/wallets/:id - no updatable fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}`, { ...j({}), method: "PATCH" })).status, 400) } finally { await close() }
})

test("PATCH /v1/wallets/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}`, { ...j({ account_label: "z" }), method: "PATCH" })).status, 404) } finally { await close() }
})

test("PATCH /v1/wallets/:id - updates account_label", async () => {
  reset()
  db.wallets.push(makeWallet({ id: ID, account_label: "Old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}`, { ...j({ account_label: "New", auto_pause_enabled: true }), method: "PATCH" })
    assert.equal(res.status, 200)
    assert.equal(db.wallets[0].account_label, "New")
  } finally { await close() }
})

// ── DELETE /v1/wallets/:id ───────────────────────────────────────────────────
test("DELETE /v1/wallets/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/wallets/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/wallets/:id - success → 204", async () => {
  reset()
  db.wallets.push(makeWallet({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 204)
    assert.equal(db.wallets.length, 0)
  } finally { await close() }
})

// ── topups ───────────────────────────────────────────────────────────────────
test("POST /v1/wallets/:id/topups - amount ≤ 0 → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}/topups`, j({ amount_usd: 0 }))).status, 400) } finally { await close() }
})

test("POST /v1/wallets/:id/topups - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}/topups`, j({ amount_usd: 25, note: "refill" }))
    assert.equal(res.status, 201)
    assert.equal(db.topups.length, 1)
  } finally { await close() }
})

test("GET /v1/wallets/:id/topups - invalid uuid → 400; success lists", async () => {
  reset()
  db.topups.push({ id: "t-1", wallet_id: ID, amount_usd: "10", note: null, created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/wallets/${BAD}/topups`)).status, 400)
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}/topups`)
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { topups: unknown[] }).topups.length, 1)
  } finally { await close() }
})

// ── snapshots ─────────────────────────────────────────────────────────────────
test("POST /v1/wallets/:id/snapshots - bad cost → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}/snapshots`, j({ provider_reported_cost_usd: -1, period_start: "a", period_end: "b" }))).status, 400) } finally { await close() }
})

test("POST /v1/wallets/:id/snapshots - missing periods → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}/snapshots`, j({ provider_reported_cost_usd: 5 }))).status, 400) } finally { await close() }
})

test("POST /v1/wallets/:id/snapshots - wallet not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}/snapshots`, j({ provider_reported_cost_usd: 5, period_start: "2026-05-01", period_end: "2026-05-02" }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/wallets/:id/snapshots - success → 201", async () => {
  reset()
  db.wallets.push(makeWallet({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/wallets/${ID}/snapshots`, j({ provider_reported_cost_usd: 7.5, period_start: "2026-05-01", period_end: "2026-05-02", source: "api" }))
    assert.equal(res.status, 201)
    assert.equal(db.snapshots.length, 1)
    assert.equal(db.snapshots[0].source, "api")
  } finally { await close() }
})

// ── reconcile ─────────────────────────────────────────────────────────────────
test("POST /v1/wallets/:id/reconcile - not found → 404; success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}/reconcile`, { method: "POST" })).status, 404)
    db.wallets.push(makeWallet({ id: ID }))
    assert.equal((await fetch(`${baseUrl}/v1/wallets/${ID}/reconcile`, { method: "POST" })).status, 200)
  } finally { await close() }
})

// ── alerts ────────────────────────────────────────────────────────────────────
test("GET /v1/wallet-alerts - lists (unread filter)", async () => {
  reset()
  db.alerts.push(
    { id: ALERT_ID, wallet_id: ID, severity: "low", title: "t", message: "m", is_read: false, created_at: "2026-05-02T00:00:00Z" },
    { id: "bbbbbbbb-1111-4111-8111-111111111111", wallet_id: ID, severity: "low", title: "t2", message: "m2", is_read: true, created_at: "2026-05-01T00:00:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/wallet-alerts`)).json() as { alerts: unknown[]; unread_count: number }
    assert.equal(all.alerts.length, 2)
    assert.equal(all.unread_count, 1)
    const unread = await (await fetch(`${baseUrl}/v1/wallet-alerts?unread=true`)).json() as { alerts: unknown[] }
    assert.equal(unread.alerts.length, 1)
  } finally { await close() }
})

test("PATCH /v1/wallet-alerts/:id/read - invalid uuid → 400; not found → 404; success", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/wallet-alerts/${BAD}/read`, { method: "PATCH" })).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/wallet-alerts/${ALERT_ID}/read`, { method: "PATCH" })).status, 404)
    db.alerts.push({ id: ALERT_ID, wallet_id: ID, severity: "low", title: "t", message: "m", is_read: false, created_at: "2026-05-02T00:00:00Z" })
    assert.equal((await fetch(`${baseUrl}/v1/wallet-alerts/${ALERT_ID}/read`, { method: "PATCH" })).status, 200)
  } finally { await close() }
})

test("POST /v1/wallet-alerts/mark-all-read - returns marked count", async () => {
  reset()
  db.alerts.push({ id: ALERT_ID, wallet_id: ID, severity: "low", title: "t", message: "m", is_read: false, created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const body = await (await fetch(`${baseUrl}/v1/wallet-alerts/mark-all-read`, { method: "POST" })).json() as { marked: number }
    assert.equal(body.marked, 1)
    assert.equal(db.alerts[0].is_read, true)
  } finally { await close() }
})

test("POST /v1/wallet-alerts/clear - deletes read alerts", async () => {
  reset()
  db.alerts.push({ id: ALERT_ID, wallet_id: ID, severity: "low", title: "t", message: "m", is_read: true, created_at: "2026-05-02T00:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const body = await (await fetch(`${baseUrl}/v1/wallet-alerts/clear`, { method: "POST" })).json() as { cleared: number }
    assert.equal(body.cleared, 1)
    assert.equal(db.alerts.length, 0)
  } finally { await close() }
})
