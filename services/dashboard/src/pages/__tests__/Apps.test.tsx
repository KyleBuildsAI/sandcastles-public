/**
 * Apps - App Hub / Launchpad coverage.
 *
 * Apps is a react-router route page that reads two endpoints via apiFetch:
 *   - GET /v1/apps          → { apps: AppTile[] }  (the launchpad tiles)
 *   - GET /v1/apps/sources  → { widgets, builds }  (suggested add-from-your-stuff)
 * Tiles launch by kind: external → window.open, internal → navigate(route),
 * widget/build → an in-app runtime overlay. Favorites/categories/search filter
 * the grid. Every launch first POSTs /v1/apps/:id/open (usage).
 *
 * Seams: `../../lib/api` apiFetch (routed by path), react-router useNavigate
 * (spy, real MemoryRouter kept), and window.open (spy).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))

const navigateSpy = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateSpy }
})

import { apiFetch } from "../../lib/api"
import Apps from "../Apps"

const apiFetchMock = apiFetch as unknown as Mock

interface AppTile {
  id: string; name: string; description: string | null; category: string
  kind: "external" | "internal" | "widget" | "build"
  url: string | null; route: string | null; ref_id: string | null
  icon: string | null; color: string | null; favorite: boolean
  sort_order: number; open_count: number; last_opened_at: string | null
}
function tile(over: Partial<AppTile> = {}): AppTile {
  return {
    id: "a1", name: "Thing", description: "does things", category: "Tools",
    kind: "external", url: "https://example.com", route: null, ref_id: null,
    icon: "🔧", color: null, favorite: false, sort_order: 0, open_count: 0, last_opened_at: null,
    ...over,
  }
}

function wire(apps: AppTile[]) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/apps") return Promise.resolve({ apps })
    if (path === "/v1/apps/sources") return Promise.resolve({ widgets: [], builds: [] })
    return Promise.resolve({}) // /open, PUT, etc.
  })
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>
  )
  return render(<Apps />, { wrapper })
}

beforeEach(() => { apiFetchMock.mockReset(); navigateSpy.mockReset(); wire([]) })
afterEach(() => vi.clearAllMocks())

describe("Apps - hub", () => {
  it("renders the header and app tiles from /v1/apps", async () => {
    wire([tile({ id: "a1", name: "GitHub" }), tile({ id: "a2", name: "Terminal", kind: "internal", route: "/terminal", url: null })])
    renderPage()
    expect(screen.getByRole("heading", { name: "Apps" })).toBeInTheDocument()
    expect(await screen.findByText("GitHub")).toBeInTheDocument()
    expect(screen.getByText("Terminal")).toBeInTheDocument()
  })

  it("Favorites filter shows only favorited apps", async () => {
    const user = userEvent.setup()
    wire([tile({ id: "a1", name: "Pinned", favorite: true }), tile({ id: "a2", name: "Unpinned", favorite: false })])
    renderPage()
    await screen.findAllByText("Pinned") // Favorites section + All grid
    await user.click(screen.getByRole("button", { name: /Favorites/ }))
    await waitFor(() => expect(screen.queryByText("Unpinned")).not.toBeInTheDocument())
    expect(screen.getByText("Pinned")).toBeInTheDocument()
  })

  it("launching an internal tile navigates to its route", async () => {
    const user = userEvent.setup()
    wire([tile({ id: "a2", name: "Terminal", kind: "internal", route: "/terminal", url: null })])
    renderPage()
    await user.click(await screen.findByText("Terminal"))
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/terminal"))
  })

  it("launching an external tile opens a new tab", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    wire([tile({ id: "a1", name: "GitHub", kind: "external", url: "https://github.com" })])
    renderPage()
    await user.click(await screen.findByText("GitHub"))
    await waitFor(() => expect(openSpy).toHaveBeenCalledWith("https://github.com", "_blank", "noopener,noreferrer"))
    openSpy.mockRestore()
  })

  it("Add app button opens the form modal", async () => {
    const user = userEvent.setup()
    wire([])
    renderPage()
    await user.click(screen.getByRole("button", { name: /Add app/ }))
    expect(await screen.findByRole("heading", { name: "Add app" })).toBeInTheDocument()
  })
})
