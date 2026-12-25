/**
 * AppShell - top-level chrome coverage.
 *
 * AppShell is a thin router-chrome switch: it reads `useIsMobile()` and either
 * delegates to the desktop <Layout /> or renders a bespoke mobile shell
 * (wordmark header + <SandyButton /> + full-width <main> with <Outlet /> +
 * <BottomNav />). Its own lines are the branch + the mobile markup, so the
 * coverage strategy is:
 *
 *   - Stub the three heavy children (Layout / SandyButton / BottomNav) with
 *     identifiable markers so we assert AppShell's *wiring* (which child
 *     renders, where) without dragging in Layout's react-query + fetch +
 *     NotificationBell machinery. Each stub is unique text so getByText is
 *     unambiguous.
 *   - Mock `useIsMobile` so each test deterministically pins the branch.
 *   - Render inside a MemoryRouter with a parent/child route pair so the
 *     mobile shell's <Outlet /> resolves to a real child element we can find.
 *
 * Branch surface:
 *   - isMobile === false  → renders <Layout />, and NONE of the mobile chrome.
 *   - isMobile === true   → renders the wordmark header, SandyButton in the
 *     header, the <main> (with the safe-area bottom padding), the routed
 *     <Outlet /> child, and <BottomNav /> - and does NOT render <Layout />.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom; from this __tests__ folder (3 levels
 * under src/) the component's siblings gain one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { MemoryRouter, Routes, Route } from "react-router-dom"

// ── Mocks for AppShell's collaborators ───────────────────────────────────────
// useIsMobile is the single input that drives the branch; mocking it lets each
// test pin desktop vs. mobile without touching matchMedia/settings internals.
const mockIsMobile = vi.fn<() => boolean>()
vi.mock("../../../hooks/useIsMobile", () => ({
  useIsMobile: () => mockIsMobile(),
}))

// Heavy children → light, uniquely-labelled stubs. Each one's text appears
// exactly once in any given render, so getByText stays unambiguous.
vi.mock("../../Layout", () => ({
  default: () => <div data-testid="layout-stub">DESKTOP_LAYOUT</div>,
}))
vi.mock("../../sandy/SandyButton", () => ({
  default: () => <button type="button">SANDY_BUTTON</button>,
}))
vi.mock("../BottomNav", () => ({
  default: () => <nav data-testid="bottomnav-stub">BOTTOM_NAV</nav>,
}))

// Imported AFTER the mocks are registered so the mocked modules win.
import AppShell from "../AppShell"

// ── Render helper ─────────────────────────────────────────────────────────────
// AppShell renders <Outlet />, so it must sit inside a route with a child route.
// The child renders a marker we can assert resolved correctly.
function renderShell() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<div data-testid="outlet-child">ROUTED_CONTENT</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  mockIsMobile.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Desktop branch (!isMobile) ────────────────────────────────────────────────

describe("AppShell - desktop branch", () => {
  it("delegates to <Layout /> when not mobile", () => {
    mockIsMobile.mockReturnValue(false)
    renderShell()
    expect(screen.getByTestId("layout-stub")).toBeInTheDocument()
    expect(screen.getByText("DESKTOP_LAYOUT")).toBeInTheDocument()
  })

  it("renders none of the mobile chrome on desktop", () => {
    mockIsMobile.mockReturnValue(false)
    renderShell()
    // Wordmark header, SandyButton, BottomNav and the routed Outlet all belong
    // to the mobile shell; Layout owns its own chrome internally (here stubbed).
    expect(screen.queryByText("SandCastles")).not.toBeInTheDocument()
    expect(screen.queryByText("SANDY_BUTTON")).not.toBeInTheDocument()
    expect(screen.queryByTestId("bottomnav-stub")).not.toBeInTheDocument()
    expect(screen.queryByTestId("outlet-child")).not.toBeInTheDocument()
  })
})

// ── Mobile branch (isMobile) ──────────────────────────────────────────────────

describe("AppShell - mobile branch", () => {
  it("renders the SandCastles wordmark in the header", () => {
    mockIsMobile.mockReturnValue(true)
    renderShell()
    const wordmark = screen.getByText("SandCastles")
    expect(wordmark).toBeInTheDocument()
    // The wordmark lives inside the <header>, not the routed body.
    expect(wordmark.closest("header")).not.toBeNull()
  })

  it("renders the SandyButton inside the header (right side)", () => {
    mockIsMobile.mockReturnValue(true)
    renderShell()
    const header = screen.getByText("SandCastles").closest("header") as HTMLElement
    expect(header).not.toBeNull()
    expect(within(header).getByText("SANDY_BUTTON")).toBeInTheDocument()
  })

  it("renders the routed <Outlet /> child inside the <main>", () => {
    mockIsMobile.mockReturnValue(true)
    renderShell()
    const child = screen.getByTestId("outlet-child")
    expect(child).toHaveTextContent("ROUTED_CONTENT")
    expect(child.closest("main")).not.toBeNull()
  })

  it("renders the BottomNav", () => {
    mockIsMobile.mockReturnValue(true)
    renderShell()
    expect(screen.getByTestId("bottomnav-stub")).toBeInTheDocument()
    expect(screen.getByText("BOTTOM_NAV")).toBeInTheDocument()
  })

  it("does NOT render the desktop <Layout /> on mobile", () => {
    mockIsMobile.mockReturnValue(true)
    renderShell()
    expect(screen.queryByTestId("layout-stub")).not.toBeInTheDocument()
    expect(screen.queryByText("DESKTOP_LAYOUT")).not.toBeInTheDocument()
  })

  it("reserves bottom-padding for the BottomNav + iOS safe area on <main>", () => {
    mockIsMobile.mockReturnValue(true)
    const { container } = renderShell()
    const main = container.querySelector("main") as HTMLElement
    expect(main).not.toBeNull()
    // The inline calc() keeps the body clear of the 56px nav + home indicator.
    // jsdom may reorder the calc() operands, so assert on the parts not the
    // exact serialized string.
    const pad = main.style.paddingBottom
    expect(pad).toContain("calc(")
    expect(pad).toContain("env(safe-area-inset-bottom)")
    expect(pad).toContain("4.5rem")
  })

  it("renders header, main and BottomNav as siblings under one shell root", () => {
    mockIsMobile.mockReturnValue(true)
    const { container } = renderShell()
    // Root flex column wrapper holds exactly the three mobile regions.
    const root = container.firstElementChild as HTMLElement
    expect(root.tagName).toBe("DIV")
    expect(root.querySelector("header")).not.toBeNull()
    expect(root.querySelector("main")).not.toBeNull()
    expect(root.querySelector("nav")).not.toBeNull()
  })
})

// ── Branch re-evaluation (the same component, both inputs) ─────────────────────

describe("AppShell - branch switches with useIsMobile", () => {
  it("uses the desktop branch then the mobile branch across separate renders", () => {
    mockIsMobile.mockReturnValue(false)
    const desktop = renderShell()
    expect(desktop.getByTestId("layout-stub")).toBeInTheDocument()
    desktop.unmount()

    mockIsMobile.mockReturnValue(true)
    renderShell()
    expect(screen.getByTestId("bottomnav-stub")).toBeInTheDocument()
    expect(screen.queryByTestId("layout-stub")).not.toBeInTheDocument()
  })
})
