/**
 * Observability - operational metrics + log search route coverage.
 *
 * Observability is a react-router-free page (no params/navigate), but we keep
 * the MemoryRouter wrapper for parity with the rest of the page-test suite. It
 * fans out several react-query reads, all through `apiFetch`:
 *   - HealthBar       → GET /v1/status                       (service health + active count)
 *   - page metrics    → GET /v1/metrics?period=week          (Performance + ErrorChart)
 *   - recent errors   → GET /v1/logs?level=error&limit=10    (Recent Errors panel)
 *   - LogSearch       → GET /v1/logs?<filters>               (filterable, paginated log table)
 *
 * Seam: `../../lib/api` apiFetch → a vi.fn() routed by path so each panel can be
 * driven present / absent / shaped / empty independently. Anything left
 * undefined resolves to `undefined`, which react-query exposes as
 * `data: undefined` so the page's `?` / `??` guards drop that panel.
 *
 * Branch surface exercised:
 *   - HealthBar: returns null until /v1/status loads; per-service ok (green ✅)
 *     vs. not-ok (red ❌) branch for Database/Redis/LLM; the Active count tile.
 *   - Performance summary: rendered only when metrics present; avg_latency_ms > 0
 *     formatted-seconds branch vs. the "N/A" zero branch; cost toFixed; the
 *     models.length > 0 "Top model" line and its nested assistants.length > 0
 *     "Top assistant" continuation; both absent when metrics undefined.
 *   - ErrorChart: empty by_component → "No errors this period"; populated bars
 *     with the count===0 green / <=3 yellow / >3 red colour thresholds.
 *   - Recent Errors: empty-state copy vs. one red row per error entry.
 *   - LogSearch: Loading... branch; results counter; per-entry level colour map
 *     (error/warn/info/debug + unknown fallback); the level/component/search/
 *     task-id filters re-query with the right query string and reset the page;
 *     the pager appears only when total > limit, Prev disabled at page 0, Next
 *     advances the offset + page label, and clamps at the last page.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the test lives in src/pages/__tests__/,
 * so the page is "../Observability" and lib gains one extra "../".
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
import Observability from "../Observability"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Metrics {
  period: string
  tasks: { total: number; completed: number; failed: number; success_rate: number; avg_latency_ms: number }
  cost: { total_usd: number; avg_per_task: number }
  models: Array<{ name: string; calls: number; avg_latency_ms: number; cost_usd: number; error_rate: number }>
  assistants: Array<{ slug: string; tasks: number; success_rate: number; cost_usd: number }>
  tools: Array<{ name: string; executions: number; success_rate: number; avg_duration_ms: number }>
  errors: { total: number; by_component: Record<string, number>; top_categories: Array<{ category: string; count: number }> }
}

interface LogEntry {
  id: string
  level: string
  component: string
  message: string
  task_id: string | null
  created_at: string
  metadata: Record<string, unknown>
}

function metrics(over: Partial<Metrics> = {}): Metrics {
  return {
    period: "week",
    tasks: { total: 128, completed: 120, failed: 8, success_rate: 93, avg_latency_ms: 2500 },
    cost: { total_usd: 12.5, avg_per_task: 0.0977 },
    models: [{ name: "claude-opus", calls: 42, avg_latency_ms: 1800, cost_usd: 9, error_rate: 0.02 }],
    assistants: [{ slug: "sentinel", tasks: 30, success_rate: 95, cost_usd: 4 }],
    tools: [{ name: "bash", executions: 50, success_rate: 99, avg_duration_ms: 120 }],
    errors: { total: 5, by_component: { worker: 4, api: 1 }, top_categories: [{ category: "timeout", count: 3 }] },
    ...over,
  }
}

function logEntry(over: Partial<LogEntry> = {}): LogEntry {
  return {
    id: "log-1",
    level: "error",
    component: "worker",
    message: "Something went wrong in the worker pipeline",
    task_id: null,
    created_at: "2026-05-01T18:30:00.000Z",
    metadata: {},
    ...over,
  }
}

interface WireOpts {
  status?: unknown
  metrics?: Metrics
  /** Driver for /v1/logs?level=error&limit=10 (Recent Errors panel). */
  recentErrors?: { entries: LogEntry[]; total: number }
  /** Driver for the LogSearch table query; receives the full path so the test
   *  can assert the query string and shape the result per filter/page. */
  logs?: (path: string) => { entries: LogEntry[]; total: number } | undefined
}

const RECENT_ERRORS_PATH = "/v1/logs?level=error&limit=10"

/** Route apiFetch by path. The Recent-Errors query has a fixed path; every
 *  other /v1/logs?... call belongs to LogSearch and is delegated to opts.logs. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve(opts.status)
    if (path === "/v1/metrics?period=week") return Promise.resolve(opts.metrics)
    if (path === RECENT_ERRORS_PATH) return Promise.resolve(opts.recentErrors ?? { entries: [], total: 0 })
    if (path.startsWith("/v1/logs?")) {
      const result = opts.logs ? opts.logs(path) : { entries: [], total: 0 }
      return Promise.resolve(result)
    }
    return Promise.resolve(undefined)
  })
}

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
      <MemoryRouter initialEntries={["/observability"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(<Observability />, { wrapper })
}

// The Log Search section is the second panel that renders a level <select>; the
// Recent Errors panel above it has no controls, so the page-level filter
// controls all live inside the LogSearch subtree. Grab them by their labels.
const levelSelect = () => screen.getByDisplayValue("All Levels") as HTMLSelectElement
const componentSelect = () => screen.getByDisplayValue("All Components") as HTMLSelectElement
const searchInput = () => screen.getByPlaceholderText("Search messages...") as HTMLInputElement
const taskIdInput = () => screen.getByPlaceholderText("Task ID...") as HTMLInputElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + section headings ──────────────────────────────────────────

describe("Observability - shell", () => {
  it("renders the page heading and every section heading", async () => {
    wireApi({ metrics: metrics() })
    renderPage()

    expect(screen.getByRole("heading", { name: "Observability" })).toBeInTheDocument()
    expect(screen.getByText("System Health")).toBeInTheDocument()
    // Performance + Error chart appear once metrics load.
    await screen.findByText("Performance (7 days)")
    expect(screen.getByText("Errors by Component")).toBeInTheDocument()
    expect(screen.getByText("Recent Errors")).toBeInTheDocument()
    expect(screen.getByText("Log Search")).toBeInTheDocument()
  })
})

// ── HealthBar ────────────────────────────────────────────────────────────────

describe("Observability - health bar", () => {
  it("renders nothing in the health bar until /v1/status resolves", () => {
    // status left undefined → HealthBar returns null; service labels absent.
    renderPage()
    expect(screen.queryByText(/Database/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Active:/)).not.toBeInTheDocument()
  })

  it("greens healthy services, reds unhealthy ones, and shows the active task count", async () => {
    wireApi({
      status: { health: { database: "ok", redis: "error", llm: "ok" }, tasks: { active: 3 } },
    })
    renderPage()

    const db = await screen.findByText(/Database/)
    const redis = screen.getByText(/Redis/)
    const llm = screen.getByText(/LLM/)

    // ok → green text + check mark; not-ok → red text + cross mark.
    expect(db.className).toContain("text-green-400")
    expect(db.textContent).toContain("✅")
    expect(redis.className).toContain("text-red-400")
    expect(redis.textContent).toContain("❌")
    expect(llm.className).toContain("text-green-400")

    // Active count tile.
    expect(screen.getByText(/Active:/)).toHaveTextContent("Active: 3")
  })

  it("reds all services when the health map reports none ok", async () => {
    wireApi({
      status: { health: { database: "down", redis: "down", llm: "down" }, tasks: { active: 0 } },
    })
    renderPage()

    const db = await screen.findByText(/Database/)
    expect(db.className).toContain("text-red-400")
    expect(screen.getByText(/Redis/).className).toContain("text-red-400")
    expect(screen.getByText(/LLM/).className).toContain("text-red-400")
    expect(screen.getByText(/Active:/)).toHaveTextContent("Active: 0")
  })
})

// ── Performance summary ──────────────────────────────────────────────────────

describe("Observability - performance summary", () => {
  it("does not render the Performance / Errors-by-Component panels until metrics load", () => {
    // metrics undefined → both `metrics ? (...) : null` guards drop the panels.
    renderPage()
    expect(screen.queryByText("Performance (7 days)")).not.toBeInTheDocument()
    expect(screen.queryByText("Errors by Component")).not.toBeInTheDocument()
  })

  it("formats task totals, latency seconds, cost, errors, and the top-model line", async () => {
    wireApi({ metrics: metrics() })
    renderPage()

    const perf = (await screen.findByText("Performance (7 days)")).closest("div") as HTMLElement
    const panel = within(perf)

    // tasks.total + success rate sub-label.
    expect(panel.getByText("128")).toBeInTheDocument()
    expect(panel.getByText("tasks (93% success)")).toBeInTheDocument()
    // avg_latency_ms 2500 > 0 → "2.5s".
    expect(panel.getByText("2.5s")).toBeInTheDocument()
    expect(panel.getByText("avg latency")).toBeInTheDocument()
    // cost.total_usd 12.5 → "$12.50"; avg_per_task 0.0977 → "($0.0977/task)".
    expect(panel.getByText("$12.50")).toBeInTheDocument()
    expect(panel.getByText("total spend ($0.0977/task)")).toBeInTheDocument()
    // errors.total.
    expect(panel.getByText("5")).toBeInTheDocument()

    // models.length > 0 → top model line, and assistants.length > 0 → continuation.
    expect(panel.getByText("claude-opus")).toBeInTheDocument()
    expect(panel.getByText(/\(42 calls\)/)).toBeInTheDocument()
    expect(panel.getByText("sentinel")).toBeInTheDocument()
    expect(panel.getByText(/\(30 tasks\)/)).toBeInTheDocument()
  })

  it("shows N/A latency when avg is 0 and omits the model line when there are no models", async () => {
    wireApi({
      metrics: metrics({
        tasks: { total: 0, completed: 0, failed: 0, success_rate: 0, avg_latency_ms: 0 },
        models: [],
        assistants: [],
      }),
    })
    renderPage()

    const perf = (await screen.findByText("Performance (7 days)")).closest("div") as HTMLElement
    const panel = within(perf)
    // avg_latency_ms 0 → "N/A".
    expect(panel.getByText("N/A")).toBeInTheDocument()
    // No models → the entire "Top model" footer line is absent.
    expect(panel.queryByText(/Top model:/)).not.toBeInTheDocument()
  })

  it("renders the top-model line without the assistant continuation when assistants is empty", async () => {
    wireApi({ metrics: metrics({ assistants: [] }) })
    renderPage()

    const perf = (await screen.findByText("Performance (7 days)")).closest("div") as HTMLElement
    const panel = within(perf)
    expect(panel.getByText("claude-opus")).toBeInTheDocument()
    // Models present so the line renders, but the assistants branch is skipped.
    expect(panel.queryByText(/Top assistant:/)).not.toBeInTheDocument()
  })
})

// ── ErrorChart ───────────────────────────────────────────────────────────────

describe("Observability - error chart", () => {
  it("shows the empty-state copy when there are no errors by component", async () => {
    wireApi({ metrics: metrics({ errors: { total: 0, by_component: {}, top_categories: [] } }) })
    renderPage()

    const chart = (await screen.findByText("Errors by Component")).closest("div") as HTMLElement
    expect(within(chart).getByText("No errors this period")).toBeInTheDocument()
  })

  it("renders a bar per component with green / yellow / red colour thresholds", async () => {
    // count 0 → green; count <=3 → yellow; count >3 → red.
    wireApi({
      metrics: metrics({
        errors: { total: 7, by_component: { healthy: 0, mild: 2, severe: 5 }, top_categories: [] },
      }),
    })
    renderPage()

    const chart = (await screen.findByText("Errors by Component")).closest("div") as HTMLElement
    const c = within(chart)
    // Component labels render.
    expect(c.getByText("healthy")).toBeInTheDocument()
    expect(c.getByText("mild")).toBeInTheDocument()
    expect(c.getByText("severe")).toBeInTheDocument()

    // Each bar carries a title="<comp>: <count>"; the colour class lives on it.
    const healthyBar = chart.querySelector('[title="healthy: 0"]') as HTMLElement
    const mildBar = chart.querySelector('[title="mild: 2"]') as HTMLElement
    const severeBar = chart.querySelector('[title="severe: 5"]') as HTMLElement
    expect(healthyBar.className).toContain("bg-green-500")
    expect(mildBar.className).toContain("bg-yellow-500")
    expect(severeBar.className).toContain("bg-red-500")
  })
})

// ── Recent Errors panel ──────────────────────────────────────────────────────

describe("Observability - recent errors panel", () => {
  it("shows the empty-state copy when there are no recent errors", async () => {
    wireApi({ metrics: metrics(), recentErrors: { entries: [], total: 0 } })
    renderPage()

    const panel = (await screen.findByText("Recent Errors")).closest("div") as HTMLElement
    await waitFor(() => expect(within(panel).getByText("No recent errors")).toBeInTheDocument())
  })

  it("renders one red row per recent error with component + message", async () => {
    wireApi({
      metrics: metrics(),
      recentErrors: {
        entries: [
          logEntry({ id: "e1", component: "router", message: "Routing table overflow detected" }),
          logEntry({ id: "e2", component: "memory", message: "Failed to persist memory snapshot" }),
        ],
        total: 2,
      },
    })
    renderPage()

    const panel = (await screen.findByText("Recent Errors")).closest("div") as HTMLElement
    const p = within(panel)
    expect(await p.findByText("Routing table overflow detected")).toBeInTheDocument()
    expect(p.getByText("Failed to persist memory snapshot")).toBeInTheDocument()
    // Components shown.
    expect(p.getByText("router")).toBeInTheDocument()
    expect(p.getByText("memory")).toBeInTheDocument()
    // No empty-state copy when rows exist.
    expect(p.queryByText("No recent errors")).not.toBeInTheDocument()
  })
})

// ── LogSearch ────────────────────────────────────────────────────────────────

describe("Observability - log search", () => {
  it("shows Loading... while the log query is pending, then the results", async () => {
    // First call resolves slowly via a deferred promise to observe the loading branch.
    let resolveLogs: (v: { entries: LogEntry[]; total: number }) => void = () => {}
    const deferred = new Promise<{ entries: LogEntry[]; total: number }>((r) => { resolveLogs = r })
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve(undefined)
      if (path === "/v1/metrics?period=week") return Promise.resolve(metrics())
      if (path === RECENT_ERRORS_PATH) return Promise.resolve({ entries: [], total: 0 })
      if (path.startsWith("/v1/logs?")) return deferred
      return Promise.resolve(undefined)
    })
    renderPage()

    const panel = (await screen.findByText("Log Search")).closest("div") as HTMLElement
    expect(within(panel).getByText("Loading...")).toBeInTheDocument()

    resolveLogs({ entries: [logEntry({ id: "l1", level: "info", message: "ready" })], total: 1 })
    await waitFor(() => expect(within(panel).queryByText("Loading...")).not.toBeInTheDocument())
  })

  it("renders the results counter, log rows, and the per-level colour map", async () => {
    wireApi({
      metrics: metrics(),
      logs: () => ({
        entries: [
          logEntry({ id: "l-err", level: "error", component: "worker", message: "error line" }),
          logEntry({ id: "l-warn", level: "warn", component: "api", message: "warn line" }),
          logEntry({ id: "l-info", level: "info", component: "router", message: "info line" }),
          logEntry({ id: "l-dbg", level: "debug", component: "tools", message: "debug line" }),
          logEntry({ id: "l-unk", level: "trace", component: "memory", message: "trace line" }),
        ],
        total: 5,
      }),
    })
    renderPage()

    const panel = (await screen.findByText("Log Search")).closest("div") as HTMLElement
    const p = within(panel)

    expect(await p.findByText("5 results")).toBeInTheDocument()
    expect(p.getByText("error line")).toBeInTheDocument()
    expect(p.getByText("trace line")).toBeInTheDocument()

    // Level labels carry the colour class from levelColors; unknown falls back to zinc.
    // The level word appears in the row AND in the level <select> options, so scope
    // to the row span (font-medium) via the message's sibling structure.
    const errRow = p.getByText("error line").closest("div") as HTMLElement
    expect(within(errRow).getByText("error").className).toContain("text-red-400")
    const warnRow = p.getByText("warn line").closest("div") as HTMLElement
    expect(within(warnRow).getByText("warn").className).toContain("text-yellow-400")
    const infoRow = p.getByText("info line").closest("div") as HTMLElement
    expect(within(infoRow).getByText("info").className).toContain("text-blue-400")
    const dbgRow = p.getByText("debug line").closest("div") as HTMLElement
    expect(within(dbgRow).getByText("debug").className).toContain("text-zinc-500")
    // Unknown level "trace" → fallback text-zinc-400.
    const unkRow = p.getByText("trace line").closest("div") as HTMLElement
    expect(within(unkRow).getByText("trace").className).toContain("text-zinc-400")
  })

  it("re-queries with a level filter when the level select changes", async () => {
    const user = userEvent.setup()
    wireApi({ metrics: metrics(), logs: () => ({ entries: [], total: 0 }) })
    renderPage()

    await screen.findByText("Log Search")
    await user.selectOptions(levelSelect(), "error")

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("level=error")),
    )
  })

  it("re-queries with a component filter when the component select changes", async () => {
    const user = userEvent.setup()
    wireApi({ metrics: metrics(), logs: () => ({ entries: [], total: 0 }) })
    renderPage()

    await screen.findByText("Log Search")
    await user.selectOptions(componentSelect(), "orchestrator")

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("component=orchestrator")),
    )
  })

  it("re-queries with a message search term and a task id filter", async () => {
    const user = userEvent.setup()
    wireApi({ metrics: metrics(), logs: () => ({ entries: [], total: 0 }) })
    renderPage()

    await screen.findByText("Log Search")
    await user.type(searchInput(), "boom")
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("q=boom")),
    )

    await user.type(taskIdInput(), "task-99")
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("task_id=task-99")),
    )
  })

  it("does not render the pager when total is at or below the page limit", async () => {
    wireApi({
      metrics: metrics(),
      logs: () => ({ entries: [logEntry({ id: "only" })], total: 20 }),
    })
    renderPage()

    const panel = (await screen.findByText("Log Search")).closest("div") as HTMLElement
    await within(panel).findByText("20 results")
    // total (20) is not > limit (20) → no Prev/Next.
    expect(within(panel).queryByRole("button", { name: "Prev" })).not.toBeInTheDocument()
    expect(within(panel).queryByRole("button", { name: "Next" })).not.toBeInTheDocument()
  })

  it("paginates: Prev disabled on page 1, Next advances the offset and page label", async () => {
    const user = userEvent.setup()
    // total 45 over a limit of 20 → 3 pages; Next advances offset by 20 each time.
    wireApi({
      metrics: metrics(),
      logs: (path: string) => {
        const offset = Number(new URL(`http://x${path}`).searchParams.get("offset"))
        return { entries: [logEntry({ id: `o-${offset}`, message: `row at ${offset}` })], total: 45 }
      },
    })
    renderPage()

    const panel = (await screen.findByText("Log Search")).closest("div") as HTMLElement
    const p = within(panel)

    // Page 1: Prev disabled, label "Page 1 of 3".
    const prev = await p.findByRole("button", { name: "Prev" })
    const next = p.getByRole("button", { name: "Next" })
    expect(prev).toBeDisabled()
    expect(p.getByText("Page 1 of 3")).toBeInTheDocument()
    expect(next).toBeEnabled()

    // Next → offset 20 → "Page 2 of 3", Prev now enabled.
    await user.click(next)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("offset=20")))
    await waitFor(() => expect(p.getByText("Page 2 of 3")).toBeInTheDocument())
    expect(p.getByRole("button", { name: "Prev" })).toBeEnabled()

    // Next again → offset 40 → "Page 3 of 3", Next disabled (last page).
    await user.click(p.getByRole("button", { name: "Next" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("offset=40")))
    await waitFor(() => expect(p.getByText("Page 3 of 3")).toBeInTheDocument())
    expect(p.getByRole("button", { name: "Next" })).toBeDisabled()

    // Prev → back to offset 20 → "Page 2 of 3".
    await user.click(p.getByRole("button", { name: "Prev" }))
    await waitFor(() => expect(p.getByText("Page 2 of 3")).toBeInTheDocument())
  })
})
