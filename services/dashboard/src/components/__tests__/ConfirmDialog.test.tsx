/**
 * ConfirmDialog - shared confirmation-modal component coverage.
 *
 * ConfirmDialog is a dependency-free presentational component (no router, no
 * react-query, no fetch/api seam). It renders a fixed backdrop wrapping a
 * card with a title, a message, a Cancel button, and a Confirm button. Props:
 *   title, message: visible text.
 *   onCancel, onConfirm: callbacks (required).
 *   pending: boolean - disables the confirm button and swaps its label to
 *     "Working...".
 *   confirmLabel?: defaults to "Delete".
 *   confirmColor?: defaults to "bg-red-600 hover:bg-red-500" and is appended
 *     to the confirm button's className.
 *
 * These are plain render-and-assert / user-interaction tests with Testing
 * Library in jsdom (per vitest.config.ts). Branches covered:
 *   - title + message render verbatim,
 *   - Cancel button click fires onCancel (and not onConfirm),
 *   - Confirm button click fires onConfirm (and not onCancel) when not pending,
 *   - backdrop (outer div) click fires onCancel,
 *   - inner card click stops propagation → does NOT fire onCancel,
 *   - pending=false shows confirmLabel and the button is enabled,
 *   - pending=true shows "Working...", disables the button, and a click on the
 *     disabled button does not invoke onConfirm,
 *   - default confirmLabel ("Delete") and default confirmColor classes,
 *   - custom confirmLabel and custom confirmColor classes,
 *   - the static structural classes the component always emits,
 *   - re-render swaps label/disabled state when `pending` flips.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import ConfirmDialog from "../ConfirmDialog"

// The default color classes the component applies when confirmColor is omitted.
const DEFAULT_COLOR_CLASSES = ["bg-red-600", "hover:bg-red-500"]

interface OverrideProps {
  title?: string
  message?: string
  onCancel?: () => void
  onConfirm?: () => void
  pending?: boolean
  confirmLabel?: string
  confirmColor?: string
}

// Render with sensible required props; spies are attached so callers can both
// override and inspect them.
function renderDialog(over: OverrideProps = {}) {
  const onCancel = over.onCancel ?? vi.fn()
  const onConfirm = over.onConfirm ?? vi.fn()
  const utils = render(
    <ConfirmDialog
      title={over.title ?? "Delete assistant?"}
      message={over.message ?? "This action cannot be undone."}
      onCancel={onCancel}
      onConfirm={onConfirm}
      pending={over.pending ?? false}
      confirmLabel={over.confirmLabel}
      confirmColor={over.confirmColor}
    />,
  )
  return { ...utils, onCancel, onConfirm }
}

// The confirm button is the one that is NOT labelled "Cancel": it's either the
// confirmLabel (default "Delete") or "Working..." while pending.
function getCancelButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ConfirmDialog - rendering", () => {
  it("renders the title and message text verbatim", () => {
    renderDialog({ title: "Remove skill?", message: "The skill will be gone forever." })
    expect(screen.getByText("Remove skill?")).toBeInTheDocument()
    expect(screen.getByText("The skill will be gone forever.")).toBeInTheDocument()
  })

  it("renders the title in an <h2> heading", () => {
    renderDialog({ title: "Heading text" })
    const heading = screen.getByRole("heading", { level: 2 })
    expect(heading).toHaveTextContent("Heading text")
  })

  it("renders exactly two buttons: Cancel and the confirm action", () => {
    renderDialog()
    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(2)
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument()
  })

  it("emits the always-on structural classes on the backdrop and card", () => {
    const { container } = renderDialog()
    const backdrop = container.firstChild as HTMLElement
    expect(backdrop).toHaveClass("fixed", "inset-0", "z-50")
    const card = backdrop.firstChild as HTMLElement
    expect(card).toHaveClass("bg-zinc-900", "border", "rounded-xl")
  })
})

describe("ConfirmDialog - confirm label and default props", () => {
  it("defaults the confirm label to 'Delete' when confirmLabel is omitted", () => {
    renderDialog()
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument()
  })

  it("uses a custom confirmLabel when provided", () => {
    renderDialog({ confirmLabel: "Remove" })
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull()
  })

  it("applies the default red confirmColor classes when confirmColor is omitted", () => {
    renderDialog()
    const confirm = screen.getByRole("button", { name: "Delete" })
    for (const cls of DEFAULT_COLOR_CLASSES) {
      expect(confirm).toHaveClass(cls)
    }
  })

  it("applies a custom confirmColor and drops the default red classes", () => {
    renderDialog({ confirmColor: "bg-blue-600 hover:bg-blue-500", confirmLabel: "Confirm" })
    const confirm = screen.getByRole("button", { name: "Confirm" })
    expect(confirm).toHaveClass("bg-blue-600", "hover:bg-blue-500")
    for (const cls of DEFAULT_COLOR_CLASSES) {
      expect(confirm).not.toHaveClass(cls)
    }
  })
})

describe("ConfirmDialog - pending state", () => {
  it("shows the confirmLabel and leaves the confirm button enabled when not pending", () => {
    renderDialog({ pending: false, confirmLabel: "Delete" })
    const confirm = screen.getByRole("button", { name: "Delete" })
    expect(confirm).toBeEnabled()
    expect(screen.queryByRole("button", { name: "Working..." })).toBeNull()
  })

  it("shows 'Working...' and disables the confirm button when pending", () => {
    renderDialog({ pending: true, confirmLabel: "Delete" })
    const confirm = screen.getByRole("button", { name: "Working..." })
    expect(confirm).toBeDisabled()
    // The original confirmLabel is no longer shown.
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull()
  })

  it("keeps the Cancel button enabled even while pending", () => {
    renderDialog({ pending: true })
    expect(getCancelButton()).toBeEnabled()
  })
})

describe("ConfirmDialog - interactions", () => {
  it("fires onCancel (and not onConfirm) when Cancel is clicked", async () => {
    const user = userEvent.setup()
    const { onCancel, onConfirm } = renderDialog()

    await user.click(getCancelButton())

    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("fires onConfirm (and not onCancel) when the confirm button is clicked while not pending", async () => {
    const user = userEvent.setup()
    const { onCancel, onConfirm } = renderDialog({ pending: false })

    await user.click(screen.getByRole("button", { name: "Delete" }))

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it("does NOT fire onConfirm when the disabled (pending) confirm button is clicked", async () => {
    const user = userEvent.setup()
    const { onConfirm } = renderDialog({ pending: true })

    // userEvent respects the disabled attribute and skips dispatching click.
    await user.click(screen.getByRole("button", { name: "Working..." }))

    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("fires onCancel when the backdrop is clicked", async () => {
    const user = userEvent.setup()
    const { container, onCancel } = renderDialog()
    const backdrop = container.firstChild as HTMLElement

    await user.click(backdrop)

    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("does NOT fire onCancel when the inner card is clicked (stopPropagation)", async () => {
    const user = userEvent.setup()
    const { container, onCancel, onConfirm } = renderDialog()
    const backdrop = container.firstChild as HTMLElement
    const card = backdrop.firstChild as HTMLElement

    // Click the message paragraph inside the card: the card's onClick calls
    // stopPropagation, so the backdrop's onCancel must not fire. Neither button
    // is hit, so onConfirm stays untouched too.
    const message = within(card).getByText("This action cannot be undone.")
    await user.click(message)

    expect(onCancel).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it("clicking the title inside the card also does not bubble to onCancel", async () => {
    const user = userEvent.setup()
    const { onCancel } = renderDialog({ title: "Tap me" })

    await user.click(screen.getByText("Tap me"))

    expect(onCancel).not.toHaveBeenCalled()
  })
})

describe("ConfirmDialog - re-render", () => {
  it("swaps the confirm label and disabled state when `pending` flips", () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    const { rerender } = render(
      <ConfirmDialog
        title="Delete?"
        message="msg"
        onCancel={onCancel}
        onConfirm={onConfirm}
        pending={false}
        confirmLabel="Delete"
      />,
    )
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled()

    rerender(
      <ConfirmDialog
        title="Delete?"
        message="msg"
        onCancel={onCancel}
        onConfirm={onConfirm}
        pending={true}
        confirmLabel="Delete"
      />,
    )
    const working = screen.getByRole("button", { name: "Working..." })
    expect(working).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull()
  })
})
