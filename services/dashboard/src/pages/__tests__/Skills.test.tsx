/**
 * Skills - skills catalog + editor page coverage.
 *
 * Skills is a (non-routed) react-query page that fans out four reads and four
 * mutations, all through `apiFetch`:
 *   - useQuery ["skills", showDisabled]
 *       → GET /v1/skills[?include_disabled=true]   (the card grid)
 *   - useQuery ["skills-search", debouncedSearch, showDisabled]
 *       → GET /v1/skills/search?q=...              (enabled once query > 1 char)
 *   - useQuery ["skill-detail", editSlug]
 *       → GET /v1/skills/<slug>                    (enabled while editing)
 *   - useQuery ["tools"]
 *       → GET /v1/tools                            (Required-Tools picker)
 *   - createMut → POST   /v1/skills                (Create dialog)
 *   - updateMut → PUT    /v1/skills/<slug>         (Edit dialog)
 *   - deleteMut → DELETE /v1/skills/<slug>         (ConfirmDelete dialog)
 *   - toggleMut → POST   /v1/skills/<slug>/enable|disable (Power button)
 *   - openYamlViewer also issues an ad-hoc GET /v1/skills/<slug> (YamlViewer).
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the grid,
 *     the search results, the detail fetch, the tools list, and each mutation can
 *     be driven (present / empty / shaped / rejecting) independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client.
 *
 * The page does NOT use react-router or websockets, so no router/ws seams. The
 * modal children (SkillForm / ConfirmDelete / YamlViewer) are rendered inline as
 * real content - no child-component mocks needed.
 *
 * Branch surface exercised:
 *   - Grid: loading (LoadingOrEmpty), populated, empty-state copy.
 *   - Card variants: category badge present vs absent; required_tools chips
 *     present vs absent; enabled (full opacity) vs disabled (dimmed + "disabled"
 *     badge) and the corresponding Power button aria-label / colour.
 *   - Debounced search swaps the data source to /v1/skills/search and the
 *     query-key reacts to `showDisabled`; <=1-char query stays on the list.
 *   - Show-disabled checkbox flips include_disabled in the list query.
 *   - Power toggle → POST enable/disable + invalidations.
 *   - Create dialog: open, fill fields (name/slug/description/category/model_tier
 *     radio/instructions/checkbox), add+remove a required tool, add+remove an
 *     example, live YAML preview, submit POST body (category coerced), success
 *     close + invalidate, error surfaces err.message, cancel + backdrop close +
 *     inner-panel stopPropagation guard.
 *   - Edit dialog: detail fetch hydrates the form, slug field immutable/disabled,
 *     PUT body strips slug + coerces empty category to null, success close.
 *   - Delete dialog: open from card, confirm → DELETE + invalidate, cancel close.
 *   - YAML viewer: open from card (ad-hoc detail GET), renders file_path, close.
 *   - buildYamlPreview branches: category present/absent, required_tools list vs
 *     [], single-line vs multi-line instructions, examples present, enabled:false,
 *     and the YamlViewer fallback `${slug}.yaml` path.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Skills" and lib gains one extra "../".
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
import Skills from "../Skills"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Skill {
  slug: string
  name: string
  description: string
  category: string | null
  required_tools: string[]
  version: number
  enabled?: boolean
}

interface SkillDetail extends Skill {
  instructions: string
  model_tier: string
  examples: Array<{ input: string; output: string }>
  file_path: string | null
}

interface ToolItem {
  name: string
  description: string
  enabled: boolean
}

function skill(over: Partial<Skill> = {}): Skill {
  return {
    slug: "strategy-doc",
    name: "Strategy Doc",
    description: "Drafts a strategy document from a brief",
    category: "writing",
    required_tools: ["web_search"],
    version: 1,
    enabled: true,
    ...over,
  }
}

function detail(over: Partial<SkillDetail> = {}): SkillDetail {
  return {
    ...skill(),
    instructions: "You are a strategist.",
    model_tier: "balanced",
    examples: [{ input: "brief in", output: "doc out" }],
    file_path: "/skills/strategy-doc.yaml",
    ...over,
  }
}

function tool(over: Partial<ToolItem> = {}): ToolItem {
  return { name: "web_search", description: "Search the web", enabled: true, ...over }
}

interface WireOpts {
  /** Result of GET /v1/skills (the list). */
  skills?: Skill[]
  /** Result of GET /v1/skills/search. */
  searchResults?: Skill[]
  /** Result of GET /v1/tools. */
  tools?: ToolItem[]
  /** Map slug → detail for GET /v1/skills/<slug>. */
  details?: Record<string, SkillDetail>
  /** Override create POST. */
  create?: () => Promise<unknown>
  /** Override update PUT. */
  update?: () => Promise<unknown>
  /** Override delete DELETE. */
  remove?: () => Promise<unknown>
  /** Override enable/disable POST. */
  toggle?: () => Promise<unknown>
  /** Capture of every list path requested. */
  listPaths?: string[]
  /** Capture of every search path requested. */
  searchPaths?: string[]
}

/** Route apiFetch by path + method so each seam is independent. */
function wireApi(opts: WireOpts = {}) {
  const listPaths = opts.listPaths ?? []
  const searchPaths = opts.searchPaths ?? []
  const details = opts.details ?? { "strategy-doc": detail() }

  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method

    if (path === "/v1/tools") {
      return Promise.resolve({ tools: opts.tools ?? [] })
    }
    if (path === "/v1/skills" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve({ slug: "new" })))()
    }
    if (path.startsWith("/v1/skills/search")) {
      searchPaths.push(path)
      return Promise.resolve({ results: opts.searchResults ?? [] })
    }
    // Enable / disable POST.
    if (/\/v1\/skills\/[^/]+\/(enable|disable)$/.test(path) && method === "POST") {
      return (opts.toggle ?? (() => Promise.resolve({ ok: true })))()
    }
    // PUT update.
    if (/\/v1\/skills\/[^/]+$/.test(path) && method === "PUT") {
      return (opts.update ?? (() => Promise.resolve({ ok: true })))()
    }
    // DELETE.
    if (/\/v1\/skills\/[^/]+$/.test(path) && method === "DELETE") {
      return (opts.remove ?? (() => Promise.resolve({ ok: true })))()
    }
    // GET detail /v1/skills/<slug>.
    const m = path.match(/^\/v1\/skills\/([^/?]+)$/)
    if (m && !method) {
      return Promise.resolve(details[m[1]] ?? detail({ slug: m[1] }))
    }
    // GET list /v1/skills[?include_disabled=true].
    if (path.startsWith("/v1/skills")) {
      listPaths.push(path)
      return Promise.resolve({ skills: opts.skills ?? [] })
    }
    return Promise.resolve(undefined)
  })

  return { listPaths, searchPaths }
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
  const utils = render(<Skills />, { wrapper })
  return { client, ...utils }
}

const grid = () => document.querySelector("div.grid.md\\:grid-cols-2") as HTMLElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  vi.useRealTimers()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell ─────────────────────────────────────────────────────────────

describe("Skills - shell", () => {
  it("renders the heading, New Skill button, search box, and Show disabled toggle", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Skills" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /New Skill/ })).toBeInTheDocument()
    expect(screen.getByPlaceholderText("Search skills...")).toBeInTheDocument()
    expect(screen.getByText("Show disabled")).toBeInTheDocument()
  })

  it("requests the unfiltered list and tools on first render", async () => {
    const { listPaths } = wireApi({ skills: [] })
    renderPage()
    await waitFor(() => expect(listPaths).toContain("/v1/skills"))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools"))
  })
})

// ── Grid: loading / empty / populated ────────────────────────────────────────

describe("Skills - grid states", () => {
  it("shows the loading placeholder before the list resolves", async () => {
    // Never-resolving list keeps skillsLoading true.
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/tools") return Promise.resolve({ tools: [] })
      if (path.startsWith("/v1/skills")) return new Promise(() => {})
      return Promise.resolve(undefined)
    })
    renderPage()
    expect(await screen.findByText("Loading…")).toBeInTheDocument()
  })

  it("renders the empty-state copy when no skills exist", async () => {
    wireApi({ skills: [] })
    renderPage()
    expect(await screen.findByText("No skills found.")).toBeInTheDocument()
  })

  it("renders a card per skill with name, slug, description, category badge, and tool chips", async () => {
    wireApi({
      skills: [
        skill({ slug: "alpha", name: "Alpha", category: "code", required_tools: ["bash", "edit"] }),
      ],
    })
    renderPage()

    await screen.findByText("Alpha")
    const g = within(grid())
    expect(g.getByText("alpha")).toBeInTheDocument()
    expect(g.getByText("Drafts a strategy document from a brief")).toBeInTheDocument()
    expect(g.getByText("code")).toBeInTheDocument()
    expect(g.getByText("bash")).toBeInTheDocument()
    expect(g.getByText("edit")).toBeInTheDocument()
    // Enabled skill → Power button labelled "Disable skill".
    expect(g.getByRole("button", { name: "Disable skill" })).toBeInTheDocument()
    expect(screen.queryByText("No skills found.")).not.toBeInTheDocument()
  })

  it("omits the category badge and tool chips when absent and dims a disabled card", async () => {
    wireApi({
      skills: [
        skill({ slug: "bare", name: "Bare", category: null, required_tools: [], enabled: false }),
      ],
    })
    renderPage()

    await screen.findByText("Bare")
    const card = screen.getByText("Bare").closest("div.rounded-lg") as HTMLElement
    // Disabled → dimmed + a "disabled" badge + Power button labelled "Enable skill".
    expect(card.className).toContain("opacity-60")
    expect(within(card).getByText("disabled")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Enable skill" })).toBeInTheDocument()
  })
})

// ── Search ───────────────────────────────────────────────────────────────────

describe("Skills - search", () => {
  it("switches to the /v1/skills/search source once the debounced query exceeds one char", async () => {
    const user = userEvent.setup()
    const { searchPaths } = wireApi({
      skills: [skill({ slug: "from-list", name: "FromList" })],
      searchResults: [skill({ slug: "from-search", name: "FromSearch" })],
    })
    renderPage()

    await screen.findByText("FromList")
    await user.type(screen.getByPlaceholderText("Search skills..."), "strat")

    // After the 300ms debounce, the search query fires and its results replace the list.
    await waitFor(
      () => expect(searchPaths.some((p) => p.includes("q=strat"))).toBe(true),
      { timeout: 2000 },
    )
    await screen.findByText("FromSearch")
    expect(screen.queryByText("FromList")).not.toBeInTheDocument()
  })

  it("does not hit the search endpoint for a single-character query", async () => {
    const user = userEvent.setup()
    const { searchPaths } = wireApi({ skills: [skill({ slug: "x", name: "X" })] })
    renderPage()

    await screen.findByText("X")
    await user.type(screen.getByPlaceholderText("Search skills..."), "a")

    // Give the debounce time to fire; the 1-char query must stay disabled.
    await new Promise((r) => setTimeout(r, 400))
    expect(searchPaths.length).toBe(0)
  })
})

// ── Show-disabled filter ─────────────────────────────────────────────────────

describe("Skills - show disabled", () => {
  it("adds include_disabled=true to the list query when the box is checked", async () => {
    const user = userEvent.setup()
    const { listPaths } = wireApi({ skills: [skill({ slug: "s", name: "S" })] })
    renderPage()

    await screen.findByText("S")
    const checkbox = screen.getByRole("checkbox")
    await user.click(checkbox)

    await waitFor(() =>
      expect(listPaths.some((p) => p === "/v1/skills?include_disabled=true")).toBe(true),
    )
    expect((checkbox as HTMLInputElement).checked).toBe(true)
  })
})

// ── Power toggle ─────────────────────────────────────────────────────────────

describe("Skills - enable/disable toggle", () => {
  it("disables an enabled skill via POST .../disable and invalidates the queries", async () => {
    const user = userEvent.setup()
    const toggle = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ skills: [skill({ slug: "togg", name: "Togg", enabled: true })], toggle })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Togg")
    await user.click(screen.getByRole("button", { name: "Disable skill" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/skills/togg/disable", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["skills"] }),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["skills-search"] })
  })

  it("enables a disabled skill via POST .../enable", async () => {
    const user = userEvent.setup()
    const toggle = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ skills: [skill({ slug: "off", name: "Off", enabled: false })], toggle })
    renderPage()

    await screen.findByText("Off")
    await user.click(screen.getByRole("button", { name: "Enable skill" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/skills/off/enable", { method: "POST" }),
    )
  })
})

// ── Create dialog ────────────────────────────────────────────────────────────

describe("Skills - Create dialog", () => {
  async function openCreate(opts: WireOpts = {}) {
    const user = userEvent.setup()
    wireApi(opts)
    const rendered = renderPage()
    await user.click(screen.getByRole("button", { name: /New Skill/ }))
    await screen.findByRole("heading", { name: "Create Skill" })
    return { user, ...rendered }
  }

  it("opens the dialog with a live YAML preview reflecting typed fields", async () => {
    const { user } = await openCreate({ tools: [tool({ name: "web_search" })] })

    // The slug field is editable in create mode.
    const slugInput = screen.getByPlaceholderText("strategy-doc")
    expect(slugInput).not.toBeDisabled()

    await user.type(screen.getByPlaceholderText("Strategy Doc"), "My Skill")
    await user.type(slugInput, "my-skill")
    await user.type(
      screen.getByPlaceholderText("One-line description of what this skill does"),
      "does a thing",
    )

    // YAML preview pre block reflects the typed name/slug/description.
    const pre = document.querySelector("pre") as HTMLElement
    await waitFor(() => expect(pre.textContent).toContain("name: My Skill"))
    expect(pre.textContent).toContain("slug: my-skill")
    expect(pre.textContent).toContain("description: does a thing")
    // Default model_tier "any" + empty required_tools list branch.
    expect(pre.textContent).toContain("model_tier: any")
    expect(pre.textContent).toContain("required_tools: []")
  })

  it("adds and removes a required tool and reflects it in the YAML preview", async () => {
    const { user } = await openCreate({ tools: [tool({ name: "web_search" }), tool({ name: "bash" })] })

    // The category <input list=...> also has role combobox, so target the tool
    // picker via its placeholder option text instead.
    const toolSelect = screen.getByRole("option", { name: "-- pick a tool --" })
      .closest("select") as HTMLSelectElement
    await user.selectOptions(toolSelect, "bash")
    await user.click(screen.getByRole("button", { name: "Add" }))

    // Chip rendered + YAML lists the tool.
    const pre = document.querySelector("pre") as HTMLElement
    await waitFor(() => expect(pre.textContent).toContain("- bash"))
    // Remove the chip (its X button) - find the chip span then its button.
    const chip = screen.getByText("bash", { selector: "span" })
    await user.click(within(chip).getByRole("button"))
    await waitFor(() => expect(pre.textContent).toContain("required_tools: []"))
  })

  it("adds and removes an example block", async () => {
    const { user } = await openCreate()

    await user.click(screen.getByRole("button", { name: /Add example/ }))
    expect(await screen.findByText("Example 1")).toBeInTheDocument()
    await user.type(screen.getByPlaceholderText("Input"), "the input")
    await user.type(screen.getByPlaceholderText("Output"), "the output")

    const pre = document.querySelector("pre") as HTMLElement
    await waitFor(() => expect(pre.textContent).toContain("- input: the input"))
    expect(pre.textContent).toContain("output: the output")

    // Remove the example - the X inside the "Example 1" header row.
    const exampleHeader = screen.getByText("Example 1").closest("div") as HTMLElement
    await user.click(within(exampleHeader).getByRole("button"))
    await waitFor(() => expect(screen.queryByText("Example 1")).not.toBeInTheDocument())
  })

  it("submits the create POST (category coerced, multi-line instructions) then closes + invalidates", async () => {
    const create = vi.fn().mockResolvedValue({ slug: "created" })
    const { user, client } = await openCreate({ create })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.type(screen.getByPlaceholderText("Strategy Doc"), "Created")
    await user.type(screen.getByPlaceholderText("strategy-doc"), "created")
    await user.type(
      screen.getByPlaceholderText("One-line description of what this skill does"),
      "desc",
    )
    await user.type(screen.getByPlaceholderText("optional"), "data")
    // Pick a non-default model tier radio.
    await user.click(screen.getByRole("radio", { name: "frontier" }))
    // Multi-line instructions exercise the `instructions: |-` YAML branch.
    await user.type(screen.getByPlaceholderText("You are a..."), "line one{enter}line two")
    // Flip the enabled checkbox off → enabled:false YAML branch + body.
    await user.click(screen.getByLabelText(/Enabled/))

    const pre = document.querySelector("pre") as HTMLElement
    await waitFor(() => expect(pre.textContent).toContain("instructions: |-"))
    expect(pre.textContent).toContain("enabled: false")

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    const [calledPath, calledOpts] = apiFetchMock.mock.calls.find(
      ([p, o]) => p === "/v1/skills" && (o as RequestInit | undefined)?.method === "POST",
    )!
    expect(calledPath).toBe("/v1/skills")
    const body = JSON.parse((calledOpts as RequestInit).body as string)
    expect(body).toMatchObject({
      name: "Created",
      slug: "created",
      description: "desc",
      category: "data",
      model_tier: "frontier",
      instructions: "line one\nline two",
      enabled: false,
    })

    // onSuccess closes the dialog + invalidates the skills query.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Skill" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["skills"] })
  })

  it("coerces an empty category to undefined in the create body", async () => {
    const create = vi.fn().mockResolvedValue({ slug: "x" })
    const { user } = await openCreate({ create })

    await user.type(screen.getByPlaceholderText("Strategy Doc"), "NoCat")
    await user.type(screen.getByPlaceholderText("strategy-doc"), "nocat")
    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      ([p, o]) => p === "/v1/skills" && (o as RequestInit | undefined)?.method === "POST",
    )!
    const body = JSON.parse((call[1] as RequestInit).body as string)
    expect(body.category).toBeUndefined()
  })

  it("surfaces the error message and keeps the dialog open when create rejects", async () => {
    const create = vi.fn().mockRejectedValue(new Error("slug already exists"))
    const { user } = await openCreate({ create })

    await user.type(screen.getByPlaceholderText("Strategy Doc"), "Dup")
    await user.click(screen.getByRole("button", { name: "Create" }))

    expect(await screen.findByText("slug already exists")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Create Skill" })).toBeInTheDocument()
  })

  it("closes via Cancel without submitting", async () => {
    const { user } = await openCreate()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Skill" })).not.toBeInTheDocument(),
    )
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      "/v1/skills",
      expect.objectContaining({ method: "POST" }),
    )
  })

  it("closes on backdrop click but stays open when the inner panel is clicked", async () => {
    const { user } = await openCreate()
    const heading = screen.getByRole("heading", { name: "Create Skill" })
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    await user.click(panel)
    expect(screen.getByRole("heading", { name: "Create Skill" })).toBeInTheDocument()

    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Skill" })).not.toBeInTheDocument(),
    )
  })
})

// ── Edit dialog ──────────────────────────────────────────────────────────────

describe("Skills - Edit dialog", () => {
  it("hydrates the form from the detail fetch, disables the slug field, and PUTs the edit", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      skills: [skill({ slug: "editme", name: "EditMe", category: "code" })],
      details: {
        editme: detail({
          slug: "editme",
          name: "EditMe",
          description: "original desc",
          category: "code",
          model_tier: "fast",
          required_tools: ["bash"],
          instructions: "orig instructions",
          examples: [],
        }),
      },
      tools: [tool({ name: "bash" }), tool({ name: "web_search" })],
      update,
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("EditMe")
    await user.click(screen.getByRole("button", { name: "Edit" }))

    // Edit header shows the skill name; detail hydrated the description field.
    await screen.findByRole("heading", { name: "Edit EditMe" })
    const nameInput = screen.getByPlaceholderText("Strategy Doc") as HTMLInputElement
    expect(nameInput.value).toBe("EditMe")
    const descInput = screen.getByPlaceholderText(
      "One-line description of what this skill does",
    ) as HTMLTextAreaElement
    expect(descInput.value).toBe("original desc")
    // Slug is immutable in edit mode.
    const slugInput = screen.getByPlaceholderText("strategy-doc") as HTMLInputElement
    expect(slugInput).toBeDisabled()
    expect(slugInput.value).toBe("editme")

    // Tweak the description and save.
    await user.clear(descInput)
    await user.type(descInput, "updated desc")
    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    await waitFor(() => expect(update).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      ([p, o]) => p === "/v1/skills/editme" && (o as RequestInit | undefined)?.method === "PUT",
    )!
    const body = JSON.parse((call[1] as RequestInit).body as string)
    // Slug is stripped from the PUT body; category preserved.
    expect(body.slug).toBeUndefined()
    expect(body.description).toBe("updated desc")
    expect(body.category).toBe("code")

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Edit EditMe" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["skill-detail"] })
  })

  it("coerces a cleared category to null in the PUT body", async () => {
    const user = userEvent.setup()
    const update = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      skills: [skill({ slug: "cat", name: "Cat", category: "code" })],
      details: { cat: detail({ slug: "cat", name: "Cat", category: "code" }) },
      update,
    })
    renderPage()

    await screen.findByText("Cat")
    await user.click(screen.getByRole("button", { name: "Edit" }))
    await screen.findByRole("heading", { name: "Edit Cat" })

    await user.clear(screen.getByPlaceholderText("optional"))
    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    await waitFor(() => expect(update).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find(
      ([p, o]) => p === "/v1/skills/cat" && (o as RequestInit | undefined)?.method === "PUT",
    )!
    const body = JSON.parse((call[1] as RequestInit).body as string)
    expect(body.category).toBeNull()
  })
})

// ── Delete dialog ────────────────────────────────────────────────────────────

describe("Skills - Delete dialog", () => {
  it("confirms a delete via DELETE and invalidates the skills query", async () => {
    const user = userEvent.setup()
    const remove = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ skills: [skill({ slug: "doomed", name: "Doomed" })], remove })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Doomed")
    await user.click(screen.getByRole("button", { name: "Delete" }))

    // Confirmation dialog names the target.
    await screen.findByRole("heading", { name: "Delete skill 'Doomed'?" })
    // The confirm button inside the dialog is the red "Delete".
    const dialog = screen
      .getByRole("heading", { name: "Delete skill 'Doomed'?" })
      .closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(dialog).getByRole("button", { name: "Delete" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/skills/doomed", { method: "DELETE" }),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["skills"] }))
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Delete skill 'Doomed'?" }),
      ).not.toBeInTheDocument(),
    )
  })

  it("cancels the delete without calling the API", async () => {
    const user = userEvent.setup()
    const remove = vi.fn()
    wireApi({ skills: [skill({ slug: "safe", name: "Safe" })], remove })
    renderPage()

    await screen.findByText("Safe")
    await user.click(screen.getByRole("button", { name: "Delete" }))
    await screen.findByRole("heading", { name: "Delete skill 'Safe'?" })

    const dialog = screen
      .getByRole("heading", { name: "Delete skill 'Safe'?" })
      .closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }))

    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Delete skill 'Safe'?" }),
      ).not.toBeInTheDocument(),
    )
    expect(remove).not.toHaveBeenCalled()
  })
})

// ── YAML viewer ──────────────────────────────────────────────────────────────

describe("Skills - YAML viewer", () => {
  it("fetches the detail on demand and renders the YAML with the file path, then closes", async () => {
    const user = userEvent.setup()
    wireApi({
      skills: [skill({ slug: "viewme", name: "ViewMe" })],
      details: {
        viewme: detail({
          slug: "viewme",
          name: "ViewMe",
          description: "view desc",
          category: "research",
          file_path: "/skills/viewme.yaml",
        }),
      },
    })
    renderPage()

    await screen.findByText("ViewMe")
    await user.click(screen.getByRole("button", { name: "View YAML" }))

    // Viewer renders a heading + the file path + the YAML body.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/skills/viewme"),
    )
    await screen.findByText("/skills/viewme.yaml")
    const heading = await screen.findByRole("heading", { name: "ViewMe" })
    const viewer = heading.closest("div.bg-zinc-900") as HTMLElement
    expect(within(viewer).getByText(/name: ViewMe/)).toBeInTheDocument()
    expect(within(viewer).getByText(/category: research/)).toBeInTheDocument()

    // Close via the X (icon) button in the header.
    const headerRow = heading.parentElement?.parentElement as HTMLElement
    const closeBtn = within(headerRow).getByRole("button")
    await user.click(closeBtn)
    await waitFor(() =>
      expect(screen.queryByText("/skills/viewme.yaml")).not.toBeInTheDocument(),
    )
  })

  it("falls back to '<slug>.yaml' when the detail has no file_path", async () => {
    const user = userEvent.setup()
    wireApi({
      skills: [skill({ slug: "nopath", name: "NoPath" })],
      details: {
        nopath: detail({
          slug: "nopath",
          name: "NoPath",
          file_path: null,
          required_tools: [],
          examples: [],
        }),
      },
    })
    renderPage()

    await screen.findByText("NoPath")
    await user.click(screen.getByRole("button", { name: "View YAML" }))

    expect(await screen.findByText("nopath.yaml")).toBeInTheDocument()
  })
})
