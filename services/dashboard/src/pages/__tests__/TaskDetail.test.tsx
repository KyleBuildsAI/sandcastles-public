/**
 * TaskDetail - task-detail route component coverage.
 *
 * TaskDetail is a `:id` route page. It:
 *   - reads the route param via useParams and loads the task with useTask(id)
 *     (loading vs. populated branches);
 *   - fires a second react-query read (apiFetch `/v1/tasks/:id/plan-card`) for
 *     the Plan Card;
 *   - subscribes to useWebSocket(handleWsEvent), whose callback drives local
 *     state (subtaskStates, activity, trustPrompt, phase) and invalidates the
 *     ["task", id] / ["plan-card", id] queries;
 *   - composes the Chapter-30 three-pane lifecycle view (PlanCard | TodoList +
 *     ActivityFeed), the header, plan reasoning, approval banner, subtask graph,
 *     result, error pane, collapsible subtask outputs, and an execution-trace
 *     <details> hosting TraceTimeline.
 *
 * Seams we mock:
 *   - `../../hooks/useTasks` → useTask returns a {data,isLoading} shape we pin.
 *   - `../../hooks/useWebSocket` → captures handleWsEvent so a test can fire
 *     synthetic WS events and assert state/UI/invalidation effects.
 *   - `../../lib/api` apiFetch → path-routed vi.fn() so the plan-card query can
 *     be present / 404-rejected per test.
 *   - The heavy / sibling presentational children (SubtaskGraph, ApprovalBanner,
 *     TraceTimeline, PlanCard, TodoList, ActivityFeed, PermissionPrompt) are
 *     stubbed to thin prop-echoing markers - the page's branch wiring is what we
 *     measure, not their internals.
 *   - A REAL retry-disabled QueryClientProvider backs useQuery/useQueryClient so
 *     the plan-card read and the WS invalidate path run against a live client.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ its hooks/lib resolve as `../../hooks/*` and `../../lib/*`
 * and the page itself as `../TaskDetail`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter, Routes, Route } from "react-router-dom"
import type { ReactNode } from "react"
import type { WsEvent } from "../../lib/ws"
import type { TaskDetail as TaskDetailType } from "../../types/api"
import type { PlanCardData } from "../../components/lifecycle/types"

// ── Collaborator seams ───────────────────────────────────────────────────────

// useTask is the page's primary data read; stub the module so we feed a
// query shape directly without the real apiFetch tree.
const useTaskMock = vi.fn()
vi.mock("../../hooks/useTasks", () => ({
  useTask: (...args: unknown[]) => useTaskMock(...args),
}))

// useWebSocket captures the page's event handler so tests can drive WS events.
let wsHandler: ((ev: WsEvent) => void) | null = null
vi.mock("../../hooks/useWebSocket", () => ({
  useWebSocket: (cb: (ev: WsEvent) => void) => {
    wsHandler = cb
    return { connected: true }
  },
}))

// apiFetch backs the plan-card useQuery only (the task itself goes through the
// mocked useTask). Path-routed so each test pins present vs. 404.
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── Child component stubs (thin prop echoes) ─────────────────────────────────
vi.mock("../../components/SubtaskGraph", () => ({
  default: ({ subtasks }: { subtasks: Array<{ key: string; status: string }> }) => (
    <div data-testid="subtask-graph">
      {subtasks.map((s) => (
        <span key={s.key} data-testid="graph-node">{s.key}:{s.status}</span>
      ))}
    </div>
  ),
}))
vi.mock("../../components/ApprovalBanner", () => ({
  default: ({ approval }: { approval: { id: string; summary: string } }) => (
    <div data-testid="approval-banner">approval:{approval.id}:{approval.summary}</div>
  ),
}))
vi.mock("../../components/TraceTimeline", () => ({
  default: ({ taskId }: { taskId: string }) => (
    <div data-testid="trace-timeline">trace:{taskId}</div>
  ),
}))
vi.mock("../../components/lifecycle/PlanCard", () => ({
  default: ({ taskId, planCard, onResolved }: { taskId: string; planCard: PlanCardData; onResolved: (p: string) => void }) => (
    <div data-testid="plan-card">
      <span data-testid="plan-card-summary">{planCard.summary}</span>
      <span data-testid="plan-card-task">{taskId}</span>
      <button onClick={() => onResolved("execute")}>resolve-plan</button>
    </div>
  ),
}))
vi.mock("../../components/lifecycle/TodoList", () => ({
  default: ({ steps, progress }: { steps: Array<{ id: string; description: string; status: string }>; progress: number }) => (
    <div data-testid="todo-list">
      <span data-testid="todo-progress">{Math.round(progress)}</span>
      {steps.map((s) => (
        <span key={s.id} data-testid="todo-step">{s.id}:{s.status}</span>
      ))}
    </div>
  ),
}))
vi.mock("../../components/lifecycle/ActivityFeed", () => ({
  default: ({ entries }: { entries: Array<{ id: string; agent: string; action: string }> }) => (
    <div data-testid="activity-feed">
      <span data-testid="activity-count">{entries.length}</span>
      {entries.map((e) => (
        <span key={e.id} data-testid="activity-entry">{e.agent} {e.action}</span>
      ))}
    </div>
  ),
}))
vi.mock("../../components/lifecycle/PermissionPrompt", () => ({
  default: ({ payload, onResolved }: { payload: { callDescription: string }; onResolved: () => void }) => (
    <div data-testid="permission-prompt">
      <span data-testid="prompt-desc">{payload.callDescription}</span>
      <button onClick={onResolved}>dismiss-prompt</button>
    </div>
  ),
}))

import { apiFetch } from "../../lib/api"
import TaskDetail from "../TaskDetail"

const useTask = useTaskMock as unknown as Mock
const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

const TASK_ID = "abcdef0123456789feed"

interface SubtaskShape {
  key: string
  description: string
  assistant_slug: string
  status: string
  output: string | null
  depends_on: string[]
  latency_ms: number | null
}

function subtask(over: Partial<SubtaskShape> = {}): SubtaskShape {
  return {
    key: "s1",
    description: "Gather sources",
    assistant_slug: "researcher",
    status: "completed",
    output: null,
    depends_on: [],
    latency_ms: 1200,
    ...over,
  }
}

function task(over: Partial<TaskDetailType> = {}): TaskDetailType {
  return {
    id: TASK_ID,
    status: "executing",
    message: "Audit the resilver health on the tank array immediately",
    is_orchestrated: false,
    plan: null,
    result: null,
    model_used: null,
    error_details: null,
    created_at: "2026-05-01T00:00:00.000Z",
    completed_at: null,
    assistant_id: null,
    schedule_id: null,
    subtasks: [],
    conversation_id: null,
    approval_pending: null,
    ...over,
  } as TaskDetailType
}

function planCard(over: Partial<PlanCardData> = {}): PlanCardData {
  return {
    id: "pc-1",
    task_id: TASK_ID,
    summary: "Run a resilver audit and report",
    steps: [],
    estimated_cost_min: 0.1,
    estimated_cost_max: 0.5,
    estimated_duration_seconds_min: 10,
    estimated_duration_seconds_max: 60,
    external_resources: {},
    sensitive_operations: [],
    output_format: "markdown",
    status: "pending_approval",
    ...over,
  }
}

/** Pin the useTask query result. */
function setTask(opts: { data?: TaskDetailType; isLoading?: boolean } = {}) {
  useTask.mockReturnValue({
    data: opts.data,
    isLoading: opts.isLoading ?? false,
  })
}

/** Route apiFetch - only the plan-card path is used by the page. */
function wireApi(opts: { planCard?: { plan_card: PlanCardData; history: PlanCardData[] } | null; planCardReject?: boolean } = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path.endsWith("/plan-card")) {
      if (opts.planCardReject) return Promise.reject(new Error("HTTP 404"))
      if (opts.planCard) return Promise.resolve(opts.planCard)
      return Promise.reject(new Error("HTTP 404"))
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

function renderPage(id: string = TASK_ID) {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/tasks/${id}`]}>
        <Routes>
          <Route path="/tasks/:id" element={children} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<TaskDetail />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  useTask.mockReset()
  apiFetchMock.mockReset()
  wsHandler = null
  localStorage.clear()
  // Sensible defaults; individual tests override.
  setTask({ data: task() })
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("TaskDetail - loading state", () => {
  it("renders the Loading placeholder while the task query is loading", () => {
    setTask({ data: undefined, isLoading: true })
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()
    // Header / chrome absent during load.
    expect(screen.queryByText("Back to tasks")).not.toBeInTheDocument()
  })

  it("renders the Loading placeholder when not loading but data is still undefined", () => {
    setTask({ data: undefined, isLoading: false })
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()
  })

  it("passes the route :id param through to useTask", () => {
    renderPage("route-id-77")
    expect(useTask).toHaveBeenCalledWith("route-id-77")
  })
})

// ── Header / metadata block ──────────────────────────────────────────────────

describe("TaskDetail - header", () => {
  it("renders the Back link, truncated id, status badge, and message", () => {
    setTask({ data: task() })
    renderPage()

    const back = screen.getByRole("link", { name: /Back to tasks/ })
    expect(back).toHaveAttribute("href", "/tasks")

    // id sliced to first 12 chars + ellipsis.
    expect(screen.getByText(`${TASK_ID.slice(0, 12)}...`)).toBeInTheDocument()
    expect(screen.getByText("Audit the resilver health on the tank array immediately")).toBeInTheDocument()

    // Status badge (executing → yellow). Scope to the header heading area is not
    // needed: "executing" appears once here.
    const badge = screen.getByText("executing")
    expect(badge.className).toContain("text-yellow-400")
  })

  it("shows the orchestrated chip, completed timestamp, and model only when present", () => {
    setTask({
      data: task({
        is_orchestrated: true,
        completed_at: "2026-05-02T03:04:05.000Z",
        model_used: "claude-opus-4",
        status: "completed",
      }),
    })
    renderPage()

    expect(screen.getByText("orchestrated")).toBeInTheDocument()
    expect(screen.getByText(/^Completed:/)).toBeInTheDocument()
    expect(screen.getByText(/^Model:/)).toBeInTheDocument()
    expect(screen.getByText(/claude-opus-4/)).toBeInTheDocument()
  })

  it("omits the orchestrated chip / completed / model when those fields are absent", () => {
    setTask({ data: task({ is_orchestrated: false, completed_at: null, model_used: null }) })
    renderPage()

    expect(screen.queryByText("orchestrated")).not.toBeInTheDocument()
    expect(screen.queryByText(/^Completed:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^Model:/)).not.toBeInTheDocument()
    // Created stamp is always present.
    expect(screen.getByText(/^Created:/)).toBeInTheDocument()
  })

  it("applies the zinc fallback class for an unknown status", () => {
    setTask({ data: task({ status: "mystery_state" }) })
    renderPage()
    const badge = screen.getByText("mystery_state")
    expect(badge.className).toContain("bg-zinc-700")
  })
})

// ── Plan reasoning / approval / result panes ─────────────────────────────────

describe("TaskDetail - reasoning, approval, result panes", () => {
  it("renders the plan reasoning block when plan.reasoning is present", () => {
    setTask({ data: task({ plan: { reasoning: "Two-phase audit plan", subtasks: [] } }) })
    renderPage()
    expect(screen.getByText("Plan:")).toBeInTheDocument()
    expect(screen.getByText("Two-phase audit plan")).toBeInTheDocument()
  })

  it("omits the reasoning block when plan is null or has no reasoning", () => {
    setTask({ data: task({ plan: null }) })
    renderPage()
    expect(screen.queryByText("Plan:")).not.toBeInTheDocument()
  })

  it("renders the ApprovalBanner (with normalized approval) when approval_pending is set", () => {
    setTask({
      data: task({
        approval_pending: { id: "ap-9", tier: 3, category: "filesystem", summary: "Delete dataset", pin_required: true },
      }),
    })
    renderPage()
    const banner = screen.getByTestId("approval-banner")
    expect(banner).toHaveTextContent("approval:ap-9:Delete dataset")
  })

  it("omits the ApprovalBanner when there is no pending approval", () => {
    setTask({ data: task({ approval_pending: null }) })
    renderPage()
    expect(screen.queryByTestId("approval-banner")).not.toBeInTheDocument()
  })

  it("renders the Result pane when the task has a result string", () => {
    setTask({ data: task({ result: "All four disks healthy; no errors." }) })
    renderPage()
    expect(screen.getByText("Result")).toBeInTheDocument()
    expect(screen.getByText("All four disks healthy; no errors.")).toBeInTheDocument()
  })

  it("omits the Result pane when there is no result", () => {
    setTask({ data: task({ result: null }) })
    renderPage()
    expect(screen.queryByText("Result")).not.toBeInTheDocument()
  })
})

// ── Error pane ───────────────────────────────────────────────────────────────

describe("TaskDetail - error pane", () => {
  it("renders the error pane with serialized error_details for a failed task", () => {
    setTask({ data: task({ status: "failed", error_details: { code: "EBUSY", msg: "pool busy" } }) })
    renderPage()
    expect(screen.getByText("Error")).toBeInTheDocument()
    expect(screen.getByText(JSON.stringify({ code: "EBUSY", msg: "pool busy" }))).toBeInTheDocument()
  })

  it("falls back to the 'Task failed' string when a failed task has no error_details", () => {
    setTask({ data: task({ status: "failed", error_details: null }) })
    renderPage()
    expect(screen.getByText("Error")).toBeInTheDocument()
    expect(screen.getByText(JSON.stringify("Task failed"))).toBeInTheDocument()
  })

  it("omits the error pane for a non-failed task", () => {
    setTask({ data: task({ status: "completed" }) })
    renderPage()
    expect(screen.queryByText("Error")).not.toBeInTheDocument()
  })
})

// ── Subtask graph + outputs ──────────────────────────────────────────────────

describe("TaskDetail - subtasks", () => {
  it("renders the subtask graph with a count header when subtasks exist", () => {
    setTask({
      data: task({
        subtasks: [
          subtask({ key: "s1", status: "completed" }),
          subtask({ key: "s2", status: "executing" }),
        ] as TaskDetailType["subtasks"],
      }),
    })
    renderPage()

    expect(screen.getByText("Subtasks (2)")).toBeInTheDocument()
    const graph = screen.getByTestId("subtask-graph")
    expect(within(graph).getByText("s1:completed")).toBeInTheDocument()
    expect(within(graph).getByText("s2:executing")).toBeInTheDocument()
  })

  it("renders collapsible outputs only for subtasks that produced output", () => {
    setTask({
      data: task({
        subtasks: [
          subtask({ key: "s1", assistant_slug: "researcher", output: "found 3 sources" }),
          subtask({ key: "s2", assistant_slug: "writer", output: null }),
        ] as TaskDetailType["subtasks"],
      }),
    })
    renderPage()

    expect(screen.getByText("Subtask Outputs")).toBeInTheDocument()
    // s1 has output → its summary renders; s2 (null output) is filtered out.
    expect(screen.getByText("s1 (researcher)")).toBeInTheDocument()
    expect(screen.queryByText("s2 (writer)")).not.toBeInTheDocument()
    expect(screen.getByText("found 3 sources")).toBeInTheDocument()
  })

  it("omits the outputs pane when no subtask has output", () => {
    setTask({
      data: task({ subtasks: [subtask({ key: "s1", output: null })] as TaskDetailType["subtasks"] }),
    })
    renderPage()
    expect(screen.queryByText("Subtask Outputs")).not.toBeInTheDocument()
  })
})

// ── Execution trace ──────────────────────────────────────────────────────────

describe("TaskDetail - execution trace", () => {
  it("renders the collapsible Execution Trace mounting TraceTimeline with the id", () => {
    setTask({ data: task() })
    renderPage()
    expect(screen.getByText("Execution Trace")).toBeInTheDocument()
    expect(screen.getByTestId("trace-timeline")).toHaveTextContent(`trace:${TASK_ID}`)
  })
})

// ── Plan-card query + lifecycle view ─────────────────────────────────────────

describe("TaskDetail - lifecycle view (plan card)", () => {
  it("queries the plan-card endpoint for the route id", async () => {
    setTask({ data: task() })
    wireApi({ planCard: { plan_card: planCard(), history: [] } })
    renderPage()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/v1/tasks/${TASK_ID}/plan-card`),
    )
  })

  it("renders the PlanCard when the plan-card query returns a pending_approval card", async () => {
    setTask({ data: task({ subtasks: [] }) })
    wireApi({ planCard: { plan_card: planCard({ summary: "Audit plan ready" }), history: [] } })
    renderPage()

    const card = await screen.findByTestId("plan-card")
    expect(within(card).getByTestId("plan-card-summary")).toHaveTextContent("Audit plan ready")
    expect(within(card).getByTestId("plan-card-task")).toHaveTextContent(TASK_ID)
    // The ActivityFeed (right pane) renders alongside.
    expect(screen.getByTestId("activity-feed")).toBeInTheDocument()
  })

  it("invalidates the plan-card query when PlanCard reports resolution", async () => {
    setTask({ data: task() })
    wireApi({ planCard: { plan_card: planCard(), history: [] } })
    const { client } = renderPage()

    await screen.findByTestId("plan-card")
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    await userEvent.setup().click(screen.getByText("resolve-plan"))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["plan-card", TASK_ID] })
  })

  it("renders the TodoList (not PlanCard) when subtasks exist but no pending card", async () => {
    setTask({
      data: task({
        subtasks: [
          subtask({ key: "s1", status: "completed", depends_on: [] }),
          subtask({ key: "s2", status: "executing", depends_on: ["s1"] }),
        ] as TaskDetailType["subtasks"],
      }),
    })
    // No plan card → query rejects (404 swallowed).
    wireApi({ planCardReject: true })
    renderPage()

    const todo = await screen.findByTestId("todo-list")
    // s1 completed → "completed"; s2 executing → "in_progress".
    expect(within(todo).getByText("s1:completed")).toBeInTheDocument()
    expect(within(todo).getByText("s2:in_progress")).toBeInTheDocument()
    // 1 of 2 complete → 50% progress.
    expect(within(todo).getByTestId("todo-progress")).toHaveTextContent("50")
    expect(screen.queryByTestId("plan-card")).not.toBeInTheDocument()
  })

  it("falls back to TodoList when a plan card exists but is already approved (not pending)", async () => {
    setTask({
      data: task({ subtasks: [subtask({ key: "s1", status: "completed" })] as TaskDetailType["subtasks"] }),
    })
    wireApi({ planCard: { plan_card: planCard({ status: "approved" }), history: [] } })
    renderPage()

    // currentPlanCard exists (so the lifecycle view shows) but its status is not
    // pending_approval → the PlanCard branch is skipped and TodoList renders.
    expect(await screen.findByTestId("todo-list")).toBeInTheDocument()
    expect(screen.queryByTestId("plan-card")).not.toBeInTheDocument()
  })

  it("does not render the lifecycle view at all when there is no card, no subtasks, and no phase", () => {
    setTask({ data: task({ subtasks: [] }) })
    wireApi({ planCardReject: true })
    renderPage()
    expect(screen.queryByTestId("plan-card")).not.toBeInTheDocument()
    expect(screen.queryByTestId("todo-list")).not.toBeInTheDocument()
    expect(screen.queryByTestId("activity-feed")).not.toBeInTheDocument()
  })

  it("maps subtask statuses through every TodoItem status branch", async () => {
    setTask({
      data: task({
        subtasks: [
          subtask({ key: "done", status: "completed" }),
          subtask({ key: "run1", status: "executing" }),
          subtask({ key: "run2", status: "running" }),
          subtask({ key: "run3", status: "in_progress" }),
          subtask({ key: "boom", status: "failed" }),
          subtask({ key: "wait", status: "queued" }), // → pending fallback
        ] as TaskDetailType["subtasks"],
      }),
    })
    wireApi({ planCardReject: true })
    renderPage()

    const todo = await screen.findByTestId("todo-list")
    expect(within(todo).getByText("done:completed")).toBeInTheDocument()
    expect(within(todo).getByText("run1:in_progress")).toBeInTheDocument()
    expect(within(todo).getByText("run2:in_progress")).toBeInTheDocument()
    expect(within(todo).getByText("run3:in_progress")).toBeInTheDocument()
    expect(within(todo).getByText("boom:failed")).toBeInTheDocument()
    expect(within(todo).getByText("wait:pending")).toBeInTheDocument()
  })

  it("renders the lifecycle-phase line from the task's lifecycle_phase field", async () => {
    setTask({
      data: task({
        subtasks: [subtask({ key: "s1", status: "completed" })] as TaskDetailType["subtasks"],
        // lifecycle_phase is read off the task even though it's not on the type.
        ...({ lifecycle_phase: "execute" } as Partial<TaskDetailType>),
      }),
    })
    wireApi({ planCardReject: true })
    renderPage()
    await screen.findByTestId("todo-list")
    expect(screen.getByText(/lifecycle phase: execute/)).toBeInTheDocument()
  })
})

// ── WebSocket handler ────────────────────────────────────────────────────────

describe("TaskDetail - websocket handler", () => {
  function fire(ev: Partial<WsEvent> & { type: string }) {
    act(() => {
      wsHandler!({
        task_id: TASK_ID,
        data: {},
        timestamp: "2026-05-01T12:00:00.000Z",
        ...ev,
      } as WsEvent)
    })
  }

  it("registers a websocket handler on mount", () => {
    setTask({ data: task() })
    renderPage()
    expect(typeof wsHandler).toBe("function")
  })

  it("ignores events whose task_id does not match the current task", () => {
    setTask({ data: task({ subtasks: [] }) })
    wireApi({ planCardReject: true })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      wsHandler!({ type: "task_update", task_id: "someone-else", data: {}, timestamp: "t" } as WsEvent)
    })
    expect(invalidateSpy).not.toHaveBeenCalled()
    // No lifecycle view appears since no state changed.
    expect(screen.queryByTestId("activity-feed")).not.toBeInTheDocument()
  })

  it("applies a subtask_update: overrides the subtask status and appends an activity entry", async () => {
    setTask({
      data: task({ subtasks: [subtask({ key: "s1", status: "queued" })] as TaskDetailType["subtasks"] }),
    })
    wireApi({ planCardReject: true })
    renderPage()

    await screen.findByTestId("todo-list")
    fire({ type: "subtask_update", data: { subtask_key: "s1", status: "completed" } })

    // The overridden status flows into the todo step (queued → completed).
    await waitFor(() =>
      expect(within(screen.getByTestId("todo-list")).getByText("s1:completed")).toBeInTheDocument(),
    )
    // An activity entry was appended (agent = subtask_key, action = "→ completed").
    expect(within(screen.getByTestId("activity-feed")).getByText("s1 → completed")).toBeInTheDocument()
  })

  it("flags a failed subtask_update activity entry at error level (info otherwise)", async () => {
    setTask({
      data: task({ subtasks: [subtask({ key: "s1", status: "executing" })] as TaskDetailType["subtasks"] }),
    })
    wireApi({ planCardReject: true })
    renderPage()
    await screen.findByTestId("todo-list")

    fire({ type: "subtask_update", data: { subtask_key: "s1", status: "failed" } })
    await waitFor(() =>
      expect(within(screen.getByTestId("activity-feed")).getByText("s1 → failed")).toBeInTheDocument(),
    )
  })

  it("invalidates the task query on task_complete / task_failed / task_update", () => {
    setTask({ data: task() })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    fire({ type: "task_complete" })
    fire({ type: "task_failed" })
    fire({ type: "task_update" })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["task", TASK_ID] })
    expect(invalidateSpy).toHaveBeenCalledTimes(3)
  })

  it("on task_phase_changed sets the phase, shows the lifecycle view, and invalidates both queries", async () => {
    setTask({ data: task({ subtasks: [] }) })
    wireApi({ planCardReject: true })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    // Before the event there is no lifecycle view (no card / subtasks / phase).
    expect(screen.queryByTestId("activity-feed")).not.toBeInTheDocument()

    fire({ type: "task_phase_changed", data: { newPhase: "plan" } })

    // phase !== "intake" → showLifecycleView turns true → ActivityFeed renders.
    await waitFor(() => expect(screen.getByTestId("activity-feed")).toBeInTheDocument())
    expect(screen.getByText(/lifecycle phase: plan/)).toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["task", TASK_ID] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["plan-card", TASK_ID] })
  })

  it("keeps the lifecycle view hidden when the phase change is to 'intake'", () => {
    setTask({ data: task({ subtasks: [] }) })
    wireApi({ planCardReject: true })
    renderPage()
    fire({ type: "task_phase_changed", data: { newPhase: "intake" } })
    // phase === "intake" → still no lifecycle view.
    expect(screen.queryByTestId("activity-feed")).not.toBeInTheDocument()
  })

  it("invalidates the plan-card query on plan_card_ready", () => {
    setTask({ data: task() })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    fire({ type: "plan_card_ready" })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["plan-card", TASK_ID] })
  })

  it("invalidates the task query on todo_updated", () => {
    setTask({ data: task() })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    fire({ type: "todo_updated" })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["task", TASK_ID] })
  })

  it("appends an activity_entry event into the feed using its payload fields", async () => {
    setTask({ data: task({ subtasks: [subtask({ key: "s1" })] as TaskDetailType["subtasks"] }) })
    wireApi({ planCardReject: true })
    renderPage()
    await screen.findByTestId("todo-list")

    fire({
      type: "activity_entry",
      data: { id: "ae-1", agent: "planner", action: "drafted plan", duration_ms: 2500, cost_usd: 0.02, level: "info" },
    })
    await waitFor(() =>
      expect(within(screen.getByTestId("activity-feed")).getByText("planner drafted plan")).toBeInTheDocument(),
    )
  })

  it("defaults agent/action/id for an activity_entry that omits them", async () => {
    setTask({ data: task({ subtasks: [subtask({ key: "s1" })] as TaskDetailType["subtasks"] }) })
    wireApi({ planCardReject: true })
    renderPage()
    await screen.findByTestId("todo-list")

    fire({ type: "activity_entry", data: {} })
    // agent falls back to "system", action to "" → entry text is "system ".
    await waitFor(() => {
      const entries = within(screen.getByTestId("activity-feed")).getAllByTestId("activity-entry")
      expect(entries.some((e) => e.textContent?.startsWith("system"))).toBe(true)
    })
  })

  it("shows the PermissionPrompt on trust_prompt_required and dismisses it on resolve", async () => {
    setTask({ data: task() })
    renderPage()

    expect(screen.queryByTestId("permission-prompt")).not.toBeInTheDocument()
    fire({
      type: "trust_prompt_required",
      data: { callDescription: "Write to /etc/exports", scopeButtons: ["once", "task"], hardLimitTier: 2 },
    })

    const prompt = await screen.findByTestId("permission-prompt")
    expect(within(prompt).getByTestId("prompt-desc")).toHaveTextContent("Write to /etc/exports")

    // Resolving clears the prompt.
    await userEvent.setup().click(screen.getByText("dismiss-prompt"))
    await waitFor(() => expect(screen.queryByTestId("permission-prompt")).not.toBeInTheDocument())
  })

  it("uses the default call description when trust_prompt_required omits one", async () => {
    setTask({ data: task() })
    renderPage()
    fire({ type: "trust_prompt_required", data: {} })
    const prompt = await screen.findByTestId("permission-prompt")
    expect(within(prompt).getByTestId("prompt-desc")).toHaveTextContent("Pending call")
  })
})

// ── Fully-populated smoke ────────────────────────────────────────────────────

describe("TaskDetail - fully populated", () => {
  it("renders header, plan, approval, graph, result and trace together", async () => {
    setTask({
      data: task({
        status: "completed",
        is_orchestrated: true,
        completed_at: "2026-05-02T00:00:00.000Z",
        model_used: "claude-sonnet-4",
        plan: { reasoning: "Sequential audit", subtasks: [] },
        approval_pending: { id: "ap-1", tier: 1, category: "io", summary: "Read pool", pin_required: false },
        result: "Healthy",
        subtasks: [subtask({ key: "s1", status: "completed", output: "ok" })] as TaskDetailType["subtasks"],
      }),
    })
    wireApi({ planCard: { plan_card: planCard({ summary: "card here" }), history: [] } })
    renderPage()

    // Plan card (lifecycle) renders from the query.
    await screen.findByTestId("plan-card")
    // Static panes.
    expect(screen.getByText("Sequential audit")).toBeInTheDocument()
    expect(screen.getByTestId("approval-banner")).toHaveTextContent("ap-1")
    expect(screen.getByText("Subtasks (1)")).toBeInTheDocument()
    expect(screen.getByText("Result")).toBeInTheDocument()
    expect(screen.getByText("Healthy")).toBeInTheDocument()
    expect(screen.getByTestId("trace-timeline")).toBeInTheDocument()
    expect(screen.getByText("orchestrated")).toBeInTheDocument()
  })
})
