/**
 * Coverage for DropOverlay - the full-area dashed-border drop target that the
 * chat pane shows while the user drags files over it.
 *
 * DropOverlay is a pure presentational COMPONENT (named export). Its only input
 * is a boolean `visible` prop and its only dependency is the `Upload` icon from
 * lucide-react, which renders fine in jsdom. There is no react-router, no
 * react-query, no api/fetch, and no File/Drag/Canvas surface to stub - so no
 * providers, no module mocks, and no global stubs are needed.
 *
 * The component has exactly one branch: `if (!visible) return null`. So the two
 * load-bearing cases are visible=false (renders nothing) and visible=true
 * (renders the overlay chrome + copy). The remaining assertions pin the static
 * structure/classes/copy so a regression in the visible branch is caught.
 *
 * The test lives in src/chat/files/__tests__/, so the component is
 * "../DropOverlay".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { DropOverlay } from "../DropOverlay"

afterEach(() => {
  // No mocks/timers/globals are touched, but keep the DOM clean between cases.
  // (Testing Library auto-cleanup is on via globals; this is belt-and-suspenders.)
})

// ── Hidden branch (visible === false) ──────────────────────────────────────────

describe("DropOverlay - hidden", () => {
  it("renders nothing when visible is false (early return null)", () => {
    const { container } = render(<DropOverlay visible={false} />)
    expect(container).toBeEmptyDOMElement()
    // None of the overlay copy is present.
    expect(
      screen.queryByText("Drop files to add them to this chat"),
    ).not.toBeInTheDocument()
  })
})

// ── Visible branch (visible === true) ──────────────────────────────────────────

describe("DropOverlay - visible", () => {
  it("renders the overlay chrome and instructional copy", () => {
    render(<DropOverlay visible />)

    // The primary call-to-action line.
    expect(
      screen.getByText("Drop files to add them to this chat"),
    ).toBeInTheDocument()

    // The constraints sub-caption (single text node).
    expect(
      screen.getByText(
        "Up to 10 files · 25 MB each · PDF, DOCX, CSV, XLSX, images, code",
      ),
    ).toBeInTheDocument()
  })

  it("marks the overlay root aria-hidden and makes it non-interactive (pointer-events-none)", () => {
    const { container } = render(<DropOverlay visible />)

    // The outermost element is the decorative overlay; it must be hidden from
    // the a11y tree and must not steal pointer events from the chat beneath it.
    const root = container.firstElementChild as HTMLElement
    expect(root).not.toBeNull()
    expect(root).toHaveAttribute("aria-hidden")
    expect(root.className).toContain("pointer-events-none")
    expect(root.className).toContain("absolute")
    expect(root.className).toContain("inset-0")
    // High stacking context so it sits above the chat content.
    expect(root.className).toContain("z-40")
  })

  it("renders the dashed-border drop frame", () => {
    const { container } = render(<DropOverlay visible />)
    const dashed = container.querySelector(".border-dashed")
    expect(dashed).not.toBeNull()
    expect(dashed?.className).toContain("rounded-2xl")
    expect(dashed?.className).toContain("border-sc-sand")
  })

  it("renders the Upload icon (lucide svg) inside the prompt card", () => {
    const { container } = render(<DropOverlay visible />)

    // lucide-react renders an <svg> with the lucide-upload class.
    const svg = container.querySelector("svg")
    expect(svg).not.toBeNull()
    // The icon carries the sand accent color class set on the <Upload> element.
    expect(svg?.getAttribute("class") ?? "").toContain("text-sc-sand")

    // Both copy lines live within the prompt card alongside the icon, so scoping
    // a within() query to the root still finds them (guards against repeated
    // text appearing in multiple nodes).
    const root = container.firstElementChild as HTMLElement
    expect(
      within(root).getByText("Drop files to add them to this chat"),
    ).toBeInTheDocument()
  })
})

// ── Toggle behaviour (rerender across the only branch) ──────────────────────────

describe("DropOverlay - visibility toggle", () => {
  it("mounts the overlay when toggled false → true", () => {
    const { container, rerender } = render(<DropOverlay visible={false} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<DropOverlay visible />)
    expect(
      screen.getByText("Drop files to add them to this chat"),
    ).toBeInTheDocument()
  })

  it("unmounts the overlay when toggled true → false", () => {
    const { container, rerender } = render(<DropOverlay visible />)
    expect(
      screen.getByText("Drop files to add them to this chat"),
    ).toBeInTheDocument()

    rerender(<DropOverlay visible={false} />)
    expect(container).toBeEmptyDOMElement()
    expect(
      screen.queryByText("Drop files to add them to this chat"),
    ).not.toBeInTheDocument()
  })
})
