/**
 * AgentDebugTrace - Debug-view trace coverage.
 *
 * AgentDebugTrace is a props-only React component: no router, no react-query,
 * no fetch, no xyflow. Its only collaborators are the sibling `StepCard`
 * (rendered for real - its DOM is assertable) and `lucide-react` icons. The
 * one browser seam is `navigator.clipboard`, which the copy handlers touch;
 * we stub it per-test.
 *
 * Branch surface we cover:
 *   - Filter chips (think/act/observe/replan/tool) with live count badges,
 *     toggle-on / toggle-off, and the filtered-body result.
 *   - tool-step detection (act + object action + string `tool`) feeding both
 *     the tool count and the "tool" filter.
 *   - matchesFilter: empty active set (all pass), single phase, tool branch.
 *   - Errors-only toggle: disabled when no errors, enabled + filtering when
 *     errors exist (both `error` field and status==="failed").
 *   - Collapse-repeats: single-step group (flat StepCard), multi-step group
 *     header (×N consecutive), expand/collapse chevron, failed-count badge,
 *     and the phase-icon fallback for an unknown phase (final).
 *   - Per-step view-mode toggle (summary / deep) wiring onStepViewModeChange,
 *     plus the active highlight.
 *   - Empty states: zero steps ("No steps yet."), and steps-but-none-match.
 *   - Error rows render with the red ring in flat mode.
 *   - copy(): all vs errors, copyHeader prepend, the zero-step "(no steps
 *     recorded…)" fallback, the clipboard rejection swallow, and the
 *     copied→reset timer (Copied log / Copied errors confirmation).
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AgentDebugTrace } from "../AgentDebugTrace"
import type { AgentStep, StepViewMode } from "../StepCard"

// ── Fixtures ─────────────────────────────────────────────────────────────────

let idSeq = 0
function step(over: Partial<AgentStep> = {}): AgentStep {
  idSeq += 1
  return {
    id: `s-${idSeq}`,
    run_id: "run-1",
    step_number: idSeq,
    phase: "think",
    thought: null,
    action: null,
    observation: null,
    plan_diff: null,
    status: "completed",
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    duration_ms: null,
    error: null,
    created_at: "2026-05-01T20:42:00.000Z",
    ...over,
  }
}

const noop = (_m: StepViewMode) => {}

function renderTrace(
  p: Partial<React.ComponentProps<typeof AgentDebugTrace>> = {},
) {
  return render(
    <AgentDebugTrace
      steps={p.steps ?? []}
      stepViewMode={p.stepViewMode ?? "summary"}
      onStepViewModeChange={p.onStepViewModeChange ?? noop}
      copyHeader={p.copyHeader}
    />,
  )
}

// ── Clipboard stub ───────────────────────────────────────────────────────────

let writeText: ReturnType<typeof vi.fn>

/**
 * Stub navigator.clipboard.writeText.
 *
 * IMPORTANT: `userEvent.setup()` installs its OWN navigator.clipboard during
 * setup, so this MUST be called AFTER userEvent.setup() in each copy test or
 * the component's writeText call lands on userEvent's stub instead of ours.
 * navigator.clipboard is also getter-only in jsdom, hence defineProperty.
 */
function installClipboard(impl?: () => Promise<void>) {
  writeText = vi.fn(impl ?? (() => Promise.resolve()))
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
    writable: true,
  })
}

beforeEach(() => {
  idSeq = 0
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ── Toolbar: filter chips + counts ───────────────────────────────────────────

describe("AgentDebugTrace - filter chip counts", () => {
  it("renders the five phase chips with their per-phase counts", () => {
    renderTrace({
      steps: [
        step({ phase: "think" }),
        step({ phase: "think" }),
        step({ phase: "act", action: { tool: "search", args: { q: "x" } } }),
        step({ phase: "observe", observation: "found it" }),
        step({ phase: "replan" }),
      ],
    })
    const think = screen.getByRole("button", { name: /Think/ })
    const act = screen.getByRole("button", { name: /^Act/ })
    const observe = screen.getByRole("button", { name: /Observe/ })
    const replan = screen.getByRole("button", { name: /Replan/ })
    const tool = screen.getByRole("button", { name: /Tool/ })
    expect(within(think).getByText("2")).toBeInTheDocument()
    expect(within(observe).getByText("1")).toBeInTheDocument()
    expect(within(replan).getByText("1")).toBeInTheDocument()
    // The single act step is a tool step → counts toward both act and tool.
    expect(within(act).getByText("1")).toBeInTheDocument()
    expect(within(tool).getByText("1")).toBeInTheDocument()
  })

  it("does not count a non-tool act step toward the tool chip", () => {
    renderTrace({
      steps: [
        // act with a non-object action → not a tool step
        step({ phase: "act", action: "bare string" }),
        // act with object action but no string tool → not a tool step
        step({ phase: "act", action: { args: { a: 1 } } }),
      ],
    })
    const act = screen.getByRole("button", { name: /^Act/ })
    const tool = screen.getByRole("button", { name: /Tool/ })
    expect(within(act).getByText("2")).toBeInTheDocument()
    expect(within(tool).getByText("0")).toBeInTheDocument()
  })
})

// ── Filtering by phase chip ──────────────────────────────────────────────────

describe("AgentDebugTrace - phase filtering", () => {
  it("shows all steps when no chip is active (empty active set)", () => {
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "observe", step_number: 2, observation: "obs" }),
      ],
    })
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
  })

  it("toggling a chip on filters the body to that phase, toggling off restores all", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "observe", step_number: 2, observation: "obs" }),
      ],
    })
    const think = screen.getByRole("button", { name: /Think/ })

    await user.click(think)
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.queryByText("#2")).not.toBeInTheDocument()

    await user.click(think)
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
  })

  it("the tool chip matches tool steps even though they are phase=act", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "act", step_number: 1, action: { tool: "search", args: { q: "x" } } }),
        step({ phase: "act", step_number: 2, action: "bare" }),
        step({ phase: "think", step_number: 3 }),
      ],
    })
    const tool = screen.getByRole("button", { name: /Tool/ })
    await user.click(tool)
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.queryByText("#2")).not.toBeInTheDocument()
    expect(screen.queryByText("#3")).not.toBeInTheDocument()
  })

  it("a non-tool act step still matches the act chip", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "act", step_number: 1, action: "bare" }),
        step({ phase: "think", step_number: 2 }),
      ],
    })
    await user.click(screen.getByRole("button", { name: /^Act/ }))
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.queryByText("#2")).not.toBeInTheDocument()
  })
})

// ── Errors-only toggle ───────────────────────────────────────────────────────

describe("AgentDebugTrace - errors-only", () => {
  // Two buttons share the "Errors only" name (the toolbar filter chip and the
  // right-side copy button); the chip is the first in DOM order.
  const errorsFilterChip = () => screen.getAllByRole("button", { name: /Errors only/ })[0]

  it("disables the errors-only filter chip when there are no errors", () => {
    renderTrace({ steps: [step({ phase: "think" })] })
    expect(errorsFilterChip()).toBeDisabled()
  })

  it("enables and filters to error rows when errors exist (error field OR failed status)", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "act", step_number: 2, error: "boom", action: "x" }),
        step({ phase: "observe", step_number: 3, status: "failed", observation: "bad" }),
      ],
    })
    const errBtn = errorsFilterChip()
    expect(errBtn).toBeEnabled()
    // count badge shows 2 (one via error, one via failed status)
    expect(within(errBtn).getByText("2")).toBeInTheDocument()

    await user.click(errBtn)
    expect(screen.queryByText("#1")).not.toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
    expect(screen.getByText("#3")).toBeInTheDocument()
  })

  it("renders the empty-filter message when errors-only matches nothing combined with a phase chip", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "act", step_number: 2, error: "boom", action: "x" }),
      ],
    })
    // Filter to think-only AND errors-only → the think step has no error.
    await user.click(screen.getByRole("button", { name: /Think/ }))
    await user.click(errorsFilterChip())
    expect(screen.getByText("No steps match the current filters.")).toBeInTheDocument()
  })
})

// ── Empty states ─────────────────────────────────────────────────────────────

describe("AgentDebugTrace - empty states", () => {
  it("renders the 'No steps yet.' empty state with zero steps", () => {
    renderTrace({ steps: [] })
    expect(screen.getByText("No steps yet.")).toBeInTheDocument()
    expect(screen.getByText("Live steps will appear here as the agent runs.")).toBeInTheDocument()
  })

  it("renders the no-match message when steps exist but a filter excludes them all", async () => {
    const user = userEvent.setup()
    renderTrace({ steps: [step({ phase: "think", step_number: 1 })] })
    await user.click(screen.getByRole("button", { name: /Observe/ }))
    expect(screen.getByText("No steps match the current filters.")).toBeInTheDocument()
    expect(screen.queryByText("No steps yet.")).not.toBeInTheDocument()
  })
})

// ── Flat body + error ring ───────────────────────────────────────────────────

describe("AgentDebugTrace - flat body", () => {
  it("renders each step as a StepCard in flat mode by default", () => {
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "observe", step_number: 2, observation: "result text" }),
      ],
    })
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
    expect(screen.getByText("result text")).toBeInTheDocument()
  })

  it("wraps an error/failed step in the red ring container", () => {
    const { container } = renderTrace({
      steps: [
        step({ phase: "act", step_number: 1, error: "kaboom", action: "x" }),
        step({ phase: "think", step_number: 2 }),
      ],
    })
    // The failed/error wrapper carries the ring-red-500/30 class.
    expect(container.querySelector(".ring-red-500\\/30")).not.toBeNull()
  })

  it("does not add the red ring to a clean step", () => {
    const { container } = renderTrace({ steps: [step({ phase: "think", step_number: 1 })] })
    expect(container.querySelector(".ring-red-500\\/30")).toBeNull()
  })
})

// ── Collapse repeats / grouping ──────────────────────────────────────────────

describe("AgentDebugTrace - collapse repeats", () => {
  it("renders a single-step run of a phase as a flat StepCard (no group header)", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "observe", step_number: 2, observation: "o" }),
      ],
    })
    await user.click(screen.getByRole("button", { name: "Collapse repeats" }))
    // Each phase appears once consecutively → no "× N consecutive" header.
    expect(screen.queryByText(/consecutive/)).not.toBeInTheDocument()
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
  })

  it("groups consecutive same-phase steps under a collapsible header", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "think", step_number: 2 }),
        step({ phase: "think", step_number: 3 }),
      ],
    })
    await user.click(screen.getByRole("button", { name: "Collapse repeats" }))
    expect(screen.getByText("×3 consecutive")).toBeInTheDocument()
    // Collapsed by default → individual step numbers are hidden.
    expect(screen.queryByText("#1")).not.toBeInTheDocument()

    // Expand the group → individual steps appear, chevron flips.
    await user.click(screen.getByRole("button", { name: /consecutive/ }))
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
    expect(screen.getByText("#3")).toBeInTheDocument()

    // Collapse again.
    await user.click(screen.getByRole("button", { name: /consecutive/ }))
    expect(screen.queryByText("#1")).not.toBeInTheDocument()
  })

  it("shows the failed-count badge on a group that contains failures", async () => {
    const user = userEvent.setup()
    const { container } = renderTrace({
      steps: [
        step({ phase: "act", step_number: 1, action: "x" }),
        step({ phase: "act", step_number: 2, action: "y", status: "failed" }),
        step({ phase: "act", step_number: 3, action: "z", error: "nope" }),
      ],
    })
    await user.click(screen.getByRole("button", { name: "Collapse repeats" }))
    expect(screen.getByText("×3 consecutive")).toBeInTheDocument()
    expect(screen.getByText("2 failed")).toBeInTheDocument()
    // The group container gets the red border tint when it has failures.
    expect(container.querySelector(".border-red-500\\/30")).not.toBeNull()
  })

  it("falls back to the Brain icon for a group of an unknown phase", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "final", step_number: 1 }),
        step({ phase: "final", step_number: 2 }),
      ],
    })
    await user.click(screen.getByRole("button", { name: "Collapse repeats" }))
    // The group header renders with the phase label "final" and a count.
    expect(screen.getByText("final")).toBeInTheDocument()
    expect(screen.getByText("×2 consecutive")).toBeInTheDocument()
  })

  it("only one group is open at a time (expandedGroup is a single id)", async () => {
    const user = userEvent.setup()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1 }),
        step({ phase: "think", step_number: 2 }),
        step({ phase: "observe", step_number: 3, observation: "a" }),
        step({ phase: "observe", step_number: 4, observation: "b" }),
      ],
    })
    await user.click(screen.getByRole("button", { name: "Collapse repeats" }))
    const headers = screen.getAllByText("×2 consecutive")
    expect(headers).toHaveLength(2)

    // Open the first (think) group.
    await user.click(headers[0])
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.queryByText("#3")).not.toBeInTheDocument()

    // Open the second (observe) group → the first closes.
    const headersAfter = screen.getAllByText("×2 consecutive")
    await user.click(headersAfter[1])
    expect(screen.getByText("#3")).toBeInTheDocument()
    expect(screen.queryByText("#1")).not.toBeInTheDocument()
  })
})

// ── Per-step view mode toggle ────────────────────────────────────────────────

describe("AgentDebugTrace - view mode toggle", () => {
  it("invokes onStepViewModeChange with the clicked mode", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    renderTrace({ steps: [step({ phase: "think" })], stepViewMode: "summary", onStepViewModeChange: onChange })

    await user.click(screen.getByRole("button", { name: "deep" }))
    expect(onChange).toHaveBeenCalledWith("deep")

    await user.click(screen.getByRole("button", { name: "summary" }))
    expect(onChange).toHaveBeenCalledWith("summary")
  })

  it("renders deep StepCard details when stepViewMode is deep", () => {
    renderTrace({
      steps: [
        step({ phase: "observe", step_number: 1, observation: "a long observation that the deep card surfaces" }),
      ],
      stepViewMode: "deep",
    })
    // Deep mode renders the "Output preview" label from StepCard.
    expect(screen.getByText("Output preview")).toBeInTheDocument()
  })

  it("highlights the active view-mode segment", () => {
    renderTrace({ steps: [step()], stepViewMode: "deep" })
    const deepBtn = screen.getByRole("button", { name: "deep" })
    expect(deepBtn.className).toContain("bg-zinc-700")
  })
})

// ── Copy handlers ────────────────────────────────────────────────────────────

describe("AgentDebugTrace - copy log / copy errors", () => {
  // The right-side "Errors only" copy button is the second button by that name
  // (the first is the toolbar filter chip).
  const copyErrorsBtn = () => screen.getAllByRole("button", { name: /Errors only/ })[1]

  it("copies the full step log and confirms with 'Copied log'", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1, thought: "I should search.", duration_ms: 1500 }),
        step({ phase: "act", step_number: 2, action: { tool: "search" }, status: "completed" }),
        step({ phase: "observe", step_number: 3, observation: "found 5 results" }),
        step({ phase: "act", step_number: 4, action: "x", error: "tool exploded" }),
      ],
    })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))

    expect(writeText).toHaveBeenCalledTimes(1)
    const text = writeText.mock.calls[0][0] as string
    expect(text).toContain("[1] think (completed) 1.5s")
    expect(text).toContain("thought: I should search.")
    expect(text).toContain('action: {"tool":"search"}')
    expect(text).toContain("observation: found 5 results")
    expect(text).toContain("error: tool exploded")

    // Confirmation label appears, then resets.
    expect(await screen.findByText("Copied log")).toBeInTheDocument()
  })

  it("prepends copyHeader and resets the confirmation after the timeout", async () => {
    // Real timers for the click + clipboard promise, then fake timers only to
    // drive the 1800ms reset deterministically (findByText needs real timers).
    const user = userEvent.setup()
    installClipboard()
    renderTrace({
      steps: [step({ phase: "think", step_number: 1, thought: "hi" })],
      copyHeader: "Run run-1 · model gpt · $0.01",
    })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())

    const text = writeText.mock.calls[0][0] as string
    expect(text.startsWith("Run run-1 · model gpt · $0.01")).toBe(true)
    expect(text).toContain("[1] think")

    // Confirmation shown (setCopied("all") in the resolved .then).
    expect(await screen.findByText("Copied log")).toBeInTheDocument()

    // The real 1800ms setTimeout resets it back to "Copy log". Give waitFor a
    // window wider than the reset so the timer branch is genuinely exercised.
    await waitFor(
      () => expect(screen.queryByText("Copied log")).not.toBeInTheDocument(),
      { timeout: 3000 },
    )
    expect(screen.getByText("Copy log")).toBeInTheDocument()
  })

  it("copies only error rows via the Errors-only copy button", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1, thought: "fine" }),
        step({ phase: "act", step_number: 2, action: "x", error: "boom" }),
        step({ phase: "observe", step_number: 3, status: "failed", observation: "bad" }),
      ],
    })
    await user.click(copyErrorsBtn())

    const text = writeText.mock.calls[0][0] as string
    expect(text).toContain("[2] act")
    expect(text).toContain("error: boom")
    expect(text).toContain("[3] observe (failed)")
    expect(text).not.toContain("[1] think")
    expect(await screen.findByText("Copied errors")).toBeInTheDocument()
  })

  it("disables the Errors-only copy button when there are no error rows", () => {
    renderTrace({ steps: [step({ phase: "think", step_number: 1 })] })
    expect(copyErrorsBtn()).toBeDisabled()
  })

  it("copies the run header alone when there are steps but no header text needed", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({ steps: [step({ phase: "think", step_number: 1, thought: "t" })], copyHeader: "HEADER" })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    const text = writeText.mock.calls[0][0] as string
    // header + step text joined by a blank line
    expect(text).toBe("HEADER\n\n[1] think (completed)\n  thought: t\n")
  })

  it("emits the zero-step fallback note when copying with no steps and a header", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({ steps: [], copyHeader: "Run failed early" })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    const text = writeText.mock.calls[0][0] as string
    expect(text).toContain("Run failed early")
    expect(text).toContain("(no steps recorded - run failed before the first step was persisted)")
  })

  it("emits only the fallback note when copying with no steps and no header", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({ steps: [] })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    const text = writeText.mock.calls[0][0] as string
    expect(text).toBe("(no steps recorded - run failed before the first step was persisted)")
  })

  it("swallows a clipboard rejection without crashing and shows no confirmation", async () => {
    const user = userEvent.setup()
    installClipboard(() => Promise.reject(new Error("denied")))
    renderTrace({ steps: [step({ phase: "think", step_number: 1, thought: "t" })] })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalled())
    // The .catch(() => {}) swallows the error → button stays "Copy log".
    await waitFor(() => expect(screen.getByText("Copy log")).toBeInTheDocument())
    expect(screen.queryByText("Copied log")).not.toBeInTheDocument()
  })

  it("includes a duration suffix only when duration_ms is non-null", async () => {
    const user = userEvent.setup()
    installClipboard()
    renderTrace({
      steps: [
        step({ phase: "think", step_number: 1, thought: "a", duration_ms: null }),
        step({ phase: "think", step_number: 2, thought: "b", duration_ms: 2500 }),
      ],
    })
    await user.click(screen.getByRole("button", { name: /Copy log/ }))
    const text = writeText.mock.calls[0][0] as string
    expect(text).toContain("[1] think (completed)\n")
    expect(text).toContain("[2] think (completed) 2.5s")
  })
})
