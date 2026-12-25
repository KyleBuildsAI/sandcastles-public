/**
 * ContextHealthRing - context-rot health ring + popover coverage.
 *
 * The component is a *pure renderer* (only React `useState`): no router,
 * react-query, network, or browser audio/canvas APIs. So tests just `render`
 * with realistic props + drive the single interaction (click to toggle the
 * popover) via userEvent, asserting every branch of the render tree.
 *
 * Branch surface exercised:
 *   - STATE_COLORS / STATE_LABELS for all three states (green/yellow/red),
 *     reflected in the title/aria-label and the popover label/state badge.
 *   - SVG arc geometry: `filled` clamps percentUsed at 100 (Math.min branch).
 *   - Center text + Utilization use Math.round / toFixed(1) respectively.
 *   - fmtTokens: >=1M ("M"), >=1K ("K"), and the plain-number fallback.
 *   - Popover toggle: closed by default, opens on click, closes on second
 *     click, and closes via the fixed backdrop overlay.
 *   - signals present vs. absent.
 *   - dominant_signal: shown when set and !== "tokens" (with "_" → " " replace),
 *     hidden when "tokens", hidden when undefined.
 *   - SignalRow detail: present (details object) vs. absent (undefined details),
 *     incl. drift `shared_words ?? 0` fallback.
 *   - drift signal present (SignalRow) vs. null ("needs 2+ user turns" branch).
 *   - Thresholds legend always rendered.
 *   - Fork button: red + onFork → button shown; clicking forks AND closes the
 *     popover; forking=true → disabled + "Summarizing…" label. Hidden when not
 *     red, and hidden when red but no onFork.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). The test
 * lives in src/chat/__tests__/, so the component is "../ContextHealthRing".
 */
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ContextHealthRing, type ContextHealth, type SignalStats } from "../ContextHealthRing"

function sig(over: Partial<SignalStats> = {}): SignalStats {
  return {
    state: "green",
    value: 12.5,
    thresholds: { green: 50, yellow: 75, red: 90 },
    ...over,
  }
}

function makeHealth(over: Partial<ContextHealth> = {}): ContextHealth {
  return {
    state: "green",
    tokensUsed: 500,
    contextWindow: 200_000,
    percentUsed: 12.3,
    thresholds: { green: 50, yellow: 75, red: 90 },
    ...over,
  }
}

/** Open the popover by clicking the ring button. */
async function openPopover(user: ReturnType<typeof userEvent.setup>) {
  const button = screen.getByRole("button", { name: /Context:/ })
  await user.click(button)
  return button
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("ContextHealthRing - ring button (closed state)", () => {
  it("renders the green state title, center percent, and no popover by default", () => {
    render(<ContextHealthRing health={makeHealth({ state: "green", percentUsed: 12.3 })} />)
    const button = screen.getByRole("button", { name: /Context:/ })
    // Math.round(12.3) = 12; fmtTokens(200000) = "200.0K"; green label.
    expect(button).toHaveAttribute(
      "title",
      "Context: 12% of 200.0K - Fresh - safe to continue",
    )
    // Center text shows the rounded integer percent (no % sign).
    expect(within(button).getByText("12")).toBeInTheDocument()
    // Popover is not mounted yet.
    expect(screen.queryByText("Context health")).not.toBeInTheDocument()
  })

  it("uses the yellow label/title for the yellow state", () => {
    render(<ContextHealthRing health={makeHealth({ state: "yellow", percentUsed: 60 })} />)
    expect(screen.getByRole("button", { name: /Context:/ })).toHaveAttribute(
      "title",
      "Context: 60% of 200.0K - Getting noisy - consider summarizing",
    )
  })

  it("uses the red label/title for the red state", () => {
    render(<ContextHealthRing health={makeHealth({ state: "red", percentUsed: 95 })} />)
    expect(screen.getByRole("button", { name: /Context:/ })).toHaveAttribute(
      "title",
      "Context: 95% of 200.0K - Degrading - start a new conversation",
    )
  })

  it("clamps the arc fill at 100% when percentUsed exceeds 100", () => {
    const { container } = render(
      <ContextHealthRing health={makeHealth({ state: "red", percentUsed: 150 })} />,
    )
    const r = 14
    const c = 2 * Math.PI * r
    // Math.min(100, 150)/100 * c === c → fully filled arc.
    const arc = container.querySelector(`circle[stroke-dasharray="${c} ${c}"]`)
    expect(arc).not.toBeNull()
    // Center text still rounds the raw value (150).
    expect(screen.getByText("150")).toBeInTheDocument()
  })
})

describe("ContextHealthRing - fmtTokens formatting", () => {
  it("formats millions with an M suffix", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({ tokensUsed: 2_500_000, contextWindow: 1_000_000 })}
      />,
    )
    await openPopover(user)
    const popover = screen.getByText("Context health").closest("div")!.parentElement!
    // 2_500_000 → "2.5M", 1_000_000 → "1.0M".
    expect(within(popover).getByText("2.5M")).toBeInTheDocument()
    expect(within(popover).getByText("1.0M")).toBeInTheDocument()
  })

  it("formats the plain-number fallback for sub-1K values", async () => {
    const user = userEvent.setup()
    render(<ContextHealthRing health={makeHealth({ tokensUsed: 500, contextWindow: 999 })} />)
    await openPopover(user)
    // Below 1000 → printed verbatim.
    expect(screen.getByText("500")).toBeInTheDocument()
    expect(screen.getByText("999")).toBeInTheDocument()
  })
})

describe("ContextHealthRing - popover open/close", () => {
  it("opens on click and closes on a second click", async () => {
    const user = userEvent.setup()
    render(<ContextHealthRing health={makeHealth()} />)
    const button = await openPopover(user)
    expect(screen.getByText("Context health")).toBeInTheDocument()
    // Toggle closed.
    await user.click(button)
    expect(screen.queryByText("Context health")).not.toBeInTheDocument()
  })

  it("closes when the fixed backdrop overlay is clicked", async () => {
    const user = userEvent.setup()
    const { container } = render(<ContextHealthRing health={makeHealth()} />)
    await openPopover(user)
    expect(screen.getByText("Context health")).toBeInTheDocument()
    const backdrop = container.querySelector("div.fixed.inset-0")
    expect(backdrop).not.toBeNull()
    await user.click(backdrop as Element)
    expect(screen.queryByText("Context health")).not.toBeInTheDocument()
  })

  it("shows token counts, window, and utilization in the popover body", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({ tokensUsed: 12_300, contextWindow: 200_000, percentUsed: 6.15, state: "green" })}
      />,
    )
    await openPopover(user)
    expect(screen.getByText("Tokens in context")).toBeInTheDocument()
    expect(screen.getByText("12.3K")).toBeInTheDocument()
    expect(screen.getByText("200.0K")).toBeInTheDocument()
    // Utilization uses toFixed(1) with a trailing % literal.
    expect(screen.getByText("6.2%")).toBeInTheDocument()
    // State badge shows the raw state string.
    expect(screen.getByText("green")).toBeInTheDocument()
  })

  it("always renders the thresholds legend with the model's bounds", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({ thresholds: { green: 40, yellow: 70, red: 90 } })}
      />,
    )
    await openPopover(user)
    expect(screen.getByText("Thresholds")).toBeInTheDocument()
    expect(screen.getByText("Green < 40%")).toBeInTheDocument()
    expect(screen.getByText("Yellow 40-70%")).toBeInTheDocument()
    expect(screen.getByText("Red ≥ 70%")).toBeInTheDocument()
  })
})

describe("ContextHealthRing - signals block", () => {
  it("omits the signals block when health.signals is undefined", async () => {
    const user = userEvent.setup()
    render(<ContextHealthRing health={makeHealth({ signals: undefined })} />)
    await openPopover(user)
    expect(screen.queryByText("Signals")).not.toBeInTheDocument()
  })

  it("renders all signal rows with details and drift present", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({
          state: "yellow",
          dominant_signal: "tool_density",
          signals: {
            tokens: sig({ state: "green", value: 30 }),
            tool_density: sig({
              state: "yellow",
              value: 45,
              details: { n_with_tools: 8, n_total: 10 },
            }),
            self_correction: sig({
              state: "green",
              value: 5,
              details: { n_corrections: 1, n_total: 12 },
            }),
            drift: sig({
              state: "yellow",
              value: 22,
              details: { shared_words: 3 },
            }),
          },
        })}
      />,
    )
    await openPopover(user)
    expect(screen.getByText("Signals")).toBeInTheDocument()
    // dominant_signal !== "tokens" → driven-by badge with "_" replaced by " ".
    expect(screen.getByText("driven by tool density")).toBeInTheDocument()
    // Signal labels.
    expect(screen.getByText("Tokens")).toBeInTheDocument()
    expect(screen.getByText("Tool density")).toBeInTheDocument()
    expect(screen.getByText("Self-correction")).toBeInTheDocument()
    expect(screen.getByText("Topic drift")).toBeInTheDocument()
    // Details strings.
    expect(screen.getByText("· 8/10 turns")).toBeInTheDocument()
    expect(screen.getByText("· 1/12 turns")).toBeInTheDocument()
    expect(screen.getByText("· 3 shared")).toBeInTheDocument()
  })

  it("hides the driven-by badge when dominant_signal is 'tokens'", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({
          dominant_signal: "tokens",
          signals: {
            tokens: sig(),
            tool_density: sig(),
            self_correction: sig(),
            drift: null,
          },
        })}
      />,
    )
    await openPopover(user)
    expect(screen.getByText("Signals")).toBeInTheDocument()
    expect(screen.queryByText(/driven by/)).not.toBeInTheDocument()
  })

  it("hides the driven-by badge when dominant_signal is undefined", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({
          dominant_signal: undefined,
          signals: {
            tokens: sig(),
            tool_density: sig(),
            self_correction: sig(),
            drift: null,
          },
        })}
      />,
    )
    await openPopover(user)
    expect(screen.queryByText(/driven by/)).not.toBeInTheDocument()
  })

  it("renders the drift placeholder and omits details when details are absent", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({
          signals: {
            // No `details` on any signal → detail branches stay undefined.
            tokens: sig(),
            tool_density: sig(),
            self_correction: sig(),
            drift: null,
          },
        })}
      />,
    )
    await openPopover(user)
    // drift === null → placeholder copy instead of a SignalRow.
    expect(screen.getByText("needs 2+ user turns")).toBeInTheDocument()
    // No detail "·" markers since details were undefined (they render as "· …").
    expect(screen.queryByText(/^· .*turns$/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^· .*shared$/)).not.toBeInTheDocument()
  })

  it("falls back to 0 shared words when drift details lack shared_words", async () => {
    const user = userEvent.setup()
    render(
      <ContextHealthRing
        health={makeHealth({
          signals: {
            tokens: sig(),
            tool_density: sig(),
            self_correction: sig(),
            // details present but shared_words missing → `?? 0`.
            drift: sig({ details: {} }),
          },
        })}
      />,
    )
    await openPopover(user)
    expect(screen.getByText("· 0 shared")).toBeInTheDocument()
  })
})

describe("ContextHealthRing - fork action", () => {
  it("shows the fork button for the red state and forks + closes on click", async () => {
    const user = userEvent.setup()
    const onFork = vi.fn()
    render(
      <ContextHealthRing
        health={makeHealth({ state: "red", percentUsed: 95 })}
        onFork={onFork}
      />,
    )
    await openPopover(user)
    const forkButton = screen.getByRole("button", { name: "Summarize and start fresh" })
    expect(forkButton).toBeEnabled()
    await user.click(forkButton)
    expect(onFork).toHaveBeenCalledTimes(1)
    // Clicking the fork closes the popover (setOpen(false) before onFork()).
    expect(screen.queryByText("Context health")).not.toBeInTheDocument()
  })

  it("disables the fork button and shows the loading label while forking", async () => {
    const user = userEvent.setup()
    const onFork = vi.fn()
    render(
      <ContextHealthRing
        health={makeHealth({ state: "red", percentUsed: 96 })}
        onFork={onFork}
        forking
      />,
    )
    await openPopover(user)
    const forkButton = screen.getByRole("button", { name: "Summarizing…" })
    expect(forkButton).toBeDisabled()
  })

  it("hides the fork button when state is not red", async () => {
    const user = userEvent.setup()
    const onFork = vi.fn()
    render(
      <ContextHealthRing
        health={makeHealth({ state: "yellow", percentUsed: 60 })}
        onFork={onFork}
      />,
    )
    await openPopover(user)
    expect(screen.queryByRole("button", { name: /Summarize|Summarizing/ })).not.toBeInTheDocument()
  })

  it("hides the fork button when red but no onFork handler is provided", async () => {
    const user = userEvent.setup()
    render(<ContextHealthRing health={makeHealth({ state: "red", percentUsed: 99 })} />)
    await openPopover(user)
    expect(screen.queryByRole("button", { name: /Summarize|Summarizing/ })).not.toBeInTheDocument()
  })
})
