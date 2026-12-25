/**
 * MCP - MCP-servers catalog page coverage.
 *
 * MCP is a (non-routed) react-query page that fans out two reads and two
 * mutations, all through `apiFetch`:
 *   - useQuery ["mcp-servers", category, enabledOnly]
 *       → GET /v1/mcp?<category?>&<enabled?>   (the server grid)
 *   - useQuery ["mcp-categories"]
 *       → GET /v1/mcp/categories               (per-category counts on the tabs)
 *   - toggleMut → POST /v1/mcp/<id>/enable|disable (the Power button)
 *   - createMut → POST /v1/mcp                  (the Add-Custom dialog)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so the grid,
 *     the category counts, the toggle, and the create-server call can each be
 *     driven (present / empty / shaped / rejecting) independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client; tests
 *     spy on client.invalidateQueries to assert them.
 *
 * The page does NOT use react-router or websockets, so no router/ws seams.
 *
 * Branch surface exercised:
 *   - Grid: populated rows, empty-state copy, enabled vs disabled card styling.
 *   - Category badge: a mapped category colour vs the utility fallback for an
 *     unknown category; transport badge mapped vs the stdio fallback.
 *   - source_url present (Source <a>) vs null (no link).
 *   - Tabs: "all" count = servers.length, per-category count from the categories
 *     query (and the `?? 0` fallback), active-tab styling, clicking a tab pushes
 *     the category into the /v1/mcp query string.
 *   - Enabled-only checkbox → adds enabled=true to the query string.
 *   - Toggle Power: enable path (disabled server) + disable path (enabled
 *     server) hit the right POST URL and invalidate both queries.
 *   - Add dialog: open via "Add Custom"; submit gated on name+description+
 *     install_command + isPending; createMut POST body (with and without the
 *     optional source_url); success closes the dialog + invalidates; error path
 *     surfaces err.message; close via X, Cancel, backdrop, and the
 *     stop-propagation guard on the inner panel.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../MCP" and lib gains one extra "../".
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
import MCP from "../MCP"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface McpServer {
  id: string
  name: string
  description: string
  category: string
  transport: string
  install_command: string
  source_url: string | null
  enabled: boolean
  status: string
  created_at: string
}

function server(over: Partial<McpServer> = {}): McpServer {
  return {
    id: "srv-1",
    name: "Filesystem",
    description: "Read and write files on the host",
    category: "development",
    transport: "stdio",
    install_command: "npx -y @modelcontextprotocol/server-filesystem",
    source_url: "https://example.com/fs",
    enabled: true,
    status: "ready",
    created_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

interface WireOpts {
  servers?: McpServer[]
  categories?: Array<{ name: string; count: number }>
  /** Override the toggle (enable/disable) POST result. */
  toggle?: () => Promise<unknown>
  /** Override the create POST result. */
  create?: () => Promise<unknown>
  /** Record of every /v1/mcp list path requested. */
  listPaths?: string[]
}

/** Route apiFetch by path (and POST sub-path) so each seam is independent. */
function wireApi(opts: WireOpts = {}) {
  const listPaths = opts.listPaths ?? []
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    if (path === "/v1/mcp/categories") {
      return Promise.resolve({ categories: opts.categories ?? [] })
    }
    if (path === "/v1/mcp" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve({ id: "new" })))()
    }
    if (/\/v1\/mcp\/[^/]+\/(enable|disable)$/.test(path) && method === "POST") {
      return (opts.toggle ?? (() => Promise.resolve({ ok: true })))()
    }
    if (path.startsWith("/v1/mcp")) {
      // GET list query - capture the query string for filter assertions.
      listPaths.push(path)
      return Promise.resolve({ servers: opts.servers ?? [] })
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
  const utils = render(<MCP />, { wrapper })
  return { client, ...utils }
}

const grid = () =>
  document.querySelector("div.grid.md\\:grid-cols-2") as HTMLElement

const addButton = () => screen.getByRole("button", { name: /Add Custom/ })

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + tabs ──────────────────────────────────────────────────────

describe("MCP - shell + category tabs", () => {
  it("renders the heading, Add Custom button, and all category tabs", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "MCP Servers" })).toBeInTheDocument()
    expect(addButton()).toBeInTheDocument()
    expect(screen.getByText("Enabled only")).toBeInTheDocument()

    // "all" tab is active by default and shows the (0) live count from servers.
    const allTab = screen.getByRole("button", { name: /^all/ })
    expect(allTab.className).toContain("bg-blue-600")
    // The full category list is present as tabs.
    for (const c of ["productivity", "development", "communication", "data", "media", "ai", "utility"]) {
      expect(screen.getByRole("button", { name: new RegExp(`^${c}`) })).toBeInTheDocument()
    }
  })

  it("shows the live server count on the 'all' tab and per-category counts from the categories query", async () => {
    wireApi({
      servers: [server({ id: "a" }), server({ id: "b" })],
      categories: [
        { name: "development", count: 5 },
        { name: "ai", count: 3 },
      ],
    })
    renderPage()

    // all → servers.length (2).
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "all (2)" })).toBeInTheDocument(),
    )
    // development → 5 from the categories map.
    expect(screen.getByRole("button", { name: "development (5)" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "ai (3)" })).toBeInTheDocument()
    // A category absent from the counts map falls back to 0 → no "(n)" suffix.
    expect(screen.getByRole("button", { name: "data" })).toBeInTheDocument()
  })

  it("requests the unfiltered list on first render", async () => {
    const paths = wireApi({ servers: [] })
    renderPage()
    await waitFor(() => expect(paths.some((p) => p === "/v1/mcp?")).toBe(true))
  })
})

// ── Server grid ──────────────────────────────────────────────────────────────

describe("MCP - server grid", () => {
  it("renders the empty-state copy when no servers match", async () => {
    wireApi({ servers: [] })
    renderPage()
    expect(
      await screen.findByText("No MCP servers match the current filters."),
    ).toBeInTheDocument()
  })

  it("renders a card per server with name, badges, description, and install command", async () => {
    wireApi({
      servers: [
        server({
          id: "fs",
          name: "Filesystem",
          description: "Filesystem access server",
          category: "development",
          transport: "stdio",
          install_command: "npx fs-mcp",
        }),
      ],
    })
    renderPage()

    await screen.findByText("Filesystem")
    const g = within(grid())
    expect(g.getByText("Filesystem access server")).toBeInTheDocument()
    expect(g.getByText("npx fs-mcp")).toBeInTheDocument()
    // No empty-state when there is a card.
    expect(screen.queryByText("No MCP servers match the current filters.")).not.toBeInTheDocument()
  })

  it("applies the mapped category/transport colours and renders the Source link when source_url is set", async () => {
    wireApi({
      servers: [
        server({
          id: "with-src",
          name: "Sourced",
          category: "ai",
          transport: "http",
          source_url: "https://example.com/sourced",
        }),
      ],
    })
    renderPage()

    await screen.findByText("Sourced")
    const g = within(grid())
    // Category badge text "ai" → violet mapping.
    const catBadge = g.getByText("ai")
    expect(catBadge.className).toContain("text-violet-400")
    // Transport badge "http" → green mapping.
    const transportBadge = g.getByText("http")
    expect(transportBadge.className).toContain("bg-green-700")
    // Source link present, opens in a new tab.
    const link = g.getByRole("link", { name: /Source/ })
    expect(link).toHaveAttribute("href", "https://example.com/sourced")
    expect(link).toHaveAttribute("target", "_blank")
  })

  it("falls back to the utility/stdio badge colours for unknown category & transport and hides Source when null", async () => {
    wireApi({
      servers: [
        server({
          id: "weird",
          name: "Mystery",
          category: "totally-unknown",
          transport: "carrier-pigeon",
          source_url: null,
        }),
      ],
    })
    renderPage()

    await screen.findByText("Mystery")
    const g = within(grid())
    // Unknown category → CATEGORY_COLORS.utility fallback (zinc).
    expect(g.getByText("totally-unknown").className).toContain("text-zinc-400")
    // Unknown transport → TRANSPORT_BADGE.stdio fallback (zinc-700).
    expect(g.getByText("carrier-pigeon").className).toContain("bg-zinc-700")
    // No source_url → no Source link.
    expect(g.queryByRole("link", { name: /Source/ })).not.toBeInTheDocument()
  })

  it("dims a disabled card and labels its Power button 'Enable'", async () => {
    wireApi({
      servers: [
        server({ id: "on", name: "Enabled One", enabled: true }),
        server({ id: "off", name: "Disabled One", enabled: false }),
      ],
    })
    renderPage()

    await screen.findByText("Enabled One")
    // Power button aria-labels reflect the toggle direction.
    expect(screen.getByRole("button", { name: "Disable server" })).toBeInTheDocument()
    const enableBtn = screen.getByRole("button", { name: "Enable server" })
    expect(enableBtn).toBeInTheDocument()
    // The disabled card carries the dimmed border class.
    const disabledCard = screen.getByText("Disabled One").closest("div.rounded-lg") as HTMLElement
    expect(disabledCard.className).toContain("opacity-70")
  })
})

// ── Category / enabled-only filters ──────────────────────────────────────────

describe("MCP - filters", () => {
  it("clicking a category tab re-queries with that category in the query string and marks it active", async () => {
    const user = userEvent.setup()
    const paths = wireApi({ servers: [server()] })
    renderPage()

    await screen.findByText("Filesystem")
    const devTab = screen.getByRole("button", { name: /^development/ })
    await user.click(devTab)

    await waitFor(() =>
      expect(paths.some((p) => p.includes("category=development"))).toBe(true),
    )
    // The clicked tab becomes the active (blue) tab.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^development/ }).className,
      ).toContain("bg-blue-600"),
    )
  })

  it("checking 'Enabled only' adds enabled=true to the list query", async () => {
    const user = userEvent.setup()
    const paths = wireApi({ servers: [server()] })
    renderPage()

    await screen.findByText("Filesystem")
    const checkbox = screen.getByRole("checkbox")
    await user.click(checkbox)

    await waitFor(() => expect(paths.some((p) => p.includes("enabled=true"))).toBe(true))
    expect((checkbox as HTMLInputElement).checked).toBe(true)
  })
})

// ── Toggle mutation ──────────────────────────────────────────────────────────

describe("MCP - enable/disable toggle", () => {
  it("disables an enabled server via POST .../disable and invalidates both queries", async () => {
    const user = userEvent.setup()
    const toggle = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ servers: [server({ id: "srv-x", name: "ToggleMe", enabled: true })], toggle })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("ToggleMe")
    await user.click(screen.getByRole("button", { name: "Disable server" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/mcp/srv-x/disable", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["mcp-servers"] }),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["mcp-categories"] })
  })

  it("enables a disabled server via POST .../enable", async () => {
    const user = userEvent.setup()
    const toggle = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ servers: [server({ id: "srv-y", name: "EnableMe", enabled: false })], toggle })
    renderPage()

    await screen.findByText("EnableMe")
    await user.click(screen.getByRole("button", { name: "Enable server" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/mcp/srv-y/enable", { method: "POST" }),
    )
  })
})

// ── Add Custom dialog ────────────────────────────────────────────────────────

describe("MCP - Add Custom dialog", () => {
  async function openDialog() {
    const user = userEvent.setup()
    renderPage()
    await user.click(addButton())
    await screen.findByRole("heading", { name: "Add Custom MCP Server" })
    return user
  }

  it("opens when Add Custom is clicked and gates Add Server until the required fields are filled", async () => {
    const user = await openDialog()

    const addServer = screen.getByRole("button", { name: "Add Server" })
    expect(addServer).toBeDisabled()

    await user.type(screen.getByPlaceholderText("Server name"), "My Server")
    expect(addServer).toBeDisabled() // still missing description + install command
    await user.type(screen.getByPlaceholderText("Description"), "Does things")
    expect(addServer).toBeDisabled() // still missing install command
    await user.type(
      screen.getByPlaceholderText(/Install command/),
      "npx -y @example/mcp",
    )
    expect(addServer).toBeEnabled()
  })

  it("submits the create POST with the full body (incl. selected category/transport + source url) then closes + invalidates", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "created" })
    wireApi({ servers: [], create })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(addButton())
    await screen.findByRole("heading", { name: "Add Custom MCP Server" })

    await user.type(screen.getByPlaceholderText("Server name"), "Custom MCP")
    await user.type(screen.getByPlaceholderText("Description"), "A custom server")
    await user.type(screen.getByPlaceholderText(/Install command/), "npx custom")
    await user.type(screen.getByPlaceholderText(/Source URL/), "https://example.com/x")

    // Pick non-default category + transport.
    const selects = screen.getAllByRole("combobox")
    await user.selectOptions(selects[0], "finance") // category
    await user.selectOptions(selects[1], "sse") // transport

    await user.click(screen.getByRole("button", { name: "Add Server" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/mcp", {
        method: "POST",
        body: JSON.stringify({
          name: "Custom MCP",
          description: "A custom server",
          category: "finance",
          transport: "sse",
          install_command: "npx custom",
          source_url: "https://example.com/x",
        }),
      }),
    )
    // onSuccess closes the dialog and invalidates both queries.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Add Custom MCP Server" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["mcp-servers"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["mcp-categories"] })
  })

  it("omits source_url from the body when the optional field is left blank", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue({ id: "created" })
    wireApi({ servers: [], create })
    renderPage()

    await user.click(addButton())
    await screen.findByRole("heading", { name: "Add Custom MCP Server" })
    await user.type(screen.getByPlaceholderText("Server name"), "No Source")
    await user.type(screen.getByPlaceholderText("Description"), "no url")
    await user.type(screen.getByPlaceholderText(/Install command/), "npx nosrc")

    await user.click(screen.getByRole("button", { name: "Add Server" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/mcp", {
        method: "POST",
        body: JSON.stringify({
          name: "No Source",
          description: "no url",
          category: "utility",
          transport: "stdio",
          install_command: "npx nosrc",
          source_url: undefined,
        }),
      }),
    )
  })

  it("surfaces the error message and keeps the dialog open when the create call rejects", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockRejectedValue(new Error("name already taken"))
    wireApi({ servers: [], create })
    renderPage()

    await user.click(addButton())
    await screen.findByRole("heading", { name: "Add Custom MCP Server" })
    await user.type(screen.getByPlaceholderText("Server name"), "Dup")
    await user.type(screen.getByPlaceholderText("Description"), "dupe")
    await user.type(screen.getByPlaceholderText(/Install command/), "npx dup")

    await user.click(screen.getByRole("button", { name: "Add Server" }))

    expect(await screen.findByText("name already taken")).toBeInTheDocument()
    // Dialog stays open on error.
    expect(screen.getByRole("heading", { name: "Add Custom MCP Server" })).toBeInTheDocument()
  })

  it("closes via the X button without submitting", async () => {
    const user = await openDialog()
    // The header X button is the icon-only button next to the title.
    const heading = screen.getByRole("heading", { name: "Add Custom MCP Server" })
    const headerRow = heading.parentElement as HTMLElement
    const closeBtn = within(headerRow).getByRole("button")
    await user.click(closeBtn)

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Add Custom MCP Server" })).not.toBeInTheDocument(),
    )
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/mcp", expect.objectContaining({ method: "POST" }))
  })

  it("closes via the Cancel button", async () => {
    const user = await openDialog()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Add Custom MCP Server" })).not.toBeInTheDocument(),
    )
  })

  it("closes when the backdrop is clicked but stays open when the inner panel is clicked", async () => {
    const user = await openDialog()
    const heading = screen.getByRole("heading", { name: "Add Custom MCP Server" })
    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    // Clicking inside the panel must NOT close (stopPropagation guard).
    await user.click(panel)
    expect(screen.getByRole("heading", { name: "Add Custom MCP Server" })).toBeInTheDocument()

    // Clicking the backdrop closes the dialog.
    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Add Custom MCP Server" })).not.toBeInTheDocument(),
    )
  })
})
