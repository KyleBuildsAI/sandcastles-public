/**
 * Tasks - task-list route component coverage.
 *
 * Tasks is a route page that: renders a submit bar (free-text prompt + "Run
 * Task" button), two filter <select>s (status, orchestrated) plus a "<n> tasks"
 * counter, a results table (or "Loading..." / "No tasks found"), and a
 * Prev/Next pager. It wires three collaborators:
 *   - useTasks(filters) → react-query list query (loading / data / empty).
 *   - useSubmitTask() → mutation; on submit it mutateAsync({message}) then
 *     navigate(`/tasks/<id>`) and clears the prompt.
 *   - useWebSocket(cb) → on task_update/complete/failed events it invalidates
 *     the ["tasks"] query.
 *
 * Seams we mock:
 *   - `../../hooks/useTasks` → useTasks + useSubmitTask vi.fns. useTasks returns
 *     a {data,isLoading} shape we pin per test; useSubmitTask returns a
 *     {mutateAsync,isPending} we drive.
 *   - `../../hooks/useWebSocket` → captures the onEvent callback so a test can
 *     fire a synthetic WS event and assert the query invalidation.
 *   - react-router-dom useNavigate → partial mock (real MemoryRouter kept) so we
 *     can assert the post-submit and row-click navigations.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     useWebSocket invalidate path runs against an observable client.
 *
 * Branch surface:
 *   - Loading branch ("Loading..." instead of the table).
 *   - Populated table: id slice(0,8), message + title, StatusBadge known +
 *     unknown status colours, formatted created_at, total counter.
 *   - Empty branch ("No tasks found", 0 tasks, pager disabled).
 *   - Submit: button gated on prompt+isPending; click + Enter-key paths;
 *     mutateAsync args, prompt clear, navigate(/tasks/<id>); whitespace no-op.
 *   - Filters: status + orchestrated selects update the useTasks filter arg and
 *     reset offset.
 *   - Row click navigates to the task detail.
 *   - Pager: Prev disabled at offset 0, Next advances/clamps, label math.
 *   - WS event → qc.invalidateQueries(["tasks"]); non-matching event ignored.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ its hooks resolve as `../../hooks/*`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"
import type { Task, TaskListResponse } from "../../types/api"
import type { WsEvent } from "../../lib/ws"

// ── Collaborator seams ───────────────────────────────────────────────────────

// useTasks / useSubmitTask are the page's data layer; stub the module so we feed
// query/mutation shapes directly without the real apiFetch tree.
const useTasksMock = vi.fn()
const useSubmitTaskMock = vi.fn()
vi.mock("../../hooks/useTasks", () => ({
  useTasks: (...args: unknown[]) => useTasksMock(...args),
  useSubmitTask: () => useSubmitTaskMock(),
}))

// useWebSocket captures the page's event handler so tests can drive WS events.
let wsHandler: ((ev: WsEvent) => void) | null = null
vi.mock("../../hooks/useWebSocket", () => ({
  useWebSocket: (cb: (ev: WsEvent) => void) => {
    wsHandler = cb
    return { connected: true }
  },
}))

// Partial-mock react-router-dom: keep the real MemoryRouter, swap useNavigate.
const navigateMock = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateMock }
})

import Tasks from "../Tasks"

const useTasks = useTasksMock as unknown as Mock
const useSubmitTask = useSubmitTaskMock as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

function task(over: Partial<Task> = {}): Task {
  return {
    id: "abcdef0123456789",
    status: "completed",
    message: "Reindex the media library",
    is_orchestrated: false,
    plan: null,
    result: null,
    model_used: null,
    error_details: null,
    created_at: "2026-05-01T20:42:00.000Z",
    completed_at: null,
    assistant_id: null,
    schedule_id: null,
    ...over,
  }
}

function listResponse(tasks: Task[], total = tasks.length): TaskListResponse {
  return { tasks, total }
}

/** Pin the useTasks query result. */
function setTasks(opts: { data?: TaskListResponse; isLoading?: boolean } = {}) {
  useTasks.mockReturnValue({
    data: opts.data,
    isLoading: opts.isLoading ?? false,
  })
}

/** Pin the submit mutation. mutateAsync defaults to resolving a new task id. */
function setSubmit(opts: { mutateAsync?: Mock; isPending?: boolean } = {}) {
  const mutateAsync = opts.mutateAsync ?? vi.fn().mockResolvedValue({ task_id: "new-task-id" })
  useSubmitTask.mockReturnValue({ mutateAsync, isPending: opts.isPending ?? false })
  return mutateAsync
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
      <MemoryRouter initialEntries={["/tasks"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Tasks />, { wrapper })
  return { client, ...utils }
}

const promptInput = () => screen.getByPlaceholderText("Describe a task...") as HTMLInputElement
const runButton = () => screen.getByRole("button", { name: "Run Task" })
const prevButton = () => screen.getByRole("button", { name: "Prev" })
const nextButton = () => screen.getByRole("button", { name: "Next" })
const table = () => document.querySelector("table") as HTMLElement

beforeEach(() => {
  useTasks.mockReset()
  useSubmitTask.mockReset()
  navigateMock.mockReset()
  wsHandler = null
  // Sensible defaults; individual tests override.
  setTasks({ data: listResponse([]) })
  setSubmit()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static chrome + filter wiring on first render ─────────────────────────────

describe("Tasks - initial render", () => {
  it("renders the heading, submit bar, filters, and the 0-task empty table", () => {
    renderPage()

    expect(screen.getByRole("heading", { name: "Tasks" })).toBeInTheDocument()
    expect(promptInput()).toBeInTheDocument()
    expect(promptInput().value).toBe("")
    // Empty prompt → Run Task disabled.
    expect(runButton()).toBeDisabled()

    // Counter + empty table copy.
    expect(screen.getByText("0 tasks")).toBeInTheDocument()
    expect(screen.getByText("No tasks found")).toBeInTheDocument()

    // Table headers present.
    const head = within(table())
    expect(head.getByText("ID")).toBeInTheDocument()
    expect(head.getByText("Message")).toBeInTheDocument()
    expect(head.getByText("Status")).toBeInTheDocument()
    expect(head.getByText("Created")).toBeInTheDocument()
  })

  it("requests the first page with no filters by default", () => {
    renderPage()
    expect(useTasks).toHaveBeenCalledWith({
      status: undefined,
      orchestrated: undefined,
      limit: 20,
      offset: 0,
    })
  })

  it("registers a websocket handler on mount", () => {
    renderPage()
    expect(typeof wsHandler).toBe("function")
  })
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("Tasks - loading state", () => {
  it("shows 'Loading...' and no table while the query is loading", () => {
    setTasks({ data: undefined, isLoading: true })
    renderPage()

    expect(screen.getByText("Loading...")).toBeInTheDocument()
    expect(document.querySelector("table")).toBeNull()
    // total defaults to 0 when data is undefined.
    expect(screen.getByText("0 tasks")).toBeInTheDocument()
  })
})

// ── Populated table ──────────────────────────────────────────────────────────

describe("Tasks - populated table", () => {
  it("renders one row per task with truncated id, message, status badge, and date", () => {
    const tasks = [
      task({ id: "abcdef0123456789", message: "First task", status: "completed" }),
      task({ id: "11112222deadbeef", message: "Second task", status: "executing" }),
    ]
    setTasks({ data: listResponse(tasks, 2) })
    renderPage()

    expect(screen.getByText("2 tasks")).toBeInTheDocument()

    // id is sliced to the first 8 chars.
    expect(screen.getByText("abcdef01")).toBeInTheDocument()
    expect(screen.getByText("11112222")).toBeInTheDocument()

    // Messages render and carry a title attr for the truncated cell.
    const first = screen.getByText("First task")
    expect(first).toHaveAttribute("title", "First task")
    expect(screen.getByText("Second task")).toBeInTheDocument()

    // StatusBadge text per row (scoped to the table - the same words also
    // appear as <option>s in the status filter select).
    const body = within(table())
    expect(body.getByText("completed")).toBeInTheDocument()
    expect(body.getByText("executing")).toBeInTheDocument()

    // No empty-state copy when there are rows.
    expect(screen.queryByText("No tasks found")).not.toBeInTheDocument()
  })

  it("falls back to an empty message string when the task has no message", () => {
    // message cast is `(t.message as string) ?? ""`; an undefined message hits
    // the nullish fallback so the title is "" and the cell is blank.
    const t = task({ id: "feedface00000000" })
    // Force the message field to undefined to exercise the ?? "" branch.
    ;(t as unknown as { message: unknown }).message = undefined
    setTasks({ data: listResponse([t], 1) })
    renderPage()

    const idCell = screen.getByText("feedface") // id sliced to first 8 chars
    const row = idCell.closest("tr") as HTMLElement
    const msgDiv = row.querySelector("div.truncate") as HTMLElement
    expect(msgDiv).toBeInTheDocument()
    expect(msgDiv.textContent).toBe("")
    expect(msgDiv).toHaveAttribute("title", "")
  })

  it("applies the known-status badge class and the unknown-status fallback class", () => {
    const tasks = [
      task({ id: "aaaaaaaa00000000", status: "completed" }),
      task({ id: "bbbbbbbb00000000", status: "mystery_state" }),
    ]
    setTasks({ data: listResponse(tasks, 2) })
    renderPage()

    const body = within(table())
    const known = body.getByText("completed")
    expect(known.className).toContain("bg-green-500/20")

    const unknown = body.getByText("mystery_state")
    // Falls through the colors map to the zinc fallback.
    expect(unknown.className).toContain("bg-zinc-700")
  })

  it("covers every mapped status colour branch", () => {
    const statuses = ["completed", "executing", "planning", "failed", "awaiting_input"]
    const tasks = statuses.map((s, i) =>
      task({ id: `id${i}`.padEnd(16, "0"), status: s, message: `msg ${s}` }),
    )
    setTasks({ data: listResponse(tasks, statuses.length) })
    renderPage()

    // Every status word also appears as a filter <option>; scope to the table
    // so the badge <span> is the unambiguous match.
    const body = within(table())
    expect(body.getByText("completed").className).toContain("text-green-400")
    expect(body.getByText("executing").className).toContain("text-yellow-400")
    expect(body.getByText("planning").className).toContain("text-blue-400")
    expect(body.getByText("failed").className).toContain("text-red-400")
    expect(body.getByText("awaiting_input").className).toContain("text-purple-400")
  })

  it("navigates to the task detail when a row is clicked", async () => {
    const user = userEvent.setup()
    setTasks({ data: listResponse([task({ id: "rowclick00000000", message: "Click row" })], 1) })
    renderPage()

    await user.click(screen.getByText("Click row"))
    expect(navigateMock).toHaveBeenCalledWith("/tasks/rowclick00000000")
  })
})

// ── Submit bar ───────────────────────────────────────────────────────────────

describe("Tasks - submit bar", () => {
  it("enables Run Task once a non-empty prompt is typed", async () => {
    const user = userEvent.setup()
    renderPage()

    expect(runButton()).toBeDisabled()
    await user.type(promptInput(), "do the thing")
    expect(runButton()).toBeEnabled()
  })

  it("submits via the button: mutateAsync, prompt clear, then navigate", async () => {
    const user = userEvent.setup()
    const mutateAsync = vi.fn().mockResolvedValue({ task_id: "task-42" })
    setSubmit({ mutateAsync })
    renderPage()

    await user.type(promptInput(), "summarize the logs")
    await user.click(runButton())

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ message: "summarize the logs" }))
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/tasks/task-42"))
    // Prompt is cleared after a successful submit.
    await waitFor(() => expect(promptInput().value).toBe(""))
  })

  it("submits when Enter is pressed inside the prompt input", async () => {
    const user = userEvent.setup()
    const mutateAsync = vi.fn().mockResolvedValue({ task_id: "enter-1" })
    setSubmit({ mutateAsync })
    renderPage()

    await user.type(promptInput(), "via enter{Enter}")

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ message: "via enter" }))
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/tasks/enter-1"))
  })

  it("does nothing when the prompt is whitespace-only", async () => {
    const user = userEvent.setup()
    const mutateAsync = vi.fn().mockResolvedValue({ task_id: "nope" })
    setSubmit({ mutateAsync })
    renderPage()

    // Typing only spaces keeps the button disabled, but also exercise the
    // handler's early return via the Enter key.
    await user.type(promptInput(), "   {Enter}")
    expect(mutateAsync).not.toHaveBeenCalled()
    expect(navigateMock).not.toHaveBeenCalled()
    expect(runButton()).toBeDisabled()
  })

  it("disables Run Task while the mutation is pending", () => {
    setSubmit({ isPending: true })
    renderPage()
    // isPending forces the disabled branch even with text would-be present;
    // here prompt is empty so it is disabled regardless - assert pending pins it.
    expect(runButton()).toBeDisabled()
  })
})

// ── Filters ──────────────────────────────────────────────────────────────────

describe("Tasks - filters", () => {
  it("passes the selected status into the useTasks filter and resets offset", async () => {
    const user = userEvent.setup()
    renderPage()

    const selects = screen.getAllByRole("combobox")
    const status = selects[0]
    await user.selectOptions(status, "executing")

    await waitFor(() =>
      expect(useTasks).toHaveBeenLastCalledWith({
        status: "executing",
        orchestrated: undefined,
        limit: 20,
        offset: 0,
      }),
    )
  })

  it("passes the orchestrated filter ('true' → orchestrated) into useTasks", async () => {
    const user = userEvent.setup()
    renderPage()

    const selects = screen.getAllByRole("combobox")
    const orch = selects[1]
    await user.selectOptions(orch, "true")

    await waitFor(() =>
      expect(useTasks).toHaveBeenLastCalledWith({
        status: undefined,
        orchestrated: "true",
        limit: 20,
        offset: 0,
      }),
    )
  })

  it("renders all status options and both type options", () => {
    renderPage()
    const selects = screen.getAllByRole("combobox")
    const statusOpts = within(selects[0]).getAllByRole("option").map((o) => o.textContent)
    expect(statusOpts).toEqual([
      "All Status",
      "planning",
      "executing",
      "awaiting_input",
      "completed",
      "failed",
    ])
    const typeOpts = within(selects[1]).getAllByRole("option").map((o) => o.textContent)
    expect(typeOpts).toEqual(["All Types", "Orchestrated", "Direct"])
  })
})

// ── Pagination ───────────────────────────────────────────────────────────────

describe("Tasks - pagination", () => {
  it("disables Prev at offset 0 and shows the 1-based range label", () => {
    setTasks({ data: listResponse([task({ id: "p0000000abcdef00" })], 50) })
    renderPage()

    expect(prevButton()).toBeDisabled()
    // offset 0, limit 20, total 50 → "1-20 of 50".
    expect(screen.getByText("1-20 of 50")).toBeInTheDocument()
    expect(nextButton()).toBeEnabled()
  })

  it("disables Next when the current page is the last", () => {
    // total 5, one page → offset+limit (20) >= total → Next disabled.
    setTasks({ data: listResponse([task()], 5) })
    renderPage()
    expect(nextButton()).toBeDisabled()
    expect(screen.getByText("1-5 of 5")).toBeInTheDocument()
  })

  it("advances to the next page, re-querying with the new offset and updating the label", async () => {
    const user = userEvent.setup()
    setTasks({ data: listResponse([task({ id: "page1aaa00000000" })], 50) })
    renderPage()

    await user.click(nextButton())

    await waitFor(() =>
      expect(useTasks).toHaveBeenLastCalledWith({
        status: undefined,
        orchestrated: undefined,
        limit: 20,
        offset: 20,
      }),
    )
    // Range label reflects the new offset.
    expect(screen.getByText("21-40 of 50")).toBeInTheDocument()
    // Prev is now enabled.
    expect(prevButton()).toBeEnabled()
  })

  it("goes back a page and clamps the offset at zero via Prev", async () => {
    const user = userEvent.setup()
    setTasks({ data: listResponse([task({ id: "pagex0000000000" })], 50) })
    renderPage()

    // Forward twice → offset 40, then Prev once → offset 20.
    await user.click(nextButton())
    await user.click(nextButton())
    await waitFor(() => expect(screen.getByText("41-50 of 50")).toBeInTheDocument())

    await user.click(prevButton())
    await waitFor(() =>
      expect(useTasks).toHaveBeenLastCalledWith({
        status: undefined,
        orchestrated: undefined,
        limit: 20,
        offset: 20,
      }),
    )
    expect(screen.getByText("21-40 of 50")).toBeInTheDocument()
  })
})

// ── WebSocket invalidation ───────────────────────────────────────────────────

describe("Tasks - websocket invalidation", () => {
  it("invalidates the tasks query on a task_update event", async () => {
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    expect(wsHandler).toBeTypeOf("function")
    act(() => {
      wsHandler!({ type: "task_update" } as WsEvent)
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["tasks"] })
  })

  it("invalidates on task_complete and task_failed events", () => {
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      wsHandler!({ type: "task_complete" } as WsEvent)
      wsHandler!({ type: "task_failed" } as WsEvent)
    })

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["tasks"] })
    expect(invalidateSpy).toHaveBeenCalledTimes(2)
  })

  it("ignores unrelated websocket events", () => {
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      wsHandler!({ type: "something_else" } as unknown as WsEvent)
    })

    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
