/**
 * Alerts page - KAIROS feed coverage.
 *
 * The page composes two react-query hooks (useAlerts / useAcknowledgeAlert)
 * whose sole I/O seam is `apiFetch` from "../lib/api". Rather than mock the
 * hooks (and lose the page's own wiring), we mock `apiFetch` and let the real
 * hooks run against a fresh, retry-disabled QueryClient. A path-routed
 * apiFetch lets each test pin the alerts list and the acknowledge outcome.
 *
 * Branch surface exercised:
 *   - loading state ("Loading…") while the query is pending,
 *   - empty state ("No alerts match the current filters."),
 *   - populated list with the singular/plural header count,
 *   - per-row severity icon + left-border treatment (critical / warn / info),
 *   - optional body, occurrence-count badge (>1 vs not), acked styling
 *     (opacity-60 + "✓ acked by …" + no Acknowledge button),
 *   - relativeTime tiers (s / m / h / d ago),
 *   - severity FilterChip + acknowledged FilterChip → drive new query params,
 *   - Acknowledge click → POST mutation + busy spinner on the clicked row.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 * Extensionless imports match the project convention; depth is +1 "../"
 * because this file lives under src/pages/__tests__/.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch mock (the hooks' only module dependency) ────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Alerts from "../Alerts"
import type { AlertRow } from "../../hooks/useAlerts"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

const NOW = new Date("2026-05-29T12:00:00.000Z").getTime()

function isoAgo(ms: number): string {
  return new Date(NOW - ms).toISOString()
}

function alertRow(over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "a1",
    detector_id: "det-1",
    dedupe_key: "k1",
    severity: "warn",
    title: "Disk pressure",
    body: "Pool at 95%",
    context: { pool: "tank" },
    first_seen_at: isoAgo(30_000), // 30s ago
    last_seen_at: isoAgo(30_000),
    occurrence_count: 3,
    acknowledged_at: null,
    acknowledged_by: null,
    resolved_at: null,
    ...over,
  }
}

/** Route apiFetch by path. The alerts list (GET /v1/kairos/alerts…) returns
 *  `listResult`; the acknowledge POST returns `ackResult` (or never resolves
 *  when ackPending is set, so we can observe the busy spinner). */
function wireApi(opts: {
  list?: AlertRow[] | (() => Promise<unknown>)
  ack?: AlertRow | (() => Promise<unknown>)
} = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (options?.method === "POST" || /\/acknowledge$/.test(path)) {
      const a = opts.ack
      if (typeof a === "function") return a()
      return Promise.resolve({ alert: a ?? alertRow({ acknowledged_by: "alex" }) })
    }
    // GET list
    const l = opts.list
    if (typeof l === "function") return l()
    return Promise.resolve({ alerts: l ?? [] })
  })
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchInterval: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/alerts"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(<Alerts />, { wrapper })
}

// The list items carry a left border; the row container is the nearest element
// holding both the title and (when present) the Acknowledge button.
function rowFor(title: string): HTMLElement {
  const titleEl = screen.getByText(title)
  // Title → its content div → row container (the .border-l-2 element).
  let el: HTMLElement | null = titleEl
  while (el && !el.className.includes("border-l-2")) el = el.parentElement
  return el as HTMLElement
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  vi.spyOn(Date, "now").mockReturnValue(NOW)
  wireApi()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Loading ──────────────────────────────────────────────────────────────────

describe("Alerts - loading state", () => {
  it("shows the loading copy while the query is pending", () => {
    wireApi({ list: () => new Promise<never>(() => {}) }) // never resolves
    renderPage()
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    // Neither the empty nor a populated state renders while pending.
    expect(screen.queryByText("No alerts match the current filters.")).not.toBeInTheDocument()
  })
})

// ── Empty ──────────────────────────────────────────────────────────────────��─

describe("Alerts - empty state", () => {
  it("renders the empty-filter copy and a zero/plural header count", async () => {
    wireApi({ list: [] })
    renderPage()

    await screen.findByText("No alerts match the current filters.")
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument()
    // Header count: 0 alerts (plural).
    expect(screen.getByText("0 alerts")).toBeInTheDocument()
  })
})

// ── Populated ─────────────────────────────────────────────────────────────────

describe("Alerts - populated list", () => {
  it("renders one row per alert with title + body + detector + header count", async () => {
    wireApi({
      list: [
        alertRow({ id: "a1", title: "Disk pressure", body: "Pool at 95%", detector_id: "det-disk" }),
        alertRow({ id: "a2", title: "API latency", body: null, severity: "critical", detector_id: "det-api" }),
      ],
    })
    renderPage()

    await screen.findByText("Disk pressure")
    expect(screen.getByText("API latency")).toBeInTheDocument()
    // Body of the first row renders; the second has body=null → not present.
    expect(screen.getByText("Pool at 95%")).toBeInTheDocument()
    // Detector codes (the "Detector:" label repeats per row → scope each row).
    expect(within(rowFor("Disk pressure")).getByText("det-disk")).toBeInTheDocument()
    expect(within(rowFor("API latency")).getByText("det-api")).toBeInTheDocument()
    // Plural header count for two alerts.
    expect(screen.getByText("2 alerts")).toBeInTheDocument()
  })

  it("uses the singular header label for exactly one alert", async () => {
    wireApi({ list: [alertRow({ id: "solo", title: "Solo alert" })] })
    renderPage()
    await screen.findByText("Solo alert")
    expect(screen.getByText("1 alert")).toBeInTheDocument()
  })

  it("applies the per-severity left border + icon for critical / warn / info", async () => {
    wireApi({
      list: [
        alertRow({ id: "c", title: "Crit row", severity: "critical" }),
        alertRow({ id: "w", title: "Warn row", severity: "warn" }),
        alertRow({ id: "i", title: "Info row", severity: "info" }),
      ],
    })
    renderPage()
    await screen.findByText("Crit row")

    expect(rowFor("Crit row").className).toContain("border-l-sc-error")
    expect(rowFor("Warn row").className).toContain("border-l-[#E6B800]")
    expect(rowFor("Info row").className).toContain("border-l-sc-muted")

    // Each row's icon carries the matching severity color class.
    expect(rowFor("Crit row").querySelector(".text-sc-error")).toBeInTheDocument()
    expect(rowFor("Warn row").querySelector(".text-\\[\\#E6B800\\]")).toBeInTheDocument()
    expect(rowFor("Info row").querySelector(".text-sc-muted")).toBeInTheDocument()
  })

  it("shows the occurrence-count badge only when count > 1", async () => {
    wireApi({
      list: [
        alertRow({ id: "many", title: "Repeats", occurrence_count: 5 }),
        alertRow({ id: "once", title: "First time", occurrence_count: 1 }),
      ],
    })
    renderPage()
    await screen.findByText("Repeats")

    expect(within(rowFor("Repeats")).getByText("5 occurrences")).toBeInTheDocument()
    expect(within(rowFor("First time")).queryByText(/occurrences/)).not.toBeInTheDocument()
  })

  it("renders the relativeTime tiers (s / m / h / d) across rows", async () => {
    wireApi({
      list: [
        alertRow({ id: "s", title: "Seconds row", first_seen_at: isoAgo(5_000), last_seen_at: isoAgo(5_000) }),
        alertRow({ id: "m", title: "Minutes row", first_seen_at: isoAgo(5 * 60_000), last_seen_at: isoAgo(5 * 60_000) }),
        alertRow({ id: "h", title: "Hours row", first_seen_at: isoAgo(3 * 3_600_000), last_seen_at: isoAgo(3 * 3_600_000) }),
        alertRow({ id: "d", title: "Days row", first_seen_at: isoAgo(2 * 86_400_000), last_seen_at: isoAgo(2 * 86_400_000) }),
      ],
    })
    renderPage()
    await screen.findByText("Seconds row")

    expect(within(rowFor("Seconds row")).getByText(/First: 5s ago/)).toBeInTheDocument()
    expect(within(rowFor("Minutes row")).getByText(/First: 5m ago/)).toBeInTheDocument()
    expect(within(rowFor("Hours row")).getByText(/First: 3h ago/)).toBeInTheDocument()
    expect(within(rowFor("Days row")).getByText(/First: 2d ago/)).toBeInTheDocument()
  })
})

// ── Acknowledged styling ───────────────────────────────────────────────────────

describe("Alerts - acknowledged rows", () => {
  it("dims an already-acked row, stamps the acked-by line, and hides its Acknowledge button", async () => {
    wireApi({
      list: [
        alertRow({
          id: "done",
          title: "Already acked",
          acknowledged_at: isoAgo(60_000),
          acknowledged_by: "alex",
        }),
        alertRow({ id: "open", title: "Still open", acknowledged_at: null }),
      ],
    })
    renderPage()
    await screen.findByText("Already acked")

    const ackedRow = rowFor("Already acked")
    expect(ackedRow.className).toContain("opacity-60")
    expect(within(ackedRow).getByText(/acked by alex/)).toBeInTheDocument()
    // No Acknowledge button on the acked row.
    expect(within(ackedRow).queryByRole("button", { name: /Acknowledge/ })).not.toBeInTheDocument()

    // The open row is not dimmed and DOES carry an Acknowledge button.
    const openRow = rowFor("Still open")
    expect(openRow.className).not.toContain("opacity-60")
    expect(within(openRow).getByRole("button", { name: /Acknowledge/ })).toBeInTheDocument()
  })
})

// ── Filters ────────────────────────────────────────────────────────────────────

describe("Alerts - filter chips", () => {
  it("requests a severity-scoped endpoint when a severity chip is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ list: [alertRow({ id: "a1", title: "Disk pressure" })] })
    renderPage()
    await screen.findByText("Disk pressure")

    // Default load: acknowledged=false (the page's initial ack filter), no severity.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?acknowledged=false"),
    )

    // Click the "Critical" severity chip (the severity chip group is the first).
    await user.click(screen.getByRole("button", { name: "Critical" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/alerts?severity=critical&acknowledged=false",
      ),
    )
  })

  it("drops the acknowledged param when the 'All' ack chip is selected", async () => {
    const user = userEvent.setup()
    wireApi({ list: [] })
    renderPage()
    await screen.findByText("No alerts match the current filters.")

    // The ack chip group's "All" option clears the acknowledged=false default.
    // "All" appears in BOTH chip groups, so pick the second one (ack group).
    const allChips = screen.getAllByRole("button", { name: "All" })
    expect(allChips).toHaveLength(2)
    await user.click(allChips[1])

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts"),
    )
  })

  it("requests the acknowledged=true endpoint when the 'Acknowledged' chip is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ list: [] })
    renderPage()
    await screen.findByText("No alerts match the current filters.")

    await user.click(screen.getByRole("button", { name: "Acknowledged" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?acknowledged=true"),
    )
  })

  it("highlights the active chip in each group", async () => {
    wireApi({ list: [] })
    renderPage()
    await screen.findByText("No alerts match the current filters.")

    // Default active: severity "All" + ack "Unacknowledged" carry the active bg.
    const severityAll = screen.getAllByRole("button", { name: "All" })[0]
    expect(severityAll.className).toContain("bg-sc-elevated")
    expect(screen.getByRole("button", { name: "Unacknowledged" }).className).toContain("bg-sc-elevated")
    // An inactive chip uses the muted treatment.
    expect(screen.getByRole("button", { name: "Critical" }).className).toContain("text-sc-muted")
  })
})

// ── Acknowledge mutation ────────────────────────────────────────────────────────

describe("Alerts - acknowledge mutation", () => {
  it("POSTs to the acknowledge endpoint with the row id when Acknowledge is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ list: [alertRow({ id: "ack-me", title: "Acknowledge target", acknowledged_at: null })] })
    renderPage()
    await screen.findByText("Acknowledge target")

    await user.click(within(rowFor("Acknowledge target")).getByRole("button", { name: /Acknowledge/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/alerts/ack-me/acknowledge",
        { method: "POST" },
      ),
    )
  })

  it("shows a busy spinner and disables the button on the row being acknowledged", async () => {
    const user = userEvent.setup()
    // The acknowledge POST never resolves → the mutation stays pending →
    // ackBusyId === this row's id → the busy branch (Loader2 + disabled) renders.
    wireApi({
      list: [
        alertRow({ id: "busy", title: "Busy row", acknowledged_at: null }),
        alertRow({ id: "idle", title: "Idle row", acknowledged_at: null }),
      ],
      ack: () => new Promise<never>(() => {}),
    })
    renderPage()
    await screen.findByText("Busy row")

    const busyBtn = within(rowFor("Busy row")).getByRole("button", { name: /Acknowledge/ })
    await user.click(busyBtn)

    // The clicked row's button becomes disabled and shows the spinner.
    await waitFor(() =>
      expect(within(rowFor("Busy row")).getByRole("button", { name: /Acknowledge/ })).toBeDisabled(),
    )
    expect(rowFor("Busy row").querySelector(".animate-spin")).toBeInTheDocument()

    // The other open row's button is unaffected (ackBusy false → not disabled).
    expect(within(rowFor("Idle row")).getByRole("button", { name: /Acknowledge/ })).not.toBeDisabled()
  })

  it("re-renders the row as acked after a successful acknowledge invalidates the list", async () => {
    const user = userEvent.setup()
    const open = alertRow({ id: "flip", title: "Flips to acked", acknowledged_at: null })
    const acked = alertRow({
      id: "flip",
      title: "Flips to acked",
      acknowledged_at: isoAgo(1_000),
      acknowledged_by: "alex",
    })

    // First list load returns the open row; after the acknowledge succeeds and
    // invalidates ["kairos-alerts"], the refetched list returns the acked row.
    let acknowledged = false
    apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
      if (options?.method === "POST") {
        acknowledged = true
        return Promise.resolve({ alert: acked })
      }
      return Promise.resolve({ alerts: [acknowledged ? acked : open] })
    })

    renderPage()
    await screen.findByText("Flips to acked")
    expect(within(rowFor("Flips to acked")).getByRole("button", { name: /Acknowledge/ })).toBeInTheDocument()

    await user.click(within(rowFor("Flips to acked")).getByRole("button", { name: /Acknowledge/ }))

    // After invalidation + refetch the row dims and the Acknowledge button is gone.
    await waitFor(() => expect(rowFor("Flips to acked").className).toContain("opacity-60"))
    expect(within(rowFor("Flips to acked")).queryByRole("button", { name: /Acknowledge/ })).not.toBeInTheDocument()
    expect(within(rowFor("Flips to acked")).getByText(/acked by alex/)).toBeInTheDocument()
  })
})
