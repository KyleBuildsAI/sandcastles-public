/**
 * ActivityFeed - right-pane activity stream (§A.5).
 *
 * The component is a self-contained, pure-presentational React component:
 * no router, no react-query, no fetch, no context. Its only state is the
 * `expanded` boolean toggled from the header button and the inline
 * "N earlier entries" affordance. We therefore render it directly (no
 * provider wrapper needed) and drive every branch:
 *
 *   - empty state ("No activity yet.")
 *   - collapsed view caps to the newest COLLAPSED_LIMIT (5) entries, newest
 *     window taken from the tail via slice(-5)
 *   - the "N earlier entries" button: hidden when nothing is clipped, shown
 *     when entries overflow, singular vs plural copy at hidden === 1
 *   - expand/collapse toggling from the header button AND from the inline
 *     "earlier entries" button (both set expanded), with the chevron/label
 *     swap (expand → collapse)
 *   - level colour classes: info (zinc), warn (orange), error (red)
 *   - the duration/cost meta row: shown only when either field is present,
 *     duration formatted as seconds, cost shown only when defined AND > 0
 *     (a 0 / negative cost is suppressed)
 *
 * Vitest + @testing-library/react in jsdom (per vitest.config.ts).
 * Extensionless import to match the project idiom. Timestamps render via
 * `new Date(...).toLocaleTimeString()`, which is locale/timezone dependent,
 * so we assert on structure/agent/action rather than the exact clock string.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import ActivityFeed from "../ActivityFeed"
import type { ActivityEntry } from "../types"

// ── Fixtures ────────────────────────────────────────────────────────────────

let seq = 0
function entry(over: Partial<ActivityEntry> = {}): ActivityEntry {
  seq += 1
  return {
    id: `e${seq}`,
    timestamp: "2026-01-01T08:00:00.000Z",
    agent: "planner",
    action: "drafted the plan",
    level: "info",
    ...over,
  }
}

/** Build N sequential entries with distinguishable actions. */
function entries(count: number, over: Partial<ActivityEntry> = {}): ActivityEntry[] {
  return Array.from({ length: count }, (_, index) =>
    entry({ id: `n${index}`, action: `action #${index}`, ...over }),
  )
}

/**
 * The header toggle and the inline "earlier entries" affordance are both
 * buttons whose accessible name contains the word "expand" (the inline copy
 * is "… (click to expand)"). Disambiguate by matching the header button's
 * exact label - "expand" or "collapse" - with surrounding whitespace from the
 * chevron glyph, but nothing more.
 */
function headerToggle(): HTMLElement {
  return screen.getByRole("button", { name: /^(expand|collapse)$/ })
}

beforeEach(() => {
  seq = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Empty state ───────────────────────────────────────────────────────────

describe("ActivityFeed - empty state", () => {
  it("renders the 'No activity yet.' placeholder when there are no entries", () => {
    render(<ActivityFeed entries={[]} />)
    expect(screen.getByText("No activity yet.")).toBeInTheDocument()
  })

  it("still renders the header and an 'expand' affordance when empty", () => {
    render(<ActivityFeed entries={[]} />)
    expect(screen.getByText("Activity feed")).toBeInTheDocument()
    // Only the header toggle exists when empty (no inline overflow button).
    expect(headerToggle()).toBeInTheDocument()
    expect(headerToggle()).toHaveTextContent("expand")
  })

  it("does not show the 'earlier entries' affordance when empty", () => {
    render(<ActivityFeed entries={[]} />)
    expect(screen.queryByText(/earlier/i)).not.toBeInTheDocument()
  })
})

// ── Collapsed window (newest COLLAPSED_LIMIT) ───────────────────────────────

describe("ActivityFeed - collapsed window", () => {
  it("shows all entries with no overflow affordance when count <= 5", () => {
    render(<ActivityFeed entries={entries(5)} />)
    for (let index = 0; index < 5; index += 1) {
      expect(screen.getByText(`action #${index}`)).toBeInTheDocument()
    }
    expect(screen.queryByText("No activity yet.")).not.toBeInTheDocument()
    expect(screen.queryByText(/earlier/i)).not.toBeInTheDocument()
  })

  it("caps the collapsed view to the newest 5 entries (tail window)", () => {
    // 8 entries → collapsed shows the last 5 (#3..#7); #0..#2 are clipped.
    render(<ActivityFeed entries={entries(8)} />)
    expect(screen.queryByText("action #0")).not.toBeInTheDocument()
    expect(screen.queryByText("action #1")).not.toBeInTheDocument()
    expect(screen.queryByText("action #2")).not.toBeInTheDocument()
    expect(screen.getByText("action #3")).toBeInTheDocument()
    expect(screen.getByText("action #7")).toBeInTheDocument()
  })

  it("shows a plural 'earlier entries' button reflecting the clipped count", () => {
    render(<ActivityFeed entries={entries(8)} />)
    // 8 - 5 = 3 hidden → plural copy.
    expect(screen.getByText(/3 earlier entries \(click to expand\)/)).toBeInTheDocument()
  })

  it("uses the singular 'entry' copy when exactly one entry is clipped", () => {
    render(<ActivityFeed entries={entries(6)} />)
    // 6 - 5 = 1 hidden → singular copy.
    expect(screen.getByText(/1 earlier entry \(click to expand\)/)).toBeInTheDocument()
    expect(screen.queryByText(/earlier entries/)).not.toBeInTheDocument()
  })
})

// ── Expand / collapse toggling ──────────────────────────────────────────────

describe("ActivityFeed - expand/collapse", () => {
  it("expands via the header button, revealing all entries and the collapse label", async () => {
    const user = userEvent.setup()
    render(<ActivityFeed entries={entries(8)} />)

    // Starts collapsed: chevron-labelled "expand", first entries clipped.
    expect(headerToggle()).toHaveTextContent("expand")
    expect(screen.queryByText("action #0")).not.toBeInTheDocument()

    await user.click(headerToggle())

    // Now expanded: every entry is visible, the overflow affordance is gone,
    // and the header button flips to "collapse".
    expect(screen.getByText("action #0")).toBeInTheDocument()
    expect(screen.getByText("action #7")).toBeInTheDocument()
    expect(screen.queryByText(/earlier/i)).not.toBeInTheDocument()
    expect(headerToggle()).toHaveTextContent("collapse")
  })

  it("collapses again when the header toggle is clicked a second time", async () => {
    const user = userEvent.setup()
    render(<ActivityFeed entries={entries(8)} />)

    await user.click(headerToggle())
    expect(screen.getByText("action #0")).toBeInTheDocument()

    await user.click(headerToggle())
    // Back to the clipped tail window with the overflow affordance restored.
    expect(screen.queryByText("action #0")).not.toBeInTheDocument()
    expect(screen.getByText(/3 earlier entries/)).toBeInTheDocument()
    expect(headerToggle()).toHaveTextContent("expand")
  })

  it("expands via the inline 'earlier entries' button", async () => {
    const user = userEvent.setup()
    render(<ActivityFeed entries={entries(8)} />)

    await user.click(screen.getByText(/3 earlier entries \(click to expand\)/))

    expect(screen.getByText("action #0")).toBeInTheDocument()
    expect(screen.getByText("action #7")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /collapse/i })).toBeInTheDocument()
    expect(screen.queryByText(/earlier/i)).not.toBeInTheDocument()
  })

  it("hides the inline affordance once expanded so there is no clipped count", async () => {
    const user = userEvent.setup()
    render(<ActivityFeed entries={entries(6)} />)

    expect(screen.getByText(/1 earlier entry/)).toBeInTheDocument()
    await user.click(screen.getByText(/1 earlier entry/))
    expect(screen.queryByText(/earlier/i)).not.toBeInTheDocument()
  })
})

// ── Level colour classes ────────────────────────────────────────────────────

describe("ActivityFeed - level styling", () => {
  it("applies the info (zinc) class for level:'info'", () => {
    render(<ActivityFeed entries={[entry({ action: "info row", level: "info" })]} />)
    const row = screen.getByText("info row").closest("div")?.parentElement as HTMLElement
    expect(row.className).toContain("bg-zinc-800/40")
    expect(row.className).toContain("text-zinc-300")
  })

  it("applies the warn (orange) class for level:'warn'", () => {
    render(<ActivityFeed entries={[entry({ action: "warn row", level: "warn" })]} />)
    const row = screen.getByText("warn row").closest("div")?.parentElement as HTMLElement
    expect(row.className).toContain("bg-orange-500/10")
    expect(row.className).toContain("text-orange-300")
  })

  it("applies the error (red) class for level:'error'", () => {
    render(<ActivityFeed entries={[entry({ action: "error row", level: "error" })]} />)
    const row = screen.getByText("error row").closest("div")?.parentElement as HTMLElement
    expect(row.className).toContain("bg-red-500/10")
    expect(row.className).toContain("text-red-300")
  })

  it("renders the agent name and action text for each row", () => {
    render(<ActivityFeed entries={[entry({ agent: "researcher", action: "searched the web" })]} />)
    expect(screen.getByText("researcher")).toBeInTheDocument()
    expect(screen.getByText("searched the web")).toBeInTheDocument()
  })

  it("renders a localized time string for the entry timestamp", () => {
    render(<ActivityFeed entries={[entry({ timestamp: "2026-01-01T08:00:00.000Z", action: "ts row" })]} />)
    const expected = new Date("2026-01-01T08:00:00.000Z").toLocaleTimeString()
    expect(screen.getByText(expected)).toBeInTheDocument()
  })
})

// ── Duration / cost meta row ────────────────────────────────────────────────

describe("ActivityFeed - duration/cost meta", () => {
  it("omits the meta row entirely when neither duration nor cost is set", () => {
    render(<ActivityFeed entries={[entry({ action: "bare row" })]} />)
    expect(screen.queryByText(/s$/)).not.toBeInTheDocument()
    expect(screen.queryByText(/^\$/)).not.toBeInTheDocument()
  })

  it("renders the duration in seconds with two decimals", () => {
    render(<ActivityFeed entries={[entry({ action: "timed", duration_ms: 1500 })]} />)
    // 1500ms / 1000 = 1.50s
    expect(screen.getByText("1.50s")).toBeInTheDocument()
  })

  it("renders a zero-duration meta when duration_ms is 0 (defined, not undefined)", () => {
    render(<ActivityFeed entries={[entry({ action: "instant", duration_ms: 0 })]} />)
    expect(screen.getByText("0.00s")).toBeInTheDocument()
  })

  it("renders the cost with four decimals when cost_usd > 0", () => {
    render(<ActivityFeed entries={[entry({ action: "billed", cost_usd: 0.1234 })]} />)
    expect(screen.getByText("$0.1234")).toBeInTheDocument()
  })

  it("shows the meta row but suppresses the cost label when cost_usd is exactly 0", () => {
    render(<ActivityFeed entries={[entry({ action: "free", duration_ms: 500, cost_usd: 0 })]} />)
    // Meta row exists for the duration, but the > 0 guard hides the cost.
    expect(screen.getByText("0.50s")).toBeInTheDocument()
    expect(screen.queryByText(/^\$/)).not.toBeInTheDocument()
  })

  it("renders the cost meta even when duration is absent (cost-only branch)", () => {
    render(<ActivityFeed entries={[entry({ action: "cost only", cost_usd: 2.5 })]} />)
    expect(screen.getByText("$2.5000")).toBeInTheDocument()
    expect(screen.queryByText(/s$/)).not.toBeInTheDocument()
  })

  it("renders both duration and cost together when both are present and cost > 0", () => {
    render(<ActivityFeed entries={[entry({ action: "both", duration_ms: 3210, cost_usd: 0.05 })]} />)
    const meta = screen.getByText("3.21s").closest("div") as HTMLElement
    expect(within(meta).getByText("3.21s")).toBeInTheDocument()
    expect(within(meta).getByText("$0.0500")).toBeInTheDocument()
  })
})

// ── Smoke: a realistic mixed feed renders without error ─────────────────────

describe("ActivityFeed - mixed feed smoke", () => {
  it("renders a heterogeneous feed (levels + meta) and toggles cleanly", async () => {
    const user = userEvent.setup()
    const feed: ActivityEntry[] = [
      entry({ id: "a", agent: "planner", action: "planned", level: "info", duration_ms: 800 }),
      entry({ id: "b", agent: "worker", action: "retried fetch", level: "warn", duration_ms: 1200, cost_usd: 0.01 }),
      entry({ id: "c", agent: "worker", action: "tool failed", level: "error" }),
      entry({ id: "d", agent: "summarizer", action: "summarized", level: "info", cost_usd: 0 }),
      entry({ id: "e", agent: "planner", action: "replanned", level: "info" }),
      entry({ id: "f", agent: "worker", action: "ran command", level: "info", duration_ms: 5000, cost_usd: 0.25 }),
    ]
    render(<ActivityFeed entries={feed} />)

    // Collapsed: oldest entry "a/planned" is clipped (6 entries, window = 5).
    expect(screen.queryByText("planned")).not.toBeInTheDocument()
    expect(screen.getByText(/1 earlier entry/)).toBeInTheDocument()

    await act(async () => {
      await user.click(screen.getByText(/1 earlier entry/))
    })

    await waitFor(() => expect(screen.getByText("planned")).toBeInTheDocument())
    expect(screen.getByText("tool failed")).toBeInTheDocument()
    expect(screen.getByText("$0.2500")).toBeInTheDocument()
    expect(screen.getByText("5.00s")).toBeInTheDocument()
  })
})
