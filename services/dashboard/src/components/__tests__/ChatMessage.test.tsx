/**
 * ChatMessage - chat bubble component coverage.
 *
 * ChatMessage is a tiny, dependency-free presentational component: it takes a
 * role/content/timestamp (plus optional assistantSlug + modelUsed) and renders
 * a single chat bubble. There is no router, no react-query, no fetch/api seam -
 * so these are plain render-and-assert tests with Testing Library in jsdom
 * (per vitest.config.ts). Extensionless default import to match the project
 * idiom.
 *
 * Branches covered (every meaningful path through the JSX):
 *   - role === "user":  outer wrapper gets `justify-end`, bubble gets the blue
 *     background/border, and the assistant slug header is NEVER rendered
 *     (`!isUser` short-circuits) even when assistantSlug/modelUsed are supplied.
 *   - role === "assistant": outer wrapper gets `justify-start`, bubble gets the
 *     zinc background/border.
 *   - assistant && assistantSlug present → the slug header block renders, with
 *     the slug span.
 *       - modelUsed present  → the model span renders alongside the slug.
 *       - modelUsed absent   → only the slug span renders (no model span).
 *   - assistant && assistantSlug absent → the slug header block is skipped.
 *   - content is always rendered verbatim (incl. empty + multi-line, since the
 *     bubble uses whitespace-pre-wrap).
 *   - timestamp is always rendered via `new Date(timestamp).toLocaleTimeString()`
 *     - covered for a valid ISO string and an unparseable one ("Invalid Date").
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import ChatMessage from "../ChatMessage"

// A fixed, unambiguous timestamp. We assert against the component's own
// `toLocaleTimeString()` output (computed the same way) so the test is robust
// across CI locales/timezones instead of hard-coding a wall-clock string.
const ISO = "2026-05-06T15:30:45.000Z"
const expectedTime = (iso: string) => new Date(iso).toLocaleTimeString()

// The outer flex wrapper is the component's root element; the bubble is its
// only child. Helpers reach them off the render container.
function rootOf(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement
}
function bubbleOf(container: HTMLElement): HTMLElement {
  return rootOf(container).firstElementChild as HTMLElement
}

describe("ChatMessage - content + timestamp (always rendered)", () => {
  it("renders the content text verbatim", () => {
    render(<ChatMessage role="assistant" content="hello there" timestamp={ISO} />)
    expect(screen.getByText("hello there")).toBeInTheDocument()
  })

  it("preserves multi-line content with whitespace-pre-wrap", () => {
    const multi = "line one\nline two"
    const { container } = render(
      <ChatMessage role="assistant" content={multi} timestamp={ISO} />,
    )
    // textContent normalizes nothing inside a single text node, so the literal
    // newline survives; the wrapping div carries the pre-wrap class.
    const contentDiv = container.querySelector(".whitespace-pre-wrap") as HTMLElement
    expect(contentDiv).not.toBeNull()
    expect(contentDiv.textContent).toBe(multi)
    expect(contentDiv).toHaveClass("text-sm", "text-zinc-200")
  })

  it("renders an empty content string without crashing", () => {
    const { container } = render(<ChatMessage role="user" content="" timestamp={ISO} />)
    const contentDiv = container.querySelector(".whitespace-pre-wrap") as HTMLElement
    expect(contentDiv).not.toBeNull()
    expect(contentDiv.textContent).toBe("")
  })

  it("formats a valid ISO timestamp via toLocaleTimeString()", () => {
    const { container } = render(
      <ChatMessage role="assistant" content="x" timestamp={ISO} />,
    )
    const stamp = container.querySelector(".text-xs.text-zinc-600.mt-1") as HTMLElement
    expect(stamp).not.toBeNull()
    expect(stamp.textContent).toBe(expectedTime(ISO))
  })

  it("renders 'Invalid Date' for an unparseable timestamp", () => {
    const bad = "not-a-real-date"
    const { container } = render(
      <ChatMessage role="assistant" content="x" timestamp={bad} />,
    )
    const stamp = container.querySelector(".text-xs.text-zinc-600.mt-1") as HTMLElement
    expect(stamp.textContent).toBe(new Date(bad).toLocaleTimeString())
    // Sanity: the Date is genuinely invalid in this environment.
    expect(stamp.textContent).toBe("Invalid Date")
  })
})

describe("ChatMessage - user role branch", () => {
  it("aligns the wrapper to the end (justify-end) and skips justify-start", () => {
    const { container } = render(
      <ChatMessage role="user" content="hi" timestamp={ISO} />,
    )
    const root = rootOf(container)
    expect(root).toHaveClass("flex", "justify-end", "mb-3")
    expect(root).not.toHaveClass("justify-start")
  })

  it("applies the blue bubble background/border for the user", () => {
    const { container } = render(
      <ChatMessage role="user" content="hi" timestamp={ISO} />,
    )
    const bubble = bubbleOf(container)
    expect(bubble).toHaveClass(
      "max-w-[80%]",
      "rounded-lg",
      "px-4",
      "py-3",
      "bg-blue-600/20",
      "border",
      "border-blue-500/30",
    )
    expect(bubble).not.toHaveClass("bg-zinc-800")
    expect(bubble).not.toHaveClass("border-zinc-700")
  })

  it("NEVER renders the slug header for a user message even if slug/model are supplied", () => {
    // `!isUser && assistantSlug` short-circuits on the user role, so neither the
    // slug nor the model span appears.
    const { container } = render(
      <ChatMessage
        role="user"
        content="hi"
        assistantSlug="sandy"
        modelUsed="opus-4"
        timestamp={ISO}
      />,
    )
    expect(screen.queryByText("sandy")).toBeNull()
    expect(screen.queryByText("opus-4")).toBeNull()
    // No header block (the `.text-blue-400` slug span) at all.
    expect(container.querySelector(".text-blue-400")).toBeNull()
  })
})

describe("ChatMessage - assistant role branch", () => {
  it("aligns the wrapper to the start (justify-start) and skips justify-end", () => {
    const { container } = render(
      <ChatMessage role="assistant" content="yo" timestamp={ISO} />,
    )
    const root = rootOf(container)
    expect(root).toHaveClass("flex", "justify-start", "mb-3")
    expect(root).not.toHaveClass("justify-end")
  })

  it("applies the zinc bubble background/border for the assistant", () => {
    const { container } = render(
      <ChatMessage role="assistant" content="yo" timestamp={ISO} />,
    )
    const bubble = bubbleOf(container)
    expect(bubble).toHaveClass(
      "max-w-[80%]",
      "rounded-lg",
      "px-4",
      "py-3",
      "bg-zinc-800",
      "border",
      "border-zinc-700",
    )
    expect(bubble).not.toHaveClass("bg-blue-600/20")
    expect(bubble).not.toHaveClass("border-blue-500/30")
  })
})

describe("ChatMessage - assistant slug header", () => {
  it("renders the slug header with both slug and model when both are present", () => {
    const { container } = render(
      <ChatMessage
        role="assistant"
        content="working on it"
        assistantSlug="sandy"
        modelUsed="opus-4"
        timestamp={ISO}
      />,
    )
    // The header block is the bubble's first child; the slug is a blue span.
    const slug = screen.getByText("sandy")
    expect(slug).toBeInTheDocument()
    expect(slug.tagName).toBe("SPAN")
    expect(slug).toHaveClass("text-xs", "font-medium", "text-blue-400")

    const model = screen.getByText("opus-4")
    expect(model).toBeInTheDocument()
    expect(model).toHaveClass("text-xs", "text-zinc-600")

    // Header wrapper carries the flex/gap layout classes.
    const header = container.querySelector(".flex.items-center.gap-2.mb-1") as HTMLElement
    expect(header).not.toBeNull()
    expect(within(header).getByText("sandy")).toBeInTheDocument()
    expect(within(header).getByText("opus-4")).toBeInTheDocument()
  })

  it("renders only the slug (no model span) when modelUsed is absent", () => {
    const { container } = render(
      <ChatMessage
        role="assistant"
        content="thinking"
        assistantSlug="sandy"
        timestamp={ISO}
      />,
    )
    expect(screen.getByText("sandy")).toBeInTheDocument()
    // The model span lives in `.text-zinc-600` WITHOUT the `mt-1` the timestamp
    // carries; assert no such header-model span exists.
    const header = container.querySelector(".flex.items-center.gap-2.mb-1") as HTMLElement
    expect(header).not.toBeNull()
    // The header has exactly one child (the slug span) - no model span.
    expect(header.children).toHaveLength(1)
    expect(header.children[0].textContent).toBe("sandy")
  })

  it("renders an empty-string modelUsed branch as falsy (no model span)", () => {
    // modelUsed="" is falsy, so the `{modelUsed && ...}` guard does NOT render
    // a model span - only the slug span remains in the header.
    const { container } = render(
      <ChatMessage
        role="assistant"
        content="thinking"
        assistantSlug="sandy"
        modelUsed=""
        timestamp={ISO}
      />,
    )
    const header = container.querySelector(".flex.items-center.gap-2.mb-1") as HTMLElement
    expect(header).not.toBeNull()
    expect(header.children).toHaveLength(1)
    expect(header.children[0].textContent).toBe("sandy")
  })

  it("skips the slug header entirely when assistantSlug is absent", () => {
    const { container } = render(
      <ChatMessage role="assistant" content="no slug here" timestamp={ISO} />,
    )
    // No header block at all.
    expect(container.querySelector(".flex.items-center.gap-2.mb-1")).toBeNull()
    expect(container.querySelector(".text-blue-400")).toBeNull()
    // The bubble's first (and only structural) child is the content div.
    const bubble = bubbleOf(container)
    expect(bubble.firstElementChild).toHaveClass("whitespace-pre-wrap")
  })

  it("treats an empty-string assistantSlug as falsy and skips the header", () => {
    const { container } = render(
      <ChatMessage role="assistant" content="x" assistantSlug="" modelUsed="opus-4" timestamp={ISO} />,
    )
    // assistantSlug="" is falsy → header skipped → model span never reached.
    expect(container.querySelector(".flex.items-center.gap-2.mb-1")).toBeNull()
    expect(screen.queryByText("opus-4")).toBeNull()
  })
})

describe("ChatMessage - re-render", () => {
  it("swaps alignment + bubble color when the role prop changes", () => {
    const { container, rerender } = render(
      <ChatMessage role="user" content="hi" timestamp={ISO} />,
    )
    expect(rootOf(container)).toHaveClass("justify-end")
    expect(bubbleOf(container)).toHaveClass("bg-blue-600/20")

    rerender(<ChatMessage role="assistant" content="hi" assistantSlug="sandy" timestamp={ISO} />)
    expect(rootOf(container)).toHaveClass("justify-start")
    expect(bubbleOf(container)).toHaveClass("bg-zinc-800")
    // The slug header now appears after switching to the assistant role.
    expect(screen.getByText("sandy")).toBeInTheDocument()
  })
})
