/**
 * Projects - project-list + project-detail route component coverage.
 *
 * Projects is a single route page with two internal views toggled by local
 * state (`selectedSlug`):
 *
 *   List view (default):
 *     - useQuery(["projects"]) → GET /v1/projects → { projects: Project[] }.
 *     - Grid of project cards (name, slug · memory_scope, optional description,
 *       optional folder_path); clicking a card sets selectedSlug → detail view.
 *     - "No projects yet" empty branch.
 *     - "New Project" opens a create modal; the modal closes on the X button and
 *       on backdrop click (but NOT on inner-panel click - stopPropagation).
 *     - Create form: Name input auto-derives the Slug (slugify) while the slug is
 *       still "untouched"; once the user edits the slug it stops auto-syncing.
 *       Description textarea. Create button gated on name && slug && !isPending.
 *       Submitting calls the create mutation (POST /v1/projects); onSuccess
 *       invalidates ["projects"], closes the modal and clears the fields.
 *       isPending → "Creating..."; isError → red error text.
 *
 *   Detail view (selectedSlug set):
 *     - useQuery(["project-detail", slug]) → GET /v1/projects/<slug>/detail.
 *     - isLoading → "Loading project..."; !data → "Project not found".
 *     - Header (name, slug, memory_scope, created date), optional description.
 *     - Stats bar: conversations.length / tasks.length / file count (files where
 *       a dir contributes its children count, a file contributes 1).
 *     - FileTree: empty copy; dir-with-children (nested file sizes); plain files
 *       with fmtSize; dir-without-children.
 *     - Conversations panel: empty copy vs. Link rows (title || "Untitled",
 *       message_count, date) pointing at /chat.
 *     - Tasks panel: empty copy vs. rows (input_message, date, optional
 *       model_used, StatusBadge) that navigate(`/tasks/<id>`) on click.
 *     - Back button → onBack() returns to the list view.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path so the list query, the
 *     detail query and the create POST are each driven independently.
 *   - react-router-dom useNavigate → a spy (partial mock keeps the real
 *     MemoryRouter / Link so the conversation <Link to="/chat"> renders a real
 *     anchor). A REAL retry-disabled QueryClientProvider backs the mutation's
 *     onSuccess invalidate.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the api module resolves as `../../lib/api`.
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

// ── react-router-dom: keep the real router, spy on useNavigate ───────────────
const navigateSpy = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateSpy }
})

import { apiFetch } from "../../lib/api"
import Projects from "../Projects"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Project {
  id: string
  name: string
  slug: string
  description: string | null
  memory_scope: string
  folder_path: string | null
  created_at: string
}

interface FileEntry {
  name: string
  type: "dir" | "file"
  size?: number
  children?: Array<{ name: string; type: "file"; size: number }>
}

interface Conversation {
  id: string
  title: string | null
  updated_at: string
  message_count: number
}

interface TaskItem {
  id: string
  status: string
  input_message: string
  model_used: string | null
  created_at: string
  completed_at: string | null
}

interface ProjectDetail extends Project {
  conversations: Conversation[]
  tasks: TaskItem[]
  files: FileEntry[]
}

function project(over: Partial<Project> = {}): Project {
  return {
    id: "p-1",
    name: "Kairos",
    slug: "kairos",
    description: "Anomaly detector pipeline",
    memory_scope: "shared",
    folder_path: "projects/kairos/",
    created_at: "2026-05-01T12:00:00.000Z",
    ...over,
  }
}

function detail(over: Partial<ProjectDetail> = {}): ProjectDetail {
  return {
    ...project(),
    conversations: [],
    tasks: [],
    files: [],
    ...over,
  }
}

// ── apiFetch router ──────────────────────────────────────────────────────────

interface WireOpts {
  /** value resolved by GET /v1/projects (or `undefined` to leave the list query empty) */
  list?: { projects: Project[] }
  /** map of slug → detail value resolved by GET /v1/projects/<slug>/detail */
  details?: Record<string, ProjectDetail | undefined>
  /** keep the detail query in the loading state (never resolves) */
  detailPending?: boolean
  /** mock implementation invoked for the POST /v1/projects create call */
  create?: Mock
}

function wireApi(opts: WireOpts = {}) {
  const createImpl =
    opts.create ?? vi.fn().mockResolvedValue({ id: "new", slug: "new" })
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/v1/projects" && options?.method === "POST") {
      return createImpl(path, options)
    }
    if (path === "/v1/projects") {
      return Promise.resolve(opts.list)
    }
    const m = path.match(/^\/v1\/projects\/(.+)\/detail$/)
    if (m) {
      if (opts.detailPending) return new Promise(() => {}) // never resolves → isLoading
      const slug = m[1]
      return Promise.resolve(opts.details?.[slug])
    }
    return Promise.resolve(undefined)
  })
  return createImpl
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
      <MemoryRouter initialEntries={["/projects"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Projects />, { wrapper })
  return { client, ...utils }
}

const newProjectBtn = () => screen.getByRole("button", { name: /New Project/ })

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateSpy.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── List view ─────────────────────────────────────────────────────────────────

describe("Projects - list view", () => {
  it("renders the heading and the New Project button", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Projects" })).toBeInTheDocument()
    expect(newProjectBtn()).toBeInTheDocument()
  })

  it("shows the empty-state copy when the list query has no projects", async () => {
    wireApi({ list: { projects: [] } })
    renderPage()
    expect(await screen.findByText("No projects yet")).toBeInTheDocument()
  })

  it("renders a card per project with name, slug · scope, description and folder_path", async () => {
    wireApi({
      list: {
        projects: [
          project({ id: "p-1", name: "Kairos", slug: "kairos", memory_scope: "shared", description: "Anomaly detector pipeline", folder_path: "projects/kairos/" }),
          // Second project missing description + folder_path → those branches drop.
          project({ id: "p-2", name: "Atlas", slug: "atlas", memory_scope: "isolated", description: null, folder_path: null }),
        ],
      },
    })
    renderPage()

    expect(await screen.findByText("Kairos")).toBeInTheDocument()
    expect(screen.getByText("Atlas")).toBeInTheDocument()

    // slug · memory_scope line.
    expect(screen.getByText("kairos · shared")).toBeInTheDocument()
    expect(screen.getByText("atlas · isolated")).toBeInTheDocument()

    // Description + folder_path only for the first card.
    expect(screen.getByText("Anomaly detector pipeline")).toBeInTheDocument()
    expect(screen.getByText("projects/kairos/")).toBeInTheDocument()

    // No empty-state copy when cards exist.
    expect(screen.queryByText("No projects yet")).not.toBeInTheDocument()
  })

  it("opens the detail view when a project card is clicked", async () => {
    const user = userEvent.setup()
    wireApi({
      list: { projects: [project({ slug: "kairos", name: "Kairos" })] },
      details: { kairos: detail({ slug: "kairos", name: "Kairos" }) },
    })
    renderPage()

    await user.click(await screen.findByText("Kairos"))

    // Detail header carries the name as an h1 + requests the detail endpoint.
    expect(await screen.findByRole("heading", { name: /Kairos/ })).toBeInTheDocument()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/projects/kairos/detail"))
  })
})

// ── Create modal ───────────────────────────────────────────────────────────────

describe("Projects - create modal", () => {
  it("opens and closes via the X button", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    expect(screen.getByRole("heading", { name: "New Project" })).toBeInTheDocument()

    // The X close button is the only button rendering the lucide X icon; it sits
    // next to the modal heading. Grab the buttons inside the modal and click the
    // close one (the first button, before the Create button).
    const closeBtn = screen
      .getByRole("heading", { name: "New Project" })
      .parentElement!.querySelector("button") as HTMLButtonElement
    await user.click(closeBtn)

    expect(screen.queryByRole("heading", { name: "New Project" })).not.toBeInTheDocument()
  })

  it("closes when the backdrop is clicked but not when the inner panel is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    const heading = screen.getByRole("heading", { name: "New Project" })

    // Click inside the panel → stopPropagation → stays open.
    await user.click(heading)
    expect(screen.getByRole("heading", { name: "New Project" })).toBeInTheDocument()

    // Click the backdrop (outermost fixed overlay) → closes.
    const backdrop = document.querySelector("div.fixed.inset-0") as HTMLElement
    await user.click(backdrop)
    expect(screen.queryByRole("heading", { name: "New Project" })).not.toBeInTheDocument()
  })

  it("auto-derives the slug from the name while the slug is untouched", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    const nameInput = screen.getByPlaceholderText("My Project") as HTMLInputElement
    const slugInput = screen.getByPlaceholderText("my-project") as HTMLInputElement

    await user.type(nameInput, "My Cool Project!")
    // slugify: lowercase, spaces → "-", strip non [a-z0-9-].
    expect(slugInput.value).toBe("my-cool-project")
  })

  it("stops auto-syncing the slug once the user edits it manually", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    const nameInput = screen.getByPlaceholderText("My Project") as HTMLInputElement
    const slugInput = screen.getByPlaceholderText("my-project") as HTMLInputElement

    await user.type(slugInput, "custom-slug")
    // Now typing into Name should no longer overwrite the custom slug.
    await user.type(nameInput, "Anything")
    expect(slugInput.value).toBe("custom-slug")
  })

  it("gates the Create button on both name and slug being present", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    const createBtn = screen.getByRole("button", { name: "Create Project" })
    expect(createBtn).toBeDisabled()

    await user.type(screen.getByPlaceholderText("My Project"), "Beta")
    // Name fills slug too → both present → enabled.
    expect(createBtn).toBeEnabled()
  })

  it("submits the create mutation, then invalidates / closes / clears on success", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "x", slug: "beta" })
    wireApi({ list: { projects: [] }, create })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(newProjectBtn())
    await user.type(screen.getByPlaceholderText("My Project"), "Beta")
    await user.type(screen.getByPlaceholderText("What is this project about?"), "A test project")
    await user.click(screen.getByRole("button", { name: "Create Project" }))

    // POST body carries name/slug/description.
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        "/v1/projects",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ name: "Beta", slug: "beta", description: "A test project" }),
        }),
      ),
    )
    // onSuccess invalidates the list query and closes the modal.
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Project" })).not.toBeInTheDocument(),
    )

    // Reopening shows cleared fields.
    await user.click(newProjectBtn())
    expect((screen.getByPlaceholderText("My Project") as HTMLInputElement).value).toBe("")
    expect((screen.getByPlaceholderText("my-project") as HTMLInputElement).value).toBe("")
  })

  it("shows the pending label while the create mutation is in flight", async () => {
    const user = userEvent.setup()
    // Create resolves only when we release it, so isPending stays true.
    let release: (v: unknown) => void = () => {}
    const create = vi.fn(() => new Promise((res) => { release = res }))
    wireApi({ list: { projects: [] }, create })
    renderPage()

    await user.click(newProjectBtn())
    await user.type(screen.getByPlaceholderText("My Project"), "Gamma")
    await user.click(screen.getByRole("button", { name: "Create Project" }))

    // Button text flips to "Creating..." and is disabled while pending.
    const pendingBtn = await screen.findByRole("button", { name: "Creating..." })
    expect(pendingBtn).toBeDisabled()

    release({ id: "g", slug: "gamma" })
  })

  it("renders the mutation error message when the create call rejects", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockRejectedValue(new Error("slug already exists"))
    wireApi({ list: { projects: [] }, create })
    renderPage()

    await user.click(newProjectBtn())
    await user.type(screen.getByPlaceholderText("My Project"), "Delta")
    await user.click(screen.getByRole("button", { name: "Create Project" }))

    expect(await screen.findByText("slug already exists")).toBeInTheDocument()
  })

  it("reflects the slug placeholder hint in the folder-path helper text", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [] } })
    renderPage()

    await user.click(newProjectBtn())
    // The helper's mono <span> is `projects/{slug || "..."}/`; React splits the
    // three parts into separate text nodes, so match on the span's textContent.
    const helperSpan = (el: Element | null) =>
      el?.tagName === "SPAN" && el.classList.contains("font-mono")
    expect(
      screen.getByText((_c, el) => helperSpan(el) && el!.textContent === "projects/.../"),
    ).toBeInTheDocument()
    // The helper sentence wraps that span (broken across text nodes); match the
    // <p> that directly contains the copy.
    expect(
      screen.getByText(
        (_content, el) =>
          el?.tagName === "P" && (el.textContent?.startsWith("A folder will be created at") ?? false),
      ),
    ).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText("My Project"), "Echo")
    // Helper span now shows the derived slug.
    expect(
      screen.getByText((_c, el) => helperSpan(el) && el!.textContent === "projects/echo/"),
    ).toBeInTheDocument()
  })
})

// ── Detail view: loading / not-found ────────────────────────────────────────────

describe("Projects - detail view loading and not-found", () => {
  async function openDetail(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByText("Kairos"))
  }

  it("shows the loading placeholder while the detail query is pending", async () => {
    const user = userEvent.setup()
    wireApi({ list: { projects: [project({ slug: "kairos", name: "Kairos" })] }, detailPending: true })
    renderPage()

    await openDetail(user)
    expect(await screen.findByText("Loading project...")).toBeInTheDocument()
  })

  it("shows 'Project not found' when the detail query resolves to nothing", async () => {
    const user = userEvent.setup()
    // details map has no entry for "kairos" → resolves undefined → !data branch.
    wireApi({ list: { projects: [project({ slug: "kairos", name: "Kairos" })] }, details: {} })
    renderPage()

    await openDetail(user)
    expect(await screen.findByText("Project not found")).toBeInTheDocument()
  })
})

// ── Detail view: populated ──────────────────────────────────────────────────────

describe("Projects - detail view populated", () => {
  async function openKairos(user: ReturnType<typeof userEvent.setup>, d: ProjectDetail) {
    wireApi({ list: { projects: [project({ slug: "kairos", name: "Kairos" })] }, details: { kairos: d } })
    renderPage()
    await user.click(await screen.findByText("Kairos"))
  }

  it("renders the header, stats bar, and empty panels for a bare project", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({
        name: "Kairos",
        slug: "kairos",
        memory_scope: "shared",
        description: "Anomaly detector pipeline",
        folder_path: "projects/kairos/",
        conversations: [],
        tasks: [],
        files: [],
      }),
    )

    // Header (h1) + meta line.
    expect(await screen.findByRole("heading", { name: /Kairos/, level: 1 })).toBeInTheDocument()
    expect(screen.getByText("kairos")).toBeInTheDocument() // slug in the meta line
    expect(screen.getByText(/shared · created/)).toBeInTheDocument()

    // Description renders.
    expect(screen.getByText("Anomaly detector pipeline")).toBeInTheDocument()

    // Stats labels. "Conversations"/"Tasks" also appear as panel <h2> headers, so
    // scope the assertion to the stats grid (a grid-cols-3 container).
    const statsGrid = document.querySelector("div.grid-cols-3") as HTMLElement
    expect(statsGrid).toBeTruthy()
    expect(within(statsGrid).getByText("Conversations")).toBeInTheDocument()
    expect(within(statsGrid).getByText("Tasks")).toBeInTheDocument()
    expect(within(statsGrid).getByText("Files")).toBeInTheDocument()

    // Empty-panel copy.
    expect(screen.getByText("Empty - files will appear here when created")).toBeInTheDocument()
    expect(screen.getByText(/No conversations yet/)).toBeInTheDocument()
    expect(screen.getByText("No tasks yet")).toBeInTheDocument()

    // folder_path renders next to the Files header.
    expect(screen.getByText("projects/kairos/")).toBeInTheDocument()
  })

  it("returns to the list view when Back is clicked", async () => {
    const user = userEvent.setup()
    await openKairos(user, detail({ name: "Kairos", slug: "kairos" }))

    await screen.findByRole("heading", { name: /Kairos/, level: 1 })
    await user.click(screen.getByRole("button", { name: "Back to projects" }))

    // List heading is back; detail h1 gone.
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Back to projects" })).not.toBeInTheDocument()
  })

  it("counts files in the stats bar (dirs contribute their children, files contribute 1)", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({
        files: [
          { name: "src", type: "dir", children: [
            { name: "a.ts", type: "file", size: 1234 },
            { name: "b.ts", type: "file", size: 2_000_000 },
          ] },
          { name: "README.md", type: "file", size: 800 },
          // dir with no children → contributes 0.
          { name: "empty-dir", type: "dir", children: [] },
        ],
      }),
    )

    // totalFiles = 2 (src children) + 1 (README) + 0 (empty-dir) = 3.
    const statsGrid = (await screen.findByText("Files")).closest("div.grid-cols-3") as HTMLElement
    // The "Files" stats card pairs the count (text-xl) with the label.
    const filesCard = within(statsGrid).getByText("Files").parentElement as HTMLElement
    expect(within(filesCard).getByText("3")).toBeInTheDocument()
  })

  it("renders the FileTree with fmtSize MB / KB / B branches and nested children", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({
        files: [
          { name: "src", type: "dir", children: [
            { name: "big.bin", type: "file", size: 2_000_000 }, // → "2.0 MB"
            { name: "mid.txt", type: "file", size: 4_000 },      // → "4.0 KB"
          ] },
          { name: "tiny.txt", type: "file", size: 12 },          // → "12 B"
        ],
      }),
    )

    await screen.findByText("src")
    expect(screen.getByText("tiny.txt")).toBeInTheDocument()
    expect(screen.getByText("big.bin")).toBeInTheDocument()
    expect(screen.getByText("mid.txt")).toBeInTheDocument()

    // fmtSize formatting across all three magnitude branches.
    expect(screen.getByText("2.0 MB")).toBeInTheDocument()
    expect(screen.getByText("4.0 KB")).toBeInTheDocument()
    expect(screen.getByText("12 B")).toBeInTheDocument()
  })

  it("renders conversation rows as /chat links with title fallback and message counts", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({
        conversations: [
          { id: "c-1", title: "Design discussion", updated_at: "2026-05-02T10:00:00.000Z", message_count: 5 },
          { id: "c-2", title: null, updated_at: "2026-05-03T11:00:00.000Z", message_count: 0 },
        ],
      }),
    )

    expect(await screen.findByText("Design discussion")).toBeInTheDocument()
    // Null title falls back to "Untitled".
    expect(screen.getByText("Untitled")).toBeInTheDocument()

    // message_count + date sub-line; both rows link to /chat.
    expect(screen.getByText(/5 messages ·/)).toBeInTheDocument()
    const links = screen.getAllByRole("link")
    expect(links.length).toBeGreaterThanOrEqual(2)
    links.forEach((l) => expect(l).toHaveAttribute("href", "/chat"))

    // Empty conversation copy is gone now that there are rows.
    expect(screen.queryByText(/No conversations yet/)).not.toBeInTheDocument()
  })

  it("renders task rows with status badges and navigates on click", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({
        tasks: [
          { id: "task-aaa", status: "completed", input_message: "Train the model", model_used: "opus", created_at: "2026-05-01T09:00:00.000Z", completed_at: "2026-05-01T10:00:00.000Z" },
          // Unknown status → zinc fallback badge; no model_used → date only.
          { id: "task-bbb", status: "mystery_state", input_message: "Pending task", model_used: null, created_at: "2026-05-02T09:00:00.000Z", completed_at: null },
        ],
      }),
    )

    const trainRow = (await screen.findByText("Train the model")).closest("div.cursor-pointer") as HTMLElement
    expect(trainRow).toBeInTheDocument()

    // Known status badge colour vs. unknown fallback.
    const tasksPanel = trainRow.parentElement as HTMLElement
    const known = within(tasksPanel).getByText("completed")
    expect(known.className).toContain("bg-green-500/20")
    const unknown = within(tasksPanel).getByText("mystery_state")
    expect(unknown.className).toContain("bg-zinc-700")

    // model_used appended for the first task only.
    expect(screen.getByText(/· opus/)).toBeInTheDocument()

    // Clicking a task row navigates to the task detail.
    await user.click(trainRow)
    expect(navigateSpy).toHaveBeenCalledWith("/tasks/task-aaa")
  })

  it("covers every mapped StatusBadge colour branch in the tasks panel", async () => {
    const user = userEvent.setup()
    const statuses = ["completed", "executing", "planning", "failed", "awaiting_input"]
    await openKairos(
      user,
      detail({
        tasks: statuses.map((s, i) => ({
          id: `t-${i}`,
          status: s,
          input_message: `msg ${s}`,
          model_used: null,
          created_at: "2026-05-01T09:00:00.000Z",
          completed_at: null,
        })),
      }),
    )

    await screen.findByText("msg completed")
    expect(screen.getByText("completed").className).toContain("text-green-400")
    expect(screen.getByText("executing").className).toContain("text-yellow-400")
    expect(screen.getByText("planning").className).toContain("text-blue-400")
    expect(screen.getByText("failed").className).toContain("text-red-400")
    expect(screen.getByText("awaiting_input").className).toContain("text-purple-400")
  })

  it("omits the description and folder_path lines when those fields are null", async () => {
    const user = userEvent.setup()
    await openKairos(
      user,
      detail({ name: "Kairos", slug: "kairos", description: null, folder_path: null }),
    )

    await screen.findByRole("heading", { name: /Kairos/, level: 1 })
    // No description paragraph, no folder_path mono span.
    expect(screen.queryByText("Anomaly detector pipeline")).not.toBeInTheDocument()
    expect(screen.queryByText("projects/kairos/")).not.toBeInTheDocument()
  })
})
