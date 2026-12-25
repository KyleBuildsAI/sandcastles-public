/**
 * Events - system-log viewer route component coverage.
 *
 * Events is a react-router route page (it renders <Link to="/tasks/:id">, so it
 * needs a router) that fans out two react-query reads through `apiFetch`:
 *   - logs query        → GET /v1/logs?<filters>   (the event feed + total)
 *   - components query   → GET /v1/logs/components  (the component <select>)
 *
 * All local state is plain useState (no useParams/useNavigate/useSearchParams),
 * so a bare MemoryRouter is enough to satisfy the <Link>.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path. The logs branch parses
 *     the query string so a test can assert the emitted filter params (level,
 *     component, q, task_id, from, to, limit, offset) and shape the response.
 *   - A REAL retry-disabled QueryClientProvider backs useQuery.
 *
 * Branch surface exercised:
 *   - Header: "Loading…" before data, then "<n> events"/"1 event" + page label.
 *   - Auto-refresh checkbox toggles the spinning icon class.
 *   - Filter bar: level select, component select (populated from the components
 *     query), search input → `q`, task-id input → `task_id`, each resetting page.
 *   - Time presets 1h/24h/7d/30d → `from` only; "all" → neither from nor to;
 *     "custom" → reveals the datetime inputs and emits from/to from them.
 *   - Reset button clears every filter back to defaults (24h).
 *   - Feed: LoadingOrEmpty loading / empty (+ Reset) / populated branches.
 *   - Rows: time stamp, level badge (known color + unknown fallback), component
 *     badge, truncated message, task_id slice(0,8); error rows get the red bg.
 *   - Expand toggle → full timestamp, task <Link href>, subtask line, metadata
 *     <pre> (and the no-metadata / no-subtask / no-task_id branches).
 *   - Pager: hidden when total <= limit; Prev disabled at page 0, Next advances
 *     and clamps, page label math, offset re-query.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Events" and lib gains one extra "../".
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
import Events from "../Events"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface LogEntry {
  id: string
  level: string
  component: string
  message: string
  task_id: string | null
  subtask_id: string | null
  metadata: Record<string, unknown>
  created_at: string
}

function entry(over: Partial<LogEntry> = {}): LogEntry {
  return {
    id: "e-1",
    level: "info",
    component: "orchestrator",
    message: "Picked up a new task from the queue",
    task_id: null,
    subtask_id: null,
    metadata: {},
    created_at: "2026-05-01T18:30:00.000Z",
    ...over,
  }
}

interface ComponentInfo {
  name: string
  count: number
}

interface WireOpts {
  /** logs payload, or undefined to leave the query unresolved-as-undefined. */
  logs?: { entries: LogEntry[]; total: number }
  components?: ComponentInfo[]
  /** capture sink for the parsed /v1/logs query params, per call. */
  capture?: URLSearchParams[]
}

/** Route apiFetch by path. The /v1/logs branch records the parsed query params
 *  into `opts.capture` (when provided) so a test can assert emitted filters. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path.startsWith("/v1/logs/components")) {
      return Promise.resolve({ components: opts.components ?? [] })
    }
    if (path.startsWith("/v1/logs?")) {
      const qs = path.slice(path.indexOf("?") + 1)
      opts.capture?.push(new URLSearchParams(qs))
      return Promise.resolve(opts.logs ?? { entries: [], total: 0 })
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
      <MemoryRouter initialEntries={["/events"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Events />, { wrapper })
  return { client, ...utils }
}

/** The latest captured /v1/logs query params (waits for at least one call). */
async function lastLogsParams(capture: URLSearchParams[]): Promise<URLSearchParams> {
  await waitFor(() => expect(capture.length).toBeGreaterThan(0))
  return capture[capture.length - 1]
}

const levelSelect = () => screen.getAllByRole("combobox")[0]
const componentSelect = () => screen.getAllByRole("combobox")[1]
const searchInput = () => screen.getByPlaceholderText("Search messages...") as HTMLInputElement
const taskIdInput = () => screen.getByPlaceholderText("Task ID...") as HTMLInputElement
const resetButton = () => screen.getByRole("button", { name: "Reset" })

// The page recomputes `from` from Date.now() on every render and threads it into
// the react-query key. With a live clock that key changes each render → infinite
// refetch loop, so `data` never settles and the page is stuck on "Loading…".
// Freezing Date.now() (the constructor stays real so created_at parsing/locale
// formatting are unaffected) makes the key stable and lets the query resolve.
const FIXED_NOW = new Date("2026-05-28T12:00:00.000Z").getTime()

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  vi.spyOn(Date, "now").mockReturnValue(FIXED_NOW)
  wireApi()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Static chrome + header counter ───────────────────────────────────────────

describe("Events - shell + header", () => {
  it("renders the heading and the auto-refresh control", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "System Events" })).toBeInTheDocument()
    expect(screen.getByText("Auto-refresh (5s)")).toBeInTheDocument()
  })

  it("shows 'Loading…' in the header before the logs query resolves", () => {
    // Pin the logs query so `data` stays undefined for the synchronous first paint.
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    renderPage()
    // While pending, "Loading…" shows in BOTH the header counter and the feed
    // (LoadingOrEmpty). The header copy is the first occurrence.
    const loaders = screen.getAllByText("Loading…")
    expect(loaders.length).toBeGreaterThanOrEqual(1)
    // The header counter sits inside a text-zinc-500 <span>.
    expect(loaders.some((el) => el.tagName === "SPAN")).toBe(true)
  })

  it("renders the plural 'events' counter + page label once data loads", async () => {
    wireApi({ logs: { entries: [entry()], total: 5 } })
    renderPage()
    // total 5 → "5 events · Page 1 of 1".
    expect(await screen.findByText("5 events · Page 1 of 1")).toBeInTheDocument()
  })

  it("uses the singular 'event' label when exactly one event total", async () => {
    wireApi({ logs: { entries: [entry()], total: 1 } })
    renderPage()
    expect(await screen.findByText("1 event · Page 1 of 1")).toBeInTheDocument()
  })

  it("toggles the auto-refresh checkbox and spins the refresh icon", async () => {
    const user = userEvent.setup()
    renderPage()
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    // Spinner class absent while off.
    expect(document.querySelector(".animate-spin")).toBeNull()

    await user.click(checkbox)
    expect(checkbox.checked).toBe(true)
    expect(document.querySelector(".animate-spin")).not.toBeNull()
  })
})

// ── Default query shape ──────────────────────────────────────────────────────

describe("Events - default query", () => {
  it("requests /v1/logs/components and a 24h-windowed first page on mount", async () => {
    const capture: URLSearchParams[] = []
    wireApi({ capture })
    renderPage()

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/logs/components"))
    const params = await lastLogsParams(capture)
    // Defaults: no level/component/q/task_id; 24h preset → `from` present, no `to`.
    expect(params.get("level")).toBeNull()
    expect(params.get("component")).toBeNull()
    expect(params.get("q")).toBeNull()
    expect(params.get("task_id")).toBeNull()
    expect(params.get("from")).toBeTruthy()
    expect(params.get("to")).toBeNull()
    expect(params.get("limit")).toBe("50")
    expect(params.get("offset")).toBe("0")
  })
})

// ── Feed: loading / empty / populated ────────────────────────────────────────

describe("Events - feed states", () => {
  it("shows the LoadingOrEmpty loading branch while the feed query is loading", () => {
    apiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith("/v1/logs/components")) return Promise.resolve({ components: [] })
      return new Promise(() => {}) // logs never resolves → isLoading stays true
    })
    renderPage()
    // The feed's LoadingOrEmpty renders its own pulsing "Loading…" div; the
    // header also shows one, so scope to the animate-pulse feed element.
    const feedLoader = document.querySelector(".animate-pulse")
    expect(feedLoader).not.toBeNull()
    expect(feedLoader?.textContent).toBe("Loading…")
  })

  it("renders the empty branch with a Reset button when there are no entries", async () => {
    wireApi({ logs: { entries: [], total: 0 } })
    renderPage()
    expect(await screen.findByText("No events match these filters.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reset filters" })).toBeInTheDocument()
  })

  it("resets all filters when the empty-state Reset filters button is clicked", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [], total: 0 }, capture })
    renderPage()

    // Apply an error+search filter first.
    await user.selectOptions(levelSelect(), "error")
    await user.type(searchInput(), "boom")
    await waitFor(() => {
      const p = capture[capture.length - 1]
      return expect(p.get("level")).toBe("error")
    })

    await user.click(screen.getByRole("button", { name: "Reset filters" }))

    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("level")).toBeNull()
      expect(p.get("q")).toBeNull()
    })
    // Selects/inputs are visually back to defaults.
    expect((levelSelect() as HTMLSelectElement).value).toBe("")
    expect(searchInput().value).toBe("")
  })

  it("renders a row per entry with time, level + component badges, and message", async () => {
    wireApi({
      logs: {
        entries: [
          entry({ id: "row-1", level: "info", component: "orchestrator", message: "Started worker pool" }),
          entry({ id: "row-2", level: "debug", component: "scheduler", message: "Tick at boundary" }),
        ],
        total: 2,
      },
    })
    renderPage()

    expect(await screen.findByText("Started worker pool")).toBeInTheDocument()
    expect(screen.getByText("Tick at boundary")).toBeInTheDocument()
    // Component badges.
    expect(screen.getByText("orchestrator")).toBeInTheDocument()
    expect(screen.getByText("scheduler")).toBeInTheDocument()
    // Level badge text (lowercase in markup; uppercased via CSS class).
    expect(screen.getByText("info")).toBeInTheDocument()
    expect(screen.getByText("debug")).toBeInTheDocument()
    // Time cell carries the title=fullTimestamp attribute.
    const time = new Date("2026-05-01T18:30:00.000Z").toLocaleTimeString()
    const full = new Date("2026-05-01T18:30:00.000Z").toLocaleString()
    const timeCells = screen.getAllByText(time)
    expect(timeCells[0]).toHaveAttribute("title", full)
  })
})

// ── Level badge colours + error row highlight ────────────────────────────────

describe("Events - level styling", () => {
  it("applies the mapped colour per known level and the zinc fallback for unknown", async () => {
    wireApi({
      logs: {
        entries: [
          entry({ id: "l-err", level: "error", message: "err msg" }),
          entry({ id: "l-warn", level: "warn", message: "warn msg" }),
          entry({ id: "l-info", level: "info", message: "info msg" }),
          entry({ id: "l-debug", level: "debug", message: "debug msg" }),
          entry({ id: "l-trace", level: "trace", message: "trace msg" }),
        ],
        total: 5,
      },
    })
    renderPage()

    await screen.findByText("err msg")
    expect(screen.getByText("error").className).toContain("text-red-400")
    expect(screen.getByText("warn").className).toContain("text-yellow-400")
    expect(screen.getByText("info").className).toContain("text-blue-400")
    expect(screen.getByText("debug").className).toContain("text-zinc-500")
    // Unmapped level → fallback.
    expect(screen.getByText("trace").className).toContain("bg-zinc-700")
  })

  it("highlights error rows with the red row background", async () => {
    wireApi({
      logs: {
        entries: [entry({ id: "redrow", level: "error", message: "Critical failure detected" })],
        total: 1,
      },
    })
    renderPage()

    const msg = await screen.findByText("Critical failure detected")
    const rowButton = msg.closest("button") as HTMLElement
    expect(rowButton.className).toContain("bg-red-500/5")
  })

  it("shows the truncated task id badge on the collapsed row when task_id is set", async () => {
    wireApi({
      logs: {
        entries: [entry({ id: "tk", message: "Has a task", task_id: "abcdef0123456789" })],
        total: 1,
      },
    })
    renderPage()

    await screen.findByText("Has a task")
    // task_id.slice(0,8) + "..." on the collapsed row.
    expect(screen.getByText("abcdef01...")).toBeInTheDocument()
  })
})

// ── Expand / collapse a row ──────────────────────────────────────────────────

describe("Events - row expansion", () => {
  it("expands a row to show the full timestamp, task link, subtask, and metadata", async () => {
    const user = userEvent.setup()
    wireApi({
      logs: {
        entries: [
          entry({
            id: "exp-1",
            message: "Detailed event",
            task_id: "11112222deadbeef",
            subtask_id: "sub-77",
            metadata: { attempt: 3, reason: "retry" },
          }),
        ],
        total: 1,
      },
    })
    renderPage()

    const rowButton = (await screen.findByText("Detailed event")).closest("button") as HTMLElement
    // Collapsed: no metadata block yet.
    expect(screen.queryByText("Metadata")).not.toBeInTheDocument()

    await user.click(rowButton)

    // Full timestamp line.
    const full = new Date("2026-05-01T18:30:00.000Z").toLocaleString()
    expect(screen.getByText(`Full timestamp: ${full}`)).toBeInTheDocument()
    // Task link points at the detail route and shows the full id.
    const link = screen.getByRole("link", { name: /View task/ })
    expect(link).toHaveAttribute("href", "/tasks/11112222deadbeef")
    expect(screen.getByText("11112222deadbeef")).toBeInTheDocument()
    // Subtask line.
    expect(screen.getByText("sub-77")).toBeInTheDocument()
    // Metadata <pre> contains the serialized JSON.
    const pre = document.querySelector("pre") as HTMLElement
    expect(pre).toBeInTheDocument()
    expect(pre.textContent).toContain("\"attempt\": 3")
    expect(pre.textContent).toContain("\"reason\": \"retry\"")

    // Collapse again → metadata block disappears.
    await user.click(rowButton)
    await waitFor(() => expect(screen.queryByText("Metadata")).not.toBeInTheDocument())
  })

  it("omits the task link, subtask line, and metadata block when those fields are empty", async () => {
    const user = userEvent.setup()
    wireApi({
      logs: {
        entries: [
          entry({ id: "exp-bare", message: "Bare event", task_id: null, subtask_id: null, metadata: {} }),
        ],
        total: 1,
      },
    })
    renderPage()

    const rowButton = (await screen.findByText("Bare event")).closest("button") as HTMLElement
    await user.click(rowButton)

    // Full timestamp still shows...
    const full = new Date("2026-05-01T18:30:00.000Z").toLocaleString()
    expect(screen.getByText(`Full timestamp: ${full}`)).toBeInTheDocument()
    // ...but no task link, no subtask, no metadata.
    expect(screen.queryByRole("link", { name: /View task/ })).not.toBeInTheDocument()
    expect(screen.queryByText("Metadata")).not.toBeInTheDocument()
    expect(document.querySelector("pre")).toBeNull()
  })
})

// ── Filter wiring → emitted query params ─────────────────────────────────────

describe("Events - filters", () => {
  it("emits the chosen level and resets to offset 0", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.selectOptions(levelSelect(), "error")
    const params = await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("level")).toBe("error")
      return p
    })
    expect(params.get("offset")).toBe("0")
  })

  it("populates the component <select> from the components query and emits the choice", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({
      logs: { entries: [entry()], total: 1 },
      components: [
        { name: "orchestrator", count: 12 },
        { name: "scheduler", count: 4 },
      ],
      capture,
    })
    renderPage()

    // Option labels include the count: "orchestrator (12)".
    await waitFor(() => expect(within(componentSelect()).getByText("orchestrator (12)")).toBeInTheDocument())
    expect(within(componentSelect()).getByText("scheduler (4)")).toBeInTheDocument()

    await user.selectOptions(componentSelect(), "scheduler")
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("component")).toBe("scheduler")
    })
  })

  it("emits the search text as the `q` param", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.type(searchInput(), "timeout")
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("q")).toBe("timeout")
    })
  })

  it("emits the task-id input as the `task_id` param", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.type(taskIdInput(), "task-xyz")
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("task_id")).toBe("task-xyz")
    })
  })

  it("resets every filter via the top Reset button", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.selectOptions(levelSelect(), "warn")
    await user.type(taskIdInput(), "tt")
    await waitFor(() => expect(capture[capture.length - 1].get("level")).toBe("warn"))

    await user.click(resetButton())

    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("level")).toBeNull()
      expect(p.get("task_id")).toBeNull()
      // Back to the 24h default → `from` present.
      expect(p.get("from")).toBeTruthy()
    })
    expect((levelSelect() as HTMLSelectElement).value).toBe("")
    expect(taskIdInput().value).toBe("")
  })
})

// ── Time presets ─────────────────────────────────────────────────────────────

describe("Events - time presets", () => {
  it("drops both from and to when the 'all' preset is selected", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.click(screen.getByRole("button", { name: "all" }))
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("from")).toBeNull()
      expect(p.get("to")).toBeNull()
    })
  })

  it("highlights the active preset and emits only `from` for the 7d window", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    const sevenDay = screen.getByRole("button", { name: "7d" })
    await user.click(sevenDay)
    // Active preset gets the blue pill class.
    await waitFor(() => expect(sevenDay.className).toContain("bg-blue-600"))
    const p = capture[capture.length - 1]
    expect(p.get("from")).toBeTruthy()
    expect(p.get("to")).toBeNull()
  })

  it("reveals the datetime inputs in custom mode and emits from/to from them", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    // No datetime-local inputs until custom is chosen.
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull()

    await user.click(screen.getByRole("button", { name: "custom" }))
    const dtInputs = document.querySelectorAll('input[type="datetime-local"]')
    expect(dtInputs).toHaveLength(2)

    // Custom mode with empty bounds → from/to both undefined (dropped).
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("from")).toBeNull()
      expect(p.get("to")).toBeNull()
    })

    // Fill both bounds → ISO from/to emitted.
    const fromInput = dtInputs[0] as HTMLInputElement
    const toInput = dtInputs[1] as HTMLInputElement
    await user.type(fromInput, "2026-05-01T00:00")
    await user.type(toInput, "2026-05-02T00:00")

    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("from")).toBe(new Date("2026-05-01T00:00").toISOString())
      expect(p.get("to")).toBe(new Date("2026-05-02T00:00").toISOString())
    })
  })

  it("covers the 1h and 30d presets (each emits a `from` window)", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 1 }, capture })
    renderPage()

    await user.click(screen.getByRole("button", { name: "1h" }))
    await waitFor(() => expect(capture[capture.length - 1].get("from")).toBeTruthy())

    await user.click(screen.getByRole("button", { name: "30d" }))
    await waitFor(() => {
      const p = capture[capture.length - 1]
      expect(p.get("from")).toBeTruthy()
      expect(p.get("to")).toBeNull()
    })
  })
})

// ── Pagination ───────────────────────────────────────────────────────────────

describe("Events - pagination", () => {
  it("hides the pager when total fits in one page", async () => {
    wireApi({ logs: { entries: [entry()], total: 10 } })
    renderPage()
    await screen.findByText("Picked up a new task from the queue")
    // total (10) <= limit (50) → no Prev/Next.
    expect(screen.queryByRole("button", { name: "Prev" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument()
  })

  it("disables Prev on the first page and enables Next when more pages exist", async () => {
    wireApi({ logs: { entries: [entry()], total: 120 } })
    renderPage()
    await screen.findByText("Picked up a new task from the queue")

    const prev = screen.getByRole("button", { name: "Prev" })
    const next = screen.getByRole("button", { name: "Next" })
    expect(prev).toBeDisabled()
    expect(next).toBeEnabled()
    // total 120 / 50 → 3 pages.
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument()
  })

  it("advances with Next (offset re-query + label) and clamps back with Prev", async () => {
    const user = userEvent.setup()
    const capture: URLSearchParams[] = []
    wireApi({ logs: { entries: [entry()], total: 120 }, capture })
    renderPage()
    await screen.findByText("Picked up a new task from the queue")

    await user.click(screen.getByRole("button", { name: "Next" }))
    await waitFor(() => expect(capture[capture.length - 1].get("offset")).toBe("50"))
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Prev" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "Prev" }))
    await waitFor(() => expect(capture[capture.length - 1].get("offset")).toBe("0"))
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument()
  })

  it("disables Next on the last page", async () => {
    const user = userEvent.setup()
    wireApi({ logs: { entries: [entry()], total: 120 } })
    renderPage()
    await screen.findByText("Picked up a new task from the queue")

    // Page1→2→3 (last). On page 3, offset 100 + 50 >= 120 → Next disabled.
    await user.click(screen.getByRole("button", { name: "Next" }))
    await user.click(screen.getByRole("button", { name: "Next" }))
    await waitFor(() => expect(screen.getByText("Page 3 of 3")).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled()
  })
})
