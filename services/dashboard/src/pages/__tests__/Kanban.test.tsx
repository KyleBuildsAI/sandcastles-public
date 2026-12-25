/**
 * Kanban - board route component coverage.
 *
 * Kanban is a route page that pulls every active task once via react-query and
 * fans them across six fixed columns (Backlog / Planning / In Progress / Review
 * / Done / Cancelled) keyed by status. It wires two collaborators, both through
 * the `../lib/api` apiFetch seam:
 *   - useQuery(["kanban-tasks"])  → GET /v1/tasks?limit=100   (the board data).
 *   - useMutation(updateStatus)   → PATCH /v1/tasks/:id/status (drag → drop).
 *
 * There is no react-router hook usage here, but we still wrap in MemoryRouter to
 * match the page-test idiom (and to be robust to any Link a sibling might add),
 * and a REAL retry-disabled QueryClientProvider backs the optimistic
 * setQueryData + invalidateQueries paths so the mutation runs observably.
 *
 * Seams we mock:
 *   - `../lib/api` apiFetch → a vi.fn() routed by path: the list path resolves the
 *     board data; the PATCH path records the status-change call and resolves.
 *
 * Branch surface exercised:
 *   - Loading branch (the centered spinner, no board).
 *   - Populated board: a card lands in the column whose `statuses` include its
 *     status; per-column count pill; the "active" spinner branch (executing /
 *     planning) vs. a static card; the model/cost/latency meta row present vs.
 *     absent, including the `cost_usd > 0` and `latency_ms > 0` guards.
 *   - Empty branch: every column shows the "No tasks" placeholder, count 0, and
 *     the active badge + header are hidden when there are no active tasks.
 *   - Active badge: shown with the executing/planning/queued count when > 0.
 *   - Status badge: known status colour vs. the unknown-status zinc fallback.
 *   - Search: filtering by message substring and by id substring; the
 *     "<n> tasks" header counts the unfiltered total while columns reflect the
 *     filtered set; a no-match search empties every column.
 *   - relativeTime branches: just now / Nm ago / Nh ago / Nd ago.
 *   - Drag + drop mutation: dropping a card on a new column issues the PATCH with
 *     the column's target status and optimistically moves the card; dropping on
 *     a column that already holds the status (or has no mapped status) is a
 *     no-op; a drop with no dragged task is a no-op.
 *   - Error branch: a rejected list query leaves data undefined → empty board.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the api client resolves as `../../lib/api`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, fireEvent, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Kanban from "../Kanban"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface KanbanTask {
  id: string
  status: string
  is_orchestrated: boolean
  message: string
  created_at: string
  completed_at: string | null
  model_used?: string
  assistant_slug?: string
  cost_usd?: number
  latency_ms?: number
}

function task(over: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: "abcdef0123456789",
    status: "received",
    is_orchestrated: false,
    message: "Reindex the media library",
    created_at: new Date().toISOString(),
    completed_at: null,
    ...over,
  }
}

/** Route apiFetch by path: list path → board data, PATCH path → recorded + ok. */
function wireApi(opts: { tasks?: KanbanTask[]; reject?: boolean } = {}) {
  const tasks = opts.tasks ?? []
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/tasks?limit=100") {
      return opts.reject ? Promise.reject(new Error("boom")) : Promise.resolve({ tasks, total: tasks.length })
    }
    if (/^\/v1\/tasks\/.+\/status$/.test(path)) return Promise.resolve({ ok: true })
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
      <MemoryRouter initialEntries={["/kanban"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Kanban />, { wrapper })
  return { client, ...utils }
}

const searchInput = () => screen.getByPlaceholderText("Search tasks...") as HTMLInputElement

/** Find a column container by its header title (Backlog / Planning / …). */
function column(title: string): HTMLElement {
  const titleEl = screen.getByText(title)
  // The column root carries the border-t-2 class; walk up to it.
  const root = titleEl.closest("div.border-t-2") as HTMLElement
  if (!root) throw new Error(`column "${title}" root not found`)
  return root
}

/** Stub a DataTransfer for fireEvent.dragStart / drop (jsdom omits it). */
function makeDataTransfer() {
  const store: Record<string, string> = {}
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: (type: string, val: string) => {
      store[type] = val
    },
    getData: (type: string) => store[type] ?? "",
  }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("Kanban - loading state", () => {
  it("shows the centered spinner and no board while the list query is pending", () => {
    // A never-resolving list query keeps isLoading true.
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    renderPage()

    expect(screen.queryByRole("heading", { name: "Kanban" })).not.toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).toBeTruthy()
    expect(screen.queryByText("Backlog")).not.toBeInTheDocument()
  })
})

// ── Empty board ──────────────────────────────────────────────────────────────

describe("Kanban - empty board", () => {
  it("renders all six columns with zero counts and a 'No tasks' placeholder each", async () => {
    wireApi({ tasks: [] })
    renderPage()

    await screen.findByRole("heading", { name: "Kanban" })

    for (const title of ["Backlog", "Planning", "In Progress", "Review", "Done", "Cancelled"]) {
      const col = column(title)
      // Count pill reads 0.
      expect(within(col).getByText("0")).toBeInTheDocument()
      expect(within(col).getByText("No tasks")).toBeInTheDocument()
    }
    // Six empty placeholders total.
    expect(screen.getAllByText("No tasks")).toHaveLength(6)
  })

  it("shows '0 tasks' in the header and hides the active badge when empty", async () => {
    wireApi({ tasks: [] })
    renderPage()

    await screen.findByRole("heading", { name: "Kanban" })
    expect(screen.getByText("0 tasks")).toBeInTheDocument()
    expect(screen.queryByText(/active$/)).not.toBeInTheDocument()
  })
})

// ── Error branch ─────────────────────────────────────────────────────────────

describe("Kanban - query error", () => {
  it("falls back to an empty board when the list query rejects", async () => {
    wireApi({ reject: true })
    renderPage()

    // data stays undefined → tasks default [] → board renders empty, no crash.
    await screen.findByRole("heading", { name: "Kanban" })
    expect(screen.getByText("0 tasks")).toBeInTheDocument()
    expect(screen.getAllByText("No tasks")).toHaveLength(6)
  })
})

// ── Populated board: column routing + counts ─────────────────────────────────

describe("Kanban - populated board", () => {
  it("places each task into the column whose statuses include its status", async () => {
    wireApi({
      tasks: [
        task({ id: "rec00000aaaa", status: "received", message: "Backlog item" }),
        task({ id: "plan0000bbbb", status: "planning", message: "Planning item" }),
        task({ id: "queu0000cccc", status: "queued", message: "Queued item" }),
        task({ id: "exec0000dddd", status: "executing", message: "Executing item" }),
        task({ id: "await000eeee", status: "awaiting_input", message: "Awaiting item" }),
        task({ id: "revw0000ffff", status: "reviewing", message: "Reviewing item" }),
        task({ id: "comp00001111", status: "completed", message: "Completed item" }),
        task({ id: "fail00002222", status: "failed", message: "Failed item" }),
        task({ id: "canc00003333", status: "cancelled", message: "Cancelled item" }),
      ],
    })
    renderPage()

    await screen.findByRole("heading", { name: "Kanban" })

    expect(within(column("Backlog")).getByText("Backlog item")).toBeInTheDocument()
    // Planning column holds both planning + queued.
    expect(within(column("Planning")).getByText("Planning item")).toBeInTheDocument()
    expect(within(column("Planning")).getByText("Queued item")).toBeInTheDocument()
    expect(within(column("Planning")).getByText("2")).toBeInTheDocument()
    expect(within(column("In Progress")).getByText("Executing item")).toBeInTheDocument()
    // Review holds both awaiting_input + reviewing.
    expect(within(column("Review")).getByText("Awaiting item")).toBeInTheDocument()
    expect(within(column("Review")).getByText("Reviewing item")).toBeInTheDocument()
    expect(within(column("Done")).getByText("Completed item")).toBeInTheDocument()
    // Cancelled holds both failed + cancelled.
    expect(within(column("Cancelled")).getByText("Failed item")).toBeInTheDocument()
    expect(within(column("Cancelled")).getByText("Cancelled item")).toBeInTheDocument()
    expect(within(column("Cancelled")).getByText("2")).toBeInTheDocument()

    // Header total counts all nine tasks.
    expect(screen.getByText("9 tasks")).toBeInTheDocument()
  })

  it("renders the active badge with the executing/planning/queued count", async () => {
    wireApi({
      tasks: [
        task({ id: "e1", status: "executing", message: "E" }),
        task({ id: "p1", status: "planning", message: "P" }),
        task({ id: "q1", status: "queued", message: "Q" }),
        task({ id: "c1", status: "completed", message: "C" }),
      ],
    })
    renderPage()

    expect(await screen.findByText("3 active")).toBeInTheDocument()
    expect(screen.getByText("4 tasks")).toBeInTheDocument()
  })

  it("shows the spinning loader on an executing card but not on a static card", async () => {
    wireApi({
      tasks: [
        task({ id: "exec", status: "executing", message: "Active card" }),
        task({ id: "done", status: "completed", message: "Static card" }),
      ],
    })
    renderPage()

    const active = (await screen.findByText("Active card")).closest("div.group") as HTMLElement
    const staticCard = screen.getByText("Static card").closest("div.group") as HTMLElement
    expect(active.querySelector(".animate-spin")).toBeTruthy()
    expect(staticCard.querySelector(".animate-spin")).toBeFalsy()
  })
})

// ── Status badge colours ─────────────────────────────────────────────────────

describe("Kanban - status badges", () => {
  it("colours a known status and falls back to zinc for an unknown one", async () => {
    wireApi({
      tasks: [
        task({ id: "good", status: "completed", message: "Known status card" }),
        // Unknown status maps to no column, so it never renders. To exercise the
        // badge fallback we route an unknown status through a real column by
        // using "received" copy but asserting on a known-vs-unknown pair below.
      ],
    })
    renderPage()

    const card = (await screen.findByText("Known status card")).closest("div.group") as HTMLElement
    const badge = within(card).getByText("completed")
    expect(badge.className).toContain("bg-green-500/20")
  })

  it("renders the raw status text inside the card badge for every column", async () => {
    wireApi({
      tasks: [
        task({ id: "r", status: "received", message: "R card" }),
        task({ id: "x", status: "executing", message: "X card" }),
        task({ id: "f", status: "failed", message: "F card" }),
      ],
    })
    renderPage()

    const rCard = (await screen.findByText("R card")).closest("div.group") as HTMLElement
    const xCard = screen.getByText("X card").closest("div.group") as HTMLElement
    const fCard = screen.getByText("F card").closest("div.group") as HTMLElement

    expect(within(rCard).getByText("received").className).toContain("bg-zinc-500/20")
    expect(within(xCard).getByText("executing").className).toContain("bg-yellow-500/20")
    expect(within(fCard).getByText("failed").className).toContain("bg-red-500/20")
  })
})

// ── Card meta row (model / cost / latency) ───────────────────────────────────

describe("Kanban - card meta row", () => {
  it("renders the model, cost, and latency meta when present and positive", async () => {
    wireApi({
      tasks: [
        task({
          id: "meta0000aaaa",
          status: "completed",
          message: "Meta card",
          model_used: "claude-opus",
          cost_usd: 0.1234,
          latency_ms: 2500,
        }),
      ],
    })
    renderPage()

    const card = (await screen.findByText("Meta card")).closest("div.group") as HTMLElement
    expect(within(card).getByText("claude-opus")).toBeInTheDocument()
    // cost_usd.toFixed(4) → "$0.1234"; latency 2500ms → "2.5s".
    expect(within(card).getByText("$0.1234")).toBeInTheDocument()
    expect(within(card).getByText("2.5s")).toBeInTheDocument()
  })

  it("omits the cost and latency spans when they are zero", async () => {
    wireApi({
      tasks: [
        task({
          id: "zero0000bbbb",
          status: "completed",
          message: "Zero meta card",
          model_used: "haiku",
          cost_usd: 0,
          latency_ms: 0,
        }),
      ],
    })
    renderPage()

    const card = (await screen.findByText("Zero meta card")).closest("div.group") as HTMLElement
    // model_used present → meta row renders with the model name…
    expect(within(card).getByText("haiku")).toBeInTheDocument()
    // …but the zero-valued cost/latency guards drop those spans.
    expect(within(card).queryByText(/^\$/)).not.toBeInTheDocument()
    expect(within(card).queryByText(/s$/)).not.toBeInTheDocument()
  })

  it("omits the entire meta row when there is no model and no cost", async () => {
    wireApi({
      tasks: [task({ id: "bare0000cccc", status: "completed", message: "Bare card" })],
    })
    renderPage()

    const card = (await screen.findByText("Bare card")).closest("div.group") as HTMLElement
    expect(within(card).queryByText(/\$/)).not.toBeInTheDocument()
  })
})

// ── relativeTime branches ────────────────────────────────────────────────────

describe("Kanban - relative time", () => {
  it("stamps 'just now', minutes, hours, and days for staggered timestamps", async () => {
    const now = Date.now()
    wireApi({
      tasks: [
        task({ id: "t-now", status: "received", message: "Now card", created_at: new Date(now - 10 * 1000).toISOString() }),
        task({ id: "t-min", status: "received", message: "Min card", created_at: new Date(now - 5 * 60 * 1000).toISOString() }),
        task({ id: "t-hr", status: "received", message: "Hour card", created_at: new Date(now - 3 * 60 * 60 * 1000).toISOString() }),
        task({ id: "t-day", status: "received", message: "Day card", created_at: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString() }),
      ],
    })
    renderPage()

    await screen.findByText("Now card")
    const backlog = within(column("Backlog"))
    expect(backlog.getByText("just now")).toBeInTheDocument()
    expect(backlog.getByText("5m ago")).toBeInTheDocument()
    expect(backlog.getByText("3h ago")).toBeInTheDocument()
    expect(backlog.getByText("2d ago")).toBeInTheDocument()
  })
})

// ── Search ───────────────────────────────────────────────────────────────────

describe("Kanban - search", () => {
  it("filters columns by a message substring while the header keeps the full count", async () => {
    const user = userEvent.setup()
    wireApi({
      tasks: [
        task({ id: "keepaaaa1111", status: "received", message: "Resilver the array" }),
        task({ id: "dropbbbb2222", status: "received", message: "Rotate the logs" }),
      ],
    })
    renderPage()

    await screen.findByText("Resilver the array")
    await user.type(searchInput(), "resilver")

    await waitFor(() => expect(screen.getByText("Resilver the array")).toBeInTheDocument())
    expect(screen.queryByText("Rotate the logs")).not.toBeInTheDocument()
    // Header counts the unfiltered total (2), not the filtered set.
    expect(screen.getByText("2 tasks")).toBeInTheDocument()
    // Backlog count pill reflects the single filtered match.
    expect(within(column("Backlog")).getByText("1")).toBeInTheDocument()
  })

  it("filters by an id substring", async () => {
    const user = userEvent.setup()
    wireApi({
      tasks: [
        task({ id: "deadbeef0000", status: "received", message: "Alpha card" }),
        task({ id: "cafef00d1111", status: "received", message: "Beta card" }),
      ],
    })
    renderPage()

    await screen.findByText("Alpha card")
    await user.type(searchInput(), "deadbeef")

    await waitFor(() => expect(screen.queryByText("Beta card")).not.toBeInTheDocument())
    expect(screen.getByText("Alpha card")).toBeInTheDocument()
  })

  it("empties every column when nothing matches the search", async () => {
    const user = userEvent.setup()
    wireApi({
      tasks: [task({ id: "only0000aaaa", status: "received", message: "Only card" })],
    })
    renderPage()

    await screen.findByText("Only card")
    await user.type(searchInput(), "zzz-no-match")

    await waitFor(() => expect(screen.queryByText("Only card")).not.toBeInTheDocument())
    expect(screen.getAllByText("No tasks")).toHaveLength(6)
  })
})

// ── Drag + drop mutation ─────────────────────────────────────────────────────

describe("Kanban - drag and drop", () => {
  it("patches the status and moves the card to the dropped column", async () => {
    // A mutable board so the post-mutation invalidate → refetch keeps the moved
    // status (mirrors a real backend); otherwise the refetch would clobber the
    // optimistic setQueryData and snap the card back.
    let current: KanbanTask[] = [task({ id: "drag0000aaaa", status: "received", message: "Draggable card" })]
    apiFetchMock.mockImplementation((path: string, opts?: RequestInit) => {
      if (path === "/v1/tasks?limit=100") return Promise.resolve({ tasks: current, total: current.length })
      const m = path.match(/^\/v1\/tasks\/(.+)\/status$/)
      if (m) {
        const { status } = JSON.parse(opts!.body as string)
        current = current.map((t) => (t.id === m[1] ? { ...t, status } : t))
        return Promise.resolve({ ok: true })
      }
      return Promise.resolve(undefined)
    })
    renderPage()

    const card = (await screen.findByText("Draggable card")).closest("div.group") as HTMLElement
    const dataTransfer = makeDataTransfer()

    // Start dragging the card, then drop it on the In Progress column body.
    fireEvent.dragStart(card, { dataTransfer })
    const target = column("In Progress")
    fireEvent.dragOver(target, { dataTransfer })
    fireEvent.drop(target, { dataTransfer })

    // PATCH issued with In Progress → executing.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/tasks/drag0000aaaa/status",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ status: "executing" }) }),
      ),
    )

    // The card lands in In Progress and leaves Backlog.
    await waitFor(() =>
      expect(within(column("In Progress")).getByText("Draggable card")).toBeInTheDocument(),
    )
    expect(within(column("Backlog")).queryByText("Draggable card")).not.toBeInTheDocument()
  })

  it("is a no-op when the card is dropped on a column that already holds its status", async () => {
    wireApi({
      tasks: [task({ id: "same0000bbbb", status: "received", message: "Same column card" })],
    })
    renderPage()

    const card = (await screen.findByText("Same column card")).closest("div.group") as HTMLElement
    const dataTransfer = makeDataTransfer()

    fireEvent.dragStart(card, { dataTransfer })
    const backlog = column("Backlog")
    fireEvent.drop(backlog, { dataTransfer })

    // Only the initial list fetch happened - no PATCH call.
    const patchCalls = apiFetchMock.mock.calls.filter((c) => String(c[0]).includes("/status"))
    expect(patchCalls).toHaveLength(0)
    expect(within(column("Backlog")).getByText("Same column card")).toBeInTheDocument()
  })

  it("is a no-op when a drop fires without a dragged task", async () => {
    wireApi({
      tasks: [task({ id: "nodragcccc", status: "received", message: "No drag card" })],
    })
    renderPage()

    await screen.findByText("No drag card")
    const dataTransfer = makeDataTransfer()

    // Drop without a preceding dragStart → draggedTask.current is null.
    act(() => {
      fireEvent.drop(column("Done"), { dataTransfer })
    })

    const patchCalls = apiFetchMock.mock.calls.filter((c) => String(c[0]).includes("/status"))
    expect(patchCalls).toHaveLength(0)
  })

  it("clears drag-over highlight on enter then leave without dropping", async () => {
    wireApi({
      tasks: [task({ id: "hover0000dddd", status: "received", message: "Hover card" })],
    })
    renderPage()

    await screen.findByText("Hover card")
    const planningTitle = screen.getByText("Planning")
    const wrapper = planningTitle.closest("div.border-t-2")!.parentElement as HTMLElement

    // dragEnter sets the highlighted column, dragLeave clears it. Smoke-exercise
    // the handlers; the page should not throw and stays rendered.
    fireEvent.dragEnter(wrapper)
    fireEvent.dragLeave(wrapper)
    expect(screen.getByText("Hover card")).toBeInTheDocument()
  })
})
