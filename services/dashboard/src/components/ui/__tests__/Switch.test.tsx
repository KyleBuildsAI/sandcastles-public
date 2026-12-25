/**
 * Switch - accessible toggle component coverage.
 *
 * Switch is a hand-rolled <button role="switch"> with no router, no
 * react-query, and no I/O - its only dependency is the pure `cn` class
 * merger. So these are plain render + interaction assertions in jsdom:
 *   - renders without crashing as a role="switch" button
 *   - aria-checked / aria-label / id / disabled prop wiring
 *   - the checked vs unchecked class branches (track + thumb)
 *   - click toggles via onCheckedChange(!checked) for both states
 *   - keyboard (space / enter) fires the native click handler
 *   - a disabled switch does not fire the callback
 *   - the hidden thumb span is aria-hidden and present in both states
 *
 * Vitest + @testing-library/react, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import Switch from "../Switch"

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Rendering basics ─────────────────────────────────────────────────────────

describe("Switch - rendering", () => {
  it("renders a role=switch button without crashing", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    const button = screen.getByRole("switch")
    expect(button).toBeInTheDocument()
    expect(button.tagName).toBe("BUTTON")
  })

  it("is a type=button so it never submits an enclosing form", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).toHaveAttribute("type", "button")
  })

  it("contains an aria-hidden thumb span in both checked states", () => {
    const { rerender } = render(<Switch checked={false} onCheckedChange={() => {}} />)
    const button = screen.getByRole("switch")
    const thumb = button.querySelector("span")
    expect(thumb).not.toBeNull()
    expect(thumb).toHaveAttribute("aria-hidden")

    rerender(<Switch checked={true} onCheckedChange={() => {}} />)
    const thumbChecked = screen.getByRole("switch").querySelector("span")
    expect(thumbChecked).toHaveAttribute("aria-hidden")
  })
})

// ── aria / prop wiring ───────────────────────────────────────────────────────

describe("Switch - prop wiring", () => {
  it("reflects checked={false} via aria-checked", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false")
  })

  it("reflects checked={true} via aria-checked", () => {
    render(<Switch checked={true} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true")
  })

  it("applies the ariaLabel as the accessible name", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} ariaLabel="Enable notifications" />)
    expect(screen.getByRole("switch", { name: "Enable notifications" })).toBeInTheDocument()
  })

  it("omits aria-label when ariaLabel is not provided", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).not.toHaveAttribute("aria-label")
  })

  it("forwards the id prop to the button element", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} id="dark-mode-toggle" />)
    expect(screen.getByRole("switch")).toHaveAttribute("id", "dark-mode-toggle")
  })

  it("has no id attribute when id is omitted", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).not.toHaveAttribute("id")
  })

  it("is enabled by default (disabled undefined)", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    expect(screen.getByRole("switch")).toBeEnabled()
  })

  it("is disabled when disabled={true}", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} disabled />)
    expect(screen.getByRole("switch")).toBeDisabled()
  })
})

// ── Conditional class branches ───────────────────────────────────────────────

describe("Switch - checked-driven classes", () => {
  it("uses the on-track + shifted thumb classes when checked", () => {
    render(<Switch checked={true} onCheckedChange={() => {}} />)
    const button = screen.getByRole("switch")
    // Track turns blue when on.
    expect(button.className).toContain("bg-blue-600")
    expect(button.className).not.toContain("bg-zinc-700")
    // Thumb slides to the right.
    const thumb = within(button).getByText("", { selector: "span" })
    expect(thumb.className).toContain("translate-x-5")
    expect(thumb.className).not.toContain("translate-x-[2px]")
  })

  it("uses the off-track + resting thumb classes when unchecked", () => {
    render(<Switch checked={false} onCheckedChange={() => {}} />)
    const button = screen.getByRole("switch")
    expect(button.className).toContain("bg-zinc-700")
    expect(button.className).not.toContain("bg-blue-600")
    const thumb = button.querySelector("span")!
    expect(thumb.className).toContain("translate-x-[2px]")
    expect(thumb.className).not.toContain("translate-x-5")
  })
})

// ── Click interaction ────────────────────────────────────────────────────────

describe("Switch - click toggles", () => {
  it("calls onCheckedChange(true) when clicking an unchecked switch", async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Switch checked={false} onCheckedChange={onCheckedChange} />)

    await user.click(screen.getByRole("switch"))

    expect(onCheckedChange).toHaveBeenCalledTimes(1)
    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it("calls onCheckedChange(false) when clicking a checked switch", async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Switch checked={true} onCheckedChange={onCheckedChange} />)

    await user.click(screen.getByRole("switch"))

    expect(onCheckedChange).toHaveBeenCalledTimes(1)
    expect(onCheckedChange).toHaveBeenCalledWith(false)
  })

  it("does not fire onCheckedChange when disabled and clicked", async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Switch checked={false} onCheckedChange={onCheckedChange} disabled />)

    await user.click(screen.getByRole("switch"))

    expect(onCheckedChange).not.toHaveBeenCalled()
  })
})

// ── Keyboard interaction ─────────────────────────────────────────────────────

describe("Switch - keyboard", () => {
  it("fires the click handler on Space when focused", async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Switch checked={false} onCheckedChange={onCheckedChange} ariaLabel="toggle" />)

    const button = screen.getByRole("switch")
    button.focus()
    expect(button).toHaveFocus()
    await user.keyboard(" ")

    expect(onCheckedChange).toHaveBeenCalledTimes(1)
    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it("fires the click handler on Enter when focused", async () => {
    const user = userEvent.setup()
    const onCheckedChange = vi.fn()
    render(<Switch checked={true} onCheckedChange={onCheckedChange} ariaLabel="toggle" />)

    const button = screen.getByRole("switch")
    button.focus()
    await user.keyboard("{Enter}")

    expect(onCheckedChange).toHaveBeenCalledTimes(1)
    expect(onCheckedChange).toHaveBeenCalledWith(false)
  })

  it("is reachable by Tab focus", async () => {
    const user = userEvent.setup()
    render(<Switch checked={false} onCheckedChange={() => {}} ariaLabel="toggle" />)

    await user.tab()
    expect(screen.getByRole("switch")).toHaveFocus()
  })
})
