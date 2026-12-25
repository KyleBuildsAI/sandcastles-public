/**
 * Agents - agent catalog / run launcher page coverage.
 *
 * Agents is a react-router route component (uses useNavigate only - no params,
 * no search params, no websockets). It fans out three react-query reads through
 * `apiFetch`, plus a clutch of dialog-scoped reads/mutations:
 *   - useQuery ["agents"]              → GET /v1/agents          (catalog grid)
 *   - useQuery ["agent-runs-active"]   → GET /v1/agent-runs/active   (Active Runs)
 *   - useQuery ["agent-history"]       → GET /v1/agent-runs/history?limit=20
 *   - EditAgentDialog  PUT /v1/agents/:slug
 *   - RunDialog        useQuery ["models-for-run-dialog"] → GET /v1/models
 *   - RunDialog        POST /v1/agents/:slug/runs  → navigate(/agents/:run_id)
 *   - PromptWizard     useQuery ["models-for-wizard"]     → GET /v1/models
 *   - PromptWizard     POST /v1/agents/craft-prompt
 *   - PromptWizard     POST /v1/agents/:template/runs → navigate(/agents/:run_id)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so every read
 *     and mutation is driven independently (loading / populated / empty / error).
 *   - react-router-dom useNavigate → a spy (partial mock keeps the real
 *     MemoryRouter so the tree still mounts).
 *   - The real (pure) getSelectableModels and the real useAgentDefaults hook +
 *     AgentDefaultsPanel run unmocked - localStorage is cleared per test so the
 *     defaults-driven RunDialog initial state is exercised for real.
 *
 * Breadth over depth: every dialog (Edit / Run / Wizard), the Agent Defaults
 * panel, the catalog grid, search, active runs, and run history - each in its
 * loading / populated / empty / error / branchy states.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). The test
 * lives in src/pages/__tests__/, so the page is "../Agents" and lib/hooks/
 * components gain one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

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
import Agents from "../Agents"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface AgentDef {
  id: string; name: string; slug: string; description: string | null
  system_prompt: string; goal_template: string | null; assistant_id: string
  model: string | null; max_iterations: number; max_cost_usd: number
  timeout_minutes: number; tools: string[]; is_template: boolean; enabled: boolean
  run_count: number; last_run_status: string | null
}

function agent(over: Partial<AgentDef> = {}): AgentDef {
  return {
    id: "a-1",
    name: "Research Agent",
    slug: "research",
    description: "Does deep research on any topic",
    system_prompt: "You are a researcher.",
    goal_template: "Research {{topic}} and report",
    assistant_id: "asst-1",
    model: "claude-opus-4",
    max_iterations: 50,
    max_cost_usd: 5,
    timeout_minutes: 60,
    tools: ["web_search", "web_fetch"],
    is_template: true,
    enabled: true,
    run_count: 3,
    last_run_status: "completed",
    ...over,
  }
}

interface ActiveRun {
  id: string; agent_name: string; goal: string; status: string
  current_step: number; cost_usd: number
}

function activeRun(over: Partial<ActiveRun> = {}): ActiveRun {
  return {
    id: "run-active-1",
    agent_name: "Research Agent",
    goal: "Research quantum computing trends",
    status: "running",
    current_step: 4,
    cost_usd: 0.1234,
    ...over,
  }
}

interface HistoryRun {
  id: string; goal: string; status: string; agent_name: string; agent_slug: string
  current_step: number; cost_usd: number; step_count: number
  created_at: string; completed_at: string | null
}

function historyRun(over: Partial<HistoryRun> = {}): HistoryRun {
  return {
    id: "run-hist-1",
    goal: "Summarize the meeting notes",
    status: "completed",
    agent_name: "Research Agent",
    agent_slug: "research",
    current_step: 10,
    cost_usd: 0.5,
    step_count: 12,
    created_at: "2026-05-01T00:00:00.000Z",
    completed_at: "2026-05-01T00:05:00.000Z",
    ...over,
  }
}

interface ModelRow {
  name: string; tier?: string; provider?: string; enabled?: boolean
  favorited?: boolean; health_status?: string | null
}

function model(over: Partial<ModelRow> = {}): ModelRow {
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

interface CraftResponse {
  ready: boolean; confidence: number; question?: string; suggestions?: string[]
  agent_config?: { name: string; goal: string; template: string; max_iterations: number; max_cost_usd: number; tools: string[] }
}

// ── apiFetch wiring (path + method routed) ───────────────────────────────────

const NEVER = new Promise<never>(() => {})

interface WireOpts {
  agents?: AgentDef[]
  active?: ActiveRun[]
  history?: HistoryRun[]
  models?: ModelRow[]
  put?: () => Promise<unknown>
  startRun?: () => Promise<unknown>
  craft?: () => Promise<unknown>
  startFromConfig?: () => Promise<unknown>
}

function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    // Mutations first (more specific).
    if (/^\/v1\/agents\/[^/]+$/.test(path) && method === "PUT") {
      return (opts.put ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/^\/v1\/agents\/craft-prompt$/.test(path) && method === "POST") {
      return (opts.craft ?? (() => Promise.resolve({ ready: false, confidence: 0, question: "?" })))()
    }
    if (/^\/v1\/agents\/[^/]+\/runs$/.test(path) && method === "POST") {
      // RunDialog vs PromptWizard both hit :slug/runs; let the test pick which
      // resolver to use via startRun (RunDialog) - startFromConfig wires the
      // same shape, so prefer startFromConfig when provided.
      const resolver = opts.startFromConfig ?? opts.startRun ?? (() => Promise.resolve({ run_id: "run-new" }))
      return resolver()
    }
    // Reads.
    if (path === "/v1/agents") {
      if (opts.agents === undefined) return NEVER
      return Promise.resolve({ agents: opts.agents })
    }
    if (path === "/v1/agent-runs/active") {
      return Promise.resolve({ runs: opts.active ?? [] })
    }
    if (path.startsWith("/v1/agent-runs/history")) {
      return Promise.resolve({ runs: opts.history ?? [], total: (opts.history ?? []).length })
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
    <QueryClientProvider client={client}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Agents />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateSpy.mockReset()
  localStorage.clear()
  wireApi({ agents: [] })
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Main page: shell, loading, header, grid ──────────────────────────────────

describe("Agents - shell + catalog", () => {
  it("shows the loading spinner while the agents query is in flight", () => {
    wireApi({ agents: undefined })
    const { container } = renderPage()
    // Loader2 svg renders with animate-spin while loading.
    expect(container.querySelector(".animate-spin")).toBeTruthy()
    expect(screen.queryByRole("heading", { name: "Agents" })).not.toBeInTheDocument()
  })

  it("renders the header, agent count, History and Wizard buttons", async () => {
    wireApi({ agents: [agent(), agent({ id: "a-2", slug: "coder", name: "Coder Agent" })] })
    renderPage()
    expect(await screen.findByRole("heading", { name: "Agents" })).toBeInTheDocument()
    expect(screen.getByText("2 agents")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /History/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Wizard/ })).toBeInTheDocument()
  })

  it("renders a catalog card per agent with steps/cost/tools/run-count", async () => {
    wireApi({ agents: [agent({ name: "Research Agent", max_iterations: 42, max_cost_usd: 7, run_count: 5, tools: ["web_search"] })] })
    renderPage()
    expect(await screen.findByText("Research Agent")).toBeInTheDocument()
    expect(screen.getByText("42 steps")).toBeInTheDocument()
    expect(screen.getByText("$7.00")).toBeInTheDocument()
    expect(screen.getByText("1 tools")).toBeInTheDocument()
    expect(screen.getByText("5 runs")).toBeInTheDocument()
  })

  it("omits the run-count chip when run_count is 0", async () => {
    wireApi({ agents: [agent({ run_count: 0 })] })
    renderPage()
    const name = await screen.findByText("Research Agent")
    const card = name.closest("div.group") as HTMLElement
    // The "N runs" chip is conditional on run_count > 0; it lives in the card.
    expect(within(card).queryByText(/\d+ runs/)).not.toBeInTheDocument()
  })

  it("renders the run-count chip when run_count is positive", async () => {
    wireApi({ agents: [agent({ run_count: 4 })] })
    renderPage()
    const name = await screen.findByText("Research Agent")
    const card = name.closest("div.group") as HTMLElement
    expect(within(card).getByText("4 runs")).toBeInTheDocument()
  })

  it("falls back to the default Bot icon for an unknown slug", async () => {
    wireApi({ agents: [agent({ slug: "totally-unknown-slug", name: "Mystery Agent" })] })
    renderPage()
    expect(await screen.findByText("Mystery Agent")).toBeInTheDocument()
  })
})

// ── Search ────────────────────────────────────────────────────────────────────

describe("Agents - search filter", () => {
  it("filters the grid by name and shows the no-match empty state", async () => {
    const user = userEvent.setup()
    wireApi({
      agents: [
        agent({ id: "a-1", slug: "research", name: "Research Agent" }),
        agent({ id: "a-2", slug: "coder", name: "Coder Agent", description: "writes code" }),
      ],
    })
    renderPage()
    await screen.findByText("Research Agent")

    const box = screen.getByPlaceholderText(/Search agents/)
    await user.type(box, "coder")
    expect(screen.getByText("Coder Agent")).toBeInTheDocument()
    expect(screen.queryByText("Research Agent")).not.toBeInTheDocument()

    await user.clear(box)
    await user.type(box, "zzz-no-such-agent")
    expect(screen.getByText(/No agents match/)).toBeInTheDocument()
  })

  it("matches by tool name as well as name/description/slug", async () => {
    const user = userEvent.setup()
    wireApi({
      agents: [
        agent({ id: "a-1", slug: "research", name: "Research Agent", tools: ["web_search"] }),
        agent({ id: "a-2", slug: "coder", name: "Coder Agent", description: "x", tools: ["shell_exec"] }),
      ],
    })
    renderPage()
    await screen.findByText("Research Agent")
    await user.type(screen.getByPlaceholderText(/Search agents/), "shell")
    expect(screen.getByText("Coder Agent")).toBeInTheDocument()
    expect(screen.queryByText("Research Agent")).not.toBeInTheDocument()
  })
})

// ── Active runs ───────────────────────────────────────────────────────────────

describe("Agents - active runs", () => {
  it("renders the active badge + active run rows and navigates on click", async () => {
    const user = userEvent.setup()
    wireApi({
      agents: [agent()],
      active: [activeRun({ id: "run-x", agent_name: "Research Agent", goal: "Crunch numbers", current_step: 7, cost_usd: 0.25 })],
    })
    renderPage()

    expect(await screen.findByText("1 active")).toBeInTheDocument()
    expect(screen.getByText("Active Runs")).toBeInTheDocument()
    expect(screen.getByText("Crunch numbers")).toBeInTheDocument()
    // KV stamp: agent name · Step N · $cost
    expect(screen.getByText(/Step 7/)).toBeInTheDocument()
    expect(screen.getByText(/\$0\.2500/)).toBeInTheDocument()

    await user.click(screen.getByText("Crunch numbers"))
    expect(navigateSpy).toHaveBeenCalledWith("/agents/run-x")
  })

  it("hides the active section when there are no active runs", async () => {
    wireApi({ agents: [agent()], active: [] })
    renderPage()
    await screen.findByText("Research Agent")
    expect(screen.queryByText("Active Runs")).not.toBeInTheDocument()
    expect(screen.queryByText(/active$/)).not.toBeInTheDocument()
  })
})

// ── Run history ───────────────────────────────────────────────────────────────

describe("Agents - run history", () => {
  it("renders the empty-state copy when history is empty", async () => {
    wireApi({ agents: [agent()], history: [] })
    renderPage()
    expect(await screen.findByText("No completed runs yet")).toBeInTheDocument()
  })

  it("renders history rows with completed / failed / other status icons", async () => {
    wireApi({
      agents: [agent()],
      history: [
        historyRun({ id: "h-ok", goal: "Completed run goal", status: "completed", step_count: 8, cost_usd: 1 }),
        historyRun({ id: "h-fail", goal: "Failed run goal", status: "failed" }),
        historyRun({ id: "h-run", goal: "Running run goal", status: "running" }),
      ],
    })
    renderPage()

    expect(await screen.findByText("Completed run goal")).toBeInTheDocument()
    expect(screen.getByText("Failed run goal")).toBeInTheDocument()
    expect(screen.getByText("Running run goal")).toBeInTheDocument()
    // status badges (running/completed/failed). "completed" appears as a badge.
    expect(screen.getByText("completed")).toBeInTheDocument()
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(screen.getByText("running")).toBeInTheDocument()
    // KV stamp shows step count.
    expect(screen.getByText(/8 steps/)).toBeInTheDocument()
  })

  it("navigates to the run detail when a history row is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ agents: [agent()], history: [historyRun({ id: "h-click", goal: "Click me run" })] })
    renderPage()
    await user.click(await screen.findByText("Click me run"))
    expect(navigateSpy).toHaveBeenCalledWith("/agents/h-click")
  })

  it("scrolls history into view when the History header button is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ agents: [agent()], history: [historyRun()] })
    renderPage()
    await screen.findByText("Research Agent")
    // Should not throw - scrollIntoView is polyfilled in setup.
    await user.click(screen.getByRole("button", { name: /History/ }))
    expect(screen.getByText("Run History")).toBeInTheDocument()
  })
})

// ── Agent Defaults panel (real component, real hook) ──────────────────────────

describe("Agents - Agent Defaults panel", () => {
  it("renders the collapsed summary and expands to show controls", async () => {
    const user = userEvent.setup()
    wireApi({ agents: [agent()] })
    renderPage()
    await screen.findByText("Research Agent")

    // Collapsed summary line (defaults: 50 steps). Same "50 steps" text also
    // appears on the default agent's catalog card, so allow >= 1 match.
    expect(screen.getAllByText(/50 steps/).length).toBeGreaterThanOrEqual(1)
    await user.click(screen.getByRole("button", { name: /Agent Defaults/ }))
    expect(await screen.findByText("Default max steps")).toBeInTheDocument()
    expect(screen.getByText("Clarification mode")).toBeInTheDocument()
  })

  it("edits a numeric default and switches clarification mode + reset", async () => {
    const user = userEvent.setup()
    wireApi({ agents: [agent()] })
    renderPage()
    await screen.findByText("Research Agent")
    await user.click(screen.getByRole("button", { name: /Agent Defaults/ }))

    // Editing the steps input flows through the clamped setMaxSteps setter and
    // persists to localStorage. (Controlled number inputs clamp via the hook;
    // fire a single change to set the value atomically, then assert the
    // persisted side effect.)
    const stepsInput = screen.getByDisplayValue("50") as HTMLInputElement
    fireEvent.change(stepsInput, { target: { value: "8" } })
    await waitFor(() => {
      const raw = JSON.parse(localStorage.getItem("agentDefaults.v1") as string)
      expect(raw.maxSteps).toBe(8)
    })

    // Switch to Minimal mode.
    await user.click(screen.getByRole("button", { name: /Minimal/ }))
    // Persisted to localStorage.
    await waitFor(() => {
      const raw = localStorage.getItem("agentDefaults.v1")
      expect(raw).toBeTruthy()
      expect(JSON.parse(raw as string).clarificationMode).toBe("minimal")
    })

    // Reset restores defaults (50 steps + heavy).
    await user.click(screen.getByRole("button", { name: /Reset to defaults/ }))
    await waitFor(() => {
      const raw = JSON.parse(localStorage.getItem("agentDefaults.v1") as string)
      expect(raw.maxSteps).toBe(50)
      expect(raw.clarificationMode).toBe("heavy")
    })
  })
})

// ── Edit Agent dialog ─────────────────────────────────────────────────────────

describe("Agents - Edit dialog", () => {
  async function openEdit(over: Partial<AgentDef> = {}) {
    const user = userEvent.setup()
    wireApi({ agents: [agent(over)] })
    renderPage()
    const name = await screen.findByText(over.name ?? "Research Agent")
    const card = name.closest("div.group") as HTMLElement
    const editBtn = within(card).getByTitle("Edit")
    await user.click(editBtn)
    return user
  }

  it("opens prefilled, toggles a tool, edits fields, saves → PUT body", async () => {
    const user = await openEdit({ slug: "research", name: "Research Agent", description: "old desc", max_iterations: 50, max_cost_usd: 5, timeout_minutes: 60, tools: ["web_search"] })

    // Dialog header shows the name (appears twice: card + dialog).
    expect(screen.getAllByText("Research Agent").length).toBeGreaterThanOrEqual(2)

    // Description prefilled.
    const desc = screen.getByDisplayValue("old desc") as HTMLTextAreaElement
    await user.clear(desc)
    await user.type(desc, "new desc")

    // Toggle a tool ON (web_fetch was not in the agent's tools).
    await user.click(screen.getByRole("button", { name: "web_fetch" }))

    await user.click(screen.getByRole("button", { name: /Save/ }))

    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find(
        (c) => /^\/v1\/agents\/research$/.test(c[0]) && c[1]?.method === "PUT",
      )
      expect(call).toBeTruthy()
      const body = JSON.parse((call as unknown[])[1] && (call as [string, RequestInit])[1].body as string)
      expect(body.description).toBe("new desc")
      expect(body.tools).toContain("web_fetch")
      expect(body.tools).toContain("web_search")
      expect(body.max_iterations).toBe(50)
    })
  })

  it("invalidates the agents query and closes the dialog on successful save", async () => {
    const user = userEvent.setup()
    wireApi({ agents: [agent({ slug: "research", name: "Research Agent" })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const name = await screen.findByText("Research Agent")
    const card = name.closest("div.group") as HTMLElement
    await user.click(within(card).getByTitle("Edit"))
    await user.click(screen.getByRole("button", { name: /Save/ }))

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["agents"] }))
    // Dialog closed → Save button gone.
    await waitFor(() => expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument())
  })

  it("toggles a tool OFF and reflects it in the PUT body", async () => {
    const user = await openEdit({ slug: "research", tools: ["web_search", "web_fetch"] })
    // web_search is currently selected - clicking removes it.
    await user.click(screen.getByRole("button", { name: "web_search" }))
    await user.click(screen.getByRole("button", { name: /Save/ }))
    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find((c) => c[1]?.method === "PUT")!
      const body = JSON.parse((call[1] as RequestInit).body as string)
      expect(body.tools).not.toContain("web_search")
      expect(body.tools).toContain("web_fetch")
    })
  })

  it("closes via Cancel without firing a PUT", async () => {
    const user = await openEdit({ slug: "research" })
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument())
    expect(apiFetchMock.mock.calls.some((c) => c[1]?.method === "PUT")).toBe(false)
  })
})

// ── Run dialog ────────────────────────────────────────────────────────────────

describe("Agents - Run dialog", () => {
  async function openRun(over: Partial<AgentDef> = {}, models: ModelRow[] = []) {
    const user = userEvent.setup()
    wireApi({ agents: [agent(over)], models })
    renderPage()
    const name = await screen.findByText(over.name ?? "Research Agent")
    const card = name.closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))
    return user
  }

  it("opens with the agent header and a goal textarea", async () => {
    await openRun()
    // Goal textarea uses the goal_template (with {{topic}} stripped to ...).
    expect(await screen.findByPlaceholderText(/Research \.\.\. and report/)).toBeInTheDocument()
    // steps/cost/duration summary line (also rendered on the catalog card).
    expect(screen.getAllByText(/steps$/).length).toBeGreaterThanOrEqual(1)
  })

  it("disables Run Agent until a goal is typed, then posts the run body", async () => {
    const user = await openRun({ slug: "research", model: "claude-opus-4" })
    const runBtn = screen.getByRole("button", { name: /Run Agent/ })
    expect(runBtn).toBeDisabled()

    const goal = screen.getByPlaceholderText(/Research/)
    await user.type(goal, "Find me the best laptop")
    expect(runBtn).not.toBeDisabled()
    await user.click(runBtn)

    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find(
        (c) => /^\/v1\/agents\/research\/runs$/.test(c[0]) && c[1]?.method === "POST",
      )!
      expect(call).toBeTruthy()
      const body = JSON.parse((call[1] as RequestInit).body as string)
      expect(body.goal).toBe("Find me the best laptop")
      expect(body.max_iterations).toBe(50)
      expect(body.max_cost_usd).toBe(5)
      expect(body.clarification_mode).toBe("heavy")
      // duration default 60 min → 3600 seconds.
      expect(body.max_duration_seconds).toBe(3600)
      // model matches agent default → omitted.
      expect(body.model).toBeUndefined()
    })
    // navigate to the new run.
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/agents/run-new"))
  })

  it("expands Settings and shows tools as a vertical list when <=4 tools", async () => {
    const user = await openRun({ tools: ["web_search", "web_fetch"] })
    await user.click(screen.getByRole("button", { name: /Settings/ }))
    expect(await screen.findByText("Max Duration (minutes)", { exact: false })).toBeInTheDocument()
    // tools shown as list items (<=4 branch).
    expect(screen.getByText("Tools (2)")).toBeInTheDocument()
    expect(screen.getByText("web_search")).toBeInTheDocument()
  })

  it("shows tools as a comma list when >4 tools", async () => {
    const user = await openRun({ tools: ["web_search", "web_fetch", "code_execute", "shell_exec", "file_read"] })
    await user.click(screen.getByRole("button", { name: /Settings/ }))
    expect(await screen.findByText("Tools (5)")).toBeInTheDocument()
    // comma-joined string present.
    expect(screen.getByText(/web_search, web_fetch, code_execute/)).toBeInTheDocument()
  })

  it("sends a model override when a non-default favorited model is selected", async () => {
    const user = await openRun(
      { slug: "research", model: "claude-opus-4" },
      [model({ name: "claude-sonnet-4", favorited: true, provider: "anthropic", tier: "mid" })],
    )
    await user.click(screen.getByRole("button", { name: /Settings/ }))

    // Model selector: agent default option + favorited option.
    const select = await screen.findByRole("combobox")
    await user.selectOptions(select, "claude-sonnet-4")

    await user.type(screen.getByPlaceholderText(/Research/), "go")
    await user.click(screen.getByRole("button", { name: /Run Agent/ }))

    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find(
        (c) => /\/runs$/.test(c[0]) && c[1]?.method === "POST",
      )!
      const body = JSON.parse((call[1] as RequestInit).body as string)
      expect(body.model).toBe("claude-sonnet-4")
    })
  })

  it("surfaces a run error and keeps the dialog open", async () => {
    const user = userEvent.setup()
    wireApi({
      agents: [agent({ slug: "research" })],
      models: [],
      startRun: () => Promise.reject(new Error("backend exploded")),
    })
    renderPage()
    const name = await screen.findByText("Research Agent")
    const card = name.closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))

    await user.type(screen.getByPlaceholderText(/Research/), "boom")
    await user.click(screen.getByRole("button", { name: /Run Agent/ }))

    expect(await screen.findByText("backend exploded")).toBeInTheDocument()
    // Dialog stays open.
    expect(screen.getByRole("button", { name: /Run Agent/ })).toBeInTheDocument()
    expect(navigateSpy).not.toHaveBeenCalled()
  })

  it("uses persisted Agent Defaults as the initial Max Steps in the dialog", async () => {
    // Persist a custom default before mounting.
    localStorage.setItem("agentDefaults.v1", JSON.stringify({ maxSteps: 99, maxCost: 12, maxDurationMin: 30, clarificationMode: "minimal", maxParallelSubAgents: 3 }))
    const user = await openRun({ slug: "research", model: "claude-opus-4" })
    await user.type(screen.getByPlaceholderText(/Research/), "go now")
    await user.click(screen.getByRole("button", { name: /Run Agent/ }))
    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find((c) => /\/runs$/.test(c[0]) && c[1]?.method === "POST")!
      const body = JSON.parse((call[1] as RequestInit).body as string)
      expect(body.max_iterations).toBe(99)
      expect(body.max_cost_usd).toBe(12)
      expect(body.max_duration_seconds).toBe(30 * 60)
      expect(body.clarification_mode).toBe("minimal")
    })
  })

  it("closes the run dialog via Cancel", async () => {
    const user = await openRun()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("button", { name: /Run Agent/ })).not.toBeInTheDocument())
  })

  it("falls back to the generic placeholder when the agent has no goal_template", async () => {
    await openRun({ goal_template: null })
    expect(await screen.findByPlaceholderText(/Describe what the agent should accomplish/)).toBeInTheDocument()
  })
})

// ── Prompt Wizard ─────────────────────────────────────────────────────────────

describe("Agents - Prompt Wizard", () => {
  async function openWizard(models: ModelRow[] = [], over: Partial<WireOpts> = {}) {
    const user = userEvent.setup()
    wireApi({ agents: [agent()], models, ...over })
    renderPage()
    await screen.findByText("Research Agent")
    await user.click(screen.getByRole("button", { name: /Wizard/ }))
    return user
  }

  it("shows the no-favorites empty state and navigates to Models", async () => {
    const user = await openWizard([model({ favorited: false })])
    expect(await screen.findByText(/No favorite models selected/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Open Models/ }))
    expect(navigateSpy).toHaveBeenCalledWith("/models")
  })

  it("auto-selects the first favorite model and starts the wizard chat step", async () => {
    const user = await openWizard([
      model({ name: "fav-a", favorited: true, provider: "anthropic", tier: "mid" }),
      model({ name: "fav-b", favorited: true, provider: "ollama", tier: "local" }),
    ])
    // Setup step heading.
    expect(await screen.findByText(/Pick a model to power the Wizard/)).toBeInTheDocument()
    // Both favorites listed; ready copy once a model is auto-selected.
    expect(await screen.findByText("Ready to start.")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Start Wizard/ }))
    // Chat step: "Powered by" strip + initial assistant message.
    expect(await screen.findByText(/Powered by/)).toBeInTheDocument()
    expect(screen.getByText(/What would you like an agent to do/)).toBeInTheDocument()
  })

  it("sends a craft-prompt message and renders the assistant question + suggestions", async () => {
    const craft = vi.fn(() => Promise.resolve<CraftResponse>({
      ready: false,
      confidence: 40,
      question: "What is the target audience?",
      suggestions: ["Developers", "Executives"],
    }))
    const user = await openWizard(
      [model({ name: "fav-a", favorited: true })],
      { craft },
    )
    await user.click(await screen.findByRole("button", { name: /Start Wizard/ }))

    const input = await screen.findByPlaceholderText(/Describe what you want the agent to do/)
    await user.type(input, "Write a blog post")
    // Click the send button (the icon-only button next to the textarea).
    const sendButtons = screen.getAllByRole("button")
    const sendBtn = sendButtons[sendButtons.length - 1]
    await user.click(sendBtn)

    await waitFor(() => expect(craft).toHaveBeenCalled())
    // user message echoed + assistant question + confidence + suggestions.
    expect(await screen.findByText("Write a blog post")).toBeInTheDocument()
    expect(screen.getByText("What is the target audience?")).toBeInTheDocument()
    expect(screen.getByText(/40% ready/)).toBeInTheDocument()
    expect(screen.getByText("Developers")).toBeInTheDocument()
    expect(screen.getByText("Executives")).toBeInTheDocument()
  })

  it("renders a ready agent config card and creates+runs the agent on click", async () => {
    const craft = vi.fn(() => Promise.resolve<CraftResponse>({
      ready: true,
      confidence: 92,
      agent_config: { name: "Blog Bot", goal: "Write a 1000-word post", template: "blog-writer", max_iterations: 30, max_cost_usd: 3, tools: ["web_search"] },
    }))
    const startFromConfig = vi.fn(() => Promise.resolve({ run_id: "run-wiz" }))
    const user = await openWizard(
      [model({ name: "fav-a", favorited: true })],
      { craft, startFromConfig },
    )
    await user.click(await screen.findByRole("button", { name: /Start Wizard/ }))

    const input = await screen.findByPlaceholderText(/Describe what you want the agent to do/)
    await user.type(input, "blog about AI")
    const allButtons = screen.getAllByRole("button")
    await user.click(allButtons[allButtons.length - 1])

    // Ready card.
    expect(await screen.findByText("Ready to launch")).toBeInTheDocument()
    expect(screen.getByText("Blog Bot")).toBeInTheDocument()
    expect(screen.getByText("Write a 1000-word post")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Create & Run Agent/ }))
    await waitFor(() => {
      const call = apiFetchMock.mock.calls.find(
        (c) => /^\/v1\/agents\/blog-writer\/runs$/.test(c[0]) && c[1]?.method === "POST",
      )!
      expect(call).toBeTruthy()
      const body = JSON.parse((call[1] as RequestInit).body as string)
      expect(body.goal).toBe("Write a 1000-word post")
    })
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/agents/run-wiz"))
  })

  it("answers via a suggestion button (re-fires craft with the suggestion text)", async () => {
    let callCount = 0
    const craft = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return Promise.resolve<CraftResponse>({ ready: false, confidence: 30, question: "Pick one:", suggestions: ["Option Alpha"] })
      }
      return Promise.resolve<CraftResponse>({ ready: false, confidence: 60, question: "Got it." })
    })
    const user = await openWizard([model({ name: "fav-a", favorited: true })], { craft })
    await user.click(await screen.findByRole("button", { name: /Start Wizard/ }))

    const input = await screen.findByPlaceholderText(/Describe what you want the agent to do/)
    await user.type(input, "do something")
    const allButtons = screen.getAllByRole("button")
    await user.click(allButtons[allButtons.length - 1])

    // Suggestion appears → click it to send.
    const suggestion = await screen.findByText("Option Alpha")
    await user.click(suggestion)
    await waitFor(() => expect(craft).toHaveBeenCalledTimes(2))
    expect(await screen.findByText("Got it.")).toBeInTheDocument()
  })

  it("closes the wizard via the X button", async () => {
    const user = await openWizard([model({ name: "fav-a", favorited: true })])
    await screen.findByText(/Pick a model to power the Wizard/)
    await user.click(screen.getByRole("button", { name: "×" }))
    await waitFor(() => expect(screen.queryByText(/Pick a model to power the Wizard/)).not.toBeInTheDocument())
  })
})
