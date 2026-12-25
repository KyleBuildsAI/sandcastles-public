/**
 * AgentWorkflowGraph - Workflow view coverage.
 *
 * AgentWorkflowGraph is a pure, props-only React component. Its only module
 * dependency is "../../lib/agent-progress" (re-exported as ../../../lib/...
 * from this __tests__ folder), which is a side-effect-free transformer - so
 * we import it for real (STAGE_LABEL / STAGE_ORDER / rollupPhases / types)
 * and feed the component realistic Milestone[] fixtures. No router, no
 * react-query, no fetch, no @xyflow/react, no canvas - nothing to mock.
 *
 * Branch surface we walk:
 *   - Empty state (phases.length === 0 && upcoming.length === 0): the
 *     "Workflow map ready" placeholder, the always-visible PhaseRail, and the
 *     first-four STAGE_ORDER queued cards.
 *   - Header summary: "N/8 stages complete" count + the "· N blocked" suffix
 *     gated on phases.some(hasFailure).
 *   - PhaseRail discs: completed / running (glow + isCurrent ping) / failed /
 *     skipped / queued status mapping for every STAGE_ORDER slot.
 *   - inferredCurrent: explicit currentMilestone, the "last milestone is
 *     running" inference, and the null (no running tail) path.
 *   - NowPlayingCard (active phase): "Now playing" eyebrow, Running chip,
 *     CountChips active tone, the View/Hide step toggle, the expanded step
 *     list with resolveStepLabel vs. the "Step <id8>" fallback, and the
 *     no-steps case where the toggle button is absent.
 *   - PhaseCard (completed/failed): status badge label, disabled toggle when
 *     stepIds is empty, the expand chevron + step list, failed ringTone, and
 *     the collapse-on-second-click behaviour (only one stage expanded at once).
 *   - DecisionDiamond: rendered only when isCurrent && decisionLabel.
 *   - QueuedPhaseCard: upcoming-stage placeholders for the stages with no
 *     activity (STAGE_LABEL copy + "Queued").
 *   - Failure banner: shown once when any phase hasFailure.
 *   - CountChips: searches / sources / tools / retries singular+plural, and
 *     the stepCount fallback when every count is zero.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AgentWorkflowGraph } from "../AgentWorkflowGraph"
import {
  STAGE_LABEL,
  STAGE_ORDER,
  type Milestone,
  type Stage,
  type MilestoneStatus,
} from "../../../lib/agent-progress"

// ── Fixtures ────────────────────────────────────────────────────────────────

let idSeq = 0
function milestone(over: Partial<Milestone> = {}): Milestone {
  idSeq += 1
  return {
    id: `m-${idSeq}`,
    stage: "researching",
    label: "Searching the web",
    status: "completed",
    stepIds: ["step-aaaaaaaa11", "step-bbbbbbbb22"],
    counts: {},
    ...over,
  }
}

type Props = React.ComponentProps<typeof AgentWorkflowGraph>

function renderGraph(over: Partial<Props> = {}) {
  const props: Props = {
    milestones: [],
    upcoming: [],
    currentMilestone: null,
    ...over,
  }
  return render(<AgentWorkflowGraph {...props} />)
}

// ── Empty state ───────────────────────────────────────────────────────────

describe("AgentWorkflowGraph - empty state", () => {
  it("renders the workflow-map placeholder when there are no phases and nothing upcoming", () => {
    renderGraph({ milestones: [], upcoming: [], currentMilestone: null })
    expect(screen.getByText("Workflow map ready")).toBeInTheDocument()
    expect(screen.getByText("Each stage lights up as the agent reaches it.")).toBeInTheDocument()
  })

  it("shows the total stage count in the empty-state header", () => {
    renderGraph({ milestones: [], upcoming: [] })
    expect(screen.getByText(`${STAGE_ORDER.length} stages`)).toBeInTheDocument()
  })

  it("renders the first four STAGE_ORDER stages as queued placeholder cards", () => {
    renderGraph({ milestones: [], upcoming: [] })
    for (const stage of STAGE_ORDER.slice(0, 4)) {
      expect(screen.getByText(STAGE_LABEL[stage])).toBeInTheDocument()
    }
    // The empty-state card stack only renders the first four placeholders.
    expect(screen.queryByText(STAGE_LABEL[STAGE_ORDER[4]])).not.toBeInTheDocument()
    // Every placeholder is labelled "Queued".
    expect(screen.getAllByText("Queued")).toHaveLength(4)
  })

  it("keeps the rail visible (the 'Workflow' heading) in the empty state", () => {
    renderGraph({ milestones: [], upcoming: [] })
    expect(screen.getByRole("heading", { level: 3, name: "Workflow" })).toBeInTheDocument()
  })

  it("leaves the empty state once upcoming work is provided even with no phases", () => {
    // upcoming.length > 0 bypasses the empty-state early return; with no
    // milestones, every stage shows up as an upcoming queued placeholder.
    renderGraph({ milestones: [], upcoming: [milestone({ stage: "finalizing", status: "queued" })] })
    expect(screen.queryByText("Workflow map ready")).not.toBeInTheDocument()
    expect(screen.getByText("0/8 stages complete")).toBeInTheDocument()
  })
})

// ── Header summary ──────────────────────────────────────────────────────────

describe("AgentWorkflowGraph - header summary", () => {
  it("counts completed phases against the canonical stage total", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "understanding", status: "completed" }),
        milestone({ stage: "planning", status: "completed" }),
      ],
    })
    expect(screen.getByText(`2/${STAGE_ORDER.length} stages complete`)).toBeInTheDocument()
  })

  it("appends a blocked count when any phase has a failure", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "understanding", status: "completed" }),
        milestone({ stage: "researching", status: "failed" }),
      ],
    })
    expect(screen.getByText(`1/${STAGE_ORDER.length} stages complete`)).toBeInTheDocument()
    expect(screen.getByText("· 1 blocked")).toBeInTheDocument()
  })

  it("omits the blocked suffix when no phase failed", () => {
    renderGraph({ milestones: [milestone({ stage: "understanding", status: "completed" })] })
    expect(screen.queryByText(/blocked/)).not.toBeInTheDocument()
  })
})

// ── NowPlayingCard (active phase) ─────────────────────────────────────────────

describe("AgentWorkflowGraph - NowPlayingCard", () => {
  function runningProps(over: Partial<Milestone> = {}) {
    const current = milestone({
      stage: "researching",
      status: "running",
      stepIds: ["step-1234abcd99", "step-5678efgh88"],
      counts: { searches: 3, sources: 2 },
      ...over,
    })
    return { milestones: [current], currentMilestone: current }
  }

  it("renders the 'Now playing' eyebrow and the Running chip for the active phase", () => {
    renderGraph(runningProps())
    expect(screen.getByText("Now playing")).toBeInTheDocument()
    expect(screen.getByText("Running")).toBeInTheDocument()
    expect(screen.getByText(STAGE_LABEL.researching)).toBeInTheDocument()
  })

  it("infers the active phase from a trailing running milestone when currentMilestone is not passed", () => {
    const current = milestone({ stage: "researching", status: "running", counts: { searches: 1 } })
    renderGraph({ milestones: [current], currentMilestone: null })
    // The trailing running milestone is promoted to the NowPlayingCard.
    expect(screen.getByText("Now playing")).toBeInTheDocument()
  })

  it("renders the count chips with the active (coloured) tone", () => {
    renderGraph(runningProps({ counts: { searches: 3, sources: 2 } }))
    expect(screen.getByText("3 searches")).toBeInTheDocument()
    expect(screen.getByText("2 sources reviewed")).toBeInTheDocument()
  })

  it("shows a 'View N steps' toggle and expands the step list with resolveStepLabel", async () => {
    const user = userEvent.setup()
    renderGraph({
      ...runningProps({ stepIds: ["abc", "def"] }),
      resolveStepLabel: (id: string) => `Label for ${id}`,
    })
    const toggle = screen.getByRole("button", { name: /View 2 steps/ })
    expect(toggle).toBeInTheDocument()
    await user.click(toggle)
    expect(screen.getByText("Label for abc")).toBeInTheDocument()
    expect(screen.getByText("Label for def")).toBeInTheDocument()
    // Toggle copy flips to the hide affordance once expanded.
    expect(screen.getByRole("button", { name: /Hide step detail/ })).toBeInTheDocument()
  })

  it("collapses the step list on a second toggle click", async () => {
    const user = userEvent.setup()
    renderGraph({
      ...runningProps({ stepIds: ["abc"] }),
      resolveStepLabel: (id: string) => `Label for ${id}`,
    })
    await user.click(screen.getByRole("button", { name: /View 1 step$/ }))
    expect(screen.getByText("Label for abc")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Hide step detail/ }))
    expect(screen.queryByText("Label for abc")).not.toBeInTheDocument()
  })

  it("falls back to the truncated 'Step <id8>' label when no resolver is supplied", async () => {
    const user = userEvent.setup()
    renderGraph(runningProps({ stepIds: ["step-1234abcd99"] }))
    await user.click(screen.getByRole("button", { name: /View 1 step$/ }))
    // slice(0, 8) of "step-1234abcd99" → "step-123"
    expect(screen.getByText("Step step-123")).toBeInTheDocument()
  })

  it("omits the step toggle entirely when the active phase has no steps", () => {
    renderGraph(runningProps({ stepIds: [], counts: { tools: 1 } }))
    expect(screen.getByText("Now playing")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /View .* step/ })).not.toBeInTheDocument()
  })
})

// ── PhaseCard (completed / failed) ────────────────────────────────────────────

describe("AgentWorkflowGraph - PhaseCard", () => {
  it("renders a completed phase with the 'Done' badge", () => {
    renderGraph({
      milestones: [milestone({ stage: "understanding", status: "completed", counts: { tools: 1 } })],
    })
    expect(screen.getByText(STAGE_LABEL.understanding)).toBeInTheDocument()
    expect(screen.getByText("Done")).toBeInTheDocument()
  })

  it("renders a failed phase with the 'Failed' badge and the failure banner", () => {
    renderGraph({
      milestones: [milestone({ stage: "researching", status: "failed", counts: { searches: 1 } })],
    })
    expect(screen.getByText("Failed")).toBeInTheDocument()
    expect(
      screen.getByText("One or more stages had errors. Check the Debug View for the technical detail."),
    ).toBeInTheDocument()
  })

  it("expands the step list of a completed phase and resolves labels", async () => {
    const user = userEvent.setup()
    renderGraph({
      milestones: [milestone({ stage: "understanding", status: "completed", stepIds: ["x1", "x2"] })],
      resolveStepLabel: (id: string) => `Resolved ${id}`,
    })
    // The whole card is the toggle button (label includes the stage title).
    const toggle = screen.getByRole("button", { name: new RegExp(STAGE_LABEL.understanding) })
    expect(toggle).not.toBeDisabled()
    await user.click(toggle)
    expect(screen.getByText("Resolved x1")).toBeInTheDocument()
    expect(screen.getByText("Resolved x2")).toBeInTheDocument()
  })

  it("disables the toggle button when a completed phase has no steps", () => {
    renderGraph({
      milestones: [milestone({ stage: "understanding", status: "completed", stepIds: [], counts: { tools: 2 } })],
    })
    const toggle = screen.getByRole("button", { name: new RegExp(STAGE_LABEL.understanding) })
    expect(toggle).toBeDisabled()
  })

  it("keeps only one phase expanded at a time", async () => {
    const user = userEvent.setup()
    renderGraph({
      milestones: [
        milestone({ stage: "understanding", status: "completed", stepIds: ["u1"] }),
        milestone({ stage: "planning", status: "completed", stepIds: ["p1"] }),
      ],
      resolveStepLabel: (id: string) => `R-${id}`,
    })
    await user.click(screen.getByRole("button", { name: new RegExp(STAGE_LABEL.understanding) }))
    expect(screen.getByText("R-u1")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: new RegExp(STAGE_LABEL.planning) }))
    // Expanding planning collapses understanding (single expandedStage state).
    expect(screen.getByText("R-p1")).toBeInTheDocument()
    expect(screen.queryByText("R-u1")).not.toBeInTheDocument()
  })
})

// ── DecisionDiamond ───────────────────────────────────────────────────────────

describe("AgentWorkflowGraph - DecisionDiamond", () => {
  it("renders the decision marker beneath the active phase when decisionLabel is set", () => {
    const current = milestone({ stage: "clarifying", status: "running", stepIds: ["c1"] })
    renderGraph({
      milestones: [current],
      currentMilestone: current,
      decisionLabel: "Awaiting your direction before research",
    })
    expect(screen.getByText("Awaiting your direction before research")).toBeInTheDocument()
  })

  it("does not render a decision marker without a decisionLabel", () => {
    const current = milestone({ stage: "clarifying", status: "running", stepIds: ["c1"] })
    renderGraph({ milestones: [current], currentMilestone: current, decisionLabel: null })
    expect(screen.queryByText("Awaiting your direction before research")).not.toBeInTheDocument()
  })

  it("does not render a decision marker when there is no active (running) phase", () => {
    // A completed-only run has no isCurrent phase, so the diamond is suppressed
    // even if a decisionLabel is supplied.
    renderGraph({
      milestones: [milestone({ stage: "understanding", status: "completed", stepIds: ["u1"] })],
      decisionLabel: "Should not appear",
    })
    expect(screen.queryByText("Should not appear")).not.toBeInTheDocument()
  })
})

// ── QueuedPhaseCard (upcoming placeholders) ──────────────────────────────────

describe("AgentWorkflowGraph - upcoming placeholders", () => {
  it("renders queued placeholder cards for every stage with no activity", () => {
    // Only "understanding" has a phase; the remaining seven STAGE_ORDER slots
    // become upcoming queued placeholders.
    renderGraph({ milestones: [milestone({ stage: "understanding", status: "completed" })] })
    for (const stage of STAGE_ORDER.filter((s) => s !== "understanding")) {
      expect(screen.getByText(STAGE_LABEL[stage])).toBeInTheDocument()
    }
    // Seven upcoming placeholders each carry a "Queued" label.
    expect(screen.getAllByText("Queued").length).toBe(STAGE_ORDER.length - 1)
  })

  it("renders no upcoming placeholders when every stage has activity", () => {
    const milestones = STAGE_ORDER.map((stage) =>
      milestone({ stage, status: "completed", stepIds: [`s-${stage}`] }),
    )
    renderGraph({ milestones })
    expect(screen.queryByText("Queued")).not.toBeInTheDocument()
    expect(screen.getByText(`${STAGE_ORDER.length}/${STAGE_ORDER.length} stages complete`)).toBeInTheDocument()
  })
})

// ── PhaseRail disc statuses ───────────────────────────────────────────────────

describe("AgentWorkflowGraph - phase rail", () => {
  it("marks earlier non-active stages as skipped when a later stage is running", () => {
    // currentStage = researching (index 3). Stages before it with no phase
    // are "skipped"; the rail still renders all eight discs. We assert via the
    // skipped tint not crashing and the running disc carrying the ping ring.
    const current = milestone({ stage: "researching", status: "running", stepIds: ["r1"] })
    const { container } = renderGraph({ milestones: [current], currentMilestone: current })
    // animate-ping marks the current disc.
    expect(container.querySelector(".animate-ping")).not.toBeNull()
  })

  it("renders a failed disc tint when a phase failed", () => {
    const { container } = renderGraph({
      milestones: [milestone({ stage: "researching", status: "failed", stepIds: ["r1"] })],
    })
    // The failed disc uses the red ring class.
    expect(container.querySelector(".ring-red-500\\/40")).not.toBeNull()
  })

  it("renders a glow on the running disc", () => {
    const current = milestone({ stage: "tools", status: "running", stepIds: ["t1"] })
    const { container } = renderGraph({ milestones: [current], currentMilestone: current })
    // The amber tools glow shadow class is emitted for the running disc.
    expect(container.innerHTML).toContain("shadow-[0_0_24px_-8px_rgba(251,191,36,0.55)]")
  })
})

// ── CountChips branches ───────────────────────────────────────────────────────

describe("AgentWorkflowGraph - count chips", () => {
  it("renders singular labels for single counts", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "researching", status: "completed", counts: { searches: 1, sources: 1 } }),
      ],
    })
    expect(screen.getByText("1 search")).toBeInTheDocument()
    expect(screen.getByText("1 source reviewed")).toBeInTheDocument()
  })

  it("renders plural labels for tools and retries", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "tools", status: "completed", counts: { tools: 2, retries: 3 } }),
      ],
    })
    expect(screen.getByText("2 tool calls")).toBeInTheDocument()
    expect(screen.getByText("3 retries")).toBeInTheDocument()
  })

  it("renders singular tool call and retry labels", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "tools", status: "completed", counts: { tools: 1, retries: 1 } }),
      ],
    })
    expect(screen.getByText("1 tool call")).toBeInTheDocument()
    expect(screen.getByText("1 retry")).toBeInTheDocument()
  })

  it("falls back to a step-count chip when every count is zero", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "understanding", status: "completed", stepIds: ["a", "b", "c"], counts: {} }),
      ],
    })
    // No category counts → the chip falls back to "3 steps".
    expect(screen.getByText("3 steps")).toBeInTheDocument()
  })

  it("uses the singular 'step' fallback for a single-step phase", () => {
    renderGraph({
      milestones: [
        milestone({ stage: "understanding", status: "completed", stepIds: ["only"], counts: {} }),
      ],
    })
    expect(screen.getByText("1 step")).toBeInTheDocument()
  })

  it("aggregates counts across milestones in the same stage (rollup)", () => {
    // Two researching milestones roll up into one phase with summed counts.
    renderGraph({
      milestones: [
        milestone({ stage: "researching", status: "completed", counts: { searches: 3 }, stepIds: ["a"] }),
        milestone({ stage: "researching", status: "completed", counts: { searches: 2, sources: 4 }, stepIds: ["b"] }),
      ],
    })
    expect(screen.getByText("5 searches")).toBeInTheDocument()
    expect(screen.getByText("4 sources reviewed")).toBeInTheDocument()
  })
})

// ── Dense smoke render ────────────────────────────────────────────────────────

describe("AgentWorkflowGraph - full populated smoke render", () => {
  it("renders completed, running, failed, queued and decision elements together", async () => {
    const user = userEvent.setup()
    const running: Milestone = milestone({
      stage: "tools",
      status: "running",
      stepIds: ["t1", "t2"],
      counts: { tools: 2, retries: 1 },
    })
    const milestones: Milestone[] = [
      milestone({ stage: "understanding", status: "completed", stepIds: ["u1"], counts: {} }),
      milestone({ stage: "planning", status: "completed", stepIds: ["p1"], counts: {} }),
      milestone({ stage: "researching", status: "failed", stepIds: ["r1"], counts: { searches: 2 } }),
      running,
    ]
    renderGraph({
      milestones,
      currentMilestone: running,
      decisionLabel: "Confirm the tool selection",
      resolveStepLabel: (id: string) => `Step label ${id}`,
    })

    // Header rolls up two completed stages and one blocked.
    expect(screen.getByText(`2/${STAGE_ORDER.length} stages complete`)).toBeInTheDocument()
    expect(screen.getByText("· 1 blocked")).toBeInTheDocument()

    // NowPlayingCard for the running tools phase + its decision diamond.
    expect(screen.getByText("Now playing")).toBeInTheDocument()
    expect(screen.getByText("Confirm the tool selection")).toBeInTheDocument()

    // Failed phase badge + global failure banner.
    expect(screen.getByText("Failed")).toBeInTheDocument()
    expect(
      screen.getByText("One or more stages had errors. Check the Debug View for the technical detail."),
    ).toBeInTheDocument()

    // Upcoming placeholders for the three trailing stages.
    expect(screen.getByText(STAGE_LABEL.checking)).toBeInTheDocument()
    expect(screen.getByText(STAGE_LABEL.synthesizing)).toBeInTheDocument()
    expect(screen.getByText(STAGE_LABEL.finalizing)).toBeInTheDocument()

    // Expanding the NowPlayingCard surfaces the resolved step labels.
    await user.click(screen.getByRole("button", { name: /View 2 steps/ }))
    expect(screen.getByText("Step label t1")).toBeInTheDocument()
    expect(screen.getByText("Step label t2")).toBeInTheDocument()
  })
})
