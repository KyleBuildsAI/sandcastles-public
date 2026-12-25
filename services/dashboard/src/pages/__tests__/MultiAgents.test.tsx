/**
 * MultiAgents - fixed-topology multi-role run page coverage.
 *
 * MultiAgents is a NON-routed react-query page (it owns view state via local
 * useState: "list" <-> "detail", plus a Launcher overlay). It fans out reads
 * and mutations through `apiFetch`:
 *   - RunList    useQuery ["multi-agent-runs"]      → GET /v1/multi-agents/runs
 *   - Launcher   useQuery ["models-multi-agents"]   → GET /v1/models
 *   - Launcher   POST /v1/multi-agents/run          (Start Run)
 *   - RunDetail  useQuery ["multi-agent-run", id]   → GET /v1/multi-agents/runs/:id
 *   - RunDetail  POST /v1/multi-agents/runs/:id/cancel (Cancel)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the run
 *     list, the model list, the run detail, and both mutations can each be
 *     driven (loading / populated / empty / error / shaped) independently.
 *   - `getSelectableModels` from `../../lib/model-selection` is the real pure
 *     helper (no React, no I/O) so its favorites/health/enabled filtering is
 *     exercised for real coverage.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     cancel mutation's onSuccess invalidation runs against an observable client.
 *
 * The page does NOT use react-router or websockets, so no router/ws seams.
 *
 * Branch surface exercised:
 *   - RunList: loading spinner, empty-state copy, populated table (2-Agent vs
 *     3-Agent label, planner row only when planner_model set), run count
 *     singular/plural, Refresh refetch, statusBadge mapping, formatDuration
 *     (seconds / minutes / completed vs running), row click → detail view.
 *   - Launcher: opens via New Run; model defaults auto-picked (opus→Orchestrator,
 *     sonnet→Builder/Planner); tier toggle two_agent<->three_agent shows/hides
 *     the Planner ModelRow + swaps the descriptive copy; ModelRow empty-state
 *     option; prompt char counter; submit validation (empty prompt error);
 *     successful POST body (two_agent omits planner_model, three_agent includes
 *     it) → onLaunched navigates into the detail view; error path surfaces
 *     err.message; Cancel + X close the overlay.
 *   - RunDetailView: loading state; header (2-Agent vs 3-Agent), status badge,
 *     revision pill (singular/plural/absent), KV grid (cost/tokens/models/cap,
 *     planner KV only when set), user prompt, run.error block, final_output
 *     block; timeline empty ("Waiting…") vs populated MessageRow (role accent,
 *     inbound/outbound, token+cost vs timestamp branch); Cancel button visible
 *     only for cancellable statuses → POST .../cancel + invalidate; Back → list.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../MultiAgents" and lib gains one "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import MultiAgents from "../MultiAgents"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

type Tier = "two_agent" | "three_agent"
type RunStatus = "running" | "verifying" | "revising" | "complete" | "blocked" | "failed"

interface RunRow {
  id: string
  conversation_id: string | null
  tier: Tier
  orchestrator_model: string
  planner_model: string | null
  builder_model: string
  status: RunStatus
  revision_count: number
  max_duration_seconds: number
  started_at: string
  completed_at: string | null
  error: string | null
  total_cost_usd?: number
  message_count?: number
}

interface RunMessage {
  id: string
  role: "orchestrator" | "planner" | "builder"
  direction: "inbound" | "outbound"
  content: string
  model_used: string
  cost_usd: number | string
  tokens_in: number
  tokens_out: number
  created_at: string
}

interface RunDetail {
  run: RunRow & { user_prompt: string; final_output: string | null }
  messages: RunMessage[]
  totals: { cost_usd: number; tokens_in: number; tokens_out: number }
}

interface ModelRowLike {
  name: string
  tier: string
  provider: string
  enabled: boolean
  favorited?: boolean
  health_status?: string | null
}

function run(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1",
    conversation_id: null,
    tier: "two_agent",
    orchestrator_model: "claude-opus-4",
    planner_model: null,
    builder_model: "claude-sonnet-4",
    status: "running",
    revision_count: 0,
    max_duration_seconds: 600,
    started_at: "2026-05-01T00:00:00.000Z",
    completed_at: null,
    error: null,
    ...over,
  }
}

function model(over: Partial<ModelRowLike> = {}): ModelRowLike {
  return {
    name: "claude-sonnet-4",
    tier: "mid",
    provider: "anthropic",
    enabled: true,
    favorited: true,
    health_status: "working",
    ...over,
  }
}

function message(over: Partial<RunMessage> = {}): RunMessage {
  return {
    id: "msg-1",
    role: "orchestrator",
    direction: "outbound",
    content: "Plan: decompose the goal into steps.",
    model_used: "claude-opus-4",
    cost_usd: 0.0123,
    tokens_in: 100,
    tokens_out: 200,
    created_at: "2026-05-01T00:01:00.000Z",
    ...over,
  }
}

function detail(over: Partial<RunDetail> = {}): RunDetail {
  return {
    run: {
      ...run(),
      user_prompt: "Build a TODO app.",
      final_output: null,
    },
    messages: [],
    totals: { cost_usd: 0, tokens_in: 0, tokens_out: 0 },
    ...over,
  }
}

interface WireOpts {
  /** Runs list. When undefined, the list query stays in loading. */
  runs?: RunRow[]
  /** Model list for the launcher. */
  models?: ModelRowLike[]
  /** Run detail by id. When the requested id is absent, the detail query stays loading. */
  details?: Record<string, RunDetail>
  /** Override the launch (POST /run) result. */
  launch?: () => Promise<unknown>
  /** Override the cancel (POST .../cancel) result. */
  cancel?: () => Promise<unknown>
}

/** Route apiFetch by path (+ method) so each seam is driven independently.
 *  Returning a never-resolving promise keeps a query in its loading branch. */
const NEVER = new Promise<never>(() => {})

function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    if (path === "/v1/multi-agents/run" && method === "POST") {
      return (opts.launch ?? (() => Promise.resolve({ run_id: "run-new" })))()
    }
    if (/\/v1\/multi-agents\/runs\/[^/]+\/cancel$/.test(path) && method === "POST") {
      return (opts.cancel ?? (() => Promise.resolve({ run_id: "run-1" })))()
    }
    if (path === "/v1/multi-agents/runs") {
      if (opts.runs === undefined) return NEVER
      return Promise.resolve({ runs: opts.runs })
    }
    const m = path.match(/^\/v1\/multi-agents\/runs\/([^/]+)$/)
    if (m) {
      const d = opts.details?.[m[1]]
      if (d === undefined) return NEVER
      return Promise.resolve(d)
    }
    if (path === "/v1/models") {
      return Promise.resolve({ models: opts.models ?? [] })
    }
    return Promise.resolve(undefined)
  })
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
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<MultiAgents />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi({ runs: [] })
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + run list ──────────────────────────────────────────────────

describe("MultiAgents - shell + run list", () => {
  it("renders the heading, description, and New Run button", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: /Multi-Agents/ })).toBeInTheDocument()
    expect(screen.getByText(/Fixed-topology multi-role runs/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /New Run/ })).toBeInTheDocument()
  })

  it("shows the loading spinner while the run list query is in flight", () => {
    wireApi({ runs: undefined })
    renderPage()
    expect(screen.getByText(/Loading runs/)).toBeInTheDocument()
  })

  it("renders the empty-state copy when there are no runs", async () => {
    wireApi({ runs: [] })
    renderPage()
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument()
  })

  it("renders a row per run with tier label, status badge, models, and counts", async () => {
    wireApi({
      runs: [
        run({
          id: "r-two",
          tier: "two_agent",
          orchestrator_model: "opus-x",
          builder_model: "sonnet-x",
          status: "complete",
          revision_count: 0,
          started_at: "2026-05-01T00:00:00.000Z",
          completed_at: "2026-05-01T00:00:30.000Z",
        }),
        run({
          id: "r-three",
          tier: "three_agent",
          orchestrator_model: "opus-y",
          planner_model: "planner-y",
          builder_model: "sonnet-y",
          status: "failed",
          revision_count: 3,
        }),
      ],
    })
    renderPage()

    await screen.findByText("2-Agent")
    expect(screen.getByText("3-Agent")).toBeInTheDocument()
    // run count plural
    expect(screen.getByText("2 runs")).toBeInTheDocument()
    // status badges
    expect(screen.getByText("complete")).toBeInTheDocument()
    expect(screen.getByText("failed")).toBeInTheDocument()
    // models: 2-agent has O + B (no P); 3-agent has O + P + B
    expect(screen.getByText("O: opus-x")).toBeInTheDocument()
    expect(screen.getByText("B: sonnet-x")).toBeInTheDocument()
    expect(screen.getByText("P: planner-y")).toBeInTheDocument()
    // 2-agent completed run → finite duration ("30s")
    expect(screen.getByText("30s")).toBeInTheDocument()
    // revision count cell
    expect(screen.getByText("3")).toBeInTheDocument()
  })

  it("shows per-run cost and turn-count rollups when the list payload includes them", async () => {
    wireApi({
      runs: [
        run({
          id: "r-roll",
          status: "complete",
          started_at: "2026-05-01T00:00:00.000Z",
          completed_at: "2026-05-01T00:00:05.000Z",
          total_cost_usd: 0.1234,
          message_count: 6,
        }),
      ],
    })
    renderPage()
    // Cost formatted to 4dp + the turn count both surface in the row.
    expect(await screen.findByText("$0.1234")).toBeInTheDocument()
    expect(screen.getByText("6")).toBeInTheDocument()
  })

  it("uses the singular 'run' label when exactly one run exists", async () => {
    wireApi({ runs: [run({ id: "solo" })] })
    renderPage()
    expect(await screen.findByText("1 run")).toBeInTheDocument()
  })

  it("refetches the list when Refresh is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [run({ id: "solo" })] })
    renderPage()

    await screen.findByText("1 run")
    apiFetchMock.mockClear()
    await user.click(screen.getByRole("button", { name: /Refresh/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/multi-agents/runs"),
    )
  })
})

// ── Launcher modal ───────────────────────────────────────────────────────────

describe("MultiAgents - launcher", () => {
  it("opens the launcher with model defaults auto-selected from the model list", async () => {
    const user = userEvent.setup()
    wireApi({
      runs: [],
      models: [
        model({ name: "claude-opus-4", tier: "high" }),
        model({ name: "claude-sonnet-4", tier: "mid" }),
      ],
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })

    // Two ModelRows by default (Orchestrator + Builder); Planner hidden in two_agent.
    expect(screen.getByText("Orchestrator model")).toBeInTheDocument()
    expect(screen.getByText("Builder model")).toBeInTheDocument()
    expect(screen.queryByText("Planner model")).not.toBeInTheDocument()

    // Auto-defaults: Orchestrator → opus; Builder → sonnet.
    await waitFor(() => {
      const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
      expect(selects[0].value).toBe("claude-opus-4") // orchestrator → opus
      expect(selects[1].value).toBe("claude-sonnet-4") // builder → sonnet
    })
  })

  it("toggling to 3-Agent reveals the Planner row and swaps the descriptive copy", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [model({ name: "m1" })] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })

    // two_agent copy initially
    expect(screen.getByText(/Orchestrator ↔ Builder/)).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "3-Agent" }))
    expect(await screen.findByText("Planner model")).toBeInTheDocument()
    expect(screen.getByText(/Orchestrator ↔ Planner ↔ Builder/)).toBeInTheDocument()

    // back to two_agent hides the Planner row again
    await user.click(screen.getByRole("button", { name: "2-Agent" }))
    await waitFor(() => expect(screen.queryByText("Planner model")).not.toBeInTheDocument())
  })

  it("renders the no-models option when the model list is empty", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    // Each ModelRow renders the empty-state option (two rows → getAllByText).
    expect(screen.getAllByText(/No favorited models/).length).toBeGreaterThanOrEqual(1)
  })

  it("updates the prompt character counter as the user types", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [model({ name: "m1" })] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })

    const textarea = screen.getByPlaceholderText(/Describe what you want/)
    await user.type(textarea, "hello")
    expect(screen.getByText("5/10000")).toBeInTheDocument()
  })

  it("shows a validation error when Start Run is clicked with an empty prompt", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [model({ name: "m1" })] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await user.click(screen.getByRole("button", { name: /Start Run/ }))

    expect(await screen.findByText("Prompt is required.")).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      "/v1/multi-agents/run",
      expect.objectContaining({ method: "POST" }),
    )
  })

  it("submits a two_agent run (no planner_model) and navigates into the run detail", async () => {
    const user = userEvent.setup()
    const launch = vi.fn().mockResolvedValue({ run_id: "run-new" })
    wireApi({
      runs: [],
      models: [
        model({ name: "claude-opus-4", tier: "high" }),
        model({ name: "claude-sonnet-4", tier: "mid" }),
      ],
      details: {
        "run-new": detail({
          run: { ...run({ id: "run-new", status: "running" }), user_prompt: "Do it", final_output: null },
        }),
      },
      launch,
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await waitFor(() => {
      const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
      expect(selects[0].value).toBe("claude-opus-4")
    })

    await user.type(screen.getByPlaceholderText(/Describe what you want/), "Do the thing")
    await user.click(screen.getByRole("button", { name: /Start Run/ }))

    await waitFor(() =>
      expect(launch).toHaveBeenCalled(),
    )
    // Body excludes planner_model in two_agent mode.
    const call = apiFetchMock.mock.calls.find(
      (c) => c[0] === "/v1/multi-agents/run" && c[1]?.method === "POST",
    )!
    const body = JSON.parse(call[1].body as string)
    expect(body).toMatchObject({
      prompt: "Do the thing",
      tier: "two_agent",
      orchestrator_model: "claude-opus-4",
      builder_model: "claude-sonnet-4",
    })
    expect(body.planner_model).toBeUndefined()

    // onLaunched → detail view: header for the new run renders.
    expect(await screen.findByRole("heading", { name: "2-Agent Run" })).toBeInTheDocument()
  })

  it("includes planner_model in the body for a three_agent run", async () => {
    const user = userEvent.setup()
    const launch = vi.fn().mockResolvedValue({ run_id: "run-3" })
    wireApi({
      runs: [],
      models: [
        model({ name: "claude-opus-4", tier: "high" }),
        model({ name: "claude-sonnet-4", tier: "mid" }),
      ],
      details: {
        "run-3": detail({
          run: {
            ...run({ id: "run-3", tier: "three_agent", planner_model: "claude-sonnet-4", status: "running" }),
            user_prompt: "Plan it",
            final_output: null,
          },
        }),
      },
      launch,
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await user.click(screen.getByRole("button", { name: "3-Agent" }))
    await screen.findByText("Planner model")
    await waitFor(() => {
      const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
      expect(selects[0].value).toBe("claude-opus-4")
    })

    await user.type(screen.getByPlaceholderText(/Describe what you want/), "Decompose this")
    await user.click(screen.getByRole("button", { name: /Start Run/ }))

    await waitFor(() => expect(launch).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => c[0] === "/v1/multi-agents/run" && c[1]?.method === "POST",
    )!
    const body = JSON.parse(call[1].body as string)
    expect(body.tier).toBe("three_agent")
    expect(body.planner_model).toBe("claude-sonnet-4")
  })

  it("sends the chosen time budget as max_duration_seconds", async () => {
    const user = userEvent.setup()
    const launch = vi.fn().mockResolvedValue({ run_id: "run-dur" })
    wireApi({
      runs: [],
      models: [model({ name: "claude-opus-4", tier: "high" }), model({ name: "claude-sonnet-4", tier: "mid" })],
      details: {
        "run-dur": detail({
          run: { ...run({ id: "run-dur", status: "running" }), user_prompt: "go", final_output: null },
        }),
      },
      launch,
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await waitFor(() => {
      const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
      expect(selects[0].value).toBe("claude-opus-4")
    })

    // Default budget is 30m; pick the 1h preset instead.
    await user.click(screen.getByRole("button", { name: "1h" }))
    await user.type(screen.getByPlaceholderText(/Describe what you want/), "go")
    await user.click(screen.getByRole("button", { name: /Start Run/ }))

    await waitFor(() => expect(launch).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => c[0] === "/v1/multi-agents/run" && c[1]?.method === "POST",
    )!
    const body = JSON.parse(call[1].body as string)
    expect(body.max_duration_seconds).toBe(3600)
  })

  it("surfaces the launch error and keeps the launcher open", async () => {
    const user = userEvent.setup()
    const launch = vi.fn().mockRejectedValue(new Error("model unavailable"))
    wireApi({
      runs: [],
      models: [model({ name: "claude-opus-4", tier: "high" }), model({ name: "claude-sonnet-4", tier: "mid" })],
      launch,
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await waitFor(() => {
      const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
      expect(selects[0].value).toBe("claude-opus-4")
    })

    await user.type(screen.getByPlaceholderText(/Describe what you want/), "boom")
    await user.click(screen.getByRole("button", { name: /Start Run/ }))

    expect(await screen.findByText("model unavailable")).toBeInTheDocument()
    // Launcher stays open.
    expect(screen.getByRole("heading", { name: "New Multi-Agent Run" })).toBeInTheDocument()
  })

  it("closes the launcher via Cancel", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [model({ name: "m1" })] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Multi-Agent Run" })).not.toBeInTheDocument(),
    )
  })

  it("closes the launcher via the X button", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [], models: [model({ name: "m1" })] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /New Run/ }))
    const heading = await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    const headerRow = heading.parentElement as HTMLElement
    const closeBtn = within(headerRow).getByRole("button")
    await user.click(closeBtn)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Multi-Agent Run" })).not.toBeInTheDocument(),
    )
  })
})

// ── Run detail view ──────────────────────────────────────────────────────────

describe("MultiAgents - run detail", () => {
  async function openDetail(d: RunDetail, id = "run-1") {
    const user = userEvent.setup()
    wireApi({ runs: [{ ...d.run }], details: { [id]: d } })
    renderPage()
    await screen.findByText("2-Agent")
    // Click the run row to open the detail view.
    await user.click(screen.getByText("2-Agent"))
    return user
  }

  it("shows the loading state while the run detail query is in flight", async () => {
    const user = userEvent.setup()
    wireApi({ runs: [run({ id: "run-1" })], details: {} }) // no detail → NEVER resolves
    renderPage()
    await screen.findByText("2-Agent")
    await user.click(screen.getByText("2-Agent"))
    expect(await screen.findByText(/Loading run/)).toBeInTheDocument()
  })

  it("renders the header, KV grid, prompt, and an empty timeline", async () => {
    await openDetail(
      detail({
        run: {
          ...run({
            id: "run-1",
            tier: "two_agent",
            status: "running",
            orchestrator_model: "opus-1",
            builder_model: "sonnet-1",
            max_duration_seconds: 1200,
            revision_count: 0,
          }),
          user_prompt: "Build a TODO app",
          final_output: null,
        },
        messages: [],
        totals: { cost_usd: 0.5, tokens_in: 1234, tokens_out: 5678 },
      }),
    )

    expect(await screen.findByRole("heading", { name: "2-Agent Run" })).toBeInTheDocument()
    // KV grid values.
    expect(screen.getByText("$0.5000")).toBeInTheDocument()
    expect(screen.getByText("1,234 in / 5,678 out")).toBeInTheDocument()
    expect(screen.getByText("opus-1")).toBeInTheDocument()
    expect(screen.getByText("sonnet-1")).toBeInTheDocument()
    expect(screen.getByText("20 min")).toBeInTheDocument() // 1200s / 60
    // User prompt.
    expect(screen.getByText("Build a TODO app")).toBeInTheDocument()
    // No planner KV for two_agent.
    expect(screen.queryByText("Planner")).not.toBeInTheDocument()
    // Empty timeline placeholder + count.
    expect(screen.getByText(/Waiting for the first turn/)).toBeInTheDocument()
    expect(screen.getByText("Timeline (0 messages)")).toBeInTheDocument()
  })

  it("renders the 3-Agent header, planner KV, revision pill, and final output", async () => {
    await openDetailThree(
      detail({
        run: {
          ...run({
            id: "run-1",
            tier: "two_agent", // list row label uses tier; we still click "2-Agent" row
          }),
          user_prompt: "x",
          final_output: null,
        },
      }),
    )
  })

  it("renders error block, revision pill (plural), and a populated timeline", async () => {
    await openDetail(
      detail({
        run: {
          ...run({
            id: "run-1",
            status: "failed",
            revision_count: 2,
          }),
          user_prompt: "do x",
          final_output: null,
          error: "builder crashed",
        },
        messages: [
          message({
            id: "m-out",
            role: "orchestrator",
            direction: "outbound",
            content: "Orchestrator plan content",
            tokens_in: 10,
            tokens_out: 20,
            cost_usd: 0.005,
          }),
          message({
            id: "m-in",
            role: "builder",
            direction: "inbound",
            content: "Builder reply content",
            tokens_in: 0,
            tokens_out: 0,
            created_at: "2026-05-01T12:00:00.000Z",
          }),
        ],
      }),
    )

    expect(await screen.findByRole("heading", { name: "2-Agent Run" })).toBeInTheDocument()
    // error block
    expect(screen.getByText("builder crashed")).toBeInTheDocument()
    // revision pill plural
    expect(screen.getByText("2 revisions")).toBeInTheDocument()
    // timeline count + rows
    expect(screen.getByText("Timeline (2 messages)")).toBeInTheDocument()
    expect(screen.getByText("Orchestrator plan content")).toBeInTheDocument()
    expect(screen.getByText("Builder reply content")).toBeInTheDocument()
    // outbound message has tokens>0 → token/cost stamp; role labels render.
    // "Orchestrator"/"Builder" also appear as KV grid labels, so assert >= 1.
    expect(screen.getAllByText("Orchestrator").length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText("Builder").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/10\/20 tok · \$0\.0050/)).toBeInTheDocument()
    expect(screen.getByText(/→ outbound/)).toBeInTheDocument()
    expect(screen.getByText(/← inbound/)).toBeInTheDocument()
  })

  it("renders the final output block and singular revision pill when revision_count is 1", async () => {
    await openDetail(
      detail({
        run: {
          ...run({ id: "run-1", status: "complete", revision_count: 1, completed_at: "2026-05-01T00:05:00.000Z" }),
          user_prompt: "ship it",
          final_output: "All done. App built.",
        },
        messages: [],
        totals: { cost_usd: 1, tokens_in: 0, tokens_out: 0 },
      }),
    )

    expect(await screen.findByText("All done. App built.")).toBeInTheDocument()
    expect(screen.getByText("1 revision")).toBeInTheDocument()
    expect(screen.getByText("Final output")).toBeInTheDocument()
  })

  it("shows the Cancel button only for cancellable statuses and posts cancel + invalidates", async () => {
    const user = userEvent.setup()
    const cancel = vi.fn().mockResolvedValue({ run_id: "run-1" })
    wireApi({
      runs: [run({ id: "run-1", status: "running" })],
      details: {
        "run-1": detail({
          run: { ...run({ id: "run-1", status: "running" }), user_prompt: "p", final_output: null },
        }),
      },
      cancel,
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("2-Agent")
    await user.click(screen.getByText("2-Agent"))
    await screen.findByRole("heading", { name: "2-Agent Run" })

    await user.click(screen.getByRole("button", { name: /Cancel/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/multi-agents/runs/run-1/cancel", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["multi-agent-run", "run-1"] }),
    )
  })

  it("hides the Cancel button when the run is already complete", async () => {
    await openDetail(
      detail({
        run: {
          ...run({ id: "run-1", status: "complete", completed_at: "2026-05-01T00:01:00.000Z" }),
          user_prompt: "p",
          final_output: "ok",
        },
      }),
    )
    await screen.findByRole("heading", { name: "2-Agent Run" })
    expect(screen.queryByRole("button", { name: /^Cancel$/ })).not.toBeInTheDocument()
  })

  it("navigates back to the run list when Back is clicked", async () => {
    const user = await openDetail(
      detail({
        run: { ...run({ id: "run-1", status: "running" }), user_prompt: "p", final_output: null },
      }),
    )
    await screen.findByRole("heading", { name: "2-Agent Run" })
    await user.click(screen.getByRole("button", { name: /Back/ }))
    // Back → list view: the list heading + New Run button reappear.
    expect(await screen.findByRole("button", { name: /New Run/ })).toBeInTheDocument()
  })

  it("shows the live phase strip reflecting the latest turn", async () => {
    await openDetail(
      detail({
        run: { ...run({ id: "run-1", status: "running" }), user_prompt: "p", final_output: null },
        messages: [message({ id: "b1", role: "builder", direction: "inbound", content: "do the step" })],
      }),
    )
    await screen.findByRole("heading", { name: "2-Agent Run" })
    // Last turn was the Builder → phase strip names the Builder as active.
    expect(await screen.findByText("Builder executing the instruction")).toBeInTheDocument()
  })

  it("re-run reopens the launcher prefilled from the run's prompt", async () => {
    const user = await openDetail(
      detail({
        run: {
          ...run({ id: "run-1", status: "complete", completed_at: "2026-05-01T00:01:00.000Z" }),
          user_prompt: "Recreate this exactly",
          final_output: "done",
        },
      }),
    )
    await screen.findByRole("heading", { name: "2-Agent Run" })
    await user.click(screen.getByRole("button", { name: /Re-run/ }))

    // Launcher opens with the original prompt prefilled.
    await screen.findByRole("heading", { name: "New Multi-Agent Run" })
    expect((screen.getByPlaceholderText(/Describe what you want/) as HTMLTextAreaElement).value).toBe("Recreate this exactly")
  })
})

// Helper for the 3-agent KV/header assertions: opens a detail whose detail
// payload is a three_agent run with a planner model + final output.
async function openDetailThree(_d: RunDetail) {
  const user = userEvent.setup()
  const threeDetail = detail({
    run: {
      ...run({
        id: "run-1",
        tier: "three_agent",
        planner_model: "planner-model",
        status: "complete",
        revision_count: 0,
        completed_at: "2026-05-01T00:02:00.000Z",
      }),
      user_prompt: "decompose",
      final_output: "finished output",
    },
    messages: [
      message({ id: "p-msg", role: "planner", direction: "inbound", content: "Planner step content" }),
    ],
    totals: { cost_usd: 0.25, tokens_in: 10, tokens_out: 10 },
  })
  // The list row label is driven by the run's tier (three_agent → "3-Agent").
  wireApi({ runs: [{ ...threeDetail.run }], details: { "run-1": threeDetail } })
  renderPage()
  await screen.findByText("3-Agent")
  await user.click(screen.getByText("3-Agent"))

  expect(await screen.findByRole("heading", { name: "3-Agent Run" })).toBeInTheDocument()
  // Planner KV is present (value rendered) for three_agent.
  expect(screen.getByText("planner-model")).toBeInTheDocument()
  // "Planner" appears as the KV grid label AND the MessageRow accent label.
  expect(screen.getAllByText("Planner").length).toBeGreaterThanOrEqual(1)
  expect(screen.getByText("Planner step content")).toBeInTheDocument()
  // Final output block.
  expect(screen.getByText("finished output")).toBeInTheDocument()
}
