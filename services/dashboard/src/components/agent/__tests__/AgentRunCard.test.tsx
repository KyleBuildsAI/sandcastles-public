/**
 * AgentRunCard - presentational component coverage.
 *
 * AgentRunCard is a pure, props-only React component: no router, no
 * react-query, no fetch, no context. It maps an `AgentProgress` view-model
 * (+ a few optional caps/elapsed/paused props) onto a four-band card. So
 * these tests are render-and-assert: build realistic AgentProgress fixtures
 * and walk every branch.
 *
 * Branch surface we cover:
 *   - All six STATUS_TONE variants (running / completed / failed / waiting /
 *     needs_input / blocked) → status chip label + the ThinkingOrb animated
 *     vs. static path + the running-only scanning sheen + progress shimmer.
 *   - "Up next" pill (nextAction AND status==="running") incl. its negatives.
 *   - Progress shimmer overlay gate (running AND 0 < pct < 100), and its
 *     boundaries (pct 0, pct 100).
 *   - blockerMessage present / absent.
 *   - Run-story band: each of understood/checked/found/now/next lines + the
 *     all-empty case where the whole band is omitted; the `now` accent line.
 *   - Milestones band: completedMilestones (slice(-4) - only the last four),
 *     with / without a detail suffix, currentMilestone present / absent (incl.
 *     its detail), and the all-empty case where the band is omitted.
 *   - capStopReason banner: "steps" / "cost" / "time" / null.
 *   - caps → "X / Y" limit rendering for steps + cost; the time-limit
 *     formatDurationShort branches (>=1h exact, >=1h with minutes, <1h).
 *   - liveElapsed override vs. progress.metrics.elapsed fallback.
 *   - isPaused → "Elapsed (paused)" label + amber value tint.
 *   - shortNum branches (>=1M, >=1k, <1k) via the Tokens tile + its tooltip.
 *   - The re-exported ThinkingOrb rendered standalone.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { AgentRunCard, ThinkingOrb } from "../AgentRunCard"
import type { AgentProgress, Milestone } from "../../../lib/agent-progress"

// ── Fixtures ─────────────────────────────────────────────────────────────

function milestone(over: Partial<Milestone> = {}): Milestone {
  return {
    id: "m-1",
    stage: "researching",
    label: "Searching the web",
    status: "completed",
    stepIds: ["s1"],
    counts: {},
    ...over,
  }
}

/** A fully-populated, no-op-everywhere AgentProgress. Each test overrides
 *  exactly the fields it exercises so the assertions stay focused. */
function progress(over: Partial<AgentProgress> = {}): AgentProgress {
  return {
    status: "running",
    progressPct: 42,
    currentStage: "researching",
    currentStageLabel: "Researching",
    activitySummary: "Searching for useful sources.",
    completedMilestones: [],
    currentMilestone: null,
    upcomingMilestones: [],
    nextAction: "",
    blockerMessage: null,
    metrics: {
      steps: 7,
      cost: 0.1234,
      tokensIn: 1200,
      tokensOut: 800,
      elapsed: "3m 12s",
    },
    rawCounts: { think: 0, act: 0, observe: 0, replan: 0, error: 0, tool: 0, total: 0 },
    story: { understood: null, checked: null, found: null, now: null, next: null },
    ...over,
  }
}

const BASE_PROPS = {
  agentName: "Sentinel",
  taskTitle: "Audit the storage pool",
}

function renderCard(p: Partial<React.ComponentProps<typeof AgentRunCard>> = {}) {
  return render(<AgentRunCard {...BASE_PROPS} progress={progress()} {...p} />)
}

// ── Header + root ──────────────────────────────────────────────────────────

describe("AgentRunCard - header", () => {
  it("renders the agent name and the 'Agent run' eyebrow", () => {
    renderCard()
    expect(screen.getByRole("heading", { level: 2, name: "Sentinel" })).toBeInTheDocument()
    expect(screen.getByText("Agent run")).toBeInTheDocument()
  })

  it("exposes an accessible label that combines agent name and task title", () => {
    renderCard()
    expect(
      screen.getByLabelText("Agent Sentinel working on: Audit the storage pool"),
    ).toBeInTheDocument()
  })

  it("renders the activity summary and current stage label in the hero band", () => {
    renderCard({ progress: progress({ activitySummary: "Drafting the answer.", currentStageLabel: "Synthesizing answer" }) })
    expect(screen.getByText("Drafting the answer.")).toBeInTheDocument()
    expect(screen.getByText("Synthesizing answer")).toBeInTheDocument()
  })
})

// ── Status tone variants ─────────────────────────────────────────────────────

describe("AgentRunCard - status chips", () => {
  const cases: Array<[AgentProgress["status"], string]> = [
    ["running", "Running"],
    ["completed", "Completed"],
    ["failed", "Failed"],
    ["waiting", "Paused"],
    ["needs_input", "Needs input"],
    ["blocked", "Blocked"],
  ]

  it.each(cases)("status %s renders the %s chip label", (status, label) => {
    renderCard({ progress: progress({ status }) })
    expect(screen.getByText(label)).toBeInTheDocument()
  })
})

// ── Scanning sheen (running-only) ───────────────────────────────────────────

describe("AgentRunCard - running sheen", () => {
  it("injects the shimmer keyframes only while running", () => {
    const { container } = renderCard({ progress: progress({ status: "running" }) })
    expect(container.querySelector("style")).not.toBeNull()
    expect(container.querySelector("style")?.textContent).toContain("@keyframes shimmer")
  })

  it("omits the shimmer sheen on a terminal status", () => {
    const { container } = renderCard({ progress: progress({ status: "completed" }) })
    expect(container.querySelector("style")).toBeNull()
  })
})

// ── ThinkingOrb animation gating (rendered through the card) ─────────────────

describe("ThinkingOrb (via card)", () => {
  it("animates the orb on running", () => {
    const { container } = renderCard({ progress: progress({ status: "running" }) })
    expect(container.querySelector(".animate-pulse")).not.toBeNull()
    expect(container.innerHTML).toContain("animate-[spin_8s_linear_infinite]")
  })

  it("animates the orb on needs_input (also a 'live' state)", () => {
    const { container } = renderCard({ progress: progress({ status: "needs_input" }) })
    expect(container.innerHTML).toContain("animate-[spin_8s_linear_infinite]")
  })

  it("does not spin the orb on a terminal status", () => {
    const { container } = renderCard({ progress: progress({ status: "completed" }) })
    expect(container.innerHTML).not.toContain("animate-[spin_8s_linear_infinite]")
  })
})

// ── ThinkingOrb rendered standalone (the re-export) ──────────────────────────

describe("ThinkingOrb - standalone export", () => {
  it("renders a static orb for a terminal tone", () => {
    // tone shape mirrors STATUS_TONE entries; only the class strings matter.
    const tone = {
      dot: "bg-emerald-400", ring: "ring-emerald-500/25", chipBg: "x", chipText: "y", label: "Completed",
      orbCore: "from-emerald-300 to-emerald-500", orbHalo: "bg-emerald-500/15",
      barFrom: "from-emerald-500", barTo: "to-emerald-400",
    }
    const { container } = render(<ThinkingOrb status="completed" tone={tone} />)
    expect(container.querySelector(".rounded-full")).not.toBeNull()
    expect(container.innerHTML).not.toContain("animate-[spin_8s_linear_infinite]")
  })

  it("renders an animated orb for a live tone", () => {
    const tone = {
      dot: "bg-blue-400", ring: "ring-blue-500/30", chipBg: "x", chipText: "y", label: "Running",
      orbCore: "from-blue-400 via-indigo-400 to-violet-500", orbHalo: "bg-blue-500/30",
      barFrom: "from-blue-500", barTo: "to-violet-500",
    }
    const { container } = render(<ThinkingOrb status="running" tone={tone} />)
    expect(container.innerHTML).toContain("animate-[spin_8s_linear_infinite]")
  })
})

// ── "Up next" pill ──────────────────────────────────────────────────────────

describe("AgentRunCard - up-next pill", () => {
  it("shows the next action while running", () => {
    renderCard({ progress: progress({ status: "running", nextAction: "Review and filter what was found" }) })
    expect(screen.getByText("Up next:")).toBeInTheDocument()
    expect(screen.getByText("Review and filter what was found")).toBeInTheDocument()
  })

  it("hides the next action when there is none", () => {
    renderCard({ progress: progress({ status: "running", nextAction: "" }) })
    expect(screen.queryByText("Up next:")).not.toBeInTheDocument()
  })

  it("hides the next action when the run is not running, even if nextAction is set", () => {
    renderCard({ progress: progress({ status: "completed", nextAction: "Wrap up" }) })
    expect(screen.queryByText("Up next:")).not.toBeInTheDocument()
  })
})

// ── Progress bar + shimmer overlay gate ──────────────────────────────────────

describe("AgentRunCard - progress bar", () => {
  it("renders the progress percentage and sets the bar width", () => {
    const { container } = renderCard({ progress: progress({ progressPct: 64 }) })
    expect(screen.getByText("64%")).toBeInTheDocument()
    const filled = container.querySelector('[style*="width: 64%"]')
    expect(filled).not.toBeNull()
  })

  it("shows the running shimmer overlay for an in-flight bar (0 < pct < 100)", () => {
    const { container } = renderCard({ progress: progress({ status: "running", progressPct: 50 }) })
    // The overlay is the absolutely-positioned via-white/20 pulse layer.
    expect(container.querySelector(".via-white\\/20")).not.toBeNull()
  })

  it("omits the shimmer overlay at 0%", () => {
    const { container } = renderCard({ progress: progress({ status: "running", progressPct: 0 }) })
    expect(container.querySelector(".via-white\\/20")).toBeNull()
  })

  it("omits the shimmer overlay at 100%", () => {
    const { container } = renderCard({ progress: progress({ status: "running", progressPct: 100 }) })
    expect(container.querySelector(".via-white\\/20")).toBeNull()
  })

  it("omits the shimmer overlay when not running even mid-progress", () => {
    const { container } = renderCard({ progress: progress({ status: "waiting", progressPct: 50 }) })
    expect(container.querySelector(".via-white\\/20")).toBeNull()
  })
})

// ── Blocker panel ────────────────────────────────────────────────────────────

describe("AgentRunCard - blocker panel", () => {
  it("renders the blocker message when present", () => {
    renderCard({ progress: progress({ blockerMessage: "Needs your API key to continue." }) })
    expect(screen.getByText("Needs your API key to continue.")).toBeInTheDocument()
  })

  it("omits the blocker panel when there is no message", () => {
    renderCard({ progress: progress({ blockerMessage: null }) })
    expect(screen.queryByText("Needs your API key to continue.")).not.toBeInTheDocument()
  })
})

// ── Run-story band ───────────────────────────────────────────────────────────

describe("AgentRunCard - run story", () => {
  it("renders every story line that is present", () => {
    renderCard({
      progress: progress({
        story: {
          understood: "Read the request and pulled out the key constraints.",
          checked: "Ran 3 searches and reviewed 2 sources.",
          found: "Wrapped up 2 of 4 plan items so far.",
          now: "Drafting the answer.",
          next: "Polish and deliver",
        },
      }),
    })
    expect(screen.getByText("Run story")).toBeInTheDocument()
    expect(screen.getByText("Understood")).toBeInTheDocument()
    expect(screen.getByText("Read the request and pulled out the key constraints.")).toBeInTheDocument()
    expect(screen.getByText("Checked")).toBeInTheDocument()
    expect(screen.getByText("Ran 3 searches and reviewed 2 sources.")).toBeInTheDocument()
    expect(screen.getByText("Found")).toBeInTheDocument()
    expect(screen.getByText("Wrapped up 2 of 4 plan items so far.")).toBeInTheDocument()
    expect(screen.getByText("Now")).toBeInTheDocument()
    expect(screen.getByText("Next")).toBeInTheDocument()
    expect(screen.getByText("Polish and deliver")).toBeInTheDocument()
  })

  it("renders the story band when only a single line is present", () => {
    renderCard({
      progress: progress({
        story: { understood: null, checked: null, found: "Filtered and reviewed the results against your goal.", now: null, next: null },
      }),
    })
    expect(screen.getByText("Run story")).toBeInTheDocument()
    expect(screen.getByText("Found")).toBeInTheDocument()
    // Lines that are null are not rendered.
    expect(screen.queryByText("Understood")).not.toBeInTheDocument()
    expect(screen.queryByText("Now")).not.toBeInTheDocument()
  })

  it("omits the entire story band when all lines are null", () => {
    renderCard({ progress: progress({ story: { understood: null, checked: null, found: null, now: null, next: null } }) })
    expect(screen.queryByText("Run story")).not.toBeInTheDocument()
  })
})

// ── Milestones band ──────────────────────────────────────────────────────────

describe("AgentRunCard - milestones", () => {
  it("renders completed milestones with their optional detail suffix", () => {
    renderCard({
      progress: progress({
        completedMilestones: [
          milestone({ id: "m-a", label: "Understanding the request", detail: undefined }),
          milestone({ id: "m-b", label: "Searching the web", detail: "3 searches · 2 sources reviewed" }),
        ],
      }),
    })
    expect(screen.getByText("Milestones")).toBeInTheDocument()
    expect(screen.getByText("Understanding the request")).toBeInTheDocument()
    expect(screen.getByText("Searching the web")).toBeInTheDocument()
    // The detail is rendered with a leading em-dash separator.
    expect(screen.getByText(/3 searches · 2 sources reviewed/)).toBeInTheDocument()
  })

  it("shows only the last four completed milestones (slice(-4))", () => {
    renderCard({
      progress: progress({
        completedMilestones: [
          milestone({ id: "m-1", label: "Milestone One" }),
          milestone({ id: "m-2", label: "Milestone Two" }),
          milestone({ id: "m-3", label: "Milestone Three" }),
          milestone({ id: "m-4", label: "Milestone Four" }),
          milestone({ id: "m-5", label: "Milestone Five" }),
        ],
      }),
    })
    // The oldest (first) is dropped; the last four are kept.
    expect(screen.queryByText("Milestone One")).not.toBeInTheDocument()
    expect(screen.getByText("Milestone Two")).toBeInTheDocument()
    expect(screen.getByText("Milestone Five")).toBeInTheDocument()
  })

  it("renders the current (in-flight) milestone with its detail", () => {
    renderCard({
      progress: progress({
        status: "running",
        currentMilestone: milestone({ id: "m-now", status: "running", label: "Composing the answer", detail: "2 tool calls" }),
      }),
    })
    expect(screen.getByText("Composing the answer")).toBeInTheDocument()
    expect(screen.getByText(/2 tool calls/)).toBeInTheDocument()
  })

  it("renders the current milestone without a detail suffix", () => {
    renderCard({
      progress: progress({
        status: "running",
        currentMilestone: milestone({ id: "m-now", status: "running", label: "Reviewing results", detail: undefined }),
      }),
    })
    expect(screen.getByText("Reviewing results")).toBeInTheDocument()
  })

  it("omits the milestones band when there are no milestones at all", () => {
    renderCard({ progress: progress({ completedMilestones: [], currentMilestone: null }) })
    expect(screen.queryByText("Milestones")).not.toBeInTheDocument()
  })
})

// ── Stop-reason banner (caps) ────────────────────────────────────────────────

describe("AgentRunCard - cap stop-reason banner", () => {
  it("shows the steps stop reason", () => {
    renderCard({ capStopReason: "steps" })
    expect(screen.getByText("Stopped because it reached the max step limit.")).toBeInTheDocument()
  })

  it("shows the cost stop reason", () => {
    renderCard({ capStopReason: "cost" })
    expect(screen.getByText("Stopped because it reached the cost limit.")).toBeInTheDocument()
  })

  it("shows the time stop reason", () => {
    renderCard({ capStopReason: "time" })
    expect(screen.getByText("Stopped because it reached the time limit.")).toBeInTheDocument()
  })

  it("renders no banner when capStopReason is null", () => {
    renderCard({ capStopReason: null })
    expect(screen.queryByText(/Stopped because/)).not.toBeInTheDocument()
  })

  it("renders no banner when capStopReason is omitted", () => {
    renderCard({})
    expect(screen.queryByText(/Stopped because/)).not.toBeInTheDocument()
  })
})

// ── Metrics band ─────────────────────────────────────────────────────────────

describe("AgentRunCard - metrics", () => {
  it("renders the four metric tiles with their base values", () => {
    renderCard({ progress: progress({ metrics: { steps: 7, cost: 0.1234, tokensIn: 1200, tokensOut: 800, elapsed: "3m 12s" } }) })
    expect(screen.getByText("Elapsed")).toBeInTheDocument()
    expect(screen.getByText("3m 12s")).toBeInTheDocument()
    expect(screen.getByText("Steps")).toBeInTheDocument()
    expect(screen.getByText("7")).toBeInTheDocument()
    expect(screen.getByText("Cost")).toBeInTheDocument()
    expect(screen.getByText("$0.1234")).toBeInTheDocument()
    expect(screen.getByText("Tokens")).toBeInTheDocument()
  })

  it("prefers liveElapsed over progress.metrics.elapsed", () => {
    renderCard({ liveElapsed: "0m 09s", progress: progress({ metrics: { steps: 1, cost: 0, tokensIn: 0, tokensOut: 0, elapsed: "stale" } }) })
    expect(screen.getByText("0m 09s")).toBeInTheDocument()
    expect(screen.queryByText("stale")).not.toBeInTheDocument()
  })

  it("falls back to progress.metrics.elapsed when liveElapsed is absent", () => {
    renderCard({ progress: progress({ metrics: { steps: 1, cost: 0, tokensIn: 0, tokensOut: 0, elapsed: "1h 5m" } }) })
    expect(screen.getByText("1h 5m")).toBeInTheDocument()
  })

  it("labels the elapsed tile as paused and tints it amber when isPaused", () => {
    const { container } = renderCard({ isPaused: true, progress: progress({ metrics: { steps: 1, cost: 0, tokensIn: 0, tokensOut: 0, elapsed: "2m 0s" } }) })
    expect(screen.getByText("Elapsed (paused)")).toBeInTheDocument()
    expect(container.querySelector(".text-amber-300")).not.toBeNull()
  })

  it("uses the default 'Elapsed' label (no amber) when not paused", () => {
    renderCard({ isPaused: false })
    expect(screen.getByText("Elapsed")).toBeInTheDocument()
    expect(screen.queryByText("Elapsed (paused)")).not.toBeInTheDocument()
  })
})

// ── Caps → "X / Y" limit rendering + formatDurationShort ─────────────────────

describe("AgentRunCard - caps and limits", () => {
  it("renders step and cost limits as 'value / limit'", () => {
    renderCard({
      caps: { maxIterations: 50, maxCostUsd: 2.5 },
      progress: progress({ metrics: { steps: 7, cost: 0.1234, tokensIn: 0, tokensOut: 0, elapsed: "3m" } }),
    })
    expect(screen.getByText("/ 50")).toBeInTheDocument()
    expect(screen.getByText("/ $2.50")).toBeInTheDocument()
  })

  it("formats a sub-hour duration limit in whole minutes (<3600s)", () => {
    renderCard({ caps: { maxDurationSeconds: 1800 } }) // 30m
    expect(screen.getByText("/ 30m")).toBeInTheDocument()
  })

  it("formats an exact-hour duration limit with no minutes (>=3600s, m===0)", () => {
    renderCard({ caps: { maxDurationSeconds: 7200 } }) // 2h
    expect(screen.getByText("/ 2h")).toBeInTheDocument()
  })

  it("formats an hours+minutes duration limit (>=3600s, m!==0)", () => {
    renderCard({ caps: { maxDurationSeconds: 5400 } }) // 1h 30m
    expect(screen.getByText("/ 1h 30m")).toBeInTheDocument()
  })

  it("renders no limit when maxDurationSeconds is null", () => {
    renderCard({ caps: { maxDurationSeconds: null } })
    expect(screen.queryByText(/\/ \d/)).not.toBeInTheDocument()
  })

  it("renders no limits when caps is omitted entirely", () => {
    renderCard({})
    // No "/ <limit>" suffix anywhere in the metrics row.
    expect(screen.queryByText(/^\/ /)).not.toBeInTheDocument()
  })

  it("treats a zero cost cap as a present limit (null-check, not truthiness)", () => {
    renderCard({ caps: { maxCostUsd: 0, maxIterations: 0 } })
    expect(screen.getByText("/ $0.00")).toBeInTheDocument()
    expect(screen.getByText("/ 0")).toBeInTheDocument()
  })
})

// ── shortNum (Tokens tile) + tooltip ─────────────────────────────────────────

describe("AgentRunCard - token formatting (shortNum)", () => {
  it("formats millions with an M suffix", () => {
    renderCard({ progress: progress({ metrics: { steps: 0, cost: 0, tokensIn: 1_500_000, tokensOut: 500_000, elapsed: "x" } }) })
    expect(screen.getByText("2.0M")).toBeInTheDocument()
  })

  it("formats thousands with a k suffix", () => {
    renderCard({ progress: progress({ metrics: { steps: 0, cost: 0, tokensIn: 1200, tokensOut: 800, elapsed: "x" } }) })
    expect(screen.getByText("2.0k")).toBeInTheDocument()
  })

  it("renders sub-thousand token totals verbatim", () => {
    renderCard({ progress: progress({ metrics: { steps: 0, cost: 0, tokensIn: 100, tokensOut: 50, elapsed: "x" } }) })
    expect(screen.getByText("150")).toBeInTheDocument()
  })

  it("exposes the input+output breakdown as the Tokens tile tooltip", () => {
    const { container } = renderCard({
      progress: progress({ metrics: { steps: 0, cost: 0, tokensIn: 1200, tokensOut: 800, elapsed: "x" } }),
    })
    const tokensTile = within(container as HTMLElement).getByText("Tokens").closest("div[title]") as HTMLElement
    expect(tokensTile).not.toBeNull()
    expect(tokensTile).toHaveAttribute("title", "1,200 input + 800 output")
  })
})

// ── A dense, all-bands-on smoke render ───────────────────────────────────────

describe("AgentRunCard - full populated smoke render", () => {
  it("renders every band together without error", () => {
    renderCard({
      caps: { maxIterations: 100, maxCostUsd: 5, maxDurationSeconds: 3660 }, // 1h 1m
      capStopReason: "cost",
      liveElapsed: "12m 03s",
      isPaused: true,
      progress: progress({
        status: "blocked",
        progressPct: 80,
        nextAction: "Resume from the controls below.",
        blockerMessage: "Waiting on a credential.",
        completedMilestones: [milestone({ id: "m-x", label: "Understanding the request", detail: "1 tool call" })],
        currentMilestone: null,
        story: {
          understood: "Read the request.",
          checked: "Ran 1 search.",
          found: "Reviewed the results.",
          now: "Hit a blocker.",
          next: "Resume from the controls below.",
        },
        metrics: { steps: 42, cost: 3.5, tokensIn: 2_000_000, tokensOut: 100_000, elapsed: "stale" },
      }),
    })
    expect(screen.getByText("Blocked")).toBeInTheDocument()
    expect(screen.getByText("Waiting on a credential.")).toBeInTheDocument()
    expect(screen.getByText("Stopped because it reached the cost limit.")).toBeInTheDocument()
    expect(screen.getByText("12m 03s")).toBeInTheDocument()
    expect(screen.getByText("Elapsed (paused)")).toBeInTheDocument()
    expect(screen.getByText("/ 1h 1m")).toBeInTheDocument()
    expect(screen.getByText("2.1M")).toBeInTheDocument()
  })
})
