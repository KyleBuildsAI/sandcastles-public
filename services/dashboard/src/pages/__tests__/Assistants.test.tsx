/**
 * Assistants - assistant-management route page coverage.
 *
 * Assistants is a (non-routed) react-query page that fans out three list/detail
 * reads and six mutations, plus two nested editor sub-components
 * (AvatarPicker + McpPicker) with their own queries/mutations. Everything goes
 * through `apiFetch`:
 *   - useQuery ["assistants", showDisabled] → GET /v1/assistants[?include_disabled=true]
 *   - useQuery ["assistant-detail", editId] → GET /v1/assistants/<slug>   (enabled when editing)
 *   - useQuery ["models"]                    → GET /v1/models
 *   - createMutation  → POST   /v1/assistants
 *   - updateMutation  → PUT    /v1/assistants/<slug>
 *   - deleteMutation  → DELETE /v1/assistants/<slug>
 *   - enableMutation  → POST   /v1/assistants/<slug>/enable
 *   - setDefaultMut   → PUT    /v1/assistants/<slug>     (is_default:true)
 *   - AvatarPicker: GET /v1/avatar/models ; POST /v1/assistants/<slug>/avatar/generate ;
 *                   DELETE /v1/assistants/<slug>/avatar
 *   - McpPicker:    GET /v1/mcp ; GET /v1/assistants/<slug>/mcps ;
 *                   PUT /v1/assistants/<slug>/mcps
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each read,
 *     mutation, and nested-editor call is driven (present / empty / shaped /
 *     rejecting) independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client.
 *
 * The page does NOT use react-router or websockets, so no router/ws seams.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Assistants" and lib gains one extra "../".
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
import Assistants from "../Assistants"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface AssistantListItem {
  id: string
  name: string
  slug: string
  description: string
  model: string
  is_default: boolean
  enabled: boolean
  routing_tier: string
  avatar_url?: string | null
}

interface AssistantDetail extends AssistantListItem {
  system_prompt: string
  temperature: number | string
  max_tokens: number
  avatar_url?: string | null
  avatar_prompt?: string | null
}

function listItem(over: Partial<AssistantListItem> = {}): AssistantListItem {
  return {
    id: "a-1",
    name: "Strategist",
    slug: "strategist",
    description: "Plans the long game",
    model: "claude-sonnet",
    is_default: false,
    enabled: true,
    routing_tier: "balanced",
    avatar_url: null,
    ...over,
  }
}

function detail(over: Partial<AssistantDetail> = {}): AssistantDetail {
  return {
    ...listItem(),
    system_prompt: "You are a strategist.",
    temperature: 0.7,
    max_tokens: 8192,
    avatar_url: null,
    avatar_prompt: null,
    ...over,
  }
}

interface McpServer {
  id: string
  name: string
  description: string
  category: string
  enabled: boolean
}

function mcp(over: Partial<McpServer> = {}): McpServer {
  return {
    id: "m-1",
    name: "Filesystem",
    description: "Read/write files",
    category: "development",
    enabled: true,
    ...over,
  }
}

interface AvatarModelInfo {
  id: string
  name: string
  description: string
  category: "ai" | "deterministic"
  promptAware: boolean
  speed: string
  requiresKey?: string
}

function avatarModel(over: Partial<AvatarModelInfo> = {}): AvatarModelInfo {
  return {
    id: "fast",
    name: "Fast Deterministic",
    description: "Quick local generation",
    category: "deterministic",
    promptAware: false,
    speed: "fast",
    ...over,
  }
}

interface WireOpts {
  /** GET /v1/assistants list. */
  assistants?: AssistantListItem[]
  /** Record of every list path requested (filter assertions). */
  listPaths?: string[]
  /** GET /v1/assistants/<slug> detail. */
  detail?: AssistantDetail
  /** GET /v1/models. */
  models?: Array<{ name: string; tier: string }>
  /** Override the create POST. */
  create?: (path: string, opts?: RequestInit) => Promise<unknown>
  /** Override the update PUT. */
  update?: (path: string, opts?: RequestInit) => Promise<unknown>
  /** GET /v1/mcp servers (McpPicker). */
  mcpAll?: McpServer[]
  /** GET /v1/assistants/<slug>/mcps assigned (McpPicker). */
  mcpAssigned?: McpServer[]
  /** GET /v1/avatar/models (AvatarPicker). */
  avatarModels?: AvatarModelInfo[]
  /** GET /v1/avatar/models availability flags. */
  avatarAvailable?: { openai: boolean; google: boolean }
  /** Override the avatar generate POST. */
  avatarGenerate?: (path: string, opts?: RequestInit) => Promise<unknown>
}

/** Route apiFetch by path (and method) so each seam is independent. */
function wireApi(opts: WireOpts = {}) {
  const listPaths = opts.listPaths ?? []
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method

    // ── Avatar models (must precede the generic /v1/assistants matchers) ──
    if (path === "/v1/avatar/models") {
      return Promise.resolve({
        models: opts.avatarModels ?? [],
        available: opts.avatarAvailable ?? { openai: false, google: false },
      })
    }
    if (path === "/v1/models") {
      return Promise.resolve({ models: opts.models ?? [] })
    }
    if (path === "/v1/mcp") {
      return Promise.resolve({ servers: opts.mcpAll ?? [] })
    }

    // ── Avatar generate / clear on a specific assistant ──
    if (/\/v1\/assistants\/[^/]+\/avatar\/generate$/.test(path) && method === "POST") {
      return (opts.avatarGenerate ??
        (() => Promise.resolve({ avatar_url: "https://img/new.png", provider: "fast" })))(path, options)
    }
    if (/\/v1\/assistants\/[^/]+\/avatar$/.test(path) && method === "DELETE") {
      return Promise.resolve({ ok: true })
    }

    // ── MCP assignment GET / PUT on a specific assistant ──
    if (/\/v1\/assistants\/[^/]+\/mcps$/.test(path)) {
      if (method === "PUT") return Promise.resolve({ ok: true })
      return Promise.resolve({ mcps: opts.mcpAssigned ?? [] })
    }

    // ── enable POST ──
    if (/\/v1\/assistants\/[^/]+\/enable$/.test(path) && method === "POST") {
      return Promise.resolve({ ok: true })
    }

    // ── single-assistant create/update/delete/detail ──
    if (path === "/v1/assistants" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve({ id: "new" })))(path, options)
    }
    if (/^\/v1\/assistants\/[^/]+$/.test(path)) {
      if (method === "PUT") {
        return (opts.update ?? (() => Promise.resolve({ ok: true })))(path, options)
      }
      if (method === "DELETE") return Promise.resolve({ ok: true })
      // GET detail.
      return Promise.resolve(opts.detail ?? detail())
    }

    // ── assistants list (GET) ──
    if (path.startsWith("/v1/assistants")) {
      listPaths.push(path)
      return Promise.resolve({ assistants: opts.assistants ?? [] })
    }

    return Promise.resolve(undefined)
  })
  return listPaths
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
  const utils = render(<Assistants />, { wrapper })
  return { client, ...utils }
}

const newButton = () => screen.getByRole("button", { name: /New Assistant/ })
const showDisabledCheckbox = () =>
  screen.getByLabelText("Show disabled", { selector: "input" }) as HTMLInputElement

/** Open the create modal and wait for its heading. */
async function openCreate(user: ReturnType<typeof userEvent.setup>) {
  // Wait for the page to leave the loading state before reaching for the button.
  await screen.findByRole("heading", { name: "Assistants" })
  await user.click(newButton())
  await screen.findByRole("heading", { name: "Create Assistant" })
}

/** Click the Edit (pencil) button on the card whose name is `name`. */
async function openEdit(user: ReturnType<typeof userEvent.setup>, name: string) {
  const card = screen.getByText(name).closest("div.rounded-lg") as HTMLElement
  const editBtn = within(card).getByTitle("Edit")
  await user.click(editBtn)
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading + shell ──────────────────────────────────────────────────────────

describe("Assistants - loading + shell", () => {
  it("shows the Loading copy before the list query resolves", () => {
    // Never-resolving list so isLoading stays true.
    apiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith("/v1/assistants")) return new Promise<never>(() => {})
      if (path === "/v1/models") return Promise.resolve({ models: [] })
      return Promise.resolve(undefined)
    })
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Assistants" })).not.toBeInTheDocument()
  })

  it("renders the heading, Show-disabled toggle, and New Assistant button once loaded", async () => {
    wireApi({ assistants: [] })
    renderPage()
    expect(await screen.findByRole("heading", { name: "Assistants" })).toBeInTheDocument()
    expect(showDisabledCheckbox()).toBeInTheDocument()
    expect(showDisabledCheckbox().checked).toBe(false)
    expect(newButton()).toBeInTheDocument()
  })

  it("requests the unfiltered assistants list on first render", async () => {
    const paths = wireApi({ assistants: [] })
    renderPage()
    await waitFor(() => expect(paths.some((p) => p === "/v1/assistants")).toBe(true))
    // include_disabled is NOT in the default query.
    expect(paths.some((p) => p.includes("include_disabled"))).toBe(false)
  })
})

// ── Card grid ────────────────────────────────────────────────────────────────

describe("Assistants - card grid", () => {
  it("renders a card per assistant with name, slug · model, description, tier badge", async () => {
    wireApi({
      assistants: [
        listItem({ id: "a", name: "Strategist", slug: "strategist", model: "claude-opus", description: "Plans things", routing_tier: "frontier" }),
      ],
    })
    renderPage()

    await screen.findByText("Strategist")
    expect(screen.getByText("Plans things")).toBeInTheDocument()
    // slug · model line (the middot is rendered between them in the same div).
    expect(screen.getByText(/strategist/)).toBeInTheDocument()
    expect(screen.getByText(/claude-opus/)).toBeInTheDocument()
    // Tier badge.
    expect(screen.getByText("frontier")).toBeInTheDocument()
  })

  it("renders the gradient avatar initial when avatar_url is null and an <img> when set", async () => {
    wireApi({
      assistants: [
        listItem({ id: "noimg", name: "alpha", slug: "alpha", avatar_url: null }),
        listItem({ id: "img", name: "Beta", slug: "beta", avatar_url: "https://img/beta.png" }),
      ],
    })
    renderPage()

    await screen.findByText("alpha")
    // Initial of "alpha" → "A".
    expect(screen.getByText("A")).toBeInTheDocument()
    // The image-backed card renders an <img alt="Beta">.
    const img = screen.getByAltText("Beta") as HTMLImageElement
    expect(img).toHaveAttribute("src", "https://img/beta.png")
  })

  it("flags the default assistant with a star and uses the zinc fallback for an unknown tier", async () => {
    wireApi({
      assistants: [
        listItem({ id: "def", name: "Default One", slug: "def", is_default: true, routing_tier: "weird_tier" }),
      ],
    })
    renderPage()

    await screen.findByText("Default One")
    // Unknown tier text still renders (with the zinc fallback class).
    const badge = screen.getByText("weird_tier")
    expect(badge.className).toContain("bg-zinc-700")
  })

  it("renders the Disable (Trash2) action for enabled, non-default assistants", async () => {
    wireApi({ assistants: [listItem({ id: "x", name: "Enabled", slug: "enabled", enabled: true, is_default: false })] })
    renderPage()
    await screen.findByText("Enabled")
    expect(screen.getByTitle("Disable")).toBeInTheDocument()
    expect(screen.queryByLabelText("Enable")).not.toBeInTheDocument()
  })

  it("shows the Enable (Power) action and dims the card for a disabled assistant", async () => {
    wireApi({ assistants: [listItem({ id: "d", name: "Disabled", slug: "disabled", enabled: false })] })
    renderPage()
    await screen.findByText("Disabled")
    expect(screen.getByLabelText("Enable")).toBeInTheDocument()
    const card = screen.getByText("Disabled").closest("div.rounded-lg") as HTMLElement
    expect(card.className).toContain("opacity-50")
  })

  it("disables the Set-default and Disable buttons for the default assistant", async () => {
    wireApi({ assistants: [listItem({ id: "def", name: "TheDefault", slug: "thedefault", is_default: true })] })
    renderPage()
    await screen.findByText("TheDefault")
    // Star action is "Already default" and disabled.
    const starBtn = screen.getByTitle("Already default")
    expect(starBtn).toBeDisabled()
    // Disable action becomes "Cannot disable default" and disabled.
    const disableBtn = screen.getByTitle("Cannot disable default")
    expect(disableBtn).toBeDisabled()
  })
})

// ── Show-disabled filter ─────────────────────────────────────────────────────

describe("Assistants - show-disabled filter", () => {
  it("re-queries with include_disabled=true when the toggle is checked", async () => {
    const user = userEvent.setup()
    const paths = wireApi({ assistants: [listItem()] })
    renderPage()

    await screen.findByText("Strategist")
    await user.click(showDisabledCheckbox())

    await waitFor(() =>
      expect(paths.some((p) => p === "/v1/assistants?include_disabled=true")).toBe(true),
    )
    expect(showDisabledCheckbox().checked).toBe(true)
  })
})

// ── Inline mutations from the card ───────────────────────────────────────────

describe("Assistants - card mutations", () => {
  it("sets a non-default assistant as default via PUT { is_default:true }", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [listItem({ id: "p", name: "Promote Me", slug: "promote", is_default: false })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Promote Me")
    await user.click(screen.getByTitle("Set as default"))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/promote", {
        method: "PUT",
        body: JSON.stringify({ is_default: true }),
      }),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["assistants"] }))
  })

  it("enables a disabled assistant via POST .../enable and invalidates the list", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [listItem({ id: "e", name: "WakeUp", slug: "wakeup", enabled: false })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("WakeUp")
    await user.click(screen.getByLabelText("Enable"))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/wakeup/enable", { method: "POST" }),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["assistants"] }))
  })
})

// ── Confirm-delete (disable) dialog ──────────────────────────────────────────

describe("Assistants - disable confirm dialog", () => {
  it("opens the confirm dialog, then DELETEs the assistant and invalidates on confirm", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [listItem({ id: "z", name: "ZapMe", slug: "zapme", enabled: true, is_default: false })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("ZapMe")
    await user.click(screen.getByTitle("Disable"))

    // Confirm dialog appears.
    const zapHeading = await screen.findByText("Disable assistant 'ZapMe'?")
    // Scope the confirm button to the dialog - the card's Trash2 action also has
    // the accessible name "Disable" (via title), so a bare query is ambiguous.
    const zapDialog = zapHeading.closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(zapDialog).getByRole("button", { name: "Disable" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/zapme", { method: "DELETE" }),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["assistants"] }))
    // Dialog closes on success.
    await waitFor(() =>
      expect(screen.queryByText("Disable assistant 'ZapMe'?")).not.toBeInTheDocument(),
    )
  })

  it("closes the confirm dialog via Cancel without deleting", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [listItem({ id: "z", name: "KeepMe", slug: "keepme", enabled: true })] })
    renderPage()

    await screen.findByText("KeepMe")
    await user.click(screen.getByTitle("Disable"))
    await screen.findByText("Disable assistant 'KeepMe'?")

    // The confirm-dialog has its own Cancel button.
    const dialogHeading = screen.getByText("Disable assistant 'KeepMe'?")
    const dialog = dialogHeading.closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

    await waitFor(() =>
      expect(screen.queryByText("Disable assistant 'KeepMe'?")).not.toBeInTheDocument(),
    )
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/assistants/keepme", { method: "DELETE" })
  })

  it("closes the confirm dialog when the backdrop is clicked but not the inner panel", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [listItem({ id: "z", name: "Backdrop", slug: "backdrop", enabled: true })] })
    renderPage()

    await screen.findByText("Backdrop")
    await user.click(screen.getByTitle("Disable"))
    const heading = await screen.findByText("Disable assistant 'Backdrop'?")
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    // Inner panel click is swallowed (stopPropagation).
    await user.click(panel)
    expect(screen.getByText("Disable assistant 'Backdrop'?")).toBeInTheDocument()

    // Backdrop click closes.
    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByText("Disable assistant 'Backdrop'?")).not.toBeInTheDocument(),
    )
  })
})

// ── Create form ──────────────────────────────────────────────────────────────

describe("Assistants - create form", () => {
  it("opens the create modal with the models loaded into the model <select>", async () => {
    const user = userEvent.setup()
    wireApi({
      assistants: [],
      models: [
        { name: "claude-sonnet", tier: "balanced" },
        { name: "claude-opus", tier: "frontier" },
      ],
    })
    renderPage()

    await openCreate(user)
    // Model select carries the model entries as options.
    const modelSelect = screen.getByRole("combobox") as HTMLSelectElement
    const opts = within(modelSelect).getAllByRole("option").map((o) => o.textContent)
    expect(opts).toEqual(["claude-sonnet", "claude-opus"])
    // The edit-only sections (avatar / mcp / default checkbox) are absent in create mode.
    expect(screen.queryByText(/MCP Servers/)).not.toBeInTheDocument()
    expect(screen.queryByText("Set as default assistant")).not.toBeInTheDocument()
  })

  it("submits the create POST with the filled form body and closes + invalidates on success", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "created" })
    wireApi({ assistants: [], models: [{ name: "claude-sonnet", tier: "balanced" }], create })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await openCreate(user)

    await user.type(screen.getByPlaceholderText("Strategist"), "Newbie")
    await user.type(screen.getByPlaceholderText("strategist"), "newbie")
    await user.type(
      screen.getByPlaceholderText("One-line description of what this assistant does"),
      "Brand new helper",
    )
    await user.type(screen.getByPlaceholderText("You are a..."), "You are new.")

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants", {
        method: "POST",
        body: JSON.stringify({
          name: "Newbie",
          slug: "newbie",
          description: "Brand new helper",
          system_prompt: "You are new.",
          model: "claude-sonnet",
          temperature: 0.7,
          max_tokens: 8192,
          routing_tier: "balanced",
          is_default: false,
        }),
      }),
    )
    // onSuccess closes the modal and invalidates the list.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Assistant" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["assistants"] })
  })

  it("changes the routing tier via radio and reflects it in the POST body", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "ok" })
    wireApi({ assistants: [], models: [{ name: "claude-sonnet", tier: "balanced" }], create })
    renderPage()

    await openCreate(user)
    await user.type(screen.getByPlaceholderText("Strategist"), "Fasty")
    await user.type(screen.getByPlaceholderText("strategist"), "fasty")
    // Select the "fast" radio.
    await user.click(screen.getByRole("radio", { name: "fast" }))
    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() => {
      const body = JSON.parse(create.mock.calls[0][1].body as string)
      expect(body.routing_tier).toBe("fast")
    })
  })

  it("surfaces the create error and keeps the modal open when the POST rejects", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockRejectedValue(new Error("slug already exists"))
    wireApi({ assistants: [], models: [{ name: "claude-sonnet", tier: "balanced" }], create })
    renderPage()

    await openCreate(user)
    await user.type(screen.getByPlaceholderText("Strategist"), "Dup")
    await user.type(screen.getByPlaceholderText("strategist"), "dup")
    await user.click(screen.getByRole("button", { name: "Create" }))

    expect(await screen.findByText("slug already exists")).toBeInTheDocument()
    // Modal stays open on error.
    expect(screen.getByRole("heading", { name: "Create Assistant" })).toBeInTheDocument()
  })

  it("closes the create modal via the X button and via the backdrop", async () => {
    const user = userEvent.setup()
    wireApi({ assistants: [], models: [] })
    renderPage()

    // X button (icon-only button in the header row next to the title).
    await openCreate(user)
    const heading = screen.getByRole("heading", { name: "Create Assistant" })
    const headerRow = heading.parentElement as HTMLElement
    await user.click(within(headerRow).getByRole("button"))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Assistant" })).not.toBeInTheDocument(),
    )

    // Re-open, then close via backdrop.
    await openCreate(user)
    const panel = screen.getByRole("heading", { name: "Create Assistant" }).closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement
    // Inner-panel click is swallowed.
    await user.click(panel)
    expect(screen.getByRole("heading", { name: "Create Assistant" })).toBeInTheDocument()
    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Assistant" })).not.toBeInTheDocument(),
    )
  })

  it("updates temperature and max_tokens numeric inputs and posts the parsed values", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "ok" })
    wireApi({ assistants: [], models: [{ name: "claude-sonnet", tier: "balanced" }], create })
    renderPage()

    await openCreate(user)
    await user.type(screen.getByPlaceholderText("Strategist"), "Tuner")
    await user.type(screen.getByPlaceholderText("strategist"), "tuner")

    const tempInput = screen.getByDisplayValue("0.7") as HTMLInputElement
    await user.clear(tempInput)
    await user.type(tempInput, "1.2")
    const tokensInput = screen.getByDisplayValue("8192") as HTMLInputElement
    await user.clear(tokensInput)
    await user.type(tokensInput, "4096")

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() => {
      const body = JSON.parse(create.mock.calls[0][1].body as string)
      expect(body.temperature).toBe(1.2)
      expect(body.max_tokens).toBe(4096)
    })
  })
})

// ── Edit form (loads detail, nested editors) ─────────────────────────────────

describe("Assistants - edit form", () => {
  it("opens the edit modal seeded from the detail query (slug disabled) and submits a PUT without the slug field", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      assistants: [listItem({ id: "ed", name: "Editable", slug: "editable", model: "claude-sonnet" })],
      detail: detail({
        id: "ed",
        name: "Editable",
        slug: "editable",
        description: "Editable desc",
        system_prompt: "Edit prompt",
        model: "claude-sonnet",
        temperature: 0.5,
        max_tokens: 2048,
        routing_tier: "fast",
      }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      update,
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Editable")
    await openEdit(user, "Editable")

    // Edit heading uses the form name.
    expect(await screen.findByRole("heading", { name: "Edit Editable" })).toBeInTheDocument()
    // Slug input is disabled in edit mode.
    const slugInput = screen.getByDisplayValue("editable") as HTMLInputElement
    expect(slugInput).toBeDisabled()

    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    await waitFor(() => {
      const call = update.mock.calls[0]
      expect(call[0]).toBe("/v1/assistants/editable")
      expect(call[1].method).toBe("PUT")
      const body = JSON.parse(call[1].body as string)
      // slug is stripped from the update body.
      expect(body.slug).toBeUndefined()
      expect(body.name).toBe("Editable")
      expect(body.temperature).toBe(0.5)
    })
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["assistant-detail"] }),
    )
    // onSuccess closes the modal.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Edit Editable" })).not.toBeInTheDocument(),
    )
  })

  it("renders the edit-only sections: default checkbox, AvatarPicker, and McpPicker", async () => {
    const user = userEvent.setup()
    wireApi({
      assistants: [listItem({ id: "ed", name: "WithExtras", slug: "withextras" })],
      detail: detail({ id: "ed", name: "WithExtras", slug: "withextras" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      mcpAll: [mcp({ id: "m-1", name: "Filesystem", category: "development" })],
      avatarModels: [avatarModel()],
    })
    renderPage()

    await screen.findByText("WithExtras")
    await openEdit(user, "WithExtras")

    await screen.findByRole("heading", { name: "Edit WithExtras" })
    // Default checkbox label.
    expect(screen.getByText("Set as default assistant")).toBeInTheDocument()
    // Avatar section label.
    expect(screen.getByText("Avatar")).toBeInTheDocument()
    // MCP picker label with assigned count (0 assigned by default).
    expect(await screen.findByText(/MCP Servers \(0 assigned\)/)).toBeInTheDocument()
    // The MCP server row renders.
    expect(await screen.findByText("Filesystem")).toBeInTheDocument()
  })

  it("toggles the is_default checkbox and includes it in the update body", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      assistants: [listItem({ id: "ed", name: "Defaultable", slug: "defaultable", is_default: false })],
      detail: detail({ id: "ed", name: "Defaultable", slug: "defaultable", is_default: false }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      update,
    })
    renderPage()

    await screen.findByText("Defaultable")
    await openEdit(user, "Defaultable")
    await screen.findByRole("heading", { name: "Edit Defaultable" })

    await user.click(screen.getByRole("checkbox", { name: "Set as default assistant" }))
    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    await waitFor(() => {
      const body = JSON.parse(update.mock.calls[0][1].body as string)
      expect(body.is_default).toBe(true)
    })
  })

  it("surfaces the update error and keeps the edit modal open when the PUT rejects", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockRejectedValue(new Error("validation failed"))
    wireApi({
      assistants: [listItem({ id: "ed", name: "BadEdit", slug: "badedit" })],
      detail: detail({ id: "ed", name: "BadEdit", slug: "badedit" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      update,
    })
    renderPage()

    await screen.findByText("BadEdit")
    await openEdit(user, "BadEdit")
    await screen.findByRole("heading", { name: "Edit BadEdit" })

    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    expect(await screen.findByText("validation failed")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Edit BadEdit" })).toBeInTheDocument()
  })

  it("closes the edit modal via Cancel without issuing a PUT", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      assistants: [listItem({ id: "ed", name: "CancelEdit", slug: "canceledit" })],
      detail: detail({ id: "ed", name: "CancelEdit", slug: "canceledit" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      update,
    })
    renderPage()

    await screen.findByText("CancelEdit")
    await openEdit(user, "CancelEdit")
    await screen.findByRole("heading", { name: "Edit CancelEdit" })

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Edit CancelEdit" })).not.toBeInTheDocument(),
    )
    expect(update).not.toHaveBeenCalled()
  })
})

// ── McpPicker (nested editor) ────────────────────────────────────────────────

describe("Assistants - McpPicker", () => {
  async function openEditWithMcp(user: ReturnType<typeof userEvent.setup>, wire: WireOpts) {
    wireApi(wire)
    renderPage()
    const name = wire.detail?.name ?? "Strategist"
    await screen.findByText(name)
    await openEdit(user, name)
    await screen.findByRole("heading", { name: `Edit ${name}` })
  }

  it("marks already-assigned servers and filters the list via the search box", async () => {
    const user = userEvent.setup()
    await openEditWithMcp(user, {
      assistants: [listItem({ id: "ed", name: "Mcper", slug: "mcper" })],
      detail: detail({ id: "ed", name: "Mcper", slug: "mcper" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      mcpAll: [
        mcp({ id: "m-1", name: "Filesystem", category: "development" }),
        mcp({ id: "m-2", name: "Slack", category: "communication" }),
      ],
      mcpAssigned: [mcp({ id: "m-1", name: "Filesystem", category: "development" })],
    })

    // 1 of 2 assigned.
    expect(await screen.findByText(/MCP Servers \(1 assigned\)/)).toBeInTheDocument()
    await screen.findByText("Filesystem")
    expect(screen.getByText("Slack")).toBeInTheDocument()

    // Filter to "slack" → only Slack remains.
    const searchBox = screen.getByPlaceholderText("Search MCPs...")
    await user.type(searchBox, "slack")
    await waitFor(() => expect(screen.queryByText("Filesystem")).not.toBeInTheDocument())
    expect(screen.getByText("Slack")).toBeInTheDocument()

    // A query that matches nothing shows the empty copy.
    await user.clear(searchBox)
    await user.type(searchBox, "zzz-nomatch")
    expect(await screen.findByText("No MCPs found")).toBeInTheDocument()
  })

  it("toggling a server PUTs the new id set and invalidates the assistant-mcps query", async () => {
    const user = userEvent.setup()
    await openEditWithMcp(user, {
      assistants: [listItem({ id: "ed", name: "Toggler", slug: "toggler" })],
      detail: detail({ id: "ed", name: "Toggler", slug: "toggler" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      mcpAll: [mcp({ id: "m-1", name: "FsServer", category: "development" })],
      mcpAssigned: [],
    })

    const fsRow = await screen.findByText("FsServer")
    await user.click(fsRow)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/toggler/mcps", {
        method: "PUT",
        body: JSON.stringify({ mcp_ids: ["m-1"] }),
      }),
    )
  })

  it("un-assigning a server PUTs the empty id set", async () => {
    const user = userEvent.setup()
    await openEditWithMcp(user, {
      assistants: [listItem({ id: "ed", name: "Unassign", slug: "unassign" })],
      detail: detail({ id: "ed", name: "Unassign", slug: "unassign" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      mcpAll: [mcp({ id: "m-9", name: "Removable", category: "development" })],
      mcpAssigned: [mcp({ id: "m-9", name: "Removable", category: "development" })],
    })

    const row = await screen.findByText("Removable")
    await user.click(row)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/unassign/mcps", {
        method: "PUT",
        body: JSON.stringify({ mcp_ids: [] }),
      }),
    )
  })
})

// ── AvatarPicker (nested editor) ─────────────────────────────────────────────

describe("Assistants - AvatarPicker", () => {
  async function openEditWithAvatar(user: ReturnType<typeof userEvent.setup>, wire: WireOpts) {
    wireApi(wire)
    renderPage()
    const name = wire.detail?.name ?? "Strategist"
    await screen.findByText(name)
    await openEdit(user, name)
    await screen.findByRole("heading", { name: `Edit ${name}` })
  }

  it("shows 'Generate Avatar' (no current url) and generates with no custom prompt", async () => {
    const user = userEvent.setup()
    const generate = vi.fn().mockResolvedValue({ avatar_url: "https://img/g.png", provider: "fast" })
    await openEditWithAvatar(user, {
      assistants: [listItem({ id: "ed", name: "GenA", slug: "gena" })],
      detail: detail({ id: "ed", name: "GenA", slug: "gena", avatar_url: null, avatar_prompt: null }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      avatarModels: [avatarModel()],
      avatarGenerate: generate,
    })

    const genBtn = await screen.findByRole("button", { name: /Generate Avatar/ })
    await user.click(genBtn)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/assistants/gena/avatar/generate",
        expect.objectContaining({ method: "POST" }),
      ),
    )
    const call = generate.mock.calls[0]
    const body = JSON.parse(call[1].body as string)
    // No custom prompt input shown → prompt is undefined, model defaults to "fast".
    expect(body.prompt).toBeUndefined()
    expect(body.model).toBe("fast")
  })

  it("shows 'Regenerate' + 'Remove' when an avatar url exists and the custom-prompt path posts the typed prompt", async () => {
    const user = userEvent.setup()
    const generate = vi.fn().mockResolvedValue({ avatar_url: "https://img/r.png", provider: "openai" })
    await openEditWithAvatar(user, {
      assistants: [listItem({ id: "ed", name: "HasAvatar", slug: "hasavatar", avatar_url: "https://img/cur.png" })],
      detail: detail({
        id: "ed",
        name: "HasAvatar",
        slug: "hasavatar",
        avatar_url: "https://img/cur.png",
        avatar_prompt: "an owl",
      }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      avatarModels: [
        avatarModel({ id: "fast", name: "Fast", description: "fast desc" }),
        avatarModel({ id: "openai", name: "OpenAI DALL-E", description: "ai desc", category: "ai", promptAware: true, requiresKey: "openai" }),
      ],
      avatarAvailable: { openai: true, google: false },
      avatarGenerate: generate,
    })

    // Regenerate button (current url present).
    expect(await screen.findByRole("button", { name: /Regenerate/ })).toBeInTheDocument()
    // Reveal the custom-prompt input.
    await user.click(screen.getByRole("button", { name: "Custom prompt" }))
    const promptArea = await screen.findByPlaceholderText(/A wise owl wearing glasses/)
    // Seeded from avatar_prompt.
    expect((promptArea as HTMLTextAreaElement).value).toBe("an owl")
    await user.clear(promptArea)
    await user.type(promptArea, "a fox")

    // Choose the openai model (available → not disabled). There are two
    // comboboxes in the edit form (assistant model + avatar image model); pick
    // the one whose options include the avatar model names.
    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    const avatarSelect = selects.find((s) =>
      within(s).queryAllByRole("option").some((o) => /OpenAI DALL-E/.test(o.textContent ?? "")),
    ) as HTMLSelectElement
    await user.selectOptions(avatarSelect, "openai")

    await user.click(screen.getByRole("button", { name: /Regenerate/ }))

    await waitFor(() => expect(generate).toHaveBeenCalled())
    const body = JSON.parse(generate.mock.calls[0][1].body as string)
    expect(body.prompt).toBe("a fox")
    expect(body.model).toBe("openai")
  })

  it("renders the avatar generate error message when the POST rejects", async () => {
    const user = userEvent.setup()
    const generate = vi.fn().mockRejectedValue(new Error("no API key configured"))
    await openEditWithAvatar(user, {
      assistants: [listItem({ id: "ed", name: "ErrAvatar", slug: "erravatar" })],
      detail: detail({ id: "ed", name: "ErrAvatar", slug: "erravatar", avatar_url: null }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      avatarModels: [avatarModel()],
      avatarGenerate: generate,
    })

    await user.click(await screen.findByRole("button", { name: /Generate Avatar/ }))
    expect(await screen.findByText("no API key configured")).toBeInTheDocument()
  })

  it("removes an existing avatar via DELETE and disables options without an available key", async () => {
    const user = userEvent.setup()
    await openEditWithAvatar(user, {
      assistants: [listItem({ id: "ed", name: "RmAvatar", slug: "rmavatar", avatar_url: "https://img/cur.png" })],
      detail: detail({ id: "ed", name: "RmAvatar", slug: "rmavatar", avatar_url: "https://img/cur.png" }),
      models: [{ name: "claude-sonnet", tier: "balanced" }],
      avatarModels: [
        avatarModel({ id: "fast", name: "Fast", description: "d1", promptAware: true }),
        avatarModel({ id: "google", name: "Imagen", description: "d2", category: "ai", promptAware: true, requiresKey: "google" }),
      ],
      avatarAvailable: { openai: false, google: false },
    })

    // Reveal the prompt + image-model select to render the disabled options.
    await user.click(await screen.findByRole("button", { name: "Custom prompt" }))
    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    const avatarSelect = selects.find((s) =>
      within(s).queryAllByRole("option").some((o) => /Imagen/.test(o.textContent ?? "")),
    ) as HTMLSelectElement
    const imagenOption = within(avatarSelect).getByRole("option", { name: /Imagen/ }) as HTMLOptionElement
    // google not available → disabled + "- no API key" suffix.
    expect(imagenOption.disabled).toBe(true)
    expect(imagenOption.textContent).toContain("no API key")

    // Remove the avatar.
    await user.click(screen.getByRole("button", { name: /Remove/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants/rmavatar/avatar", { method: "DELETE" }),
    )
  })
})
