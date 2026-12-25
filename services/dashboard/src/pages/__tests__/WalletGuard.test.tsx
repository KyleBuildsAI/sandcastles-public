/**
 * WalletGuard - financial-ledger page coverage.
 *
 * WalletGuard is a (non-routed) react-query page with four tabs (Overview,
 * Wallets, Usage Reconciliation, Notifications). It fans out two reads and a
 * stack of mutations, all through `apiFetch`:
 *   - useQuery ["wallets"]            → GET /v1/wallets
 *       { wallets: WalletInfo[]; unread_alert_count }
 *   - useQuery ["wallet-alerts-page"] → GET /v1/wallet-alerts?limit=200
 *       { alerts: AlertRow[]; unread_count }
 *   - reconcileMut → POST /v1/wallets/<id>/reconcile
 *   - deleteMut    → DELETE /v1/wallets/<id>           (gated by window.confirm)
 *   - CreateWalletDialog → POST   /v1/wallets
 *   - TopupDialog        → POST   /v1/wallets/<id>/topups
 *   - SnapshotDialog     → POST   /v1/wallets/<id>/snapshots
 *   - EditWalletDialog   → PATCH  /v1/wallets/<id>
 *   - NotificationsTab   → PATCH  /v1/wallet-alerts/<id>/read,
 *                          POST   /v1/wallet-alerts/mark-all-read,
 *                          POST   /v1/wallet-alerts/clear
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the
 *     wallets read, the alerts read, and every mutation can each be driven
 *     (present / empty / shaped / rejecting) independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     onSuccess invalidations / refetches run against an observable client.
 *   - window.confirm is stubbed per-test (delete is gated on it).
 *
 * The page does NOT use react-router or websockets, so no router/ws seams; we
 * still wrap in a MemoryRouter to mirror the page-test idiom and stay robust to
 * any future Link usage.
 *
 * Branch surface exercised:
 *   - Loading shell, populated grid/table, both empty states.
 *   - Overview summary tiles (default / amber / red tone via critical+low math),
 *     WalletCard reconciliation-hint branch, status-badge tones.
 *   - Wallets table: auto-pause on/off, runway/daily-burn "-" fallbacks.
 *   - Reconciliation table: provider/diff/% "-" fallbacks, "Mismatch ≥5%" vs
 *     "In sync" vs "No provider data" status, and the hint footnote block.
 *   - Notifications tab: unread badge on the tab, empty state, alert rows
 *     (read vs unread styling, severity tones), mark-read / mark-all / clear.
 *   - Refresh button refetches; New-wallet + per-row actions open dialogs.
 *   - All four dialogs: field gating, submit body, success close + invalidate,
 *     error surfacing, and the confirm-gated delete (accept + decline).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../WalletGuard" and lib gains one "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import WalletGuard from "../WalletGuard"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface WalletState {
  estimated_remaining_usd: number
  confirmed_remaining_usd: number
  effective_remaining_usd: number
  cost_mismatch_usd: number | null
  cost_mismatch_pct: number | null
  runway_days: number | null
  status: "healthy" | "warning" | "low" | "critical" | "unknown"
  reconciliation_hint: string | null
}

interface WalletInfo {
  id: string
  provider_name: string
  account_label: string
  starting_balance_usd: number
  warning_threshold_usd: number
  low_threshold_usd: number
  critical_threshold_usd: number
  auto_pause_enabled: boolean
  is_active: boolean
  last_synced_at: string | null
  total_topups_usd: number
  estimated_spend_usd: number
  provider_reported_spend_usd: number | null
  provider_snapshot_period_end: string | null
  provider_snapshot_source: string | null
  avg_daily_spend_7d_usd: number | null
  state: WalletState
}

interface AlertRow {
  id: string
  severity: "info" | "warning" | "low" | "critical" | "error"
  title: string
  message: string
  is_read: boolean
  created_at: string
  provider_name: string | null
  account_label: string | null
}

function state(over: Partial<WalletState> = {}): WalletState {
  return {
    estimated_remaining_usd: 40,
    confirmed_remaining_usd: 40,
    effective_remaining_usd: 40,
    cost_mismatch_usd: null,
    cost_mismatch_pct: null,
    runway_days: 12.5,
    status: "healthy",
    reconciliation_hint: null,
    ...over,
  }
}

function wallet(over: Partial<WalletInfo> = {}): WalletInfo {
  return {
    id: "w-1",
    provider_name: "anthropic",
    account_label: "main",
    starting_balance_usd: 50,
    warning_threshold_usd: 10,
    low_threshold_usd: 5,
    critical_threshold_usd: 1,
    auto_pause_enabled: false,
    is_active: true,
    last_synced_at: null,
    total_topups_usd: 0,
    estimated_spend_usd: 10,
    provider_reported_spend_usd: null,
    provider_snapshot_period_end: null,
    provider_snapshot_source: null,
    avg_daily_spend_7d_usd: 3.2,
    state: state(over.state),
    ...over,
  }
}

function alert(over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "al-1",
    severity: "warning",
    title: "Wallet low",
    message: "anthropic/main dropped below the warning threshold",
    is_read: false,
    created_at: "2026-05-01T18:30:00.000Z",
    provider_name: "anthropic",
    account_label: "main",
    ...over,
  }
}

interface WireOpts {
  wallets?: WalletInfo[]
  unreadAlertCount?: number
  alerts?: AlertRow[]
  unreadCount?: number
  /** Override the per-method mutation results, keyed by a small label. */
  reconcile?: () => Promise<unknown>
  remove?: () => Promise<unknown>
  create?: () => Promise<unknown>
  topup?: () => Promise<unknown>
  snapshot?: () => Promise<unknown>
  patch?: () => Promise<unknown>
  /** Record of every mutating call as `${method} ${path}`. */
  calls?: string[]
}

/** Route apiFetch by path + method so every read and mutation is independent. */
function wireApi(opts: WireOpts = {}) {
  const calls = opts.calls ?? []
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"
    if (method !== "GET") calls.push(`${method} ${path}`)

    // ── Reads ──
    if (path === "/v1/wallets" && method === "GET") {
      return Promise.resolve({
        wallets: opts.wallets ?? [],
        unread_alert_count: opts.unreadAlertCount ?? 0,
      })
    }
    if (path === "/v1/wallet-alerts?limit=200" && method === "GET") {
      return Promise.resolve({
        alerts: opts.alerts ?? [],
        unread_count: opts.unreadCount ?? 0,
      })
    }

    // ── Wallet mutations ──
    if (/^\/v1\/wallets\/[^/]+\/reconcile$/.test(path) && method === "POST") {
      return (opts.reconcile ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/^\/v1\/wallets\/[^/]+\/topups$/.test(path) && method === "POST") {
      return (opts.topup ?? (() => Promise.resolve({ id: "tu" })))()
    }
    if (/^\/v1\/wallets\/[^/]+\/snapshots$/.test(path) && method === "POST") {
      return (opts.snapshot ?? (() => Promise.resolve({ id: "snap" })))()
    }
    if (path === "/v1/wallets" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve({ id: "new" })))()
    }
    if (/^\/v1\/wallets\/[^/]+$/.test(path) && method === "PATCH") {
      return (opts.patch ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/^\/v1\/wallets\/[^/]+$/.test(path) && method === "DELETE") {
      return (opts.remove ?? (() => Promise.resolve({ ok: true })))()
    }

    // ── Alert mutations ──
    if (/^\/v1\/wallet-alerts\/[^/]+\/read$/.test(path) && method === "PATCH") {
      return Promise.resolve({ ok: true })
    }
    if (path === "/v1/wallet-alerts/mark-all-read" && method === "POST") {
      return Promise.resolve({ ok: true })
    }
    if (path === "/v1/wallet-alerts/clear" && method === "POST") {
      return Promise.resolve({ ok: true })
    }

    return Promise.resolve(undefined)
  })
  return calls
}

// ── Harness ──────────────────────────────────────────────────────────────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/wallet-guard"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<WalletGuard />, { wrapper })
  return { client, ...utils }
}

const tabButton = (name: RegExp | string) => screen.getByRole("button", { name })
const refreshButton = () => screen.getByRole("button", { name: /Refresh/ })
const newWalletButton = () => screen.getByRole("button", { name: /New wallet/ })
const table = () => document.querySelector("table") as HTMLElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── Static shell ─────────────────────────────────────────────────────────────

describe("WalletGuard - shell + tabs", () => {
  it("renders the heading, refresh + new-wallet buttons, and all four tabs", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: /Wallet Guard/ })).toBeInTheDocument()
    expect(refreshButton()).toBeInTheDocument()
    expect(newWalletButton()).toBeInTheDocument()
    expect(tabButton("Overview")).toBeInTheDocument()
    expect(tabButton("Wallets")).toBeInTheDocument()
    expect(tabButton("Usage Reconciliation")).toBeInTheDocument()
    expect(tabButton(/^Notifications/)).toBeInTheDocument()
  })

  it("reads both queries on mount", async () => {
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets"))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts?limit=200")
  })

  it("refetches the wallets query when Refresh is clicked", async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets"))
    const before = apiFetchMock.mock.calls.filter((c) => c[0] === "/v1/wallets").length
    await user.click(refreshButton())
    await waitFor(() =>
      expect(apiFetchMock.mock.calls.filter((c) => c[0] === "/v1/wallets").length).toBeGreaterThan(before),
    )
  })

  it("shows the unread badge on the Notifications tab when unread_count > 0", async () => {
    wireApi({ unreadCount: 4, alerts: [alert()] })
    renderPage()
    // The badge only renders once the alerts query resolves with unread_count.
    const badge = await screen.findByText("4")
    expect(badge).toBeInTheDocument()
    expect(badge.closest("button")?.textContent).toContain("Notifications")
  })
})

// ── Overview tab ─────────────────────────────────────────────────────────────

describe("WalletGuard - overview tab", () => {
  it("shows the empty state when there are no wallets and opens create from it", async () => {
    const user = userEvent.setup()
    wireApi({ wallets: [] })
    renderPage()

    expect(await screen.findByText("No wallets yet")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Create your first wallet/ }))
    expect(await screen.findByRole("heading", { name: "New wallet" })).toBeInTheDocument()
  })

  it("renders summary tiles with totals and a default (no-attention) tone", async () => {
    wireApi({
      wallets: [
        wallet({ id: "a", state: state({ effective_remaining_usd: 40, status: "healthy" }), avg_daily_spend_7d_usd: 3 }),
        wallet({ id: "b", state: state({ effective_remaining_usd: 10, status: "warning" }), avg_daily_spend_7d_usd: 2 }),
      ],
    })
    renderPage()

    // remaining 40+10 = 50.00 ; burn 3+2 = 5.00/day.
    expect(await screen.findByText("$50.00")).toBeInTheDocument()
    expect(screen.getByText("$5.00/day")).toBeInTheDocument()
    // No critical / low → "0 critical · 0 low".
    expect(screen.getByText("0 critical · 0 low")).toBeInTheDocument()
  })

  it("counts critical + low wallets (red tone) and treats null daily burn as 0", async () => {
    wireApi({
      wallets: [
        wallet({ id: "c", state: state({ effective_remaining_usd: 1, status: "critical" }), avg_daily_spend_7d_usd: null }),
        wallet({ id: "l", state: state({ effective_remaining_usd: 4, status: "low" }), avg_daily_spend_7d_usd: 1 }),
      ],
    })
    renderPage()

    expect(await screen.findByText("1 critical · 1 low")).toBeInTheDocument()
    // remaining 1+4 = 5.00 ; burn null+1 = 1.00/day (null coerced to 0).
    expect(screen.getByText("$5.00")).toBeInTheDocument()
    expect(screen.getByText("$1.00/day")).toBeInTheDocument()
  })

  it("renders a wallet card with the reconciliation hint and the per-card action buttons", async () => {
    wireApi({
      wallets: [
        wallet({
          id: "hint",
          provider_name: "openai",
          account_label: "prod",
          avg_daily_spend_7d_usd: null, // exercises the card "-" branch.
          state: state({
            effective_remaining_usd: 12.5,
            runway_days: null, // card "-" branch.
            status: "warning",
            reconciliation_hint: "Provider reports 8% more than estimated; check usage.",
          }),
        }),
      ],
    })
    renderPage()

    const card = (await screen.findByText("prod")).closest("div.rounded-xl") as HTMLElement
    const c = within(card)
    expect(c.getByText("openai")).toBeInTheDocument()
    expect(c.getByText("$12.50")).toBeInTheDocument()
    expect(c.getByText(/Provider reports 8% more/)).toBeInTheDocument()
    // Null daily burn + runway render as em dashes inside the card.
    expect(c.getAllByText("-").length).toBeGreaterThanOrEqual(2)
    // Action buttons present.
    expect(c.getByRole("button", { name: /Add Funds/ })).toBeInTheDocument()
    expect(c.getByRole("button", { name: /Reconcile/ })).toBeInTheDocument()
    expect(c.getByRole("button", { name: "Snapshot" })).toBeInTheDocument()
  })

  it("fires the reconcile mutation from a wallet card", async () => {
    const user = userEvent.setup()
    const calls = wireApi({ wallets: [wallet({ id: "rec-w" })] })
    renderPage()

    const card = (await screen.findByText("main")).closest("div.rounded-xl") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Reconcile/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/rec-w/reconcile", { method: "POST" }),
    )
    expect(calls).toContain("POST /v1/wallets/rec-w/reconcile")
  })
})

// ── Wallets table tab ────────────────────────────────────────────────────────

describe("WalletGuard - wallets table", () => {
  it("shows the empty state on the Wallets tab when there are no wallets", async () => {
    const user = userEvent.setup()
    wireApi({ wallets: [] })
    renderPage()
    await user.click(tabButton("Wallets"))
    expect(await screen.findByText("No wallets yet")).toBeInTheDocument()
  })

  it("renders a table row per wallet with auto-pause on/off and dashed fallbacks", async () => {
    const user = userEvent.setup()
    wireApi({
      wallets: [
        wallet({
          id: "on",
          account_label: "with-autopause",
          auto_pause_enabled: true,
          avg_daily_spend_7d_usd: 4.5,
          state: state({ effective_remaining_usd: 30, runway_days: 6.7, status: "healthy" }),
        }),
        wallet({
          id: "off",
          account_label: "no-autopause",
          auto_pause_enabled: false,
          avg_daily_spend_7d_usd: null, // → "-"
          state: state({ effective_remaining_usd: 5, runway_days: null, status: "low" }), // runway "-"
        }),
      ],
    })
    renderPage()
    await user.click(tabButton("Wallets"))

    const body = within(table())
    expect(body.getByText("with-autopause")).toBeInTheDocument()
    expect(body.getByText("no-autopause")).toBeInTheDocument()
    // Auto-pause on/off labels.
    expect(body.getByText("on")).toBeInTheDocument()
    expect(body.getByText("off")).toBeInTheDocument()
    // Runway "6.7d" present; the null-runway + null-burn rows render "-".
    expect(body.getByText("6.7d")).toBeInTheDocument()
    expect(body.getAllByText("-").length).toBeGreaterThanOrEqual(2)
  })

  it("opens the edit dialog from a table row pencil button", async () => {
    const user = userEvent.setup()
    wireApi({ wallets: [wallet({ id: "e", provider_name: "openrouter", account_label: "edit-me" })] })
    renderPage()
    await user.click(tabButton("Wallets"))

    const row = (await screen.findByText("edit-me")).closest("tr") as HTMLElement
    // The pencil is the middle action button; Add Funds is the first.
    const buttons = within(row).getAllByRole("button")
    await user.click(buttons[1])
    expect(await screen.findByRole("heading", { name: /Edit - openrouter/ })).toBeInTheDocument()
  })
})

// ── Reconciliation tab ───────────────────────────────────────────────────────

describe("WalletGuard - reconciliation tab", () => {
  it("renders provider/diff fallbacks and the 'No provider data' status", async () => {
    const user = userEvent.setup()
    wireApi({
      wallets: [
        wallet({
          id: "nodata",
          provider_name: "anthropic",
          account_label: "main",
          estimated_spend_usd: 12.34,
          provider_reported_spend_usd: null,
          state: state({ cost_mismatch_usd: null, cost_mismatch_pct: null, effective_remaining_usd: 37.66 }),
        }),
      ],
    })
    renderPage()
    await user.click(tabButton("Usage Reconciliation"))

    const body = within(table())
    expect(body.getByText("$12.34")).toBeInTheDocument()
    expect(body.getByText("No provider data")).toBeInTheDocument()
    // provider, diff, %diff all "-".
    expect(body.getAllByText("-").length).toBeGreaterThanOrEqual(3)
  })

  it("renders 'In sync' when provider data exists with no hint", async () => {
    const user = userEvent.setup()
    wireApi({
      wallets: [
        wallet({
          id: "sync",
          provider_reported_spend_usd: 11.2,
          state: state({ cost_mismatch_usd: 1.14, cost_mismatch_pct: 0.092, reconciliation_hint: null }),
        }),
      ],
    })
    renderPage()
    await user.click(tabButton("Usage Reconciliation"))

    const body = within(table())
    expect(body.getByText("In sync")).toBeInTheDocument()
    // provider-reported cost, diff, and % diff formatted.
    expect(body.getByText("$11.20")).toBeInTheDocument()
    expect(body.getByText("$1.14")).toBeInTheDocument()
    expect(body.getByText("9.2%")).toBeInTheDocument()
  })

  it("renders the 'Mismatch ≥5%' status and the hint footnote block", async () => {
    const user = userEvent.setup()
    wireApi({
      wallets: [
        wallet({
          id: "mismatch",
          provider_name: "openai",
          account_label: "billing",
          provider_reported_spend_usd: 20,
          state: state({
            cost_mismatch_usd: 5,
            cost_mismatch_pct: 0.25,
            reconciliation_hint: "Provider reports 25% more than Sandcastles estimated.",
          }),
        }),
      ],
    })
    renderPage()
    await user.click(tabButton("Usage Reconciliation"))

    expect(await screen.findByText("Mismatch ≥5%")).toBeInTheDocument()
    // The footnote block restates the hint (prefixed by provider · label).
    expect(screen.getByText(/Provider reports 25% more than Sandcastles estimated\./)).toBeInTheDocument()
    expect(screen.getByText(/openai · billing:/)).toBeInTheDocument()
  })

  it("opens the snapshot dialog from the reconciliation 'Push snapshot' button", async () => {
    const user = userEvent.setup()
    wireApi({ wallets: [wallet({ id: "snap-w", account_label: "snapme" })] })
    renderPage()
    await user.click(tabButton("Usage Reconciliation"))

    await user.click(await screen.findByRole("button", { name: "Push snapshot" }))
    expect(await screen.findByRole("heading", { name: /Push Provider Snapshot - snapme/ })).toBeInTheDocument()
  })
})

// ── Notifications tab ─────────────────────────────────────────────────────────

describe("WalletGuard - notifications tab", () => {
  it("shows the empty state when there are no alerts", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [] })
    renderPage()
    await user.click(tabButton(/^Notifications/))
    expect(await screen.findByText("No notifications")).toBeInTheDocument()
  })

  it("renders alert rows with the count header and severity tones", async () => {
    const user = userEvent.setup()
    wireApi({
      unreadCount: 1,
      alerts: [
        alert({ id: "a1", severity: "critical", title: "Wallet critical", is_read: false }),
        alert({ id: "a2", severity: "info", title: "Snapshot recorded", is_read: true }),
      ],
    })
    renderPage()
    await user.click(tabButton(/^Notifications/))

    expect(await screen.findByText("2 alerts")).toBeInTheDocument()
    const crit = screen.getByText("Wallet critical")
    expect(crit.className).toContain("text-red-300")
    const info = screen.getByText("Snapshot recorded")
    expect(info.className).toContain("text-blue-300")
  })

  it("uses the singular 'alert' label for a single alert", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [alert({ id: "only" })] })
    renderPage()
    await user.click(tabButton(/^Notifications/))
    expect(await screen.findByText("1 alert")).toBeInTheDocument()
  })

  it("marks a single unread alert read via PATCH and refetches", async () => {
    const user = userEvent.setup()
    const calls = wireApi({ alerts: [alert({ id: "mark-me", is_read: false })] })
    renderPage()
    await user.click(tabButton(/^Notifications/))

    await user.click(await screen.findByRole("button", { name: "Mark read" }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/mark-me/read", { method: "PATCH" }),
    )
    expect(calls).toContain("PATCH /v1/wallet-alerts/mark-me/read")
  })

  it("does not show a per-row Mark read button on an already-read alert", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [alert({ id: "done", is_read: true })] })
    renderPage()
    await user.click(tabButton(/^Notifications/))
    await screen.findByText("2 alerts").catch(() => {})
    // Only header buttons remain; no per-row "Mark read".
    expect(screen.queryByRole("button", { name: "Mark read" })).not.toBeInTheDocument()
  })

  it("fires mark-all-read and clear-read from the header", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [alert({ id: "h1" }), alert({ id: "h2", is_read: true })] })
    renderPage()
    await user.click(tabButton(/^Notifications/))

    await user.click(await screen.findByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/mark-all-read", { method: "POST" }),
    )
    await user.click(screen.getByRole("button", { name: "Clear read" }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/clear", { method: "POST" }),
    )
  })
})

// ── Delete (confirm-gated) ───────────────────────────────────────────────────

describe("WalletGuard - delete", () => {
  it("deletes a wallet from the card when confirm is accepted", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "confirm").mockReturnValue(true)
    const calls = wireApi({ wallets: [wallet({ id: "del-w", account_label: "trash" })] })
    renderPage()

    const card = (await screen.findByText("trash")).closest("div.rounded-xl") as HTMLElement
    const buttons = within(card).getAllByRole("button")
    // The delete (trash) button is the last action in the card row.
    await user.click(buttons[buttons.length - 1])

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/del-w", { method: "DELETE" }),
    )
    expect(calls).toContain("DELETE /v1/wallets/del-w")
  })

  it("does not delete when confirm is declined", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "confirm").mockReturnValue(false)
    wireApi({ wallets: [wallet({ id: "keep-w", account_label: "keep" })] })
    renderPage()

    const card = (await screen.findByText("keep")).closest("div.rounded-xl") as HTMLElement
    const buttons = within(card).getAllByRole("button")
    await user.click(buttons[buttons.length - 1])

    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/wallets/keep-w", { method: "DELETE" })
  })

  it("deletes from the wallets table row when confirm is accepted", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "confirm").mockReturnValue(true)
    wireApi({ wallets: [wallet({ id: "trow", account_label: "table-del" })] })
    renderPage()
    await user.click(tabButton("Wallets"))

    const row = (await screen.findByText("table-del")).closest("tr") as HTMLElement
    const buttons = within(row).getAllByRole("button")
    await user.click(buttons[buttons.length - 1])

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/trow", { method: "DELETE" }),
    )
  })
})

// ── Create wallet dialog ─────────────────────────────────────────────────────

describe("WalletGuard - create wallet dialog", () => {
  async function openCreate() {
    const user = userEvent.setup()
    renderPage()
    await user.click(newWalletButton())
    await screen.findByRole("heading", { name: "New wallet" })
    return user
  }

  it("gates the Create button until provider + label are filled", async () => {
    const user = await openCreate()
    const create = screen.getByRole("button", { name: "Create wallet" })
    // provider has a default ("anthropic") but label is empty → still disabled.
    expect(create).toBeDisabled()
    await user.type(screen.getByPlaceholderText(/main, backup, work/), "work")
    expect(create).toBeEnabled()
  })

  it("submits the full create body, then closes and invalidates the wallets query", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "created" })
    wireApi({ wallets: [], create })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(newWalletButton())
    await screen.findByRole("heading", { name: "New wallet" })

    const provider = screen.getByPlaceholderText(/anthropic, openai, openrouter/)
    await user.clear(provider)
    await user.type(provider, "openai")
    await user.type(screen.getByPlaceholderText(/main, backup, work/), "primary")

    await user.click(screen.getByRole("button", { name: "Create wallet" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets", {
        method: "POST",
        body: JSON.stringify({
          provider_name: "openai",
          account_label: "primary",
          starting_balance_usd: 50,
          warning_threshold_usd: 10,
          low_threshold_usd: 5,
          critical_threshold_usd: 1,
          auto_pause_enabled: false,
        }),
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New wallet" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["wallets"] })
  })

  it("surfaces the error message and keeps the dialog open when create rejects", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockRejectedValue(new Error("provider already exists"))
    wireApi({ wallets: [], create })
    renderPage()

    await user.click(newWalletButton())
    await screen.findByRole("heading", { name: "New wallet" })
    await user.type(screen.getByPlaceholderText(/main, backup, work/), "dup")
    await user.click(screen.getByRole("button", { name: "Create wallet" }))

    expect(await screen.findByText("provider already exists")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "New wallet" })).toBeInTheDocument()
  })

  it("closes via Cancel and via the backdrop, but stays open on inner-panel click", async () => {
    const user = await openCreate()
    const heading = screen.getByRole("heading", { name: "New wallet" })
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    // Inner-panel click must not close (stopPropagation guard).
    await user.click(panel)
    expect(screen.getByRole("heading", { name: "New wallet" })).toBeInTheDocument()

    // Cancel closes.
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New wallet" })).not.toBeInTheDocument(),
    )

    // Reopen → backdrop closes.
    await user.click(newWalletButton())
    await screen.findByRole("heading", { name: "New wallet" })
    const panel2 = screen.getByRole("heading", { name: "New wallet" }).closest("div.bg-zinc-900") as HTMLElement
    await user.click(panel2.parentElement as HTMLElement)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New wallet" })).not.toBeInTheDocument(),
    )
  })

  it("toggles the auto-pause checkbox into the create body and edits the threshold inputs", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "ap" })
    wireApi({ wallets: [], create })
    renderPage()

    await user.click(newWalletButton())
    await screen.findByRole("heading", { name: "New wallet" })
    await user.type(screen.getByPlaceholderText(/main, backup, work/), "auto")

    // Adjust the starting balance and tick auto-pause.
    const starting = screen.getByDisplayValue("50") as HTMLInputElement
    await user.clear(starting)
    await user.type(starting, "100")
    await user.click(screen.getByRole("checkbox"))

    await user.click(screen.getByRole("button", { name: "Create wallet" }))
    await waitFor(() => expect(create).toHaveBeenCalled())
    const body = JSON.parse((apiFetchMock.mock.calls.find((c) => c[0] === "/v1/wallets" && c[1]?.method === "POST") as [string, RequestInit])[1].body as string)
    expect(body.starting_balance_usd).toBe(100)
    expect(body.auto_pause_enabled).toBe(true)
  })
})

// ── Topup dialog ─────────────────────────────────────────────────────────────

describe("WalletGuard - topup dialog", () => {
  async function openTopup() {
    const user = userEvent.setup()
    wireApi({ wallets: [wallet({ id: "tu-w", account_label: "fund-me" })] })
    const { client } = renderPage()
    const card = (await screen.findByText("fund-me")).closest("div.rounded-xl") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Add Funds/ }))
    await screen.findByRole("heading", { name: /Add Funds - fund-me/ })
    return { user, client }
  }

  it("submits the topup with amount + note and invalidates the wallets query", async () => {
    const { user, client } = await openTopup()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const amount = screen.getByDisplayValue("20") as HTMLInputElement
    await user.clear(amount)
    await user.type(amount, "35")
    await user.type(screen.getByPlaceholderText(/prepaid credit/), "monthly top-up")

    await user.click(screen.getByRole("button", { name: /Add \$35\.00/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/tu-w/topups", {
        method: "POST",
        body: JSON.stringify({ amount_usd: 35, note: "monthly top-up" }),
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Add Funds - fund-me/ })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["wallets"] })
  })

  it("sends a null note when the note field is left blank", async () => {
    const { user } = await openTopup()
    await user.click(screen.getByRole("button", { name: /Add \$20\.00/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/tu-w/topups", {
        method: "POST",
        body: JSON.stringify({ amount_usd: 20, note: null }),
      }),
    )
  })

  it("disables the submit button when the amount is not positive", async () => {
    const { user } = await openTopup()
    const amount = screen.getByDisplayValue("20") as HTMLInputElement
    await user.clear(amount)
    await user.type(amount, "0")
    expect(screen.getByRole("button", { name: /Add \$0\.00/ })).toBeDisabled()
  })
})

// ── Snapshot dialog ──────────────────────────────────────────────────────────

describe("WalletGuard - snapshot dialog", () => {
  async function openSnapshot() {
    const user = userEvent.setup()
    wireApi({ wallets: [wallet({ id: "snap-w", account_label: "snapme" })] })
    renderPage()
    const card = (await screen.findByText("snapme")).closest("div.rounded-xl") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Snapshot" }))
    await screen.findByRole("heading", { name: /Push Provider Snapshot - snapme/ })
    return user
  }

  it("submits the snapshot with cost, ISO period bounds, and source 'manual'", async () => {
    const user = await openSnapshot()

    const cost = screen.getByDisplayValue("0") as HTMLInputElement
    await user.clear(cost)
    await user.type(cost, "42.5")

    // Set deterministic date inputs (yyyy-mm-dd → ISO at midnight UTC).
    const startInput = document.querySelector('input[type="date"]') as HTMLInputElement
    const dateInputs = document.querySelectorAll('input[type="date"]')
    const endInput = dateInputs[1] as HTMLInputElement
    await user.clear(startInput)
    await user.type(startInput, "2026-04-01")
    await user.clear(endInput)
    await user.type(endInput, "2026-04-30")

    await user.click(screen.getByRole("button", { name: "Save snapshot" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/snap-w/snapshots", {
        method: "POST",
        body: JSON.stringify({
          provider_reported_cost_usd: 42.5,
          period_start: new Date("2026-04-01").toISOString(),
          period_end: new Date("2026-04-30").toISOString(),
          source: "manual",
        }),
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Push Provider Snapshot - snapme/ })).not.toBeInTheDocument(),
    )
  })
})

// ── Edit wallet dialog ───────────────────────────────────────────────────────

describe("WalletGuard - edit wallet dialog", () => {
  async function openEdit(over: Partial<WalletInfo> = {}) {
    const user = userEvent.setup()
    wireApi({ wallets: [wallet({ id: "ed-w", provider_name: "anthropic", account_label: "editlabel", ...over })] })
    const { client } = renderPage()
    const card = (await screen.findByText("editlabel")).closest("div.rounded-xl") as HTMLElement
    // The pencil edit button is the second-to-last action; click by the pencil icon button.
    const buttons = within(card).getAllByRole("button")
    // Order: Add Funds, Reconcile, Snapshot, Edit(pencil), Delete(trash).
    await user.click(buttons[buttons.length - 2])
    await screen.findByRole("heading", { name: /Edit - anthropic/ })
    return { user, client }
  }

  it("prefills from the wallet and submits a PATCH with the edited fields", async () => {
    const { user, client } = await openEdit({
      warning_threshold_usd: 10,
      low_threshold_usd: 5,
      critical_threshold_usd: 1,
      auto_pause_enabled: false,
      is_active: true,
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    // Label prefilled.
    const label = screen.getByDisplayValue("editlabel") as HTMLInputElement
    await user.clear(label)
    await user.type(label, "renamed")

    // Toggle both checkboxes (auto-pause on, active off).
    const checkboxes = screen.getAllByRole("checkbox")
    await user.click(checkboxes[0]) // auto-pause → true
    await user.click(checkboxes[1]) // active → false

    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallets/ed-w", {
        method: "PATCH",
        body: JSON.stringify({
          account_label: "renamed",
          warning_threshold_usd: 10,
          low_threshold_usd: 5,
          critical_threshold_usd: 1,
          auto_pause_enabled: true,
          is_active: false,
        }),
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Edit - anthropic/ })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["wallets"] })
  })

  it("surfaces the error message and keeps the edit dialog open when PATCH rejects", async () => {
    const user = userEvent.setup()
    const patch = vi.fn().mockRejectedValue(new Error("validation failed"))
    wireApi({ wallets: [wallet({ id: "ed-err", provider_name: "openai", account_label: "errlabel" })], patch })
    renderPage()

    const card = (await screen.findByText("errlabel")).closest("div.rounded-xl") as HTMLElement
    const buttons = within(card).getAllByRole("button")
    await user.click(buttons[buttons.length - 2])
    await screen.findByRole("heading", { name: /Edit - openai/ })

    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText("validation failed")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: /Edit - openai/ })).toBeInTheDocument()
  })

  it("closes the edit dialog via the X header button", async () => {
    const { user } = await openEdit()
    const heading = screen.getByRole("heading", { name: /Edit - anthropic/ })
    const headerRow = heading.parentElement as HTMLElement
    const closeBtn = within(headerRow).getByRole("button")
    await user.click(closeBtn)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Edit - anthropic/ })).not.toBeInTheDocument(),
    )
  })
})
