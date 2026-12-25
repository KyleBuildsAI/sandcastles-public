/**
 * AgentRunDetail - single-run detail page coverage (Simple / Workflow / Kanban /
 * Debug views + all the awaiting-input / blocked / clarification / error /
 * result / session-auto-allow branches).
 *
 * The page is a ROUTED react-query page:
 *   - useParams<{ runId }>() → mounted under <Routes><Route path="/agent-runs/:runId">.
 *   - useNavigate() → MemoryRouter; back button navigates to /agents.
 *
 * It fans out through `apiFetch`:
 *   - useQuery ["agent-run", runId]                 → GET /v1/agent-runs/:runId
 *       (refetchInterval polls until terminal - we use NEVER-stable resolves)
 *   - useQuery ["models-registry-for-run-detail"]   → GET /v1/models
 *   - pauseMutation     POST /v1/agent-runs/:id/pause
 *   - resumeMutation    POST /v1/agent-runs/:id/resume
 *   - cancelMutation    POST /v1/agent-runs/:id/cancel
 *   - continueMutation  POST /v1/agent-runs/:id/input   (extend_steps/extend_cost/
 *                                                         extend_duration_seconds/message)
 *   - clearAutoAllow    POST /v1/agent-runs/:id/auto-allow/clear
 *   - AgentClarificationCard (real child) also POSTs /v1/agent-runs/:id/input
 *     with clarification_answers / use_recommended_defaults.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the run
 *     detail, the model list, and every mutation are driven independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client.
 *
 * The heavy children (AgentRunCard, AgentWorkflowGraph, AgentKanbanBoard,
 * AgentDebugTrace, AgentClarificationCard, StepExtensionPanel, ActiveModelChip)
 * are pure React/SVG - NO @xyflow / recharts / markdown / canvas-layout - so we
 * render them for REAL to exercise the page's wiring into them. localStorage
 * drives the persisted viewMode; we seed it per-test.
 *
 * Import depth: this file lives at src/pages/__tests__/, so the page is
 * "../AgentRunDetail" and lib gains one extra "../" → "../../lib/api".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter, Routes, Route } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import AgentRunDetail from "../AgentRunDetail"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Step {
  id: string; run_id: string; step_number: number; phase: string
  thought: string | null; action: unknown; observation: string | null
  plan_diff: unknown; status: string; tokens_in: number; tokens_out: number
  cost_usd: number; duration_ms: number | null; error: string | null; created_at: string
}

function step(over: Partial<Step> = {}): Step {
  return {
    id: "step-1",
    run_id: "run-1",
    step_number: 1,
    phase: "think",
    thought: "Considering the next move.",
    action: null,
    observation: null,
    plan_diff: null,
    status: "completed",
    tokens_in: 10,
    tokens_out: 20,
    cost_usd: 0.001,
    duration_ms: 1200,
    error: null,
    created_at: "2026-05-01T00:00:10.000Z",
    ...over,
  }
}

interface RunDetailLike {
  id: string; agent_id: string; goal: string; status: string
  current_step: number; total_steps: number; plan: unknown
  result: string | null; error: string | null; tokens_in: number; tokens_out: number
  cost_usd: number; started_at: string | null; completed_at: string | null
  created_at: string; agent_name: string; agent_slug: string; steps: Step[]
  context: Record<string, unknown>
  task_lifecycle_phase?: string | null
  task_error_details?: Record<string, unknown> | null
  max_duration_seconds?: number | null
  effective_max_iterations?: number
  effective_max_cost_usd?: number
  active_elapsed_seconds?: number | null
  total_paused_seconds?: number
  paused_at?: string | null
  requested_model?: string | null
  active_model?: string | null
  models_used?: string[]
  any_fallback_used?: boolean
}

function run(over: Partial<RunDetailLike> = {}): RunDetailLike {
  return {
    id: "run-1",
    agent_id: "agent-1",
    goal: "Build a TODO app",
    status: "running",
    current_step: 3,
    total_steps: 10,
    plan: null,
    result: null,
    error: null,
    tokens_in: 1000,
    tokens_out: 2000,
    cost_usd: 0.1234,
    started_at: "2026-05-01T00:00:00.000Z",
    completed_at: null,
    created_at: "2026-05-01T00:00:00.000Z",
    agent_name: "Sentinel",
    agent_slug: "sentinel",
    steps: [],
    context: {},
    active_elapsed_seconds: 42,
    total_paused_seconds: 0,
    effective_max_iterations: 20,
    effective_max_cost_usd: 5,
    max_duration_seconds: 3600,
    requested_model: "claude-opus-4",
    active_model: "claude-opus-4",
    models_used: ["claude-opus-4"],
    any_fallback_used: false,
    ...over,
  }
}

const plan = {
  goal: "Ship the app",
  reasoning: "Decompose into steps.",
  items: [
    { key: "p1", description: "Scaffold project", status: "done", result: "Created repo" },
    { key: "p2", description: "Write components", status: "in_progress" },
    { key: "p3", description: "Add tests", status: "todo" },
  ],
}

interface WireOpts {
  detail?: RunDetailLike
  models?: Array<{ name: string; provider?: string; tier?: string }>
  pause?: () => Promise<unknown>
  resume?: () => Promise<unknown>
  cancel?: () => Promise<unknown>
  input?: () => Promise<unknown>
  clearAutoAllow?: () => Promise<unknown>
}

const NEVER = new Promise<never>(() => {})

function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    if (/\/v1\/agent-runs\/[^/]+\/pause$/.test(path) && method === "POST") {
      return (opts.pause ?? (() => Promise.resolve({})))()
    }
    if (/\/v1\/agent-runs\/[^/]+\/resume$/.test(path) && method === "POST") {
      return (opts.resume ?? (() => Promise.resolve({})))()
    }
    if (/\/v1\/agent-runs\/[^/]+\/cancel$/.test(path) && method === "POST") {
      return (opts.cancel ?? (() => Promise.resolve({})))()
    }
    if (/\/v1\/agent-runs\/[^/]+\/input$/.test(path) && method === "POST") {
      return (opts.input ?? (() => Promise.resolve({})))()
    }
    if (/\/v1\/agent-runs\/[^/]+\/auto-allow\/clear$/.test(path) && method === "POST") {
      return (opts.clearAutoAllow ?? (() => Promise.resolve({})))()
    }
    if (/^\/v1\/agent-runs\/[^/]+$/.test(path)) {
      if (opts.detail === undefined) return NEVER
      return Promise.resolve(opts.detail)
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

function renderPage(runId = "run-1") {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/agent-runs/${runId}`]}>
        <Routes>
          <Route path="/agent-runs/:runId" element={children} />
          <Route path="/agents" element={<div>AGENTS LIST PAGE</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<AgentRunDetail />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi({ detail: run() })
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading + header shell ───────────────────────────────────────────────────

describe("AgentRunDetail - loading + header", () => {
  it("shows the loading spinner while the run query is in flight", () => {
    wireApi({ detail: undefined })
    const { container } = renderPage()
    expect(container.querySelector(".animate-spin")).toBeTruthy()
  })

  it("renders the pinned header: agent name, goal, executing status, quick metrics", async () => {
    wireApi({ detail: run({ status: "running", current_step: 3, cost_usd: 0.5 }) })
    renderPage()
    expect(await screen.findByRole("heading", { name: "Sentinel", level: 1 })).toBeInTheDocument()
    expect(screen.getByText("Build a TODO app")).toBeInTheDocument()
    expect(screen.getByText("executing")).toBeInTheDocument()
    // Quick-metrics chip: step count (unique to the header chip) + cost
    // (also shown inside the AgentRunCard, so allow >=1).
    expect(screen.getByText("3 steps")).toBeInTheDocument()
    expect(screen.getAllByText("$0.5000").length).toBeGreaterThanOrEqual(1)
  })

  it("renders the four-way segmented control (Simple / Workflow / Kanban / Debug)", async () => {
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    expect(screen.getByRole("button", { name: /Simple/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Workflow/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Kanban/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Debug/ })).toBeInTheDocument()
  })

  it("navigates back to /agents when the back arrow is clicked", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    // Back arrow is the first button in the header row.
    const buttons = screen.getAllByRole("button")
    await user.click(buttons[0])
    expect(await screen.findByText("AGENTS LIST PAGE")).toBeInTheDocument()
  })

  it("renders locked-constraint chips from context.constraints", async () => {
    wireApi({
      detail: run({
        context: {
          constraints: [
            { type: "exact_value", verbatim: "use port 8080", value: 8080, rationale: "required" },
          ],
        },
      }),
    })
    renderPage()
    expect(await screen.findByText("Locked constraints")).toBeInTheDocument()
    expect(screen.getByText("use port 8080")).toBeInTheDocument()
    expect(screen.getByText("(exact_value)")).toBeInTheDocument()
  })
})

// ── Header controls: pause / resume / cancel ─────────────────────────────────

describe("AgentRunDetail - pause / resume / cancel", () => {
  it("running run shows Pause; clicking it POSTs pause and invalidates", async () => {
    const user = userEvent.setup()
    const pause = vi.fn().mockResolvedValue({})
    wireApi({ detail: run({ status: "running" }), pause })
    const { client } = renderPage()
    const invalidate = vi.spyOn(client, "invalidateQueries")
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })

    await user.click(screen.getByRole("button", { name: /Pause/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/agent-runs/run-1/pause", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["agent-run", "run-1"] }),
    )
  })

  it("paused run shows Resume; clicking it POSTs resume", async () => {
    const user = userEvent.setup()
    const resume = vi.fn().mockResolvedValue({})
    wireApi({ detail: run({ status: "paused" }), resume })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })

    await user.click(screen.getByRole("button", { name: /Resume/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/agent-runs/run-1/resume", { method: "POST" }),
    )
  })

  it("non-terminal run shows Cancel; clicking it POSTs cancel", async () => {
    const user = userEvent.setup()
    const cancel = vi.fn().mockResolvedValue({})
    wireApi({ detail: run({ status: "running" }), cancel })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })

    await user.click(screen.getByRole("button", { name: /Cancel/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/agent-runs/run-1/cancel", { method: "POST" }),
    )
  })

  it("terminal (completed) run hides Pause/Resume/Cancel controls", async () => {
    wireApi({ detail: run({ status: "completed", completed_at: "2026-05-01T00:05:00.000Z" }) })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    expect(screen.queryByRole("button", { name: /Pause/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Resume/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Cancel/ })).not.toBeInTheDocument()
  })
})

// ── Simple view ──────────────────────────────────────────────────────────────

describe("AgentRunDetail - Simple view", () => {
  it("renders the AgentRunCard with the agent name (default view)", async () => {
    wireApi({ detail: run({ status: "running" }) })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    // AgentRunCard renders the agent name as its own heading too.
    expect(screen.getAllByText("Sentinel").length).toBeGreaterThanOrEqual(1)
  })

  it("shows the Result block on a completed run", async () => {
    wireApi({
      detail: run({ status: "completed", completed_at: "2026-05-01T00:05:00.000Z", result: "All done - app shipped." }),
    })
    renderPage()
    expect(await screen.findByText("All done - app shipped.")).toBeInTheDocument()
    expect(screen.getAllByText("Result").length).toBeGreaterThanOrEqual(1)
  })

  it("shows the generic awaiting_input prompt with Continue/Small/Stop and posts continue", async () => {
    const user = userEvent.setup()
    const input = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "awaiting_input",
        effective_max_iterations: undefined,
        effective_max_cost_usd: undefined,
        steps: [step({ phase: "observe", observation: "I need a decision on the framework." })],
      }),
      input,
    })
    renderPage()
    expect(await screen.findByText("Agent paused")).toBeInTheDocument()
    expect(screen.getByText("I need a decision on the framework.")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Continue \(\+30 steps, \+\$3\)/ }))
    await waitFor(() => expect(input).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /\/input$/.test(c[0]) && c[1]?.method === "POST",
    )!
    const body = JSON.parse(call[1].body as string)
    expect(body).toMatchObject({ extend_steps: 30, extend_cost: 3 })
  })

  it("renders the dedicated StepExtensionPanel when capStopReason is 'steps'", async () => {
    const user = userEvent.setup()
    const input = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "awaiting_input",
        current_step: 20,
        effective_max_iterations: 20, // current_step >= cap → steps stop reason
      }),
      input,
    })
    renderPage()
    expect(await screen.findByText("Step limit reached")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Add 50 steps/ }))
    await waitFor(() => expect(input).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /\/input$/.test(c[0]) && c[1]?.method === "POST",
    )!
    expect(JSON.parse(call[1].body as string)).toMatchObject({ extend_steps: 50 })
  })
})

// ── Blocked panels ───────────────────────────────────────────────────────────

describe("AgentRunDetail - blocked reasons", () => {
  it("renders an action_loop BlockedPanel with its label + reason tag", async () => {
    wireApi({
      detail: run({
        status: "awaiting_input",
        task_lifecycle_phase: "blocked",
        task_error_details: { blocked: true, reason: "action_loop", summary: "Same tool, same shape." },
      }),
    })
    renderPage()
    expect(await screen.findByText("Action loop")).toBeInTheDocument()
    // The summary appears both in the BlockedPanel and the AgentRunCard's
    // blockerMessage banner (Simple view), so allow >=1.
    expect(screen.getAllByText("Same tool, same shape.").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText("reason=action_loop")).toBeInTheDocument()
  })

  it("renders a constraint_violation BlockedPanel with final violations list", async () => {
    wireApi({
      detail: run({
        status: "awaiting_input",
        task_lifecycle_phase: "blocked",
        task_error_details: {
          blocked: true,
          reason: "constraint_violation",
          summary: "Plan broke a locked constraint.",
          metadata: {
            final_violations: [
              { diagnosis: "drift", constraint_verbatim: "use port 8080", explanation: "used 3000" },
            ],
          },
        },
      }),
    })
    renderPage()
    expect(await screen.findByText("Constraint violation")).toBeInTheDocument()
    expect(screen.getByText("Final violations")).toBeInTheDocument()
    expect(screen.getByText(/used 3000/)).toBeInTheDocument()
  })

  it("renders a duration_cap BlockedPanel and posts an extension on Continue", async () => {
    const user = userEvent.setup()
    const input = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "awaiting_input",
        task_lifecycle_phase: "blocked",
        task_error_details: { blocked: true, reason: "duration_cap", summary: "Hit the wall clock." },
      }),
      input,
    })
    renderPage()
    expect(await screen.findByText("Duration cap reached")).toBeInTheDocument()

    // Default +30 minutes → 1800s.
    await user.click(screen.getByRole("button", { name: /Continue \(\+30 min\)/ }))
    await waitFor(() => expect(input).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /\/input$/.test(c[0]) && c[1]?.method === "POST",
    )!
    expect(JSON.parse(call[1].body as string)).toMatchObject({ extend_duration_seconds: 1800 })
  })

  it("renders a generic violations list (non-final) for a tool_validation block", async () => {
    wireApi({
      detail: run({
        status: "awaiting_input",
        task_lifecycle_phase: "blocked",
        task_error_details: {
          blocked: true,
          reason: "tool_validation",
          summary: "Tool args invalid.",
          metadata: { violations: [{ kind: "missing_arg", tool: "web_search" }] },
        },
      }),
    })
    renderPage()
    expect(await screen.findByText("Tool input needs your help")).toBeInTheDocument()
    expect(screen.getByText("Violations")).toBeInTheDocument()
    expect(screen.getByText("web_search")).toBeInTheDocument()
  })
})

// ── Clarification gate ───────────────────────────────────────────────────────

describe("AgentRunDetail - clarification gate", () => {
  const clarifyDetail = (over: Partial<RunDetailLike> = {}) =>
    run({
      status: "awaiting_input",
      task_lifecycle_phase: "blocked",
      task_error_details: { blocked: true, reason: "awaiting_clarification", summary: "Need a choice." },
      context: {
        clarification_in_run: true,
        clarification_reason: "Pick a direction before I continue.",
        clarification_questions: [
          {
            key: "q1",
            prompt: "Which framework should I use?",
            recommended: "a",
            options: [
              { id: "a", label: "React" },
              { id: "b", label: "Vue" },
            ],
          },
        ],
      },
      ...over,
    })

  it("renders the AgentClarificationCard instead of the generic prompt", async () => {
    wireApi({ detail: clarifyDetail() })
    renderPage()
    expect(await screen.findByText("Which framework should I use?")).toBeInTheDocument()
    expect(screen.getByText("Pick a direction before I continue.")).toBeInTheDocument()
    // Generic awaiting_input panel must NOT be present (clarification takes over).
    expect(screen.queryByText("The agent needs your input to continue.")).not.toBeInTheDocument()
  })

  it("submitting the clarification POSTs clarification_answers and clears the card", async () => {
    const user = userEvent.setup()
    const input = vi.fn().mockResolvedValue({})
    wireApi({ detail: clarifyDetail(), input })
    renderPage()
    await screen.findByText("Which framework should I use?")

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))
    await waitFor(() => expect(input).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /\/input$/.test(c[0]) && c[1]?.method === "POST",
    )!
    const body = JSON.parse(call[1].body as string)
    expect(body.clarification_answers).toBeDefined()
    expect(body.clarification_answers[0]).toMatchObject({ question_key: "q1", option_id: "a" })
    // Optimistic submit unmounts the card.
    await waitFor(() =>
      expect(screen.queryByText("Which framework should I use?")).not.toBeInTheDocument(),
    )
  })
})

// ── Session auto-allow badges ────────────────────────────────────────────────

describe("AgentRunDetail - session auto-allow", () => {
  it("renders the active rule badge and clears a single fingerprint on ×", async () => {
    const user = userEvent.setup()
    const clearAutoAllow = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "running",
        context: {
          session_auto_allows: [
            {
              fingerprint: "fp-1",
              selected_option_label: "Always allow web_search",
              tool_name: "web_search",
              question_type: "tool_use",
            },
          ],
        },
      }),
      clearAutoAllow,
    })
    renderPage()
    expect(await screen.findByText("Session auto-allow active")).toBeInTheDocument()
    expect(screen.getByText("web_search")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "×" }))
    await waitFor(() => expect(clearAutoAllow).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /auto-allow\/clear$/.test(c[0]) && c[1]?.method === "POST",
    )!
    expect(JSON.parse(call[1].body as string)).toMatchObject({ fingerprint: "fp-1" })
  })

  it("renders a Clear all button when more than one rule exists and clears all", async () => {
    const user = userEvent.setup()
    const clearAutoAllow = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "running",
        context: {
          session_auto_allows: [
            { fingerprint: "fp-1", selected_option_label: "Allow A", tool_name: "tool_a", question_type: "t" },
            { fingerprint: "fp-2", selected_option_label: "Allow B", tool_name: "tool_b", question_type: "t" },
          ],
        },
      }),
      clearAutoAllow,
    })
    renderPage()
    await screen.findByText("Session auto-allow active")

    await user.click(screen.getByRole("button", { name: "Clear all" }))
    await waitFor(() => expect(clearAutoAllow).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      (c) => /auto-allow\/clear$/.test(c[0]) && c[1]?.method === "POST",
    )!
    // null fingerprint → empty body object.
    expect(JSON.parse(call[1].body as string)).toEqual({})
  })
})

// ── Workflow view ────────────────────────────────────────────────────────────

describe("AgentRunDetail - Workflow view", () => {
  beforeEach(() => {
    localStorage.setItem("agentRunDetail.viewMode2", "workflow")
  })

  it("renders the workflow graph and the plan checklist with percent complete", async () => {
    wireApi({
      detail: run({
        status: "running",
        plan,
        steps: [
          step({ id: "s1", phase: "think", thought: "Plan it." }),
          step({ id: "s2", phase: "act", action: { tool: "file_write" } }),
        ],
      }),
    })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    expect(screen.getByText("Plan checklist")).toBeInTheDocument()
    expect(screen.getByText("Scaffold project")).toBeInTheDocument()
    expect(screen.getByText("Write components")).toBeInTheDocument()
    // 1 of 3 done → 33% complete (appears in the checklist header).
    expect(screen.getByText("33% complete")).toBeInTheDocument()
  })

  it("switches from Workflow to Simple via the segmented control", async () => {
    const user = userEvent.setup()
    wireApi({ detail: run({ status: "running", plan }) })
    renderPage()
    await screen.findByText("Plan checklist")

    await user.click(screen.getByRole("button", { name: /Simple/ }))
    await waitFor(() => expect(screen.queryByText("Plan checklist")).not.toBeInTheDocument())
    // Simple view shows the AgentRunCard (agent name appears again).
    expect(screen.getAllByText("Sentinel").length).toBeGreaterThanOrEqual(1)
  })
})

// ── Kanban view ──────────────────────────────────────────────────────────────

describe("AgentRunDetail - Kanban view", () => {
  beforeEach(() => {
    localStorage.setItem("agentRunDetail.viewMode2", "kanban")
  })

  it("renders the kanban board derived from the plan items", async () => {
    wireApi({
      detail: run({
        status: "running",
        plan,
        steps: [step({ id: "s1", phase: "act", action: { tool: "shell" } })],
      }),
    })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    // Sub-agent cards derive from plan item descriptions.
    expect(screen.getAllByText(/Scaffold project|Write components|Add tests/).length).toBeGreaterThanOrEqual(1)
  })

  it("shows the Result block in Kanban view on a completed run", async () => {
    wireApi({
      detail: run({ status: "completed", plan, completed_at: "2026-05-01T00:05:00.000Z", result: "Kanban done." }),
    })
    renderPage()
    expect(await screen.findByText("Kanban done.")).toBeInTheDocument()
  })
})

// ── Debug view ───────────────────────────────────────────────────────────────

describe("AgentRunDetail - Debug view", () => {
  beforeEach(() => {
    localStorage.setItem("agentRunDetail.viewMode2", "debug")
  })

  it("renders the debug trace, metrics panel, and plan side panel", async () => {
    wireApi({
      detail: run({
        status: "running",
        current_step: 7,
        cost_usd: 0.25,
        tokens_in: 1500,
        tokens_out: 2500,
        plan,
        steps: [
          step({ id: "s1", phase: "think", thought: '{"summary":"Thinking about scope","thought":"Long reasoning here."}' }),
          step({ id: "s2", phase: "act", action: { tool: "web_search", args: { q: "hello" } } }),
        ],
      }),
    })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    // Metrics panel.
    expect(screen.getByText("Metrics")).toBeInTheDocument()
    expect(screen.getByText("Steps")).toBeInTheDocument()
    // Steps value 7 / 20.
    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByText(/\/ 20/)).toBeInTheDocument()
    // Tokens tile: 1500 + 2500 = 4,000.
    expect(screen.getByText("4,000")).toBeInTheDocument()
    // Plan side panel.
    expect(screen.getByText("Plan")).toBeInTheDocument()
    // Debug trace toolbar copy button.
    expect(screen.getByRole("button", { name: /Copy log/ })).toBeInTheDocument()
  })

  it("renders the 'No steps yet' empty state when the run has no steps", async () => {
    wireApi({ detail: run({ status: "running", steps: [] }) })
    renderPage()
    expect(await screen.findByText("No steps yet.")).toBeInTheDocument()
  })

  it("renders the RunErrorPanel for a failed run with no blocked report", async () => {
    const user = userEvent.setup()
    wireApi({
      detail: run({
        status: "failed",
        completed_at: "2026-05-01T00:05:00.000Z",
        error: 'LiteLLM request failed (429): {"error":{"message":"rate limit exceeded"}}',
        steps: [step({ id: "s1", phase: "think", status: "completed" })],
      }),
    })
    renderPage()
    // Classified title from parseLlmError (429 → rate-limited).
    expect(await screen.findByText("Provider rate-limited")).toBeInTheDocument()
    expect(screen.getByText(/Completed 1 of 1 steps before failing/)).toBeInTheDocument()

    // Expand technical details to show the raw payload.
    await user.click(screen.getByRole("button", { name: /Show technical details/ }))
    expect(screen.getByText(/rate limit exceeded/)).toBeInTheDocument()
  })

  it("shows the awaiting_input mini-prompt in Debug view and posts continue", async () => {
    const user = userEvent.setup()
    const input = vi.fn().mockResolvedValue({})
    wireApi({
      detail: run({
        status: "awaiting_input",
        effective_max_iterations: undefined,
        effective_max_cost_usd: undefined,
        steps: [step({ id: "s1", phase: "observe", observation: "Need input" })],
      }),
      input,
    })
    renderPage()
    expect(await screen.findByText("Agent paused")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Continue \(\+30, \+\$3\)/ }))
    await waitFor(() => expect(input).toHaveBeenCalled())
  })

  it("renders the Open-in-Canvas deep link from a file_write step + project_dir", async () => {
    wireApi({
      detail: run({
        status: "running",
        context: { project_dir: "/work/my-project", project_name: "My Project" },
        steps: [
          step({ id: "s1", phase: "act", action: { tool: "file_write", args: { path: "/work/my-project/index.html" } } }),
        ],
      }),
    })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    expect(screen.getByText("Project Directory")).toBeInTheDocument()
    expect(screen.getByText("My Project")).toBeInTheDocument()
    const link = screen.getByRole("link", { name: /Open in Canvas/ })
    expect(link.getAttribute("href")).toContain("project=my-project")
    expect(link.getAttribute("href")).toContain("path=")
  })
})

// ── View-mode persistence ────────────────────────────────────────────────────

describe("AgentRunDetail - view persistence", () => {
  it("persists the selected view mode to localStorage", async () => {
    const user = userEvent.setup()
    wireApi({ detail: run({ status: "running", plan }) })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })

    await user.click(screen.getByRole("button", { name: /Debug/ }))
    await waitFor(() =>
      expect(localStorage.getItem("agentRunDetail.viewMode2")).toBe("debug"),
    )
  })

  it("restores a previously stored view mode on mount (kanban)", async () => {
    localStorage.setItem("agentRunDetail.viewMode2", "kanban")
    wireApi({ detail: run({ status: "running", plan }) })
    renderPage()
    await screen.findByRole("heading", { name: "Sentinel", level: 1 })
    // Kanban view active → no Simple-view AgentRunCard story sections; plan-derived
    // cards are present instead. Assert a kanban-derived plan description shows.
    expect(screen.getAllByText(/Scaffold project|Write components|Add tests/).length).toBeGreaterThanOrEqual(1)
  })
})
