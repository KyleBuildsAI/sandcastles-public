/**
 * StatusBadge - shared status pill component coverage.
 *
 * StatusBadge is a tiny, dependency-free presentational component: it takes a
 * single `status: string` prop and renders a <span> whose className is the
 * shared base set plus a per-status color class looked up in a module-private
 * map (with a zinc fallback for anything unmapped). There is no router, no
 * react-query, no fetch/api seam - so these are plain render-and-assert tests
 * with Testing Library in jsdom (per vitest.config.ts).
 *
 * Branches covered:
 *   - the label text always renders verbatim (including for unknown statuses),
 *   - each of the five mapped statuses (completed, executing, planning, failed,
 *     awaiting_input) applies its specific color class,
 *   - an unmapped status falls back to the zinc default,
 *   - the static base classes (padding/rounding/typography) are always present,
 *   - re-rendering with a new status swaps the color class.
 */
import { describe, it, expect } from "vitest"
import { render, screen } from "@testing-library/react"
import StatusBadge from "../StatusBadge"

// The static classes the component always emits, independent of status.
const BASE_CLASSES = ["px-2", "py-0.5", "rounded", "text-xs", "font-medium"]

// status → the color classes the lookup map assigns it.
const COLOR_CASES: Array<{ status: string; classes: string[] }> = [
  { status: "completed", classes: ["bg-green-500/20", "text-green-400"] },
  { status: "executing", classes: ["bg-yellow-500/20", "text-yellow-400"] },
  { status: "planning", classes: ["bg-blue-500/20", "text-blue-400"] },
  { status: "failed", classes: ["bg-red-500/20", "text-red-400"] },
  { status: "awaiting_input", classes: ["bg-purple-500/20", "text-purple-400"] },
]

const FALLBACK_CLASSES = ["bg-zinc-700", "text-zinc-300"]

// Helper: the rendered badge element (the <span>; getByText returns it since
// the status string is its only text child).
function renderBadge(status: string): HTMLElement {
  render(<StatusBadge status={status} />)
  return screen.getByText(status)
}

describe("StatusBadge - rendering", () => {
  it("renders the status string as its visible label", () => {
    const badge = renderBadge("completed")
    expect(badge).toBeInTheDocument()
    expect(badge.tagName).toBe("SPAN")
    expect(badge).toHaveTextContent("completed")
  })

  it("renders the raw status verbatim even for an unmapped value", () => {
    const badge = renderBadge("some_custom_state")
    expect(badge).toBeInTheDocument()
    expect(badge.textContent).toBe("some_custom_state")
  })

  it("always applies the static base classes regardless of status", () => {
    const badge = renderBadge("planning")
    for (const cls of BASE_CLASSES) {
      expect(badge).toHaveClass(cls)
    }
  })
})

describe("StatusBadge - color mapping", () => {
  for (const { status, classes } of COLOR_CASES) {
    it(`maps "${status}" to its dedicated color classes`, () => {
      const badge = renderBadge(status)
      for (const cls of classes) {
        expect(badge).toHaveClass(cls)
      }
      // The mapped status must NOT carry the zinc fallback.
      for (const fallback of FALLBACK_CLASSES) {
        expect(badge).not.toHaveClass(fallback)
      }
      // Base classes ride along with the color classes.
      for (const cls of BASE_CLASSES) {
        expect(badge).toHaveClass(cls)
      }
    })
  }
})

describe("StatusBadge - fallback", () => {
  it("falls back to zinc classes for an unknown status", () => {
    const badge = renderBadge("queued")
    for (const cls of FALLBACK_CLASSES) {
      expect(badge).toHaveClass(cls)
    }
    // None of the mapped color classes should be present.
    for (const { classes } of COLOR_CASES) {
      for (const cls of classes) {
        expect(badge).not.toHaveClass(cls)
      }
    }
  })

  it("falls back to zinc classes for an empty status string", () => {
    // An empty string is not a key in the color map → the ?? fallback applies.
    // getByText("") is ambiguous, so render and read the lone <span> directly.
    const { container } = render(<StatusBadge status="" />)
    const badge = container.querySelector("span")
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe("")
    for (const cls of FALLBACK_CLASSES) {
      expect(badge).toHaveClass(cls)
    }
    for (const cls of BASE_CLASSES) {
      expect(badge).toHaveClass(cls)
    }
  })

  it("does NOT fall back to zinc for an inherited prototype key (documents bracket-lookup behavior)", () => {
    // The lookup is `colors[status]` with a `?? zinc` fallback. Bracket access
    // walks the prototype chain, so "toString" resolves to the inherited
    // Object.prototype.toString FUNCTION - which is truthy, so the `??` does
    // NOT fire and the zinc fallback is skipped. The function's stringified
    // form ends up in the className. This pins the component's real behavior.
    const badge = renderBadge("toString")
    expect(badge).not.toHaveClass("bg-zinc-700")
    // Base classes are still applied; the "color" slot holds the function body.
    for (const cls of BASE_CLASSES) {
      expect(badge).toHaveClass(cls)
    }
    expect(badge.className).toContain("function toString")
  })
})

describe("StatusBadge - re-render", () => {
  it("swaps the color class when the status prop changes", () => {
    const { rerender } = render(<StatusBadge status="completed" />)
    expect(screen.getByText("completed")).toHaveClass("text-green-400")

    rerender(<StatusBadge status="failed" />)
    const failed = screen.getByText("failed")
    expect(failed).toHaveClass("text-red-400")
    expect(failed).not.toHaveClass("text-green-400")
    expect(screen.queryByText("completed")).toBeNull()
  })
})
