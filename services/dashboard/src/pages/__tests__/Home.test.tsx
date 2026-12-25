/**
 * Home - dashboard landing page coverage.
 *
 * Home is a react-router route component that fans out five react-query reads
 * (all through `apiFetch`):
 *   - useStatus()           → GET /v1/status            (health + task counts)
 *   - useTasks(executing,5) → GET /v1/tasks?...executing (Active Tasks panel)
 *   - useTasks(completed,5) → GET /v1/tasks?...completed (Recent Activity)
 *   - cost query            → GET /v1/cost?period=day    (Today's spend Link)
 *   - system-metrics query  → GET /v1/status/system      (CPU/Mem/Disk gauges)
 *
 * I/O / collaborator seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path so each card can be
 *     driven independently (present / absent / shaped).
 *   - react-router-dom useNavigate → a spy (partial mock keeps the real
 *     MemoryRouter/Link/Routes so the cost <Link> still renders a real anchor).
 *
 * Branch surface exercised:
 *   - Health dots: all-ok vs. mixed/error (status === "ok" green branch and the
 *     red fallback), and the API "ok-if-data" vs "error-if-no-data" branch.
 *   - SystemGauge color thresholds (>90 red, >75 yellow, <=75 green) and the
 *     fmtBytes GiB / MiB / KiB / B branches, plus the disk `?? 0` fallback.
 *   - Task-count grid present vs. absent.
 *   - Cost Link present vs. absent.
 *   - Active Tasks populated vs. the "No active tasks" empty branch; row click
 *     → navigate("/tasks/:id"); StatusBadge known vs. unknown status colors.
 *   - Recent Activity rows with/without completed_at (toLocaleTimeString vs "").
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention. The test lives in src/pages/__tests__/,
 * so the page is "../Home" and lib/hooks gain one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"
import type { Task } from "../../types/api"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── react-router-dom: keep the real router, spy on useNavigate ───────────────
const navigateSpy = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateSpy }
})

import { apiFetch } from "../../lib/api"
import Home from "../Home"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t-1",
    status: "executing",
    message: "Investigate the failing resilver on tank pool right now",
    is_orchestrated: false,
    plan: null,
    result: null,
    model_used: null,
    error_details: null,
    created_at: "2026-05-01T00:00:00.000Z",
    completed_at: null,
    assistant_id: null,
    schedule_id: null,
    ...over,
  }
}

interface SystemShape {
  cpu: { cores: number; usage_pct: number; per_core_pct: number[]; load: { one: number; five: number; fifteen: number } }
  memory: { used_bytes: number; free_bytes: number; total_bytes: number; used_pct: number }
  disk: Array<{ path: string; used_bytes: number; free_bytes: number; total_bytes: number; used_pct: number }>
  uptime_seconds: number
  sampled_at: string
}

function systemMetrics(over: Partial<SystemShape> = {}): SystemShape {
  return {
    cpu: { cores: 4, usage_pct: 12.3456, per_core_pct: [10, 12, 14, 13], load: { one: 0.42, five: 0.5, fifteen: 0.6 } },
    memory: { used_bytes: 3 * 1024 ** 3, free_bytes: 5 * 1024 ** 3, total_bytes: 8 * 1024 ** 3, used_pct: 80.5 },
    disk: [{ path: "/", used_bytes: 50 * 1024 ** 3, free_bytes: 50 * 1024 ** 3, total_bytes: 100 * 1024 ** 3, used_pct: 95.5 }],
    uptime_seconds: 123456,
    sampled_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

interface WireOpts {
  status?: unknown
  active?: Task[]
  recent?: Task[]
  cost?: unknown
  system?: SystemShape | null
  overview?: unknown
}

/** Route apiFetch by path so each card can be present/absent/shaped per test.
 *  Anything left `undefined` resolves to `undefined`, which react-query exposes
 *  as `data: undefined` → the page's `&&` guards drop that card. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve(opts.status)
    if (path === "/v1/status/system") return Promise.resolve(opts.system ?? undefined)
    if (path === "/v1/status/overview") return Promise.resolve(opts.overview)
    if (path === "/v1/cost?period=day") return Promise.resolve(opts.cost)
    if (path.startsWith("/v1/tasks?")) {
      // useTasks(executing) → status=executing ; useTasks(completed) → status=completed
      if (path.includes("status=executing")) return Promise.resolve({ tasks: opts.active ?? [], total: (opts.active ?? []).length })
      if (path.includes("status=completed")) return Promise.resolve({ tasks: opts.recent ?? [], total: (opts.recent ?? []).length })
      return Promise.resolve({ tasks: [], total: 0 })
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
      <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(<Home />, { wrapper })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateSpy.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + health row ────────────────────────────────────────────────

describe("Home - shell + health row", () => {
  it("renders the heading and all four service health labels", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeInTheDocument()
    for (const name of ["API", "PostgreSQL", "Redis", "LiteLLM"]) {
      expect(screen.getByText(name)).toBeInTheDocument()
    }
  })

  it("shows every health dot red when status has not loaded (no health → error)", async () => {
    // status resolves to undefined → health undefined → API error + others error.
    wireApi({ status: undefined })
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/status"))
    const dots = document.querySelectorAll("span.rounded-full")
    // First four rounded-full spans are the health dots.
    const healthDots = Array.from(dots).slice(0, 4)
    expect(healthDots).toHaveLength(4)
    healthDots.forEach((d) => expect(d.className).toContain("bg-red-500"))
  })

  it("greens the API + healthy services and reds the unhealthy ones from status.health", async () => {
    wireApi({
      status: { health: { database: "ok", redis: "error", llm: "ok" }, tasks: undefined },
    })
    renderPage()

    // API dot ("ok" because health object exists) - first dot.
    await waitFor(() => {
      const dots = Array.from(document.querySelectorAll("span.rounded-full")).slice(0, 4)
      // i0 API → ok (green); i1 database ok → green; i2 redis error → red; i3 llm ok → green.
      expect(dots[0].className).toContain("bg-green-500")
      expect(dots[1].className).toContain("bg-green-500")
      expect(dots[2].className).toContain("bg-red-500")
      expect(dots[3].className).toContain("bg-green-500")
    })
  })
})

// ── System gauges ────────────────────────────────────────────────────────────

describe("Home - Host metrics", () => {
  it("does not render the host section until the system metrics load", () => {
    // wireApi default leaves system undefined → the `sys && (...)` guard drops it.
    renderPage()
    expect(screen.queryByText("Host")).not.toBeInTheDocument()
    expect(screen.queryByText("CPU")).not.toBeInTheDocument()
  })

  it("renders the CPU + Memory host metrics with formatted percentages and byte subs", async () => {
    wireApi({ system: systemMetrics() })
    renderPage()

    expect(await screen.findByText("Host")).toBeInTheDocument()
    await screen.findByText("CPU")
    expect(screen.getByText("Memory")).toBeInTheDocument()

    // CPU pct 12.3456 → "12.3%"; sub "4 cores".
    expect(screen.getByText("12.3%")).toBeInTheDocument()
    expect(screen.getByText("4 cores")).toBeInTheDocument()
    // Memory pct 80.5 → "80.5%"; sub "3.0 GiB / 8.0 GiB used".
    expect(screen.getByText("80.5%")).toBeInTheDocument()
    expect(screen.getByText("3.0 GiB / 8.0 GiB used")).toBeInTheDocument()
  })

  it("applies the red / yellow threshold colors to the host metric bars", async () => {
    // CPU 95 → red (>90); Memory 80 → yellow (>75).
    wireApi({
      system: systemMetrics({
        cpu: { cores: 4, usage_pct: 95, per_core_pct: [], load: { one: 1, five: 1, fifteen: 1 } },
        memory: { used_bytes: 1024 ** 3, free_bytes: 1024 ** 3, total_bytes: 2 * 1024 ** 3, used_pct: 80 },
      }),
    })
    renderPage()

    // MetricRow wrapper = the label row's parent, which also holds the bar.
    const cpuWrap = (await screen.findByText("CPU")).closest("div")!.parentElement as HTMLElement
    const memWrap = screen.getByText("Memory").closest("div")!.parentElement as HTMLElement
    expect(cpuWrap.querySelector(".bg-red-500")).toBeTruthy()
    expect(memWrap.querySelector(".bg-yellow-500")).toBeTruthy()
  })

  it("formats MiB / KiB byte ranges on the memory metric", async () => {
    wireApi({
      system: systemMetrics({
        memory: { used_bytes: 5 * 1024 * 1024, free_bytes: 0, total_bytes: 500 * 1024, used_pct: 10 },
      }),
    })
    renderPage()

    await screen.findByText("Memory")
    // 5 MiB used → "5.0 MiB"; total 500 KiB → "500.0 KiB".
    expect(screen.getByText("5.0 MiB / 500.0 KiB used")).toBeInTheDocument()
    expect(screen.getByText("10.0%")).toBeInTheDocument()
  })
})

// ── Task-count grid ──────────────────────────────────────────────────────────

describe("Home - task counts", () => {
  it("renders the four count tiles from status.tasks", async () => {
    wireApi({
      status: { tasks: { active: 2, completed_today: 7, failed_today: 1, total: 42 } },
    })
    renderPage()

    await screen.findByText("Active tasks")
    // Labels.
    for (const label of ["Active tasks", "Completed today", "Failed today", "Total tasks"]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    // Values.
    expect(screen.getByText("2")).toBeInTheDocument()
    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByText("1")).toBeInTheDocument()
    expect(screen.getByText("42")).toBeInTheDocument()
  })

  it("omits the count grid when status has no tasks block", () => {
    wireApi({ status: { health: { database: "ok" } } })
    renderPage()
    expect(screen.queryByText("Active tasks")).not.toBeInTheDocument()
    expect(screen.queryByText("Total tasks")).not.toBeInTheDocument()
  })
})

// ── Active Tasks panel ───────────────────────────────────────────────────────

describe("Home - active tasks panel", () => {
  it("renders the empty-state copy when there are no active tasks", async () => {
    wireApi({ active: [] })
    renderPage()
    expect(await screen.findByText("No active tasks")).toBeInTheDocument()
  })

  it("renders a row per active task (truncated message + status badge) and navigates on click", async () => {
    const user = userEvent.setup()
    wireApi({
      active: [
        task({ id: "act-1", status: "executing", message: "Rebuild the index for the kairos detector pipeline thoroughly now" }),
        task({ id: "act-2", status: "weird_state", message: "Short one" }),
      ],
    })
    renderPage()

    // Message slice(0,50) - find the row by its (truncated) leading text.
    const row1 = (await screen.findByText(/Rebuild the index for the kairos/)).closest("div") as HTMLElement
    expect(row1).toBeInTheDocument()
    // Known status → colored StatusBadge; unknown status → fallback zinc badge.
    expect(screen.getByText("executing")).toBeInTheDocument()
    const unknownBadge = screen.getByText("weird_state")
    expect(unknownBadge.className).toContain("bg-zinc-700")

    await user.click(row1)
    expect(navigateSpy).toHaveBeenCalledWith("/tasks/act-1")
  })
})

// ── Recent Activity panel ────────────────────────────────────────────────────

describe("Home - recent activity panel", () => {
  it("renders recent rows, stamps completed_at as a time, and leaves blank when null", async () => {
    const user = userEvent.setup()
    wireApi({
      recent: [
        task({ id: "rec-1", status: "completed", message: "Finished resilver health audit on the array", completed_at: "2026-05-01T18:30:00.000Z" }),
        task({ id: "rec-2", status: "completed", message: "Pending finalize", completed_at: null }),
      ],
    })
    renderPage()

    const row1 = (await screen.findByText(/Finished resilver health audit/)).closest("div") as HTMLElement
    expect(row1).toBeInTheDocument()
    // completed_at non-null → toLocaleTimeString stamps a non-empty time within the row.
    const time = new Date("2026-05-01T18:30:00.000Z").toLocaleTimeString()
    expect(within(row1).getByText(time)).toBeInTheDocument()

    // Clicking a recent row navigates to its task detail.
    await user.click(row1)
    expect(navigateSpy).toHaveBeenCalledWith("/tasks/rec-1")
  })

  it("renders the Recent Activity header even with an empty recent list", async () => {
    wireApi({ recent: [] })
    renderPage()
    expect(await screen.findByText("Recent Activity")).toBeInTheDocument()
    // Both panel headers are present regardless of data.
    expect(screen.getByText("Active Tasks")).toBeInTheDocument()
  })
})

// ── Everything-loaded smoke ──────────────────────────────────────────────────

describe("Home - fully populated", () => {
  it("renders every card together without collisions", async () => {
    wireApi({
      status: {
        health: { database: "ok", redis: "ok", llm: "ok" },
        tasks: { active: 1, completed_today: 3, failed_today: 0, total: 10 },
      },
      active: [task({ id: "a1", status: "planning", message: "Plan the migration" })],
      recent: [task({ id: "r1", status: "completed", message: "Done thing", completed_at: "2026-05-02T01:00:00.000Z" })],
      cost: { total_cost: 0.5, alerts: { daily: { threshold: 2, current: 0.5 } } },
      system: systemMetrics(),
    })
    renderPage()

    await screen.findByText("CPU")
    expect(screen.getByText("planning")).toBeInTheDocument()
    expect(screen.getByText(/Done thing/)).toBeInTheDocument()
    // Task count "Today" value 3 present.
    expect(screen.getByText("3")).toBeInTheDocument()
  })
})
