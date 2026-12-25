/**
 * Draw - Excalidraw drawings catalog + editor page coverage.
 *
 * Draw is a (non-routed) react-query page that fans out two reads and three
 * mutations, all through `apiFetch`:
 *   - useQuery ["drawings"]                 → GET  /v1/drawings        (the grid)
 *   - useQuery ["drawing-detail", editId]   → GET  /v1/drawings/:id    (editor data,
 *                                              enabled only once a card is opened)
 *   - createMutation → POST   /v1/drawings                 (New Drawing dialog)
 *   - deleteMutation → DELETE /v1/drawings/:id             (per-card trash button)
 *   - save (inside DrawingEditor) → PUT /v1/drawings/:id   (toolbar Save)
 * Plus the AI generate path, which calls the (mocked) ai-diagram pipeline and
 * then POSTs /v1/drawings (list view) or merges into the canvas (editor view).
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the grid,
 *     the detail, the create/delete/save calls, and the /v1/models read (used by
 *     the AI dialog's model selector) can each be driven independently.
 *   - `@excalidraw/excalidraw` + its CSS → a light stand-in. The page lazy-loads
 *     the real ~1.8MB editor; the stand-in renders a marker and immediately wires
 *     a fake excalidrawAPI back to the page via the excalidrawAPI callback so the
 *     Save and AI-merge handlers have an `apiRef.current` to drive.
 *   - `../../lib/ai-diagram` → real EXAMPLE_PROMPTS / MAX_PROMPT_LENGTH kept; the
 *     generateDiagramFromPrompt pipeline (heavy mermaid → excalidraw) replaced by
 *     a vi.fn() so the AI dialog resolves deterministically (and can reject).
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so mutation
 *     onSuccess invalidations run against an observable client.
 *
 * The page does NOT use react-router (edit state is internal via `editId`), so no
 * router seam is needed.
 *
 * Branch surface exercised:
 *   - Loading branch (spinner, no heading) → populated grid → empty-state copy
 *     ("No drawings yet") → search-miss copy.
 *   - Grid card: name, optional description present/absent, element_count
 *     singular/plural, updated_at date, count label "1 drawing" vs "N drawings".
 *   - Search filters by name + description; clearing restores; no-match branch.
 *   - Create dialog: slug derivation, gating on name, Create → POST + open editor.
 *   - Delete: trash button → DELETE + invalidate (stopPropagation keeps editor
 *     closed).
 *   - Open Canvas → detail query → DrawingEditor render (header name, Save bar).
 *   - DrawingEditor Save: click → PUT body strips collaborators → invalidate +
 *     "Saved" flash; Cmd/Ctrl+S keyboard path.
 *   - DrawingEditor Back → returns to the grid.
 *   - AIGenerateDialog (both surfaces): open/close (X, Cancel, backdrop,
 *     inner-panel stop-propagation), prompt char counter, example-prompt chips,
 *     model <select> (default + favorited options), generate success (list →
 *     POST + open editor; editor → merge), generate error surfaces the message,
 *     Cmd/Ctrl+Enter submit, busy gating.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Draw" and lib gains one extra "../".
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

// ── Heavy Excalidraw editor → a light stand-in ───────────────────────────────
// The page lazy-imports @excalidraw/excalidraw and calls the named exports
// Excalidraw / MainMenu / Footer. The stand-in Excalidraw renders a marker and
// synchronously invokes the excalidrawAPI callback with a controllable fake API
// so the Save + AI-merge handlers in DrawingEditor have something to drive.
const sceneElements: unknown[] = []
const fakeExcalidrawAPI = {
  getSceneElements: vi.fn(() => sceneElements),
  getAppState: vi.fn(() => ({ foo: "bar", collaborators: new Map() })),
  getFiles: vi.fn(() => ({})),
  updateScene: vi.fn(),
  scrollToContent: vi.fn(),
  addFiles: vi.fn(),
}
vi.mock("@excalidraw/excalidraw", () => {
  const Excalidraw = ({
    excalidrawAPI,
    children,
  }: {
    excalidrawAPI?: (api: unknown) => void
    children?: ReactNode
  }) => {
    // Wire the fake API back to the page exactly like the real editor does.
    if (excalidrawAPI) excalidrawAPI(fakeExcalidrawAPI)
    return (
      <div data-testid="excalidraw-canvas">
        excalidraw-canvas
        {children}
      </div>
    )
  }
  // MainMenu / Footer are compound components used inside the editor JSX.
  const MainMenu = ({ children }: { children?: ReactNode }) => <div data-testid="mainmenu">{children}</div>
  MainMenu.DefaultItems = {
    LoadScene: () => null,
    SaveAsImage: () => null,
    ClearCanvas: () => null,
    ToggleTheme: () => null,
    ChangeCanvasBackground: () => null,
  }
  MainMenu.Separator = () => null
  const Footer = ({ children }: { children?: ReactNode }) => <div data-testid="footer">{children}</div>
  return { Excalidraw, MainMenu, Footer }
})
vi.mock("@excalidraw/excalidraw/index.css", () => ({}))

// ── ai-diagram seam: keep the constants, stub the heavy pipeline ─────────────
const generateMock = vi.fn()
vi.mock("../../lib/ai-diagram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ai-diagram")>()
  return {
    ...actual,
    generateDiagramFromPrompt: (...args: unknown[]) => generateMock(...args),
  }
})

import { apiFetch } from "../../lib/api"
import { EXAMPLE_PROMPTS, MAX_PROMPT_LENGTH } from "../../lib/ai-diagram"
import Draw from "../Draw"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface DrawingListItem {
  id: string
  name: string
  slug: string
  description: string | null
  thumbnail: string | null
  element_count: number
  created_at: string
  updated_at: string
}
interface DrawingDetail extends DrawingListItem {
  elements: unknown[]
  app_state: Record<string, unknown>
  files: Record<string, unknown>
}

function listItem(over: Partial<DrawingListItem> = {}): DrawingListItem {
  return {
    id: "d-1",
    name: "System Architecture",
    slug: "system-architecture",
    description: "How the pieces fit together",
    thumbnail: null,
    element_count: 3,
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-02T00:00:00.000Z",
    ...over,
  }
}

function detail(over: Partial<DrawingDetail> = {}): DrawingDetail {
  return {
    ...listItem(),
    elements: [{ id: "el-1", type: "rectangle", x: 0, y: 0, width: 100 }],
    app_state: { viewBackgroundColor: "#fff", collaborators: new Map() },
    files: {},
    ...over,
  }
}

interface ModelRow {
  name: string
  tier: string
  provider: string
  enabled: boolean
  favorited?: boolean
  health_status?: string | null
}

interface WireOpts {
  drawings?: DrawingListItem[]
  /** keyed by id → detail returned by GET /v1/drawings/:id */
  details?: Record<string, DrawingDetail>
  models?: ModelRow[]
  /** Override the create POST result. */
  create?: () => Promise<unknown>
  /** Override the delete result. */
  del?: () => Promise<unknown>
  /** Override the PUT save result. */
  save?: () => Promise<unknown>
  /** Make the list query hang forever (loading branch). */
  loadingList?: boolean
}

/** Route apiFetch by path + method so each seam is independent. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    if (path === "/v1/models") {
      return Promise.resolve({ models: opts.models ?? [] })
    }
    if (path === "/v1/drawings" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve(detail({ id: "created-id" }))))()
    }
    if (path === "/v1/drawings" && !method) {
      if (opts.loadingList) return new Promise(() => {}) // never resolves
      return Promise.resolve({ drawings: opts.drawings ?? [] })
    }
    const idMatch = /^\/v1\/drawings\/([^/]+)$/.exec(path)
    if (idMatch) {
      const id = idMatch[1]
      if (method === "DELETE") {
        return (opts.del ?? (() => Promise.resolve({ ok: true })))()
      }
      if (method === "PUT") {
        return (opts.save ?? (() => Promise.resolve({ ok: true })))()
      }
      // GET detail
      return Promise.resolve(opts.details?.[id] ?? detail({ id }))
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
  const utils = render(<Draw />, { wrapper })
  return { client, ...utils }
}

const newDrawingButton = () => screen.getByRole("button", { name: /New Drawing/ })
const searchInput = () => screen.getByPlaceholderText("Search drawings...") as HTMLInputElement
const grid = () => document.querySelector("div.grid") as HTMLElement

beforeEach(() => {
  apiFetchMock.mockReset()
  generateMock.mockReset()
  localStorage.clear()
  sceneElements.length = 0
  Object.values(fakeExcalidrawAPI).forEach((fn) => (fn as Mock).mockClear?.())
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading + shell ──────────────────────────────────────────────────────────

describe("Draw - loading + shell", () => {
  it("shows the spinner while the drawings list is loading", () => {
    wireApi({ loadingList: true })
    renderPage()
    // Loading branch renders the spinner and no heading.
    expect(document.querySelector(".animate-spin")).toBeTruthy()
    expect(screen.queryByRole("heading", { name: "Draw" })).not.toBeInTheDocument()
  })

  it("renders the heading, AI Generate + New Drawing buttons, and the search box once loaded", async () => {
    wireApi({ drawings: [] })
    renderPage()
    await screen.findByRole("heading", { name: "Draw" })
    expect(screen.getByRole("button", { name: /AI Generate/ })).toBeInTheDocument()
    expect(newDrawingButton()).toBeInTheDocument()
    expect(searchInput()).toBeInTheDocument()
  })
})

// ── Empty state ──────────────────────────────────────────────────────────────

describe("Draw - empty state", () => {
  it("renders the no-drawings empty state with a create CTA when the list is empty", async () => {
    wireApi({ drawings: [] })
    renderPage()
    expect(await screen.findByText("No drawings yet")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Create your first drawing" })).toBeInTheDocument()
    // Count label uses the plural form for zero.
    expect(screen.getByText("0 drawings")).toBeInTheDocument()
  })

  it("opens the Create dialog from the empty-state CTA", async () => {
    const user = userEvent.setup()
    wireApi({ drawings: [] })
    renderPage()
    await screen.findByText("No drawings yet")
    await user.click(screen.getByRole("button", { name: "Create your first drawing" }))
    expect(await screen.findByRole("heading", { name: "New Drawing" })).toBeInTheDocument()
  })
})

// ── Populated grid ───────────────────────────────────────────────────────────

describe("Draw - populated grid", () => {
  it("renders a card per drawing with name, description, element count, and date", async () => {
    wireApi({
      drawings: [
        listItem({ id: "a", name: "Alpha", description: "first", element_count: 1 }),
        listItem({ id: "b", name: "Beta", description: null, element_count: 5 }),
      ],
    })
    renderPage()

    await screen.findByText("Alpha")
    const g = within(grid())
    // Description present on the first, absent on the second.
    expect(g.getByText("first")).toBeInTheDocument()
    // Singular vs plural element-count label.
    expect(g.getByText("1 element")).toBeInTheDocument()
    expect(g.getByText("5 elements")).toBeInTheDocument()
    // updated_at formatted as a local date.
    const date = new Date("2026-05-02T00:00:00.000Z").toLocaleDateString()
    expect(g.getAllByText(date).length).toBeGreaterThan(0)
  })

  it("uses the singular count label for a single drawing", async () => {
    wireApi({ drawings: [listItem({ id: "only", name: "Solo" })] })
    renderPage()
    await screen.findByText("Solo")
    expect(screen.getByText("1 drawing")).toBeInTheDocument()
  })

  it("uses the plural count label for multiple drawings", async () => {
    wireApi({ drawings: [listItem({ id: "a" }), listItem({ id: "b", name: "Two" })] })
    renderPage()
    await screen.findByText("Two")
    expect(screen.getByText("2 drawings")).toBeInTheDocument()
  })
})

// ── Search ───────────────────────────────────────────────────────────────────

describe("Draw - search", () => {
  it("filters drawings by name and shows the no-match copy when nothing matches", async () => {
    const user = userEvent.setup()
    wireApi({
      drawings: [
        listItem({ id: "a", name: "Network Topology", description: "routers" }),
        listItem({ id: "b", name: "Database Schema", description: "tables" }),
      ],
    })
    renderPage()

    await screen.findByText("Network Topology")
    await user.type(searchInput(), "network")
    expect(screen.getByText("Network Topology")).toBeInTheDocument()
    expect(screen.queryByText("Database Schema")).not.toBeInTheDocument()

    // A miss shows the search-specific empty copy (not the no-drawings state).
    await user.clear(searchInput())
    await user.type(searchInput(), "zzzzz")
    expect(screen.getByText('No drawings match "zzzzz"')).toBeInTheDocument()
    expect(screen.queryByText("No drawings yet")).not.toBeInTheDocument()
  })

  it("also matches against the description text", async () => {
    const user = userEvent.setup()
    wireApi({
      drawings: [
        listItem({ id: "a", name: "Alpha", description: "kubernetes cluster" }),
        listItem({ id: "b", name: "Beta", description: "plain notes" }),
      ],
    })
    renderPage()

    await screen.findByText("Alpha")
    await user.type(searchInput(), "kubernetes")
    expect(screen.getByText("Alpha")).toBeInTheDocument()
    expect(screen.queryByText("Beta")).not.toBeInTheDocument()
  })
})

// ── Create dialog ────────────────────────────────────────────────────────────

describe("Draw - Create dialog", () => {
  async function openCreate() {
    const user = userEvent.setup()
    wireApi({ drawings: [] })
    const utils = renderPage()
    await screen.findByRole("heading", { name: "Draw" })
    await user.click(newDrawingButton())
    await screen.findByRole("heading", { name: "New Drawing" })
    return { user, ...utils }
  }

  it("derives a slug from the typed name and gates Create on a non-empty name", async () => {
    const { user } = await openCreate()
    const create = screen.getByRole("button", { name: "Create" })
    // Empty name → disabled, slug placeholder "...".
    expect(create).toBeDisabled()
    expect(screen.getByText("...")).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText("System architecture"), "My Cool Diagram!")
    // Slug strips non-alphanumerics and trims dashes.
    expect(screen.getByText("my-cool-diagram")).toBeInTheDocument()
    expect(create).toBeEnabled()
  })

  it("submits the create POST and opens the editor on success", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue(detail({ id: "fresh-id", name: "Fresh" }))
    wireApi({ drawings: [], create, details: { "fresh-id": detail({ id: "fresh-id", name: "Fresh" }) } })
    renderPage()
    await screen.findByRole("heading", { name: "Draw" })

    await user.click(newDrawingButton())
    await screen.findByRole("heading", { name: "New Drawing" })
    await user.type(screen.getByPlaceholderText("System architecture"), "Fresh")
    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/drawings", {
        method: "POST",
        body: JSON.stringify({ name: "Fresh", slug: "fresh" }),
      }),
    )
    // onSuccess sets editId → detail query → DrawingEditor renders.
    expect(await screen.findByTestId("excalidraw-canvas")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Fresh" })).toBeInTheDocument()
  })

  it("closes the Create dialog via Cancel without posting", async () => {
    const { user } = await openCreate()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Drawing" })).not.toBeInTheDocument(),
    )
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/drawings", expect.objectContaining({ method: "POST" }))
  })

  it("closes the Create dialog when the backdrop is clicked but not when the inner panel is clicked", async () => {
    const { user } = await openCreate()
    const heading = screen.getByRole("heading", { name: "New Drawing" })
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    // Inner-panel click must NOT close (stopPropagation guard).
    await user.click(panel)
    expect(screen.getByRole("heading", { name: "New Drawing" })).toBeInTheDocument()

    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Drawing" })).not.toBeInTheDocument(),
    )
  })
})

// ── Delete ───────────────────────────────────────────────────────────────────

describe("Draw - delete", () => {
  it("deletes a card via the trash button and invalidates the list", async () => {
    const user = userEvent.setup()
    const del = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ drawings: [listItem({ id: "kill-me", name: "Trash Me" })], del })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Trash Me")
    // The trash button is the icon-only button with the "Delete" title.
    const trash = screen.getByTitle("Delete")
    await user.click(trash)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/drawings/kill-me", { method: "DELETE" }),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["drawings"] }))
    // Clicking Delete did not open the editor (stopPropagation kept editId null).
    expect(screen.queryByTestId("excalidraw-canvas")).not.toBeInTheDocument()
  })
})

// ── Open editor + Save + Back ────────────────────────────────────────────────

describe("Draw - editor", () => {
  async function openEditor() {
    const user = userEvent.setup()
    const det = detail({ id: "open-me", name: "Opened Drawing" })
    const save = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      drawings: [listItem({ id: "open-me", name: "Opened Drawing" })],
      details: { "open-me": det },
      save,
    })
    const utils = renderPage()
    await screen.findByText("Opened Drawing")
    await user.click(screen.getByRole("button", { name: "Open Canvas" }))
    await screen.findByTestId("excalidraw-canvas")
    return { user, save, ...utils }
  }

  it("opens the editor when Open Canvas is clicked, showing the header name and Save bar", async () => {
    await openEditor()
    expect(screen.getByRole("heading", { name: "Opened Drawing" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Save/ })).toBeInTheDocument()
    // Editor-scoped AI Generate button is present too.
    expect(screen.getByRole("button", { name: /AI Generate/ })).toBeInTheDocument()
  })

  it("saves via the toolbar button: PUT body strips collaborators, invalidates, and flashes Saved", async () => {
    const { user, save, client } = await openEditor()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(screen.getByRole("button", { name: /Save/ }))

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    // Inspect the PUT call: collaborators must be stripped from app_state.
    const putCall = apiFetchMock.mock.calls.find(
      (c) => c[0] === "/v1/drawings/open-me" && c[1]?.method === "PUT",
    )
    expect(putCall).toBeTruthy()
    const body = JSON.parse((putCall![1] as RequestInit).body as string)
    expect(body.app_state).not.toHaveProperty("collaborators")
    expect(body.app_state.foo).toBe("bar")

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["drawings"] }))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["drawing-detail", "open-me"] })
    // Success flashes the "Saved" label.
    expect(await screen.findByText("Saved")).toBeInTheDocument()
  })

  it("saves via the Cmd/Ctrl+S keyboard shortcut", async () => {
    const { user, save } = await openEditor()
    await user.keyboard("{Control>}s{/Control}")
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  })

  it("returns to the grid when Back is clicked", async () => {
    const { user } = await openEditor()
    // The back button is the icon-only button at the start of the editor header.
    const backBtn = document.querySelector("button.p-1\\.5") as HTMLElement
    expect(backBtn).toBeTruthy()
    await user.click(backBtn)
    await waitFor(() => expect(screen.queryByTestId("excalidraw-canvas")).not.toBeInTheDocument())
    // Grid heading is back.
    expect(screen.getByRole("heading", { name: "Draw" })).toBeInTheDocument()
  })
})

// ── AI Generate dialog (list view) ───────────────────────────────────────────

describe("Draw - AI Generate (list view)", () => {
  async function openAi(opts: WireOpts = {}) {
    const user = userEvent.setup()
    wireApi({ drawings: [], ...opts })
    const utils = renderPage()
    await screen.findByRole("heading", { name: "Draw" })
    // The header AI Generate button (list view).
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: "Generate diagram with AI" })
    return { user, ...utils }
  }

  it("opens the dialog with the char counter, example chips, and a model selector", async () => {
    const { user } = await openAi({
      models: [
        { name: "claude-sonnet-4-6", tier: "balanced", provider: "anthropic", enabled: true, favorited: true },
        { name: "gpt-5", tier: "frontier", provider: "openai", enabled: true, favorited: true },
      ],
    })
    // Counter starts at 0 / MAX.
    expect(screen.getByText(`0/${MAX_PROMPT_LENGTH}`)).toBeInTheDocument()
    // Every example prompt renders as a clickable chip.
    for (const ex of EXAMPLE_PROMPTS) {
      expect(screen.getByRole("button", { name: ex })).toBeInTheDocument()
    }
    // Model selector: default option + the favorited non-default model.
    const select = screen.getByRole("combobox") as HTMLSelectElement
    const optionLabels = within(select).getAllByRole("option").map((o) => o.textContent)
    expect(optionLabels[0]).toContain("Default (claude-sonnet-4-6)")
    expect(optionLabels.some((l) => l?.includes("gpt-5"))).toBe(true)
    // The default model is filtered out of the explicit option list.
    expect(optionLabels.some((l) => l?.includes("★ claude-sonnet-4-6 -"))).toBe(false)

    // Clicking an example chip fills the textarea + advances the counter.
    await user.click(screen.getByRole("button", { name: EXAMPLE_PROMPTS[0] }))
    const textarea = screen.getByPlaceholderText(/A flowchart of the SandCastles/) as HTMLTextAreaElement
    expect(textarea.value).toBe(EXAMPLE_PROMPTS[0])
    expect(screen.getByText(`${EXAMPLE_PROMPTS[0].length}/${MAX_PROMPT_LENGTH}`)).toBeInTheDocument()
  })

  it("generates a new drawing: pipeline → POST /v1/drawings → opens the editor", async () => {
    const created = detail({ id: "ai-created", name: "AI Drawing" })
    const create = vi.fn().mockResolvedValue(created)
    generateMock.mockResolvedValue({
      elements: [{ id: "g1" }],
      files: { f1: {} },
      mermaid: "graph TD; A-->B",
      prompt: "my generated flow",
    })
    const { user } = await openAi({ create, details: { "ai-created": created } })

    const textarea = screen.getByPlaceholderText(/A flowchart of the SandCastles/)
    await user.type(textarea, "my generated flow")
    await user.click(screen.getByRole("button", { name: "Generate" }))

    await waitFor(() => expect(generateMock).toHaveBeenCalledWith("my generated flow", undefined))
    // The onGenerated callback POSTs a new drawing built from the prompt.
    await waitFor(() => {
      const postCall = apiFetchMock.mock.calls.find(
        (c) => c[0] === "/v1/drawings" && c[1]?.method === "POST",
      )
      expect(postCall).toBeTruthy()
      const body = JSON.parse((postCall![1] as RequestInit).body as string)
      expect(body.name).toBe("my generated flow")
      expect(body.description).toBe("Generated from: my generated flow")
      expect(body.elements).toEqual([{ id: "g1" }])
      expect(typeof body.slug).toBe("string")
      expect(body.slug.startsWith("my-generated-flow-")).toBe(true)
    })
    // After create, the editor opens for the new drawing.
    expect(await screen.findByTestId("excalidraw-canvas")).toBeInTheDocument()
  })

  it("passes the chosen non-default model into the pipeline", async () => {
    generateMock.mockResolvedValue({ elements: [], files: {}, mermaid: "", prompt: "x" })
    const create = vi.fn().mockResolvedValue(detail({ id: "m" }))
    const { user } = await openAi({
      create,
      details: { m: detail({ id: "m" }) },
      models: [{ name: "gpt-5", tier: "frontier", provider: "openai", enabled: true, favorited: true }],
    })

    await user.selectOptions(screen.getByRole("combobox"), "gpt-5")
    await user.type(screen.getByPlaceholderText(/A flowchart of the SandCastles/), "use gpt")
    await user.click(screen.getByRole("button", { name: "Generate" }))

    await waitFor(() => expect(generateMock).toHaveBeenCalledWith("use gpt", "gpt-5"))
  })

  it("surfaces the pipeline error message and keeps the dialog open", async () => {
    generateMock.mockRejectedValue(new Error("Couldn't generate that diagram."))
    const { user } = await openAi()

    await user.type(screen.getByPlaceholderText(/A flowchart of the SandCastles/), "bad prompt")
    await user.click(screen.getByRole("button", { name: "Generate" }))

    expect(await screen.findByText("Couldn't generate that diagram.")).toBeInTheDocument()
    // Dialog stays open on error.
    expect(screen.getByRole("heading", { name: "Generate diagram with AI" })).toBeInTheDocument()
  })

  it("submits via Cmd/Ctrl+Enter inside the textarea", async () => {
    generateMock.mockResolvedValue({ elements: [], files: {}, mermaid: "", prompt: "kbd" })
    const create = vi.fn().mockResolvedValue(detail({ id: "k" }))
    const { user } = await openAi({ create, details: { k: detail({ id: "k" }) } })

    const textarea = screen.getByPlaceholderText(/A flowchart of the SandCastles/)
    await user.click(textarea)
    await user.type(textarea, "via keyboard")
    await user.keyboard("{Control>}{Enter}{/Control}")

    await waitFor(() => expect(generateMock).toHaveBeenCalledWith("via keyboard", undefined))
  })

  it("closes the dialog via Cancel and via the X button", async () => {
    const { user } = await openAi()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Generate diagram with AI" })).not.toBeInTheDocument(),
    )

    // Re-open and close via the header X (icon-only button next to the title).
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: "Generate diagram with AI" })
    const heading = screen.getByRole("heading", { name: "Generate diagram with AI" })
    // The X is the lone button in the header row (siblings: title block + X).
    const headerRow = heading.closest("div.flex.items-center.justify-between") as HTMLElement
    const xBtn = within(headerRow).getByRole("button")
    await user.click(xBtn)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Generate diagram with AI" })).not.toBeInTheDocument(),
    )
  })

  it("closes when the backdrop is clicked but stays open on inner-panel click", async () => {
    const { user } = await openAi()
    const heading = screen.getByRole("heading", { name: "Generate diagram with AI" })
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    await user.click(panel)
    expect(screen.getByRole("heading", { name: "Generate diagram with AI" })).toBeInTheDocument()

    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Generate diagram with AI" })).not.toBeInTheDocument(),
    )
  })
})

// ── AI Generate dialog (editor view → merge into canvas) ─────────────────────

describe("Draw - AI Generate (editor view, merge)", () => {
  async function openEditorThenAi() {
    const user = userEvent.setup()
    const det = detail({ id: "merge-me", name: "Merge Target" })
    wireApi({
      drawings: [listItem({ id: "merge-me", name: "Merge Target" })],
      details: { "merge-me": det },
    })
    const utils = renderPage()
    await screen.findByText("Merge Target")
    await user.click(screen.getByRole("button", { name: "Open Canvas" }))
    await screen.findByTestId("excalidraw-canvas")
    // The editor's own AI Generate button.
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: "Generate diagram with AI" })
    return { user, ...utils }
  }

  it("merges generated elements into the existing scene, offsets them, and scrolls to fit", async () => {
    // Seed the canvas with an existing element so the dx-offset branch runs.
    sceneElements.length = 0
    sceneElements.push({ x: 10, width: 50 })
    generateMock.mockResolvedValue({
      elements: [{ x: 0, y: 5 }],
      files: { fileA: { id: "fileA" } },
      mermaid: "graph",
      prompt: "merge prompt",
    })

    const { user } = await openEditorThenAi()
    await user.type(screen.getByPlaceholderText(/A flowchart of the SandCastles/), "merge prompt")
    await user.click(screen.getByRole("button", { name: "Generate" }))

    await waitFor(() => expect(fakeExcalidrawAPI.updateScene).toHaveBeenCalled())
    // updateScene receives the existing element plus the offset new one
    // (dx = maxX(10+50) + 80 = 140 → x becomes 0 + 140).
    const arg = fakeExcalidrawAPI.updateScene.mock.calls[0][0] as { elements: Array<{ x?: number; y?: number }> }
    expect(arg.elements).toHaveLength(2)
    expect(arg.elements[1].x).toBe(140)
    expect(arg.elements[1].y).toBe(5)
    // Files were attached via addFiles.
    expect(fakeExcalidrawAPI.addFiles).toHaveBeenCalledWith([{ id: "fileA" }])
    // scrollToContent fit-to-content was attempted.
    expect(fakeExcalidrawAPI.scrollToContent).toHaveBeenCalled()
    // Dialog closes after a successful merge.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Generate diagram with AI" })).not.toBeInTheDocument(),
    )
  })

  it("merges onto an empty canvas with no offset and skips addFiles when there are no files", async () => {
    sceneElements.length = 0 // empty scene → dx stays 0
    generateMock.mockResolvedValue({
      elements: [{ x: 7, y: 9 }],
      files: {},
      mermaid: "graph",
      prompt: "empty merge",
    })

    const { user } = await openEditorThenAi()
    await user.type(screen.getByPlaceholderText(/A flowchart of the SandCastles/), "empty merge")
    await user.click(screen.getByRole("button", { name: "Generate" }))

    await waitFor(() => expect(fakeExcalidrawAPI.updateScene).toHaveBeenCalled())
    const arg = fakeExcalidrawAPI.updateScene.mock.calls[0][0] as { elements: Array<{ x?: number }> }
    // Empty canvas → no offset applied.
    expect(arg.elements).toHaveLength(1)
    expect(arg.elements[0].x).toBe(7)
    // No files → addFiles not called.
    expect(fakeExcalidrawAPI.addFiles).not.toHaveBeenCalled()
  })
})
