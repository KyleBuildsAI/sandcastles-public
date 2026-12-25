/**
 * LoadingOrEmpty - gated-content wrapper component coverage.
 *
 * LoadingOrEmpty is a tiny, dependency-free presentational gate: it takes
 * `isLoading`, `isEmpty`, an optional `emptyMessage`, an optional `onReset`
 * callback, and `children`. There is no router, no react-query, no fetch/api
 * seam - so these are plain render-and-assert tests with Testing Library in
 * jsdom (per vitest.config.ts). `userEvent` drives the reset-button click.
 *
 * The component has exactly three mutually-exclusive render branches, taken in
 * priority order:
 *   1. isLoading        → the "Loading…" pulse placeholder (wins even if isEmpty).
 *   2. isEmpty          → the empty state:
 *        - default copy "No data." when emptyMessage is omitted,
 *        - the provided emptyMessage when given,
 *        - a "Reset filters" button ONLY when onReset is supplied,
 *        - clicking that button invokes onReset.
 *   3. otherwise        → the children verbatim (no wrapper element).
 *
 * Every branch, the priority ordering, the optional emptyMessage / onReset
 * sub-branches, the click callback, and the static placeholder classes are
 * exercised below.
 */
import { describe, it, expect, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import LoadingOrEmpty from "../LoadingOrEmpty"

// The static classes the loading placeholder always emits.
const LOADING_CLASSES = ["p-6", "text-center", "text-zinc-500", "text-sm", "animate-pulse"]

// A distinctive child node so we can assert the pass-through branch precisely.
const CHILD_TEXT = "rendered child content"
function Child() {
  return <div data-testid="child">{CHILD_TEXT}</div>
}

describe("LoadingOrEmpty - loading branch", () => {
  it("renders the loading placeholder when isLoading is true", () => {
    render(
      <LoadingOrEmpty isLoading isEmpty={false}>
        <Child />
      </LoadingOrEmpty>,
    )
    const placeholder = screen.getByText("Loading…")
    expect(placeholder).toBeInTheDocument()
    expect(placeholder.tagName).toBe("DIV")
    // Children must NOT render while loading.
    expect(screen.queryByTestId("child")).toBeNull()
  })

  it("applies the static placeholder classes while loading", () => {
    render(
      <LoadingOrEmpty isLoading isEmpty={false}>
        <Child />
      </LoadingOrEmpty>,
    )
    const placeholder = screen.getByText("Loading…")
    for (const cls of LOADING_CLASSES) {
      expect(placeholder).toHaveClass(cls)
    }
  })

  it("prioritizes loading over the empty state when both flags are true", () => {
    // isLoading is checked first, so the empty copy must NOT appear even though
    // isEmpty is also true and an emptyMessage/onReset are supplied.
    const onReset = vi.fn()
    render(
      <LoadingOrEmpty isLoading isEmpty emptyMessage="nothing here" onReset={onReset}>
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    expect(screen.queryByText("nothing here")).toBeNull()
    expect(screen.queryByRole("button", { name: "Reset filters" })).toBeNull()
    expect(screen.queryByTestId("child")).toBeNull()
  })
})

describe("LoadingOrEmpty - empty branch", () => {
  it("renders the default 'No data.' copy when emptyMessage is omitted", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty>
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("No data.")).toBeInTheDocument()
    // Children are suppressed in the empty state.
    expect(screen.queryByTestId("child")).toBeNull()
    expect(screen.queryByText("Loading…")).toBeNull()
  })

  it("renders a provided emptyMessage in place of the default", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty emptyMessage="No runs match your filters.">
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("No runs match your filters.")).toBeInTheDocument()
    expect(screen.queryByText("No data.")).toBeNull()
  })

  it("renders an empty-string emptyMessage as empty paragraph text (not the default)", () => {
    // emptyMessage="" is non-nullish, so the ?? fallback does NOT fire - the
    // paragraph renders the empty string rather than "No data.".
    const { container } = render(
      <LoadingOrEmpty isLoading={false} isEmpty emptyMessage="">
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.queryByText("No data.")).toBeNull()
    const paragraph = container.querySelector("p")
    expect(paragraph).not.toBeNull()
    expect(paragraph?.textContent).toBe("")
  })

  it("omits the Reset filters button when no onReset is supplied", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty emptyMessage="empty">
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("empty")).toBeInTheDocument()
    expect(screen.queryByRole("button")).toBeNull()
    expect(screen.queryByText("Reset filters")).toBeNull()
  })

  it("renders the Reset filters button when onReset is supplied", () => {
    const onReset = vi.fn()
    render(
      <LoadingOrEmpty isLoading={false} isEmpty onReset={onReset}>
        <Child />
      </LoadingOrEmpty>,
    )
    const button = screen.getByRole("button", { name: "Reset filters" })
    expect(button).toBeInTheDocument()
    expect(button.tagName).toBe("BUTTON")
    // The button has not been triggered just by rendering.
    expect(onReset).not.toHaveBeenCalled()
  })

  it("invokes onReset when the Reset filters button is clicked", async () => {
    const user = userEvent.setup()
    const onReset = vi.fn()
    render(
      <LoadingOrEmpty isLoading={false} isEmpty emptyMessage="empty" onReset={onReset}>
        <Child />
      </LoadingOrEmpty>,
    )
    await user.click(screen.getByRole("button", { name: "Reset filters" }))
    expect(onReset).toHaveBeenCalledTimes(1)

    // A second click fires the callback again.
    await user.click(screen.getByRole("button", { name: "Reset filters" }))
    expect(onReset).toHaveBeenCalledTimes(2)
  })
})

describe("LoadingOrEmpty - children pass-through branch", () => {
  it("renders children verbatim when not loading and not empty", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty={false}>
        <Child />
      </LoadingOrEmpty>,
    )
    const child = screen.getByTestId("child")
    expect(child).toBeInTheDocument()
    expect(child).toHaveTextContent(CHILD_TEXT)
    // Neither the loading nor empty placeholders appear.
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByText("No data.")).toBeNull()
  })

  it("renders multiple children through the fragment without a wrapper element", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty={false}>
        <span data-testid="first">one</span>
        <span data-testid="second">two</span>
      </LoadingOrEmpty>,
    )
    expect(screen.getByTestId("first")).toHaveTextContent("one")
    expect(screen.getByTestId("second")).toHaveTextContent("two")
  })

  it("renders plain string children", () => {
    render(
      <LoadingOrEmpty isLoading={false} isEmpty={false}>
        plain text child
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("plain text child")).toBeInTheDocument()
  })
})

describe("LoadingOrEmpty - branch transitions on re-render", () => {
  it("swaps from loading to populated children when the loading flag clears", () => {
    const { rerender } = render(
      <LoadingOrEmpty isLoading isEmpty={false}>
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    expect(screen.queryByTestId("child")).toBeNull()

    rerender(
      <LoadingOrEmpty isLoading={false} isEmpty={false}>
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.getByTestId("child")).toHaveTextContent(CHILD_TEXT)
  })

  it("swaps from empty to populated children when the empty flag clears", () => {
    const { rerender } = render(
      <LoadingOrEmpty isLoading={false} isEmpty emptyMessage="nothing">
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.getByText("nothing")).toBeInTheDocument()

    rerender(
      <LoadingOrEmpty isLoading={false} isEmpty={false} emptyMessage="nothing">
        <Child />
      </LoadingOrEmpty>,
    )
    expect(screen.queryByText("nothing")).toBeNull()
    expect(screen.getByTestId("child")).toBeInTheDocument()
  })
})
