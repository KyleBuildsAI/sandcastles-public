/**
 * Memory - route page coverage.
 *
 * The page is a four-panel memory console: Core Memory (query + add/delete
 * mutations), a Facts browser (query keyed on free-text + source-task filter,
 * per-fact delete, delete-all-by-task behind a confirm()), a Knowledge Graph
 * (rendered only when edges exist), and a Task Search box (mutation driven by
 * a button or Enter, results that navigate on click).
 *
 * The page's only I/O seam is `apiFetch` from "../lib/api" (mocked, routed by
 * path) consumed through @tanstack/react-query, plus `useNavigate` from
 * react-router-dom (partial-mocked so the real MemoryRouter still drives the
 * tree). lucide-react icons render as inert <svg> and need no mocking.
 *
 * Coverage targets across the file:
 *   - Core Memory: empty copy, populated rows, Add toggle, Save disabled until
 *     both fields filled, successful add (POST body + invalidate + form reset),
 *     per-row delete (DELETE by key).
 *   - Facts: default-limit query, free-text `q` query, source-task filter query
 *     (URLSearchParams), the filter banner + truncated id + count, Clear filter,
 *     clicking a fact's task chip to set the filter, valid_to row (line-through,
 *     no delete button), active row delete, delete-all-by-task with confirm
 *     true (fires) and false (skips), confidence formatting.
 *   - Knowledge Graph: hidden when no edges / when query empty; shown with the
 *     node+edge header and one row per edge.
 *   - Task Search: button + Enter both trigger the mutation, the empty/blank
 *     guard disables the button, the search-mode summary line, result rows with
 *     score+date, and navigate() on row click.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the test sits in pages/__tests__/ so the
 * page is "../Memory" and the api module is "../../lib/api".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── Mock the I/O seam ────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// Partial-mock react-router-dom: keep the real MemoryRouter, swap useNavigate.
const navigateMock = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateMock }
})

import { apiFetch } from "../../lib/api"
import Memory from "../Memory"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface CoreItem { key: string; value: string; category: string }
interface Fact {
  id: string
  subject: string
  predicate: string
  object: string
  confidence: number
  valid_from: string
  valid_to: string | null
  source_task_id?: string | null
}
interface MemResult { task_id: string; message: string; result: string | null; score: number; created_at: string }
interface GraphData { nodes: Array<{ id: string; label: string }>; edges: Array<{ from: string; to: string; label: string }> }

function coreItem(over: Partial<CoreItem> = {}): CoreItem {
  return { key: "name", value: "Alex", category: "identity", ...over }
}

function fact(over: Partial<Fact> = {}): Fact {
  return {
    id: "f1",
    subject: "Alex",
    predicate: "lives in",
    object: "San Francisco",
    confidence: 0.92,
    valid_from: "2026-01-01T00:00:00.000Z",
    valid_to: null,
    source_task_id: null,
    ...over,
  }
}

function memResult(over: Partial<MemResult> = {}): MemResult {
  return {
    task_id: "t-100",
    message: "Build the dashboard",
    result: null,
    score: 0.871234,
    created_at: "2026-05-01T20:42:00.000Z",
    ...over,
  }
}

/**
 * Route apiFetch by path. The three queries (core / facts / graph) default to
 * empty payloads; the search mutation resolves a default summary. Per-test
 * overrides pin specific shapes. Mutations (POST/DELETE) resolve {} so their
 * onSuccess (invalidate / state reset) fires.
 */
function wireApi(opts: {
  core?: CoreItem[]
  facts?: Fact[]
  graph?: GraphData
  search?: { results: MemResult[]; search_mode: string }
  factsByPath?: (path: string) => { facts: Fact[] } | undefined
} = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"

    if (path === "/v1/memory/core" && method === "GET") {
      return Promise.resolve({ items: opts.core ?? [] })
    }
    if (path === "/v1/facts/graph") {
      return Promise.resolve(opts.graph ?? { nodes: [], edges: [] })
    }
    if (path.startsWith("/v1/facts?") && method === "GET") {
      const override = opts.factsByPath?.(path)
      return Promise.resolve(override ?? { facts: opts.facts ?? [] })
    }
    if (path.startsWith("/v1/memory/search")) {
      return Promise.resolve(opts.search ?? { results: [], search_mode: "vector" })
    }
    // Mutations: add core (POST), delete core/fact (DELETE), delete-by-task.
    return Promise.resolve({})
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
      <MemoryRouter initialEntries={["/memory"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return { client, ...render(<Memory />, { wrapper }) }
}

// The Core Memory and Facts panels both carry inputs/tables; scope to the panel
// by its <h2> heading's enclosing card.
function panelByHeading(text: string | RegExp): HTMLElement {
  const heading = screen.getByText(text)
  return heading.closest("div.rounded-lg") as HTMLElement
}

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Shell + initial queries ──────────────────────────────────────────────────

describe("Memory - shell", () => {
  it("renders the four panel headings and fires the three initial queries", async () => {
    renderPage()

    expect(screen.getByRole("heading", { name: "Memory" })).toBeInTheDocument()
    expect(screen.getByText("Core Memory (always in context)")).toBeInTheDocument()
    expect(screen.getByText("Facts")).toBeInTheDocument()
    expect(screen.getByText("Task Search")).toBeInTheDocument()

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/core"))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/facts/graph")
    // No filters → default limit query.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/facts?limit=20"),
    )
  })
})

// ── Core Memory ──────────────────────────────────────────────────────────────

describe("Memory - core memory", () => {
  it("shows the empty copy when there are no core items", async () => {
    wireApi({ core: [] })
    renderPage()
    expect(await screen.findByText("No core memory items")).toBeInTheDocument()
  })

  it("renders one row per core item with its key, value, and category", async () => {
    wireApi({
      core: [
        coreItem({ key: "name", value: "Alex", category: "identity" }),
        coreItem({ key: "city", value: "San Francisco", category: "location" }),
      ],
    })
    renderPage()

    const panel = panelByHeading("Core Memory (always in context)")
    expect(await within(panel).findByText("name")).toBeInTheDocument()
    expect(within(panel).getByText("Alex")).toBeInTheDocument()
    expect(within(panel).getByText("identity")).toBeInTheDocument()
    expect(within(panel).getByText("city")).toBeInTheDocument()
    expect(within(panel).getByText("San Francisco")).toBeInTheDocument()
    expect(within(panel).queryByText("No core memory items")).not.toBeInTheDocument()
  })

  it("toggles the add form open and closed via the Add button", async () => {
    const user = userEvent.setup()
    renderPage()
    const panel = panelByHeading("Core Memory (always in context)")

    expect(within(panel).queryByPlaceholderText("Key")).not.toBeInTheDocument()
    await user.click(within(panel).getByRole("button", { name: /Add/ }))
    expect(within(panel).getByPlaceholderText("Key")).toBeInTheDocument()
    expect(within(panel).getByPlaceholderText("Value")).toBeInTheDocument()

    await user.click(within(panel).getByRole("button", { name: /Add/ }))
    expect(within(panel).queryByPlaceholderText("Key")).not.toBeInTheDocument()
  })

  it("keeps Save disabled until both key and value are filled", async () => {
    const user = userEvent.setup()
    renderPage()
    const panel = panelByHeading("Core Memory (always in context)")

    await user.click(within(panel).getByRole("button", { name: /Add/ }))
    const save = within(panel).getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()

    await user.type(within(panel).getByPlaceholderText("Key"), "tz")
    expect(save).toBeDisabled() // value still empty
    await user.type(within(panel).getByPlaceholderText("Value"), "PST")
    expect(save).toBeEnabled()
  })

  it("POSTs a new core item, then resets and closes the form on success", async () => {
    const user = userEvent.setup()
    renderPage()
    const panel = panelByHeading("Core Memory (always in context)")

    await user.click(within(panel).getByRole("button", { name: /Add/ }))
    await user.type(within(panel).getByPlaceholderText("Key"), "tz")
    await user.type(within(panel).getByPlaceholderText("Value"), "PST")
    await user.click(within(panel).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/core", {
        method: "POST",
        body: JSON.stringify({ key: "tz", value: "PST" }),
      }),
    )
    // onSuccess closes the form (resets showAdd + clears fields).
    await waitFor(() =>
      expect(within(panel).queryByPlaceholderText("Key")).not.toBeInTheDocument(),
    )
  })

  it("DELETEs a core item by its key when the row trash button is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ core: [coreItem({ key: "city", value: "San Francisco", category: "location" })] })
    renderPage()
    const panel = panelByHeading("Core Memory (always in context)")

    const row = (await within(panel).findByText("city")).closest("tr") as HTMLElement
    await user.click(within(row).getByRole("button"))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/core/city", { method: "DELETE" }),
    )
  })
})

// ── Facts browser ────────────────────────────────────────────────────────────

describe("Memory - facts browser", () => {
  it("renders active facts with subject/predicate/object and a confidence to 2dp", async () => {
    wireApi({ facts: [fact({ id: "f1", confidence: 0.92 })] })
    renderPage()
    const panel = panelByHeading("Facts")

    expect(await within(panel).findByText("Alex")).toBeInTheDocument()
    expect(within(panel).getByText("lives in")).toBeInTheDocument()
    expect(within(panel).getByText("San Francisco")).toBeInTheDocument()
    expect(within(panel).getByText("0.92")).toBeInTheDocument()
  })

  it("queries facts by free-text once a search term is typed", async () => {
    const user = userEvent.setup()
    renderPage()
    const panel = panelByHeading("Facts")

    await user.type(within(panel).getByPlaceholderText("Search facts..."), "city")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/facts?q=city"))
  })

  it("filters by source task id, showing the banner, truncated id, and count", async () => {
    const user = userEvent.setup()
    const taskId = "abcdef1234567890"
    wireApi({
      factsByPath: (path) =>
        path.includes(`source_task_id=${taskId}`)
          ? { facts: [fact({ id: "f9", source_task_id: taskId })] }
          : undefined,
    })
    renderPage()
    const panel = panelByHeading("Facts")

    await user.type(within(panel).getByPlaceholderText("Filter by task ID..."), taskId)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/v1/facts?source_task_id=${taskId}`),
    )
    // Banner with the truncated id (first 8 chars + ellipsis).
    expect(within(panel).getByText("Showing facts from task")).toBeInTheDocument()
    expect(within(panel).getAllByText(/abcdef12…/).length).toBeGreaterThan(0)
    expect(within(panel).getByText("(1 facts)")).toBeInTheDocument()
  })

  it("clears the source-task filter via the Clear filter button", async () => {
    const user = userEvent.setup()
    renderPage()
    const panel = panelByHeading("Facts")

    await user.type(within(panel).getByPlaceholderText("Filter by task ID..."), "deadbeefcaf0")
    expect(await within(panel).findByText("Clear filter")).toBeInTheDocument()

    await user.click(within(panel).getByText("Clear filter"))
    expect(within(panel).queryByText("Clear filter")).not.toBeInTheDocument()
    expect((within(panel).getByPlaceholderText("Filter by task ID...") as HTMLInputElement).value).toBe("")
  })

  it("clicking a fact's task chip sets the source-task filter", async () => {
    const user = userEvent.setup()
    const taskId = "11112222333344"
    wireApi({ facts: [fact({ id: "f1", source_task_id: taskId })] })
    renderPage()
    const panel = panelByHeading("Facts")

    // The chip button shows the truncated id; click it to set the filter.
    const chip = await within(panel).findByTitle("Filter facts from this task")
    await user.click(chip)

    expect((within(panel).getByPlaceholderText("Filter by task ID...") as HTMLInputElement).value).toBe(taskId)
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/v1/facts?source_task_id=${taskId}`),
    )
  })

  it("renders an expired (valid_to) fact line-through and without a delete button", async () => {
    wireApi({ facts: [fact({ id: "old", valid_to: "2026-02-01T00:00:00.000Z" })] })
    renderPage()
    const panel = panelByHeading("Facts")

    const subject = await within(panel).findByText("Alex")
    const row = subject.closest("div.flex.items-center.justify-between") as HTMLElement
    expect(row.className).toContain("line-through")
    // Expired rows show no trash button (the chip is absent too here).
    expect(within(row).queryByRole("button")).not.toBeInTheDocument()
  })

  it("DELETEs an active fact by id when its trash button is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ facts: [fact({ id: "f-del" })] })
    renderPage()
    const panel = panelByHeading("Facts")

    const subject = await within(panel).findByText("Alex")
    const row = subject.closest("div.flex.items-center.justify-between") as HTMLElement
    await user.click(within(row).getByRole("button"))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/facts/f-del", { method: "DELETE" }),
    )
  })

  it("deletes all facts from a task when confirm() returns true", async () => {
    const user = userEvent.setup()
    const taskId = "feedface0000"
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    renderPage()
    const panel = panelByHeading("Facts")

    await user.type(within(panel).getByPlaceholderText("Filter by task ID..."), taskId)
    await user.click(await within(panel).findByText("Delete all from task"))

    expect(confirmSpy).toHaveBeenCalled()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(`/v1/facts?source_task_id=${taskId}`, { method: "DELETE" }),
    )
  })

  it("does not delete facts from a task when confirm() returns false", async () => {
    const user = userEvent.setup()
    const taskId = "0badf00d1111"
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false)
    renderPage()
    const panel = panelByHeading("Facts")

    await user.type(within(panel).getByPlaceholderText("Filter by task ID..."), taskId)
    await user.click(await within(panel).findByText("Delete all from task"))

    expect(confirmSpy).toHaveBeenCalled()
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      `/v1/facts?source_task_id=${taskId}`,
      { method: "DELETE" },
    )
  })
})

// ── Knowledge Graph ──────────────────────────────────────────────────────────

describe("Memory - knowledge graph", () => {
  it("does not render the graph panel when there are no edges", async () => {
    wireApi({ graph: { nodes: [{ id: "a", label: "A" }], edges: [] } })
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/facts/graph"))
    expect(screen.queryByText(/Knowledge Graph/)).not.toBeInTheDocument()
  })

  it("renders the graph header and one row per edge when edges exist", async () => {
    wireApi({
      graph: {
        nodes: [
          { id: "alex", label: "Alex" },
          { id: "la", label: "LA" },
        ],
        edges: [{ from: "Alex", to: "LA", label: "lives in" }],
      },
    })
    renderPage()

    expect(await screen.findByText("Knowledge Graph (2 nodes, 1 edges)")).toBeInTheDocument()
    const panel = panelByHeading(/Knowledge Graph/)
    expect(within(panel).getByText("Alex")).toBeInTheDocument()
    expect(within(panel).getByText("LA")).toBeInTheDocument()
    expect(within(panel).getByText("lives in")).toBeInTheDocument()
  })
})

// ── Task Search ──────────────────────────────────────────────────────────────

describe("Memory - task search", () => {
  it("disables the Search button while the query is blank", async () => {
    renderPage()
    const panel = panelByHeading("Task Search")
    expect(within(panel).getByRole("button", { name: "Search" })).toBeDisabled()
  })

  it("runs the search mutation and shows the mode summary + result rows", async () => {
    const user = userEvent.setup()
    wireApi({
      search: {
        search_mode: "hybrid",
        results: [memResult({ task_id: "t-1", message: "Build it", score: 0.871234 })],
      },
    })
    renderPage()
    const panel = panelByHeading("Task Search")

    await user.type(within(panel).getByPlaceholderText("Search past tasks..."), "build")
    await user.click(within(panel).getByRole("button", { name: "Search" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/search?q=build&limit=20"),
    )
    expect(await within(panel).findByText("Build it")).toBeInTheDocument()
    expect(within(panel).getByText(/hybrid/)).toBeInTheDocument()
    expect(within(panel).getByText(/1 results/)).toBeInTheDocument()
    // Score formatted to 3 decimals.
    expect(within(panel).getByText(/0\.871/)).toBeInTheDocument()
  })

  it("runs the search when Enter is pressed in the query input", async () => {
    const user = userEvent.setup()
    wireApi({ search: { search_mode: "vector", results: [] } })
    renderPage()
    const panel = panelByHeading("Task Search")

    const input = within(panel).getByPlaceholderText("Search past tasks...")
    await user.type(input, "logs{Enter}")

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/search?q=logs&limit=20"),
    )
  })

  it("navigates to the task detail when a result row is clicked", async () => {
    const user = userEvent.setup()
    wireApi({
      search: {
        search_mode: "vector",
        results: [memResult({ task_id: "t-go", message: "Open me" })],
      },
    })
    renderPage()
    const panel = panelByHeading("Task Search")

    await user.type(within(panel).getByPlaceholderText("Search past tasks..."), "x")
    await user.click(within(panel).getByRole("button", { name: "Search" }))

    const row = await within(panel).findByText("Open me")
    await user.click(row)
    expect(navigateMock).toHaveBeenCalledWith("/tasks/t-go")
  })
})
