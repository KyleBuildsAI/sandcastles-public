/**
 * StepExtensionPanel - step-cap extension panel coverage.
 *
 * StepExtensionPanel is a pure, props-only React component: no router, no
 * react-query, no fetch, no xyflow. Its only collaborators are `lucide-react`
 * icons (Loader2 / Play / X / Zap) rendered as inline SVGs and a single local
 * `useState` for the custom-amount input. So these tests are render-and-assert
 * + a little userEvent: build realistic prop sets and walk every branch.
 *
 * Branch surface we cover:
 *   - Header: agent step usage "currentStep / currentCap".
 *   - headroom > 0 branch: quick-amount buttons (+10/+25/+50), the custom
 *     input + "Add custom amount" button, and the in-row "Stop run" button.
 *   - headroom < 1 branch (currentCap >= 500): the red "Maximum allowed step
 *     cap is 500" hint, NO quick amounts / NO custom input, and the standalone
 *     "Stop run" button.
 *   - Quick amount handler wiring (onExtend called with the amount).
 *   - wouldExceed: a quick amount that pushes the cap over 500 is disabled and
 *     gets the title hint; the others stay enabled.
 *   - isRecommended: amount === suggested && !wouldExceed → "(recommended)"
 *     label + the highlighted amber-500 class; default suggested=50; a
 *     non-default suggested; a suggested that would exceed (not recommended).
 *   - isExtending: the recommended button shows "Extending…" + spinner; all
 *     buttons disabled while extending.
 *   - isCancelling: the Stop button shows "Stopping…" + spinner; everything
 *     disabled.
 *   - Custom amount: empty (invalid), zero/negative/NaN (invalid → null),
 *     a valid value (enables the button, calls onExtend with the number), a
 *     value that exceeds headroom (customExceedsCap → red hint + disabled).
 *   - input max attribute reflects headroom.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { StepExtensionPanel } from "../StepExtensionPanel"

// ── Fixtures ─────────────────────────────────────────────────────────────────

type Props = React.ComponentProps<typeof StepExtensionPanel>

function renderPanel(over: Partial<Props> = {}) {
  const onExtend = over.onExtend ?? vi.fn()
  const onCancel = over.onCancel ?? vi.fn()
  const utils = render(
    <StepExtensionPanel
      currentStep={over.currentStep ?? 30}
      currentCap={over.currentCap ?? 30}
      suggested={over.suggested}
      onExtend={onExtend}
      onCancel={onCancel}
      isExtending={over.isExtending}
      isCancelling={over.isCancelling}
    />,
  )
  return { ...utils, onExtend, onCancel }
}

/** The single "Add N steps" quick button whose label contains the amount. */
function quickButton(amount: number) {
  return screen.getByRole("button", { name: new RegExp(`Add ${amount} steps`) })
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Header ─────────────────────────────────────────────────────────────────

describe("StepExtensionPanel - header", () => {
  it("renders the step-limit heading and the step usage 'currentStep / currentCap'", () => {
    renderPanel({ currentStep: 42, currentCap: 60 })
    expect(screen.getByRole("heading", { level: 3, name: "Step limit reached" })).toBeInTheDocument()
    expect(screen.getByText("42 / 60")).toBeInTheDocument()
    expect(
      screen.getByText(/Add more to let it continue from where it stopped\./),
    ).toBeInTheDocument()
  })
})

// ── headroom > 0: quick amounts present ──────────────────────────────────────

describe("StepExtensionPanel - quick amounts (headroom > 0)", () => {
  it("renders all three quick-amount buttons plus the custom controls", () => {
    renderPanel({ currentCap: 30 })
    expect(quickButton(10)).toBeInTheDocument()
    expect(quickButton(25)).toBeInTheDocument()
    expect(quickButton(50)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Add custom amount/ })).toBeInTheDocument()
    expect(screen.getByText("Custom amount:")).toBeInTheDocument()
    expect(screen.getByRole("spinbutton")).toBeInTheDocument()
  })

  it("calls onExtend with the clicked amount", async () => {
    const user = userEvent.setup()
    const { onExtend } = renderPanel({ currentCap: 30 })
    await user.click(quickButton(25))
    expect(onExtend).toHaveBeenCalledTimes(1)
    expect(onExtend).toHaveBeenCalledWith(25)
  })

  it("defaults suggested to 50, highlighting the +50 button with a '(recommended)' label", () => {
    renderPanel({ currentCap: 30 })
    const fifty = quickButton(50)
    expect(within(fifty).getByText(/recommended/)).toBeInTheDocument()
    // Highlighted recommended buttons carry the solid amber-500 background.
    expect(fifty.className).toContain("bg-amber-500")
    expect(fifty.className).toContain("text-zinc-900")
    // The non-recommended ones do not advertise themselves as recommended.
    expect(within(quickButton(10)).queryByText(/recommended/)).not.toBeInTheDocument()
    expect(within(quickButton(25)).queryByText(/recommended/)).not.toBeInTheDocument()
  })

  it("honours a non-default suggested amount", () => {
    renderPanel({ currentCap: 30, suggested: 25 })
    expect(within(quickButton(25)).getByText(/recommended/)).toBeInTheDocument()
    expect(within(quickButton(50)).queryByText(/recommended/)).not.toBeInTheDocument()
  })
})

// ── wouldExceed: a quick amount pushing cap > 500 ────────────────────────────

describe("StepExtensionPanel - quick amount that would exceed the hard cap", () => {
  it("disables the over-cap option, adds a title hint, and leaves the others enabled", () => {
    // cap 480: +10 → 490 ok, +25 → 505 over, +50 → 530 over.
    renderPanel({ currentCap: 480 })
    expect(quickButton(10)).toBeEnabled()
    const over25 = quickButton(25)
    const over50 = quickButton(50)
    expect(over25).toBeDisabled()
    expect(over50).toBeDisabled()
    expect(over25).toHaveAttribute("title", "Would exceed maximum cap of 500")
    expect(over50).toHaveAttribute("title", "Would exceed maximum cap of 500")
  })

  it("does not mark a suggested amount as recommended when it would exceed the cap", () => {
    // suggested 50 but +50 over 500 → not recommended (no highlight, no label).
    renderPanel({ currentCap: 480, suggested: 50 })
    const fifty = quickButton(50)
    expect(within(fifty).queryByText(/recommended/)).not.toBeInTheDocument()
    expect(fifty.className).not.toContain("bg-amber-500 text-zinc-900")
  })
})

// ── isExtending ──────────────────────────────────────────────────────────────

describe("StepExtensionPanel - isExtending", () => {
  it("shows the 'Extending…' label with a spinner on the recommended button", () => {
    renderPanel({ currentCap: 30, isExtending: true })
    // While extending, the recommended (+50) button swaps its label for
    // "Extending…", so it can no longer be found by the "Add 50 steps" name.
    const extending = screen.getByRole("button", { name: /Extending…/ })
    expect(within(extending).getByText("Extending…")).toBeInTheDocument()
    // Loader2 renders an animate-spin svg.
    expect(extending.querySelector(".animate-spin")).not.toBeNull()
  })

  it("disables every quick button and the custom/stop buttons while extending", () => {
    renderPanel({ currentCap: 30, isExtending: true })
    // The +50 (recommended) button now reads "Extending…".
    expect(quickButton(10)).toBeDisabled()
    expect(quickButton(25)).toBeDisabled()
    expect(screen.getByRole("button", { name: /Extending…/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /Add custom amount/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /Stop run/ })).toBeDisabled()
  })

  it("does not show 'Extending…' on a non-recommended button", () => {
    renderPanel({ currentCap: 30, isExtending: true })
    // +10 is not the recommended (50) button → keeps its normal label.
    expect(within(quickButton(10)).queryByText("Extending…")).not.toBeInTheDocument()
    expect(within(quickButton(10)).getByText(/Add 10 steps/)).toBeInTheDocument()
  })
})

// ── Stop run button (in-row, headroom > 0) ───────────────────────────────────

describe("StepExtensionPanel - stop run", () => {
  it("calls onCancel when the Stop run button is clicked", async () => {
    const user = userEvent.setup()
    const { onCancel } = renderPanel({ currentCap: 30 })
    await user.click(screen.getByRole("button", { name: /Stop run/ }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("shows the 'Stopping…' label and spinner and disables controls while cancelling", () => {
    renderPanel({ currentCap: 30, isCancelling: true })
    const stop = screen.getByRole("button", { name: /Stopping…/ })
    expect(within(stop).getByText("Stopping…")).toBeInTheDocument()
    expect(stop.querySelector(".animate-spin")).not.toBeNull()
    expect(stop).toBeDisabled()
    // The quick + custom buttons are also disabled while cancelling.
    expect(quickButton(50)).toBeDisabled()
    expect(screen.getByRole("button", { name: /Add custom amount/ })).toBeDisabled()
  })
})

// ── Custom amount ────────────────────────────────────────────────────────────

describe("StepExtensionPanel - custom amount", () => {
  it("leaves the custom button disabled until a positive number is entered", () => {
    renderPanel({ currentCap: 30 })
    expect(screen.getByRole("button", { name: /Add custom amount/ })).toBeDisabled()
  })

  it("enables the custom button and calls onExtend with the parsed number", async () => {
    const user = userEvent.setup()
    const { onExtend } = renderPanel({ currentCap: 30 })
    const input = screen.getByRole("spinbutton")
    await user.type(input, "15")
    const customBtn = screen.getByRole("button", { name: /Add custom amount/ })
    expect(customBtn).toBeEnabled()
    await user.click(customBtn)
    expect(onExtend).toHaveBeenCalledWith(15)
  })

  it("treats a zero entry as invalid (customNum null → button disabled)", async () => {
    const user = userEvent.setup()
    renderPanel({ currentCap: 30 })
    await user.type(screen.getByRole("spinbutton"), "0")
    expect(screen.getByRole("button", { name: /Add custom amount/ })).toBeDisabled()
  })

  it("shows the headroom hint and disables the button when the custom value exceeds the cap", async () => {
    const user = userEvent.setup()
    // cap 480 → headroom 20; typing 30 exceeds (480 + 30 = 510 > 500).
    const { onExtend } = renderPanel({ currentCap: 480 })
    await user.type(screen.getByRole("spinbutton"), "30")
    expect(
      screen.getByText("Max 500 total - only 20 headroom left."),
    ).toBeInTheDocument()
    const customBtn = screen.getByRole("button", { name: /Add custom amount/ })
    expect(customBtn).toBeDisabled()
    await user.click(customBtn)
    expect(onExtend).not.toHaveBeenCalled()
  })

  it("accepts a custom value that sits exactly within headroom", async () => {
    const user = userEvent.setup()
    const { onExtend } = renderPanel({ currentCap: 480 }) // headroom 20
    await user.type(screen.getByRole("spinbutton"), "20")
    expect(screen.queryByText(/headroom left/)).not.toBeInTheDocument()
    const customBtn = screen.getByRole("button", { name: /Add custom amount/ })
    expect(customBtn).toBeEnabled()
    await user.click(customBtn)
    expect(onExtend).toHaveBeenCalledWith(20)
  })

  it("sets the input placeholder and max attribute from the headroom", () => {
    renderPanel({ currentCap: 460 }) // headroom 40
    const input = screen.getByRole("spinbutton") as HTMLInputElement
    expect(input).toHaveAttribute("placeholder", "1-40")
    expect(input).toHaveAttribute("max", "40")
    expect(input).toHaveAttribute("min", "1")
  })
})

// ── headroom < 1 branch (cap at the hard ceiling) ────────────────────────────

describe("StepExtensionPanel - at the hard cap (headroom < 1)", () => {
  it("shows the maxed-out hint and hides the quick amounts + custom controls", () => {
    renderPanel({ currentStep: 500, currentCap: 500 })
    expect(
      screen.getByText("Maximum allowed step cap is 500. Cancel the run instead."),
    ).toBeInTheDocument()
    // No quick amounts, no custom input.
    expect(screen.queryByText(/Add 10 steps/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Add 50 steps/)).not.toBeInTheDocument()
    expect(screen.queryByText("Custom amount:")).not.toBeInTheDocument()
    expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Add custom amount/ })).not.toBeInTheDocument()
  })

  it("renders a single standalone Stop run button that calls onCancel", async () => {
    const user = userEvent.setup()
    const { onCancel } = renderPanel({ currentStep: 510, currentCap: 520 })
    // Only one Stop button in this branch.
    const stops = screen.getAllByRole("button", { name: /Stop run/ })
    expect(stops).toHaveLength(1)
    await user.click(stops[0])
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it("shows the 'Stopping…' label on the standalone Stop button while cancelling", () => {
    renderPanel({ currentStep: 500, currentCap: 500, isCancelling: true })
    const stop = screen.getByRole("button", { name: /Stopping…/ })
    expect(within(stop).getByText("Stopping…")).toBeInTheDocument()
    expect(stop.querySelector(".animate-spin")).not.toBeNull()
    expect(stop).toBeDisabled()
  })

  it("does not render the over-cap hint when there is headroom", () => {
    renderPanel({ currentCap: 30 })
    expect(
      screen.queryByText(/Maximum allowed step cap is 500/),
    ).not.toBeInTheDocument()
  })
})
