/**
 * AgentDefaultsPanel - full component coverage.
 *
 * AgentDefaultsPanel is a self-contained, collapsible settings card. Its only
 * I/O seam is `useAgentDefaults`, which persists to the browser's
 * localStorage. There is no router, no react-query, no fetch, and no ReactFlow
 * here - so we drive the REAL hook against jsdom's real localStorage and walk
 * every branch through user interaction.
 *
 * Branch surface we cover:
 *   - Collapsed header: the Settings icon + "Agent Defaults" title + the
 *     one-line summary built from `defaults` (steps · $cost · duration ·
 *     ≤parallel · mode-label), and the ChevronRight (closed) glyph.
 *   - Toggling open: the body appears, the ChevronDown (open) glyph shows, and
 *     a second click collapses it again (open → !open both directions).
 *   - The three numeric inputs (max steps / max cost / duration): default
 *     values, onChange wiring, and the hook's clamp on out-of-range entry.
 *   - The parallel sub-agents input: default value + clamp.
 *   - All three clarification-mode buttons (heavy / balanced / minimal): the
 *     MODE_META map iteration (label + blurb per mode), the active-tone branch
 *     vs. the inactive branch, and selecting each one updates the summary.
 *   - Reset: after edits, clicking "Reset to defaults" restores every field.
 *   - localStorage round-trip: edits persist to "agentDefaults.v1", and a
 *     fresh mount hydrates from a previously-stored value.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AgentDefaultsPanel } from "../AgentDefaultsPanel"
import { DEFAULT_AGENT_DEFAULTS } from "../../../hooks/useAgentDefaults"

const STORAGE_KEY = "agentDefaults.v1"

// ── localStorage reset between tests ─────────────────────────────────────────
// The panel reads/writes the REAL localStorage via useAgentDefaults, so each
// test starts from a clean slate (== app defaults).
beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Open the panel by clicking the header toggle, then return the user-event
 *  instance for further interaction. */
async function openPanel() {
  const user = userEvent.setup()
  render(<AgentDefaultsPanel />)
  await user.click(screen.getByRole("button", { name: /Agent Defaults/i }))
  return user
}

/** The three numeric defaults + the parallel input are all <input type=number>.
 *  Grab them in DOM order via their wrapping labels' text. */
function numberInputs(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll('input[type="number"]')) as HTMLInputElement[]
}

/** Set a controlled <input type=number> in a single onChange. The panel's
 *  hook clamps on each change, so per-keystroke typing fights the controlled
 *  value; one change event matches a real paste/commit and exercises the same
 *  clamp branch. */
function setNumber(input: HTMLInputElement, value: string) {
  fireEvent.change(input, { target: { value } })
}

// ── Collapsed header ─────────────────────────────────────────────────────────

describe("AgentDefaultsPanel - collapsed header", () => {
  it("renders the title and stays collapsed by default", () => {
    render(<AgentDefaultsPanel />)
    expect(screen.getByText("Agent Defaults")).toBeInTheDocument()
    // Body copy only renders when open.
    expect(screen.queryByText(/These defaults apply to new runs/)).not.toBeInTheDocument()
    // No number inputs visible while collapsed.
    expect(numberInputs()).toHaveLength(0)
  })

  it("renders the one-line summary built from the current defaults", () => {
    render(<AgentDefaultsPanel />)
    // 50 steps · $5.00 · 60m · ≤2 parallel · Heavy human-in-loop
    expect(
      screen.getByText(
        `${DEFAULT_AGENT_DEFAULTS.maxSteps} steps · $${DEFAULT_AGENT_DEFAULTS.maxCost.toFixed(2)} · ${DEFAULT_AGENT_DEFAULTS.maxDurationMin}m · ≤${DEFAULT_AGENT_DEFAULTS.maxParallelSubAgents} parallel · Heavy human-in-loop`,
      ),
    ).toBeInTheDocument()
  })

  it("hydrates the summary from a previously-stored value", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        maxSteps: 120,
        maxCost: 12.5,
        maxDurationMin: 90,
        clarificationMode: "minimal",
        maxParallelSubAgents: 6,
      }),
    )
    render(<AgentDefaultsPanel />)
    expect(screen.getByText("120 steps · $12.50 · 90m · ≤6 parallel · Minimal")).toBeInTheDocument()
  })
})

// ── Open / collapse toggle ───────────────────────────────────────────────────

describe("AgentDefaultsPanel - open/collapse", () => {
  it("expands the body when the header is clicked", async () => {
    await openPanel()
    expect(screen.getByText(/These defaults apply to new runs/)).toBeInTheDocument()
    // Field labels appear.
    expect(screen.getByText("Default max steps")).toBeInTheDocument()
    expect(screen.getByText("Default max cost ($)")).toBeInTheDocument()
    expect(screen.getByText("Default duration (min)")).toBeInTheDocument()
    expect(screen.getByText(/Max parallel sub-agents/)).toBeInTheDocument()
    expect(screen.getByText("Clarification mode")).toBeInTheDocument()
    expect(numberInputs()).toHaveLength(4)
  })

  it("collapses again on a second header click", async () => {
    const user = await openPanel()
    expect(screen.getByText(/These defaults apply to new runs/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Agent Defaults/i }))
    await waitFor(() =>
      expect(screen.queryByText(/These defaults apply to new runs/)).not.toBeInTheDocument(),
    )
    expect(numberInputs()).toHaveLength(0)
  })
})

// ── Numeric inputs: defaults + onChange + clamp ──────────────────────────────

describe("AgentDefaultsPanel - numeric inputs", () => {
  it("shows the default numeric values when open", async () => {
    await openPanel()
    const [steps, cost, duration, parallel] = numberInputs()
    expect(steps.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxSteps))
    expect(cost.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxCost))
    expect(duration.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxDurationMin))
    expect(parallel.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxParallelSubAgents))
  })

  it("updates max steps and reflects it in the persisted summary", async () => {
    await openPanel()
    const [steps] = numberInputs()
    setNumber(steps, "200")
    expect(steps.value).toBe("200")
    // Header summary (rendered above the body) updates live.
    expect(screen.getByText(/^200 steps · /)).toBeInTheDocument()
    // And it round-trips to localStorage.
    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).maxSteps).toBe(200),
    )
  })

  it("clamps a too-large max steps to the hook ceiling (500)", async () => {
    await openPanel()
    const [steps] = numberInputs()
    setNumber(steps, "9999")
    await waitFor(() => expect(steps.value).toBe("500"))
    expect(screen.getByText(/^500 steps · /)).toBeInTheDocument()
  })

  it("clamps a too-small max steps to the hook floor (1)", async () => {
    await openPanel()
    const [steps] = numberInputs()
    setNumber(steps, "0")
    await waitFor(() => expect(steps.value).toBe("1"))
  })

  it("floors a fractional max steps via parseInt", async () => {
    await openPanel()
    const [steps] = numberInputs()
    setNumber(steps, "42.9")
    await waitFor(() => expect(steps.value).toBe("42"))
  })

  it("updates max cost via parseFloat and clamps above the ceiling (50)", async () => {
    await openPanel()
    const cost = numberInputs()[1]
    setNumber(cost, "999")
    await waitFor(() => expect(cost.value).toBe("50"))
    expect(screen.getByText(/· \$50\.00 ·/)).toBeInTheDocument()
  })

  it("accepts a fractional max cost", async () => {
    await openPanel()
    const cost = numberInputs()[1]
    setNumber(cost, "3.25")
    await waitFor(() => expect(cost.value).toBe("3.25"))
    expect(screen.getByText(/· \$3\.25 ·/)).toBeInTheDocument()
  })

  it("updates duration and clamps below the floor (5)", async () => {
    await openPanel()
    const duration = numberInputs()[2]
    setNumber(duration, "1")
    await waitFor(() => expect(duration.value).toBe("5"))
    expect(screen.getByText(/· 5m ·/)).toBeInTheDocument()
  })

  it("updates the parallel sub-agents ceiling and clamps above 8", async () => {
    await openPanel()
    const parallel = numberInputs()[3]
    setNumber(parallel, "20")
    await waitFor(() => expect(parallel.value).toBe("8"))
    expect(screen.getByText(/· ≤8 parallel ·/)).toBeInTheDocument()
  })
})

// ── Clarification mode buttons ───────────────────────────────────────────────

describe("AgentDefaultsPanel - clarification mode", () => {
  it("renders all three modes with label and blurb", async () => {
    await openPanel()
    expect(screen.getByText("Heavy human-in-loop")).toBeInTheDocument()
    expect(screen.getByText("Balanced")).toBeInTheDocument()
    expect(screen.getByText("Minimal")).toBeInTheDocument()
    expect(screen.getByText(/Always asks 1-3 multiple-choice questions/)).toBeInTheDocument()
    expect(screen.getByText(/Asks before research only when the request is ambiguous/)).toBeInTheDocument()
    expect(screen.getByText(/Asks only when the run is blocked, unsafe/)).toBeInTheDocument()
  })

  it("marks the default mode (heavy) active and the others inactive", async () => {
    await openPanel()
    const heavyBtn = screen.getByText("Heavy human-in-loop").closest("button") as HTMLElement
    const balancedBtn = screen.getByText("Balanced").closest("button") as HTMLElement
    // Active tone for heavy carries the purple accent classes.
    expect(heavyBtn.className).toContain("purple")
    // Inactive buttons carry the neutral zinc border (not the accent tone).
    expect(balancedBtn.className).toContain("border-zinc-800")
    expect(balancedBtn.className).not.toContain("blue-500/40")
  })

  it("selecting Balanced activates its tone and updates the summary", async () => {
    const user = await openPanel()
    const balancedBtn = screen.getByText("Balanced").closest("button") as HTMLElement
    await user.click(balancedBtn)
    await waitFor(() => expect(balancedBtn.className).toContain("blue-500/40"))
    expect(screen.getByText(/· Balanced$/)).toBeInTheDocument()
    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).clarificationMode).toBe("balanced"),
    )
  })

  it("selecting Minimal activates its emerald tone and updates the summary", async () => {
    const user = await openPanel()
    const minimalBtn = screen.getByText("Minimal").closest("button") as HTMLElement
    await user.click(minimalBtn)
    await waitFor(() => expect(minimalBtn.className).toContain("emerald-500/40"))
    expect(screen.getByText(/· Minimal$/)).toBeInTheDocument()
  })

  it("re-selecting Heavy after a switch restores the purple tone", async () => {
    const user = await openPanel()
    const heavyBtn = screen.getByText("Heavy human-in-loop").closest("button") as HTMLElement
    const minimalBtn = screen.getByText("Minimal").closest("button") as HTMLElement
    await user.click(minimalBtn)
    await waitFor(() => expect(minimalBtn.className).toContain("emerald-500/40"))
    await user.click(heavyBtn)
    await waitFor(() => expect(heavyBtn.className).toContain("purple"))
    expect(screen.getByText(/· Heavy human-in-loop$/)).toBeInTheDocument()
  })
})

// ── Reset ─────────────────────────────────────────────────────────────────────

describe("AgentDefaultsPanel - reset", () => {
  it("restores every field to the app defaults after edits", async () => {
    const user = await openPanel()
    const [steps, cost] = numberInputs()

    // Mutate a bit of everything.
    setNumber(steps, "300")
    setNumber(cost, "10")
    await user.click(screen.getByText("Minimal").closest("button") as HTMLElement)
    await waitFor(() => expect(numberInputs()[0].value).toBe("300"))

    // Reset.
    await user.click(screen.getByRole("button", { name: /Reset to defaults/i }))

    await waitFor(() => {
      const [s, c, d, p] = numberInputs()
      expect(s.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxSteps))
      expect(c.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxCost))
      expect(d.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxDurationMin))
      expect(p.value).toBe(String(DEFAULT_AGENT_DEFAULTS.maxParallelSubAgents))
    })
    // Heavy is the default mode again.
    const heavyBtn = screen.getByText("Heavy human-in-loop").closest("button") as HTMLElement
    expect(heavyBtn.className).toContain("purple")
    await waitFor(() =>
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).maxSteps).toBe(
        DEFAULT_AGENT_DEFAULTS.maxSteps,
      ),
    )
  })

  it("keeps the reset control reachable within the footer row", async () => {
    await openPanel()
    expect(
      screen.getByText("Stored locally in this browser. Backend sync coming."),
    ).toBeInTheDocument()
    const resetBtn = screen.getByRole("button", { name: /Reset to defaults/i })
    expect(within(resetBtn).getByText("Reset to defaults")).toBeInTheDocument()
  })
})
