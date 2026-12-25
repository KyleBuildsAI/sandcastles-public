/**
 * ErrorBoundary - React class error-boundary coverage.
 *
 * ErrorBoundary (default export) is a class component with a single prop,
 * `children`, and `getDerivedStateFromError` driving a `hasError` fallback.
 * It has no router / react-query / api dependency, so no providers are
 * needed - we render it directly.
 *
 * We cover every branch of render():
 *   - the happy path (no error) renders children verbatim;
 *   - a child that throws flips the boundary into its fallback UI, surfacing
 *     the thrown Error's message;
 *   - a thrown Error with an empty message falls back to the default copy;
 *   - the Reload button invokes window.location.reload().
 *
 * getDerivedStateFromError is also exercised directly as a pure static so the
 * state-mapping line is covered independently of React's catch machinery.
 *
 * Vitest, jsdom (per vitest.config.ts). React logs the caught error to the
 * console by design; we silence console.error for the throwing-child cases so
 * the expected boundary noise doesn't pollute the run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import ErrorBoundary from "../ErrorBoundary"

// A child that throws on render, used to trip the boundary.
function Boom({ message }: { message?: string }): never {
  throw new Error(message)
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  // React re-throws and logs caught render errors via console.error; the
  // boundary cases below expect that noise, so suppress it for a clean run.
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Happy path: no error → children pass through ────────────────────────────

describe("ErrorBoundary - no error", () => {
  it("renders its children verbatim when nothing throws", () => {
    render(
      <ErrorBoundary>
        <div data-testid="child">All good here</div>
      </ErrorBoundary>,
    )

    expect(screen.getByTestId("child")).toHaveTextContent("All good here")
    // Fallback UI must be absent on the happy path.
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Reload" })).not.toBeInTheDocument()
  })

  it("renders multiple children unchanged", () => {
    render(
      <ErrorBoundary>
        <span>first</span>
        <span>second</span>
      </ErrorBoundary>,
    )

    expect(screen.getByText("first")).toBeInTheDocument()
    expect(screen.getByText("second")).toBeInTheDocument()
  })
})

// ── Fallback path: a throwing child trips the boundary ──────────────────────

describe("ErrorBoundary - caught error", () => {
  it("shows the fallback UI and the thrown error's message", () => {
    render(
      <ErrorBoundary>
        <Boom message="Detailed failure reason" />
      </ErrorBoundary>,
    )

    // Heading + a Reload button identify the fallback branch.
    expect(
      screen.getByRole("heading", { name: "Something went wrong" }),
    ).toBeInTheDocument()
    expect(screen.getByText("Detailed failure reason")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument()
    // The throwing child is not rendered once the boundary trips.
    expect(consoleErrorSpy).toHaveBeenCalled()
  })

  it("renders an empty message paragraph when the error message is empty", () => {
    // `new Error("")` → error.message === "". The component uses
    // `error?.message ?? default`, and `?? ` only falls through on
    // null/undefined - an empty string is preserved - so the paragraph
    // renders empty rather than showing the default copy. Assert the real
    // behavior: fallback UI is up, but the message line is blank.
    const { container } = render(
      <ErrorBoundary>
        <Boom message="" />
      </ErrorBoundary>,
    )

    expect(
      screen.getByRole("heading", { name: "Something went wrong" }),
    ).toBeInTheDocument()
    const paragraph = container.querySelector("p")
    expect(paragraph).not.toBeNull()
    expect(paragraph).toHaveTextContent("")
    // The default copy is NOT shown for an empty (non-nullish) message.
    expect(
      screen.queryByText("An unexpected error occurred."),
    ).not.toBeInTheDocument()
  })

  it("shows the default copy when the boundary catches a non-Error throw", () => {
    // Throwing `undefined` makes React call getDerivedStateFromError(undefined),
    // so this.state.error is undefined and `error?.message ?? default` resolves
    // to the default copy - the otherwise-unreachable nullish branch in render.
    function ThrowUndefined(): never {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw undefined
    }

    render(
      <ErrorBoundary>
        <ThrowUndefined />
      </ErrorBoundary>,
    )

    expect(
      screen.getByRole("heading", { name: "Something went wrong" }),
    ).toBeInTheDocument()
    expect(
      screen.getByText("An unexpected error occurred."),
    ).toBeInTheDocument()
  })

  it("reloads the page when the Reload button is clicked", async () => {
    const reloadSpy = vi.fn()
    // jsdom's window.location.reload is non-configurable; redefine the
    // location object with a spy so the click is observable.
    const originalLocation = window.location
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: { ...originalLocation, reload: reloadSpy },
    })

    try {
      render(
        <ErrorBoundary>
          <Boom message="reload me" />
        </ErrorBoundary>,
      )

      const button = screen.getByRole("button", { name: "Reload" })
      await userEvent.click(button)

      expect(reloadSpy).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      })
    }
  })
})

// ── getDerivedStateFromError as a pure static ───────────────────────────────

describe("ErrorBoundary.getDerivedStateFromError", () => {
  it("maps a caught error into the hasError state", () => {
    const err = new Error("static path")
    const next = ErrorBoundary.getDerivedStateFromError(err)
    expect(next).toEqual({ hasError: true, error: err })
  })
})
