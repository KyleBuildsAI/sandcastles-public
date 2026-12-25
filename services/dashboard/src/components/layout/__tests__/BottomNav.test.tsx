/**
 * BottomNav - mobile bottom-tab navigation component coverage.
 *
 * BottomNav is a presentational React component: it maps a static TABS array
 * into six <NavLink> tabs inside a labelled <nav>. Its only seam is
 * react-router-dom's <NavLink>, whose `isActive` callback drives the
 * active/idle text-colour class. We render it under <MemoryRouter> so the
 * router context is present and we can pin the "current" route via
 * initialEntries to exercise both branches of the className callback
 * (active → text-blue-400, idle → text-zinc-400) and the `end` prop on /chat.
 *
 * No network, no query client, no global mocks needed - `cn` (clsx +
 * tailwind-merge) and lucide-react icons are pure. Vitest + jsdom per
 * vitest.config.ts; this is a .tsx file so JSX wrappers are used directly.
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router-dom"
import BottomNav from "../BottomNav"

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Render BottomNav with the router "located" at `path`. */
function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <BottomNav />
    </MemoryRouter>,
  )
}

// The six tabs, in render order, with their hrefs.
const EXPECTED_TABS: Array<{ label: string; href: string }> = [
  { label: "Chat", href: "/chat" },
  { label: "Tasks", href: "/tasks" },
  { label: "Workflows", href: "/workflows" },
  { label: "Cost", href: "/cost" },
  { label: "Logs", href: "/observability" },
  { label: "Settings", href: "/settings" },
]

// ── Structure ─────────────────────────────────────────────────────────────────

describe("BottomNav - structure", () => {
  it("renders without crashing and exposes the Primary navigation landmark", () => {
    renderAt("/chat")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    expect(nav).toBeInTheDocument()
  })

  it("renders exactly six tabs as links", () => {
    renderAt("/chat")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    const links = within(nav).getAllByRole("link")
    expect(links).toHaveLength(6)
  })

  it("renders the six tab labels in canonical order", () => {
    renderAt("/chat")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    const labels = within(nav)
      .getAllByRole("link")
      .map((a) => a.textContent?.trim())
    expect(labels).toEqual(EXPECTED_TABS.map((t) => t.label))
  })

  it("each tab links to its expected route", () => {
    renderAt("/chat")
    for (const { label, href } of EXPECTED_TABS) {
      const link = screen.getByRole("link", { name: label })
      expect(link).toHaveAttribute("href", href)
    }
  })

  it("wraps the tabs in a list item per tab", () => {
    const { container } = renderAt("/chat")
    const items = container.querySelectorAll("ul > li")
    expect(items).toHaveLength(6)
    // Each <li> contains exactly one anchor.
    items.forEach((li) => {
      expect(li.querySelectorAll("a")).toHaveLength(1)
    })
  })

  it("applies the fixed/safe-area nav chrome classes", () => {
    renderAt("/chat")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    // The merged class string from cn() should retain these utilities.
    expect(nav).toHaveClass("fixed")
    expect(nav).toHaveClass("bottom-0")
    expect(nav).toHaveClass("pb-safe")
  })

  it("renders an aria-hidden icon glyph alongside each label", () => {
    renderAt("/chat")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    // lucide-react renders <svg aria-hidden> with h-5 w-5 sizing.
    const icons = nav.querySelectorAll("svg[aria-hidden]")
    expect(icons).toHaveLength(6)
    icons.forEach((svg) => {
      expect(svg).toHaveClass("h-5")
      expect(svg).toHaveClass("w-5")
    })
  })
})

// ── Active-state branch (the className callback) ───────────────────────────────

describe("BottomNav - active state", () => {
  it("marks the Chat tab active (blue) when located at /chat", () => {
    renderAt("/chat")
    const chat = screen.getByRole("link", { name: "Chat" })
    expect(chat).toHaveClass("text-blue-400")
    expect(chat).not.toHaveClass("text-zinc-400")
    // react-router also stamps aria-current on the active NavLink.
    expect(chat).toHaveAttribute("aria-current", "page")
  })

  it("marks non-current tabs idle (zinc) when located at /chat", () => {
    renderAt("/chat")
    for (const { label } of EXPECTED_TABS.filter((t) => t.label !== "Chat")) {
      const link = screen.getByRole("link", { name: label })
      expect(link).toHaveClass("text-zinc-400")
      expect(link).not.toHaveClass("text-blue-400")
      expect(link).not.toHaveAttribute("aria-current")
    }
  })

  it("activates the Tasks tab when located at /tasks", () => {
    renderAt("/tasks")
    const tasks = screen.getByRole("link", { name: "Tasks" })
    const chat = screen.getByRole("link", { name: "Chat" })
    expect(tasks).toHaveClass("text-blue-400")
    expect(chat).toHaveClass("text-zinc-400")
  })

  it("activates the Logs tab when located at /observability", () => {
    renderAt("/observability")
    const logs = screen.getByRole("link", { name: "Logs" })
    expect(logs).toHaveClass("text-blue-400")
    expect(logs).toHaveAttribute("aria-current", "page")
  })

  it("activates the Settings tab when located at /settings", () => {
    renderAt("/settings")
    const settings = screen.getByRole("link", { name: "Settings" })
    expect(settings).toHaveClass("text-blue-400")
  })

  it("keeps Chat idle on a nested route because its NavLink uses `end`", () => {
    // `end={to === "/chat"}` means /chat only matches exactly. A deeper
    // path under another tab must NOT light up Chat, and the matching tab
    // (Tasks, non-end) should activate even on a nested segment.
    renderAt("/tasks/123")
    const chat = screen.getByRole("link", { name: "Chat" })
    const tasks = screen.getByRole("link", { name: "Tasks" })
    expect(chat).not.toHaveClass("text-blue-400")
    expect(chat).toHaveClass("text-zinc-400")
    // Non-end NavLink matches the prefix → active on the child route.
    expect(tasks).toHaveClass("text-blue-400")
  })

  it("does NOT activate Chat from a /chat sub-path due to the `end` prop", () => {
    // If `end` were absent, /chat/foo would still mark Chat active. With
    // end=true it must be idle - this asserts the end branch specifically.
    renderAt("/chat/thread-1")
    const chat = screen.getByRole("link", { name: "Chat" })
    expect(chat).not.toHaveClass("text-blue-400")
    expect(chat).toHaveClass("text-zinc-400")
    expect(chat).not.toHaveAttribute("aria-current")
  })

  it("leaves every tab idle when located on a route outside the tab set", () => {
    renderAt("/something-unrelated")
    const nav = screen.getByRole("navigation", { name: "Primary" })
    within(nav)
      .getAllByRole("link")
      .forEach((link) => {
        expect(link).toHaveClass("text-zinc-400")
        expect(link).not.toHaveClass("text-blue-400")
      })
  })
})
