/**
 * Layout - app shell coverage.
 *
 * Layout is the dashboard chrome: a collapsible sidebar (top items, five
 * collapsible nav groups, bottom items), a profile button that opens
 * ProfileDialog, a header with a sidebar-collapse toggle + SandyButton +
 * NotificationBell, and an <Outlet/> for the routed page.
 *
 * I/O / collaborator seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path: `/v1/profile` feeds
 *     the profile button; `/v1/wallet-alerts?limit=20` feeds the bell; the
 *     PATCH/POST alert mutations are asserted on.
 *   - `../ProfileDialog` → a light stub exposing its onClose so we can assert
 *     it mounts/unmounts without dragging in its react-query/auth tree.
 *   - `../sandy/SandyButton` → a light stub (the real one is feature-flagged
 *     off by default and would render nothing).
 *   - react-router-dom NavLink/Outlet → driven by a real MemoryRouter with a
 *     catch-all route so the Outlet renders an assertable marker.
 *   - react-query → a fresh, retry-disabled QueryClientProvider per render.
 *
 * Branch surface:
 *   - Sidebar expanded (w-56, labels + group headers + collapse button) vs.
 *     collapsed (w-14, icon-only, expand button, group dividers, NO collapse
 *     header button) and the round-trip toggle.
 *   - openGroups seed: localStorage valid JSON, malformed JSON (catch → all
 *     open), and absent (all open). toggleGroup flips a group + persists it.
 *   - Profile button: gradient-initial fallback (no avatar / no username),
 *     avatar <img> when avatar_url present, opens ProfileDialog, dialog onClose
 *     unmounts it.
 *   - NotificationBell: unread badge hidden at 0, shown for >0, "99+" cap;
 *     title singular/plural; closed → no feed; open → feed; empty-feed copy;
 *     populated feed with per-severity tone + is_read opacity; mark-read,
 *     mark-all-read, clear-read dispatch via apiFetch; backdrop closes.
 *   - Outlet renders the routed child.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter, Routes, Route } from "react-router-dom"
import type { ReactNode } from "react"

// ── Mock the I/O + collaborator seams ───────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ProfileDialog is its own (separately tested) tree; stub it so Layout's
// open/close wiring is what we exercise here.
vi.mock("../ProfileDialog", () => ({
  default: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="profile-dialog">
      <button onClick={onClose}>close-profile-dialog</button>
    </div>
  ),
}))

// SandyButton ships dark behind a feature flag (renders null); stub it to a
// stable marker so we never depend on the flag module's tree.
vi.mock("../sandy/SandyButton", () => ({
  default: () => <div data-testid="sandy-button" />,
}))

import { apiFetch } from "../../lib/api"
import Layout from "../Layout"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Profile { username: string; avatar_url: string | null }
interface WalletAlert {
  id: string
  severity: "info" | "warning" | "low" | "critical" | "error"
  title: string
  message: string
  is_read: boolean
  created_at: string
  provider_name: string | null
  account_label: string | null
}

function profile(over: Partial<Profile> = {}): Profile {
  return { username: "alex", avatar_url: null, ...over }
}

function alert(over: Partial<WalletAlert> = {}): WalletAlert {
  return {
    id: "a-1",
    severity: "info",
    title: "Balance low",
    message: "Wallet dropped below threshold.",
    is_read: false,
    created_at: "2026-05-01T20:42:00.000Z",
    provider_name: null,
    account_label: null,
    ...over,
  }
}

/** Route apiFetch by path. Profile + wallet-alerts default to resolved
 *  fixtures; per-test overrides pin specific shapes / mutation outcomes. */
function wireApi(opts: {
  profile?: Profile | (() => Promise<unknown>)
  alerts?: WalletAlert[]
  unread?: number
} = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/profile") {
      const p = opts.profile ?? profile()
      return typeof p === "function" ? p() : Promise.resolve(p)
    }
    if (path === "/v1/wallet-alerts?limit=20") {
      return Promise.resolve({
        alerts: opts.alerts ?? [],
        unread_count: opts.unread ?? (opts.alerts ? opts.alerts.filter((a) => !a.is_read).length : 0),
      })
    }
    // Mutations (mark read / mark-all-read / clear) - resolve so refetch fires.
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

function renderLayout() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(
    <Routes>
      <Route element={<Layout />}>
        <Route path="*" element={<div data-testid="outlet-child">routed page</div>} />
      </Route>
    </Routes>,
    { wrapper },
  )
}

// The sidebar <aside> is the width-toggled chrome; the bell lives in the header.
const sidebar = () => document.querySelector("aside") as HTMLElement
const header = () => document.querySelector("header") as HTMLElement
// The bell's title is `<n> unread alert[s]`. A count badge injects visible text
// ("1" / "99+") that would otherwise become the button's accessible name, so we
// locate it by the title attribute instead of by accessible name.
const bellButton = () =>
  header().querySelector('button[title*="unread alert"]') as HTMLElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Root shell + Outlet ──────────────────────────────────────────────────────

describe("Layout - shell", () => {
  it("renders the brand, the routed Outlet child, and the header tools", async () => {
    renderLayout()
    expect(screen.getByText("SandCastles")).toBeInTheDocument()
    expect(screen.getByTestId("outlet-child")).toBeInTheDocument()
    expect(screen.getByTestId("sandy-button")).toBeInTheDocument()
    // Bell title resolves to a string immediately (defaults to 0 unread).
    await waitFor(() => expect(bellButton()).toBeInTheDocument())
  })

  it("renders all top, grouped, and bottom nav links while expanded", () => {
    renderLayout()
    const nav = within(sidebar())
    // Top items.
    expect(nav.getByRole("link", { name: "Home" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Chat" })).toBeInTheDocument()
    // Group headers (collapse toggles).
    for (const label of ["Work", "AI", "Models & Integrations", "Insights", "Labs"]) {
      expect(nav.getByRole("button", { name: new RegExp(`^${label.replace(/&/g, "&")}`) })).toBeInTheDocument()
    }
    // A representative item from each group.
    expect(nav.getByRole("link", { name: "Kanban" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Multi-Agents" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Routing" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Wallet Guard" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Experiments" })).toBeInTheDocument()
    // Bottom items.
    expect(nav.getByRole("link", { name: "Trust" })).toBeInTheDocument()
    expect(nav.getByRole("link", { name: "Settings" })).toBeInTheDocument()
  })
})

// ── Sidebar expand / collapse ────────────────────────────────────────────────

describe("Layout - sidebar collapse toggle", () => {
  it("starts expanded (w-56) with a collapse button in the header", () => {
    renderLayout()
    expect(sidebar().className).toContain("w-56")
    // Expanded: the header carries a "Collapse sidebar" button.
    expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument()
    // Expanded: no "Expand sidebar" button in the sidebar header.
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).not.toBeInTheDocument()
  })

  it("collapses to w-14 icon-only, hiding labels and group headers, then expands again", async () => {
    const user = userEvent.setup()
    renderLayout()

    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }))

    expect(sidebar().className).toContain("w-14")
    // Brand text + group-header collapse buttons are gone while collapsed.
    expect(screen.queryByText("SandCastles")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^Work/ })).not.toBeInTheDocument()
    // The "Collapse sidebar" header button is replaced by an "Expand sidebar" one.
    expect(screen.queryByRole("button", { name: "Collapse sidebar" })).not.toBeInTheDocument()
    const expandBtn = screen.getByRole("button", { name: "Expand sidebar" })
    expect(expandBtn).toBeInTheDocument()
    // Links are still rendered (icon-only) - group items show even when collapsed.
    expect(within(sidebar()).getByRole("link", { name: "Kanban" })).toBeInTheDocument()

    await user.click(expandBtn)
    expect(sidebar().className).toContain("w-56")
    expect(screen.getByText("SandCastles")).toBeInTheDocument()
  })
})

// ── Nav-group collapse + localStorage persistence ────────────────────────────

describe("Layout - nav group collapse", () => {
  it("defaults all groups open when localStorage has no saved state", () => {
    renderLayout()
    // "Tasks" lives in the Work group and is visible because the group is open.
    expect(within(sidebar()).getByRole("link", { name: "Tasks" })).toBeInTheDocument()
  })

  it("seeds collapsed groups from a valid localStorage entry", () => {
    localStorage.setItem("sc_nav_groups", JSON.stringify({ work: false }))
    renderLayout()
    // Work group is collapsed → its items (Tasks) are hidden, others remain.
    expect(within(sidebar()).queryByRole("link", { name: "Tasks" })).not.toBeInTheDocument()
    expect(within(sidebar()).getByRole("link", { name: "Agents" })).toBeInTheDocument()
  })

  it("falls back to all-open when localStorage holds malformed JSON", () => {
    localStorage.setItem("sc_nav_groups", "{not json")
    renderLayout()
    // The JSON.parse throws → caught → default all-open → Tasks visible.
    expect(within(sidebar()).getByRole("link", { name: "Tasks" })).toBeInTheDocument()
  })

  it("toggling a group header hides its items and persists the new state", async () => {
    const user = userEvent.setup()
    renderLayout()
    expect(within(sidebar()).getByRole("link", { name: "Tasks" })).toBeInTheDocument()

    await user.click(within(sidebar()).getByRole("button", { name: /^Work/ }))

    expect(within(sidebar()).queryByRole("link", { name: "Tasks" })).not.toBeInTheDocument()
    // The toggle wrote the collapsed state for the "work" key.
    const stored = JSON.parse(localStorage.getItem("sc_nav_groups") as string)
    expect(stored.work).toBe(false)

    // Toggling again re-opens it and persists true.
    await user.click(within(sidebar()).getByRole("button", { name: /^Work/ }))
    expect(within(sidebar()).getByRole("link", { name: "Tasks" })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem("sc_nav_groups") as string).work).toBe(true)
  })
})

// ── Profile button + ProfileDialog wiring ────────────────────────────────────

describe("Layout - profile button", () => {
  it("renders the gradient initial fallback from the username when no avatar is set", async () => {
    wireApi({ profile: profile({ username: "alex", avatar_url: null }) })
    renderLayout()

    // The username appears once the profile query resolves.
    await screen.findByText("alex")
    expect(screen.getByText("View profile")).toBeInTheDocument()
    // Initial letter "A" in the gradient placeholder; no avatar <img>.
    const placeholder = sidebar().querySelector(".bg-gradient-to-br") as HTMLElement
    expect(placeholder.textContent).toBe("A")
    expect(within(sidebar()).queryByRole("img")).not.toBeInTheDocument()
  })

  it("renders the placeholder 'User' name and 'U' initial before the profile loads / when null", () => {
    // Pending profile query → data is undefined → fallbacks render.
    wireApi({ profile: () => new Promise<never>(() => {}) })
    renderLayout()
    expect(screen.getByText("User")).toBeInTheDocument()
    const placeholder = sidebar().querySelector(".bg-gradient-to-br") as HTMLElement
    expect(placeholder.textContent).toBe("U")
  })

  it("renders the avatar image when avatar_url is present", async () => {
    wireApi({ profile: profile({ username: "alex", avatar_url: "/me.png" }) })
    renderLayout()

    const img = await within(sidebar()).findByRole("img")
    expect(img).toHaveAttribute("src", "/me.png")
    expect(img).toHaveAttribute("alt", "alex")
  })

  it("opens ProfileDialog on click and closes it via the dialog's onClose", async () => {
    const user = userEvent.setup()
    renderLayout()

    expect(screen.queryByTestId("profile-dialog")).not.toBeInTheDocument()

    // The profile button is the only button in the profile footer (carries
    // the "View profile" label while expanded).
    await user.click(screen.getByText("View profile"))
    expect(screen.getByTestId("profile-dialog")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "close-profile-dialog" }))
    expect(screen.queryByTestId("profile-dialog")).not.toBeInTheDocument()
  })
})

// ── NotificationBell - badge + title ─────────────────────────────────────────

describe("Layout - notification bell badge", () => {
  it("shows no badge and a pluralized title at zero unread", async () => {
    wireApi({ alerts: [], unread: 0 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toHaveAttribute("title", "0 unread alerts"))
    // No numeric badge span when unread === 0.
    expect(within(bellButton()).queryByText("0")).not.toBeInTheDocument()
  })

  it("shows the singular title and the count badge at one unread", async () => {
    wireApi({ alerts: [alert({ is_read: false })], unread: 1 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toHaveAttribute("title", "1 unread alert"))
    expect(within(bellButton()).getByText("1")).toBeInTheDocument()
  })

  it("caps the badge at 99+ for large unread counts", async () => {
    wireApi({ alerts: [], unread: 150 })
    renderLayout()
    await waitFor(() => expect(within(bellButton()).getByText("99+")).toBeInTheDocument())
    expect(bellButton()).toHaveAttribute("title", "150 unread alerts")
  })
})

// ── NotificationBell - dropdown feed ─────────────────────────────────────────

describe("Layout - notification dropdown", () => {
  it("is closed by default and opens the feed on click", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [], unread: 0 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())

    expect(screen.queryByText("Notifications")).not.toBeInTheDocument()
    await user.click(bellButton())
    expect(screen.getByText("Notifications")).toBeInTheDocument()
  })

  it("renders the empty-feed copy when there are no alerts", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [], unread: 0 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())

    await user.click(bellButton())
    expect(screen.getByText(/No alerts\. Wallet Guard pages here/)).toBeInTheDocument()
  })

  it("renders an alert row per feed entry with the unread/read opacity branch", async () => {
    const user = userEvent.setup()
    wireApi({
      alerts: [
        alert({ id: "a-1", title: "Unread one", message: "live", is_read: false, severity: "critical" }),
        alert({ id: "a-2", title: "Read two", message: "old", is_read: true, severity: "warning" }),
      ],
      unread: 1,
    })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())
    await user.click(bellButton())

    // Both alert titles render (scoped within their own rows).
    const unreadBtn = screen.getByText("Unread one").closest("button") as HTMLElement
    const readBtn = screen.getByText("Read two").closest("button") as HTMLElement
    expect(unreadBtn).toBeInTheDocument()
    expect(readBtn).toBeInTheDocument()
    // is_read → opacity-60 applied to the read row only.
    expect(readBtn.className).toContain("opacity-60")
    expect(unreadBtn.className).not.toContain("opacity-60")
    // Each row stamps its provenance line; there are two of them.
    expect(screen.getAllByText(/Wallet Guard ·/)).toHaveLength(2)
  })

  it("dispatches a PATCH read when an alert row is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [alert({ id: "a-7", title: "Click me" })], unread: 1 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())
    await user.click(bellButton())

    await user.click(screen.getByText("Click me").closest("button") as HTMLElement)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/a-7/read", { method: "PATCH" }),
    )
  })

  it("dispatches mark-all-read and clear-read from the dropdown header buttons", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [alert({ id: "a-1" })], unread: 1 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())
    await user.click(bellButton())

    await user.click(screen.getByRole("button", { name: "Mark all read" }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/mark-all-read", { method: "POST" }),
    )

    await user.click(screen.getByRole("button", { name: "Clear read" }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/wallet-alerts/clear", { method: "POST" }),
    )
  })

  it("closes the dropdown when the backdrop overlay is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ alerts: [], unread: 0 })
    renderLayout()
    await waitFor(() => expect(bellButton()).toBeInTheDocument())

    await user.click(bellButton())
    expect(screen.getByText("Notifications")).toBeInTheDocument()

    // The full-screen backdrop sits behind the panel and carries the close handler.
    const backdrop = document.querySelector(".fixed.inset-0.z-40") as HTMLElement
    await user.click(backdrop)
    expect(screen.queryByText("Notifications")).not.toBeInTheDocument()
  })
})
