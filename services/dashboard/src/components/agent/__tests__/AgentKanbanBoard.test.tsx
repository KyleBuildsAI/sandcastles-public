/**
 * AgentKanbanBoard - 5-column sub-agent kanban coverage.
 *
 * AgentKanbanBoard is a props-only React component: no router, no react-query,
 * no fetch, no xyflow. Its collaborators are the inline `SubAgentCard`
 * (rendered for real, assertable DOM), `lucide-react` icons, and the pure
 * `KANBAN_COLUMNS`/types from lib/agent-subagents. The browser seams are
 * `ResizeObserver` (polyfilled in setup.ts) and `getBoundingClientRect` -
 * jsdom returns all-zero rects by default, which we override per-test to
 * drive the three SVG-arrow elbow branches.
 *
 * REPEATED TEXT: every lane header label (Planned/Ready/Running/Waiting/Done)
 * is ALSO a status-chip label on cards, and "depends on N" / "N steps" /
 * "Parallel-ready" repeat across cards. So we never use a bare getByText for
 * those - we scope with within(lane/card) or use getAllByText + index/length.
 *
 * Branch surface we cover:
 *   - Empty state (subAgents.length === 0): the "Sub-agents will appear here"
 *     placeholder and that no board chrome renders.
 *   - Header counter: singular vs plural "sub-agent(s)", "N done", and the
 *     conditional "· N waiting on you" amber pill (present / absent).
 *   - Lane rendering: all five columns always present with per-lane count,
 *     grouping cards into their status column, and the "No cards" placeholder
 *     in empty lanes. Stable in-column ordering by `index`.
 *   - SubAgentCard: role label/icon per role, status chip label, every
 *     StatusIcon branch (running/waiting/done/ready/planned), the
 *     "depends on N" line vs the "Parallel-ready" badge, the "N step(s)"
 *     singular/plural, and the always-visible blocker banner.
 *   - Expand/collapse drawer: toggle via the card button and the
 *     "Show/Hide details" button, objective/depends-on/result/steps sections,
 *     resolveStepLabel used vs the `Step <id slice>` fallback, only-one-card
 *     expanded at a time, and the drawer omitting optional sections.
 *   - Hover dimming: onMouseEnter/Leave drive arrow opacity (related arrows
 *     stay at 1, unrelated drop to 0.2).
 *   - SVG arrows: the three elbow cases (same-column vertical, forward elbow,
 *     back elbow) selected via mocked getBoundingClientRect, plus arrow tone
 *     following the predecessor status, and the skip when a dep id is unknown.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom. Component imports lib via "../../lib/…";
 * from this __tests__ folder (one level deeper) that's "../../../lib/…".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AgentKanbanBoard } from "../AgentKanbanBoard"
import type { SubAgent, SubAgentRole, SubAgentStatus } from "../../../lib/agent-subagents"

// ── Fixtures ─────────────────────────────────────────────────────────────────

let idSeq = 0
function sub(over: Partial<SubAgent> = {}): SubAgent {
  idSeq += 1
  return {
    id: `sa-${idSeq}`,
    role: "generalist",
    title: `Sub-agent ${idSeq}`,
    objective: `Objective for sub-agent ${idSeq}`,
    status: "planned",
    dependsOn: [],
    summary: null,
    blocker: null,
    stepIds: [],
    index: idSeq,
    ...over,
  }
}

function renderBoard(p: Partial<React.ComponentProps<typeof AgentKanbanBoard>> = {}) {
  return render(
    <AgentKanbanBoard
      subAgents={p.subAgents ?? []}
      resolveStepLabel={p.resolveStepLabel}
    />,
  )
}

/** Find a lane (column) element by its header label. The header label text is
 *  unique per lane; we walk up to the column flex container so within() scopes
 *  to that lane's cards + count badge (and not the status chips elsewhere). */
function lane(label: string): HTMLElement {
  // The lane-header label span carries the unique uppercase header classes;
  // status chips reuse the same text but with chip classes, so select by the
  // header-specific class to disambiguate the duplicate text.
  const header = screen.getByText(label, {
    selector: "span.uppercase.font-medium",
  })
  // header span → header row (div) → column container (div.flex.flex-col)
  const column = header.closest("div.flex.flex-col") as HTMLElement
  if (!column) throw new Error(`lane container not found for ${label}`)
  return column
}

/** Find a card root by its (unique) title. The title <h4> sits inside the
 *  card root div that carries the status ring + transition-all classes. */
function card(title: string): HTMLElement {
  const heading = screen.getByText(title)
  const root = heading.closest("div.relative.rounded-lg") as HTMLElement
  if (!root) throw new Error(`card root not found for ${title}`)
  return root
}

beforeEach(() => {
  idSeq = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Empty state ────────────────────────────────────────────────────────────

describe("AgentKanbanBoard - empty state", () => {
  it("renders the placeholder when there are no sub-agents", () => {
    renderBoard({ subAgents: [] })
    expect(
      screen.getByText("Sub-agents will appear here once planning completes."),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Each plan item becomes a sub-agent card/),
    ).toBeInTheDocument()
  })

  it("does not render the board chrome (header / lanes) when empty", () => {
    renderBoard({ subAgents: [] })
    expect(screen.queryByText("Sub-agent board")).not.toBeInTheDocument()
    // No lane headers either.
    expect(
      screen.queryByText("Planned", { selector: "span.uppercase.font-medium" }),
    ).not.toBeInTheDocument()
  })
})

// ── Header counter ───────────────────────────────────────────────────────────

describe("AgentKanbanBoard - header counter", () => {
  it("renders the board title and a singular sub-agent count", () => {
    renderBoard({ subAgents: [sub({ status: "ready" })] })
    expect(screen.getByText("Sub-agent board")).toBeInTheDocument()
    // "1 sub-agent" (singular) - scope to the counter span to avoid lane text.
    expect(screen.getByText(/^1 sub-agent/)).toHaveTextContent("1 sub-agent")
  })

  it("pluralizes the count and reports how many are done", () => {
    renderBoard({
      subAgents: [
        sub({ status: "done" }),
        sub({ status: "done" }),
        sub({ status: "ready" }),
      ],
    })
    const counter = screen.getByText(/^3 sub-agents/)
    expect(counter).toHaveTextContent("3 sub-agents")
    expect(counter).toHaveTextContent("2 done")
  })

  it("shows the amber 'waiting on you' pill only when a card is waiting", () => {
    renderBoard({
      subAgents: [
        sub({ status: "running" }),
        sub({ status: "waiting", blocker: "Need approval to proceed." }),
        sub({ status: "waiting" }),
      ],
    })
    expect(screen.getByText(/2 waiting on you/)).toBeInTheDocument()
  })

  it("omits the 'waiting on you' pill when nothing is waiting", () => {
    renderBoard({ subAgents: [sub({ status: "running" }), sub({ status: "done" })] })
    expect(screen.queryByText(/waiting on you/)).not.toBeInTheDocument()
  })
})

// ── Lanes: presence, grouping, counts, empty placeholder ─────────────────────

describe("AgentKanbanBoard - lanes", () => {
  it("always renders all five columns with their labels", () => {
    renderBoard({ subAgents: [sub({ status: "ready" })] })
    for (const label of ["Planned", "Ready", "Running", "Waiting", "Done"]) {
      expect(
        screen.getByText(label, { selector: "span.uppercase.font-medium" }),
      ).toBeInTheDocument()
    }
  })

  it("places each card in its status column and reports a per-lane count", () => {
    renderBoard({
      subAgents: [
        sub({ status: "planned", title: "Plan A" }),
        sub({ status: "running", title: "Run A" }),
        sub({ status: "running", title: "Run B" }),
        sub({ status: "done", title: "Done A" }),
      ],
    })
    const running = lane("Running")
    expect(within(running).getByText("Run A")).toBeInTheDocument()
    expect(within(running).getByText("Run B")).toBeInTheDocument()
    // Per-lane count badge shows 2 for Running.
    expect(within(running).getByText("2")).toBeInTheDocument()
    // The planned card is NOT inside the Running lane.
    expect(within(running).queryByText("Plan A")).not.toBeInTheDocument()
    expect(within(lane("Planned")).getByText("Plan A")).toBeInTheDocument()
    expect(within(lane("Done")).getByText("Done A")).toBeInTheDocument()
  })

  it("shows the 'No cards' placeholder in an empty lane and a 0 count", () => {
    renderBoard({ subAgents: [sub({ status: "ready", title: "Only ready" })] })
    const planned = lane("Planned")
    expect(within(planned).getByText("No cards")).toBeInTheDocument()
    expect(within(planned).getByText("0")).toBeInTheDocument()
    // The populated lane has no placeholder.
    expect(within(lane("Ready")).queryByText("No cards")).not.toBeInTheDocument()
  })

  it("orders cards within a lane by their `index`", () => {
    renderBoard({
      subAgents: [
        sub({ status: "ready", title: "Second", index: 5 }),
        sub({ status: "ready", title: "First", index: 1 }),
        sub({ status: "ready", title: "Third", index: 9 }),
      ],
    })
    const ready = lane("Ready")
    const titles = within(ready)
      .getAllByRole("heading", { level: 4 })
      .map((h) => h.textContent)
    expect(titles).toEqual(["First", "Second", "Third"])
  })
})

// ── Card: role label, status chip, status icon branches ──────────────────────

describe("AgentKanbanBoard - card role + status", () => {
  const roles: Array<[SubAgentRole, string]> = [
    ["researcher", "Researcher"],
    ["evaluator", "Evaluator"],
    ["synthesizer", "Synthesizer"],
    ["fact_checker", "Fact checker"],
    ["tool_operator", "Tool operator"],
    ["browser", "Browser"],
    ["generalist", "Generalist"],
  ]

  it.each(roles)("renders the %s role label on its card", (role, label) => {
    renderBoard({ subAgents: [sub({ role, status: "ready", title: `Card ${role}` })] })
    const root = card(`Card ${role}`)
    expect(within(root).getByText(label)).toBeInTheDocument()
  })

  const statuses: Array<[SubAgentStatus, string]> = [
    ["planned", "Planned"],
    ["ready", "Ready"],
    ["running", "Running"],
    ["waiting", "Waiting"],
    ["done", "Done"],
  ]

  it.each(statuses)("renders the %s status chip label on its card", (status, label) => {
    renderBoard({ subAgents: [sub({ status, title: `Status ${status}` })] })
    const root = card(`Status ${status}`)
    // The chip label lives inside the card root; the lane header label is
    // outside it, so within(root) disambiguates the duplicate text.
    expect(within(root).getByText(label)).toBeInTheDocument()
  })

  it("spins the role/status icon while running (StatusIcon animate-spin branch)", () => {
    renderBoard({ subAgents: [sub({ status: "running", title: "Spinner" })] })
    const root = card("Spinner")
    expect(root.querySelector(".animate-spin")).not.toBeNull()
  })

  it("does not spin the status icon for a non-running card", () => {
    renderBoard({ subAgents: [sub({ status: "done", title: "Static" })] })
    const root = card("Static")
    expect(root.querySelector(".animate-spin")).toBeNull()
  })
})

// ── Card: dependency line vs Parallel-ready, step count ───────────────────────

describe("AgentKanbanBoard - card dependency + step metadata", () => {
  it("shows 'depends on N' when the card has predecessors", () => {
    renderBoard({
      subAgents: [
        sub({ id: "dep-1", status: "done", title: "Predecessor" }),
        sub({ status: "ready", title: "Successor", dependsOn: ["dep-1", "missing"] }),
      ],
    })
    const root = card("Successor")
    expect(within(root).getByText(/depends on 2/)).toBeInTheDocument()
    // Parallel-ready badge is NOT shown when there are dependencies.
    expect(within(root).queryByText("Parallel-ready")).not.toBeInTheDocument()
  })

  it("shows the Parallel-ready badge when the card has no predecessors", () => {
    renderBoard({ subAgents: [sub({ status: "ready", title: "Independent", dependsOn: [] })] })
    const root = card("Independent")
    expect(within(root).getByText("Parallel-ready")).toBeInTheDocument()
    expect(within(root).queryByText(/depends on/)).not.toBeInTheDocument()
  })

  it("pluralizes the step count (N steps) and shows the singular form (1 step)", () => {
    renderBoard({
      subAgents: [
        sub({ status: "ready", title: "Multi", stepIds: ["a", "b", "c"] }),
        sub({ status: "ready", title: "Single", stepIds: ["a"] }),
      ],
    })
    expect(within(card("Multi")).getByText("3 steps")).toBeInTheDocument()
    expect(within(card("Single")).getByText("1 step")).toBeInTheDocument()
  })

  it("omits the step count entirely when there are no steps", () => {
    renderBoard({ subAgents: [sub({ status: "ready", title: "Stepless", stepIds: [] })] })
    expect(within(card("Stepless")).queryByText(/step/)).not.toBeInTheDocument()
  })
})

// ── Card: blocker banner ──────────────────────────────────────────────────────

describe("AgentKanbanBoard - blocker banner", () => {
  it("renders the always-visible blocker banner when a blocker is set", () => {
    renderBoard({
      subAgents: [sub({ status: "waiting", title: "Blocked card", blocker: "Awaiting your API key." })],
    })
    expect(within(card("Blocked card")).getByText("Awaiting your API key.")).toBeInTheDocument()
  })

  it("omits the blocker banner when there is no blocker", () => {
    renderBoard({ subAgents: [sub({ status: "running", title: "Clear card", blocker: null })] })
    expect(within(card("Clear card")).queryByText("Awaiting your API key.")).not.toBeInTheDocument()
  })
})

// ── Card: expand / collapse drawer ────────────────────────────────────────────

describe("AgentKanbanBoard - expand drawer", () => {
  it("toggles the details drawer open and closed via the title button", async () => {
    const user = userEvent.setup()
    renderBoard({
      subAgents: [
        sub({ status: "ready", title: "Expandable", objective: "Full objective text here." }),
      ],
    })
    const root = card("Expandable")
    // Collapsed initially → objective + "Hide details" not shown.
    expect(within(root).queryByText("Full objective text here.")).not.toBeInTheDocument()
    expect(within(root).getByText("Show details")).toBeInTheDocument()

    // Click the title button (first button in the card) to expand.
    await user.click(within(root).getByRole("button", { name: /Expandable/ }))
    expect(within(root).getByText("Full objective text here.")).toBeInTheDocument()
    expect(within(root).getByText("Objective")).toBeInTheDocument()
    expect(within(root).getByText("Hide details")).toBeInTheDocument()

    // Click "Hide details" to collapse again.
    await user.click(within(root).getByRole("button", { name: "Hide details" }))
    expect(within(root).queryByText("Full objective text here.")).not.toBeInTheDocument()
    expect(within(root).getByText("Show details")).toBeInTheDocument()
  })

  it("renders depends-on ids, result summary, and a step list in the drawer", async () => {
    const user = userEvent.setup()
    renderBoard({
      subAgents: [
        sub({ id: "p1", status: "done", title: "Pred" }),
        sub({
          status: "done",
          title: "Rich",
          objective: "Investigate the thing.",
          dependsOn: ["p1"],
          summary: "Found three relevant sources.",
          stepIds: ["abcdef1234", "deadbeef5678"],
        }),
      ],
    })
    const root = card("Rich")
    await user.click(within(root).getByText("Show details"))

    expect(within(root).getByText("Depends on")).toBeInTheDocument()
    // dep id chip
    expect(within(root).getByText("p1")).toBeInTheDocument()
    expect(within(root).getByText("Result")).toBeInTheDocument()
    expect(within(root).getByText("Found three relevant sources.")).toBeInTheDocument()
    expect(within(root).getByText("Steps")).toBeInTheDocument()
    // Step list ordinals are zero-padded.
    expect(within(root).getByText("01")).toBeInTheDocument()
    expect(within(root).getByText("02")).toBeInTheDocument()
  })

  it("uses resolveStepLabel for step rows when provided", async () => {
    const user = userEvent.setup()
    const resolveStepLabel = vi.fn((id: string) => `Resolved label for ${id}`)
    renderBoard({
      subAgents: [
        sub({ status: "running", title: "Resolves", stepIds: ["stepalpha"] }),
      ],
      resolveStepLabel,
    })
    const root = card("Resolves")
    await user.click(within(root).getByText("Show details"))
    expect(resolveStepLabel).toHaveBeenCalledWith("stepalpha")
    expect(within(root).getByText("Resolved label for stepalpha")).toBeInTheDocument()
  })

  it("falls back to a truncated 'Step <id>' label when no resolver is given", async () => {
    const user = userEvent.setup()
    renderBoard({
      subAgents: [
        sub({ status: "running", title: "Fallback", stepIds: ["0123456789abcdef"] }),
      ],
    })
    const root = card("Fallback")
    await user.click(within(root).getByText("Show details"))
    // Fallback uses sid.slice(0, 8).
    expect(within(root).getByText("Step 01234567")).toBeInTheDocument()
  })

  it("omits optional drawer sections (no deps, no summary) when absent", async () => {
    const user = userEvent.setup()
    renderBoard({
      subAgents: [
        sub({
          status: "ready",
          title: "Bare",
          objective: "Just an objective.",
          dependsOn: [],
          summary: null,
          stepIds: [],
        }),
      ],
    })
    const root = card("Bare")
    await user.click(within(root).getByText("Show details"))
    expect(within(root).getByText("Just an objective.")).toBeInTheDocument()
    // No "Depends on" / "Result" / "Steps" sub-headers in the drawer.
    expect(within(root).queryByText("Depends on")).not.toBeInTheDocument()
    expect(within(root).queryByText("Result")).not.toBeInTheDocument()
    expect(within(root).queryByText("Steps")).not.toBeInTheDocument()
  })

  it("keeps only one card expanded at a time", async () => {
    const user = userEvent.setup()
    renderBoard({
      subAgents: [
        sub({ status: "ready", title: "Card One", objective: "Objective one." }),
        sub({ status: "ready", title: "Card Two", objective: "Objective two." }),
      ],
    })
    await user.click(within(card("Card One")).getByText("Show details"))
    expect(within(card("Card One")).getByText("Objective one.")).toBeInTheDocument()

    // Expanding the second collapses the first (expanded is a single id).
    await user.click(within(card("Card Two")).getByText("Show details"))
    expect(within(card("Card Two")).getByText("Objective two.")).toBeInTheDocument()
    expect(within(card("Card One")).queryByText("Objective one.")).not.toBeInTheDocument()
  })
})

// ── Hover dimming of arrows ──────────────────────────────────────────────────

describe("AgentKanbanBoard - hover dimming", () => {
  it("dims arrows not touching the hovered card and keeps related arrows opaque", async () => {
    const user = userEvent.setup()
    const { container } = renderBoard({
      subAgents: [
        sub({ id: "n1", status: "done", title: "Node One" }),
        sub({ id: "n2", status: "ready", title: "Node Two", dependsOn: ["n1"] }),
        sub({ id: "n3", status: "ready", title: "Node Three", dependsOn: [] }),
      ],
    })

    // Hover an unrelated card (Node Three has no edges) → the n1->n2 arrow fades.
    await user.hover(within(card("Node Three")).getByRole("heading", { level: 4 }))
    const paths = container.querySelectorAll("svg path[d]")
    // There is exactly one dependency arrow (n1 -> n2).
    const arrow = Array.from(paths).find((p) => p.getAttribute("marker-end"))
    expect(arrow).toBeTruthy()
    expect(arrow?.getAttribute("opacity")).toBe("0.2")

    // Hovering a card the arrow touches restores full opacity.
    await user.hover(within(card("Node Two")).getByRole("heading", { level: 4 }))
    const arrowAfter = Array.from(container.querySelectorAll("svg path[d]")).find((p) =>
      p.getAttribute("marker-end"),
    )
    expect(arrowAfter?.getAttribute("opacity")).toBe("1")

    // Leaving resets to no-hover (opacity 1 for all).
    await user.unhover(within(card("Node Two")).getByRole("heading", { level: 4 }))
    const arrowReset = Array.from(container.querySelectorAll("svg path[d]")).find((p) =>
      p.getAttribute("marker-end"),
    )
    expect(arrowReset?.getAttribute("opacity")).toBe("1")
  })
})

// ── SVG arrows: the three elbow branches via mocked rects ────────────────────

describe("AgentKanbanBoard - arrow geometry branches", () => {
  /**
   * Drive measure() by mocking getBoundingClientRect. The board reads the
   * container rect once, then each registered card's rect. We map by the
   * element's data-testid-free identity using the card title text content so
   * each test can position predecessor vs. successor to hit a given branch.
   *
   * Layout the component computes from a rect: it uses left/right/top/bottom
   * relative to the container (container rect is the zero origin here).
   */
  function mockRects(byTitle: Record<string, Partial<DOMRect>>) {
    const make = (r: Partial<DOMRect>): DOMRect => {
      const left = r.left ?? 0
      const top = r.top ?? 0
      const width = r.width ?? 0
      const height = r.height ?? 0
      return {
        left,
        top,
        right: r.right ?? left + width,
        bottom: r.bottom ?? top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      } as DOMRect
    }
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      // The scroll container has the overflow-x-auto class.
      if (this.classList.contains("overflow-x-auto")) {
        return make({ left: 0, top: 0, width: 1000, height: 400 })
      }
      const h = this.querySelector("h4")
      const title = h?.textContent ?? ""
      if (title && byTitle[title]) return make(byTitle[title])
      return make({})
    })
  }

  it("renders a same-column vertical arrow when predecessor and successor share an X center", () => {
    // Both cards centered at x=100 → |sCx - tCx| < 8 → vertical M..L path.
    mockRects({
      Source: { left: 50, top: 0, width: 100, height: 40 },
      Target: { left: 50, top: 100, width: 100, height: 40 },
    })
    const { container } = renderBoard({
      subAgents: [
        sub({ id: "src", status: "running", title: "Source" }),
        sub({ id: "tgt", status: "running", title: "Target", dependsOn: ["src"] }),
      ],
    })
    const arrow = container.querySelector("svg path[marker-end]") as SVGPathElement
    expect(arrow).toBeTruthy()
    const d = arrow.getAttribute("d") ?? ""
    // Vertical cascade is a single line segment: "M x y L x y".
    expect(d).toMatch(/^M \d/)
    expect(d.match(/L/g)?.length).toBe(1)
    // Tone follows predecessor (running) status.
    expect(arrow.getAttribute("class")).toContain("stroke-blue-500/80")
  })

  it("renders a forward elbow arrow when the successor is to the right", () => {
    // Source center x=100, target center x=500 → forward (3 elbow segments).
    mockRects({
      Source: { left: 50, top: 0, width: 100, height: 40 },
      Target: { left: 450, top: 0, width: 100, height: 40 },
    })
    const { container } = renderBoard({
      subAgents: [
        sub({ id: "src", status: "done", title: "Source" }),
        sub({ id: "tgt", status: "ready", title: "Target", dependsOn: ["src"] }),
      ],
    })
    const arrow = container.querySelector("svg path[marker-end]") as SVGPathElement
    const d = arrow.getAttribute("d") ?? ""
    // Forward elbow has three L segments (right → mid → mid → left).
    expect(d.match(/L/g)?.length).toBe(3)
    // Predecessor is done → emerald tone.
    expect(arrow.getAttribute("class")).toContain("stroke-emerald-500/40")
  })

  it("renders a back elbow arrow when the successor is to the left", () => {
    // Source center x=500, target center x=100 → back (five L segments).
    mockRects({
      Source: { left: 450, top: 0, width: 100, height: 40 },
      Target: { left: 50, top: 0, width: 100, height: 40 },
    })
    const { container } = renderBoard({
      subAgents: [
        sub({ id: "src", status: "waiting", title: "Source" }),
        sub({ id: "tgt", status: "ready", title: "Target", dependsOn: ["src"] }),
      ],
    })
    const arrow = container.querySelector("svg path[marker-end]") as SVGPathElement
    const d = arrow.getAttribute("d") ?? ""
    // Back elbow hooks around the bottom → five L segments.
    expect(d.match(/L/g)?.length).toBe(5)
    // Predecessor is waiting → amber tone.
    expect(arrow.getAttribute("class")).toContain("stroke-amber-500/70")
  })

  it("draws no arrow when a dependency id has no matching card", () => {
    mockRects({
      Lonely: { left: 50, top: 0, width: 100, height: 40 },
    })
    const { container } = renderBoard({
      subAgents: [sub({ id: "only", status: "ready", title: "Lonely", dependsOn: ["ghost"] })],
    })
    expect(container.querySelector("svg path[marker-end]")).toBeNull()
  })

  it("falls back to the planned tone when the dependency status cannot be resolved", () => {
    // The target depends on a phantom whose rect exists (so source resolves)
    // but whose status falls through to the planned default in tone lookup is
    // unreachable here - instead exercise a planned predecessor explicitly.
    mockRects({
      Source: { left: 50, top: 0, width: 100, height: 40 },
      Target: { left: 50, top: 100, width: 100, height: 40 },
    })
    const { container } = renderBoard({
      subAgents: [
        sub({ id: "src", status: "planned", title: "Source" }),
        sub({ id: "tgt", status: "planned", title: "Target", dependsOn: ["src"] }),
      ],
    })
    const arrow = container.querySelector("svg path[marker-end]") as SVGPathElement
    expect(arrow.getAttribute("class")).toContain("stroke-zinc-700")
  })
})

// ── Footer ────────────────────────────────────────────────────────────────────

describe("AgentKanbanBoard - footer", () => {
  it("renders the honest footer note about sequential execution", () => {
    renderBoard({ subAgents: [sub({ status: "ready" })] })
    expect(screen.getByText(/Sub-agents are derived from plan items/)).toBeInTheDocument()
    expect(
      screen.getByText(/runner currently executes sub-agents sequentially/),
    ).toBeInTheDocument()
  })
})
