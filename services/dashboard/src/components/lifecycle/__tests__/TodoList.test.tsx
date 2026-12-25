/**
 * TodoList - left-pane Todo view rendered during Phase 4 (Execute) (§A.5).
 *
 * The component is pure-presentational: no router, no react-query, no fetch,
 * no context. Its only props are `steps: TodoItem[]` and `progress: number`,
 * and its only internal logic is a `useMemo` that groups steps sharing a
 * `parallel_group` signature into a single expandable node. We therefore
 * render it directly (no provider wrapper) and drive every branch:
 *
 *   - header counters: completedCount / total and the rounded progress %,
 *     plus the progress-bar width clamp (negative → 0, >100 → 100, mid value
 *     passed through, rounding of fractional progress in the label).
 *   - StatusIcon: all four status variants (completed/in_progress/failed/
 *     pending) via their distinct lucide test-ids + colour classes.
 *   - solo rows: description always shown; agent_type shown only when present;
 *     error shown only when present; the row container class swap for
 *     in_progress (blue ring) vs completed (opacity-60) vs pending (neither).
 *   - parallel grouping: peers sharing a parallel_group collapse into one
 *     "Parallel (N steps)" node; the sub-counter copy ("X/N completed" with
 *     the optional "· K running" suffix); the <details>/<summary> expand
 *     affordance revealing each peer's description + icon.
 *   - groupStatus derivation across its full precedence ladder:
 *       failed (any failed) > completed (all completed) > in_progress
 *       (any running) > pending (otherwise) - including the row class each
 *       maps to.
 *   - signature stability: solo steps keyed by `_solo_<id>`, and the dedupe
 *     `seen` set so a later peer of an already-emitted group is skipped.
 *   - the empty-steps case (no rows, 0/0 · 0%).
 *
 * Vitest + @testing-library/react in jsdom (per vitest.config.ts).
 * Extensionless import to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import TodoList from "../TodoList"
import type { TodoItem, TodoStatus } from "../types"

// ── Fixtures ────────────────────────────────────────────────────────────────

let seq = 0
function step(over: Partial<TodoItem> = {}): TodoItem {
  seq += 1
  return {
    id: `s${seq}`,
    description: `step ${seq}`,
    status: "pending",
    ...over,
  }
}

beforeEach(() => {
  seq = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * lucide-react renders inline SVGs; the easiest stable hook is the
 * `lucide-<name>` class each icon stamps onto its root <svg>. Helper to
 * count a given icon across a container subtree.
 */
function iconCount(container: HTMLElement, name: string): number {
  return container.querySelectorAll(`svg.lucide-${name}`).length
}

// ── Header counters & progress bar ───────────────────────────────────────────

describe("TodoList - header", () => {
  it("renders the Todo title and a completed/total · progress counter", () => {
    const steps = [
      step({ status: "completed" }),
      step({ status: "completed" }),
      step({ status: "pending" }),
    ]
    render(<TodoList steps={steps} progress={66.6} />)

    expect(screen.getByRole("heading", { name: "Todo" })).toBeInTheDocument()
    // completedCount/total · round(progress)%
    expect(screen.getByText("2/3 · 67%")).toBeInTheDocument()
  })

  it("rounds the progress percentage in the label", () => {
    render(<TodoList steps={[step()]} progress={49.4} />)
    expect(screen.getByText("0/1 · 49%")).toBeInTheDocument()
  })

  it("renders 0/0 · 0% for an empty step list and no rows", () => {
    const { container } = render(<TodoList steps={[]} progress={0} />)
    expect(screen.getByText("0/0 · 0%")).toBeInTheDocument()
    // No list items at all.
    expect(container.querySelectorAll("ol > li")).toHaveLength(0)
  })

  it("clamps the progress-bar width to 100% when progress exceeds 100", () => {
    const { container } = render(<TodoList steps={[step()]} progress={150} />)
    const bar = container.querySelector("header .bg-blue-500") as HTMLElement
    expect(bar).toBeTruthy()
    expect(bar.style.width).toBe("100%")
    // The label still shows the rounded raw value.
    expect(screen.getByText("0/1 · 150%")).toBeInTheDocument()
  })

  it("clamps the progress-bar width to 0% when progress is negative", () => {
    const { container } = render(<TodoList steps={[step()]} progress={-25} />)
    const bar = container.querySelector("header .bg-blue-500") as HTMLElement
    expect(bar.style.width).toBe("0%")
    expect(screen.getByText("0/1 · -25%")).toBeInTheDocument()
  })

  it("passes a mid-range progress value straight through to the bar width", () => {
    const { container } = render(<TodoList steps={[step()]} progress={42} />)
    const bar = container.querySelector("header .bg-blue-500") as HTMLElement
    expect(bar.style.width).toBe("42%")
  })
})

// ── StatusIcon - every status variant ────────────────────────────────────────

describe("TodoList - StatusIcon variants (solo rows)", () => {
  const cases: Array<{ status: TodoStatus; icon: string; colorClass: string }> = [
    { status: "completed", icon: "circle-check", colorClass: "text-green-400" },
    { status: "in_progress", icon: "loader-circle", colorClass: "text-blue-400" },
    { status: "failed", icon: "circle-x", colorClass: "text-red-400" },
    { status: "pending", icon: "circle", colorClass: "text-zinc-600" },
  ]

  for (const { status, icon, colorClass } of cases) {
    it(`renders the ${status} icon with the ${colorClass} colour`, () => {
      const { container } = render(
        <TodoList steps={[step({ status })]} progress={0} />,
      )
      const svg = container.querySelector("ol svg") as SVGElement
      expect(svg).toBeTruthy()
      expect(svg.classList.contains(colorClass.split(" ")[0])).toBe(true)
      // The matching lucide icon is present exactly once in the row.
      expect(iconCount(container.querySelector("ol") as HTMLElement, icon)).toBe(1)
    })
  }

  it("spins the in_progress loader icon", () => {
    const { container } = render(
      <TodoList steps={[step({ status: "in_progress" })]} progress={0} />,
    )
    const svg = container.querySelector("ol svg") as SVGElement
    expect(svg.classList.contains("animate-spin")).toBe(true)
  })
})

// ── Solo rows - description / agent_type / error / row classes ────────────────

describe("TodoList - solo rows", () => {
  it("always shows the step description", () => {
    render(<TodoList steps={[step({ description: "Compile the report" })]} progress={0} />)
    expect(screen.getByText("Compile the report")).toBeInTheDocument()
  })

  it("shows the agent_type line only when agent_type is present", () => {
    render(
      <TodoList
        steps={[
          step({ id: "with", description: "with agent", agent_type: "planner" }),
          step({ id: "without", description: "without agent" }),
        ]}
        progress={0}
      />,
    )
    expect(screen.getByText("planner")).toBeInTheDocument()
    // The agent-less row renders no agent_type sub-line; only its description.
    const without = screen.getByText("without agent").closest("li") as HTMLElement
    expect(within(without).queryByText("planner")).toBeNull()
  })

  it("shows the error line only when error is present, in red monospace", () => {
    const { container } = render(
      <TodoList
        steps={[
          step({ id: "boom", description: "exploded", status: "failed", error: "ENOENT: missing file" }),
          step({ id: "ok", description: "fine", status: "completed" }),
        ]}
        progress={50}
      />,
    )
    const errEl = screen.getByText("ENOENT: missing file")
    expect(errEl).toBeInTheDocument()
    expect(errEl.classList.contains("text-red-400")).toBe(true)
    expect(errEl.classList.contains("font-mono")).toBe(true)
    // Exactly one error text node renders (the failed row's); the completed
    // (no-error) row contributes none. Scope to <div> to exclude the red
    // XCircle icon, which also carries text-red-400.
    expect(container.querySelectorAll("ol div.text-red-400")).toHaveLength(1)
  })

  it("applies the blue-ring highlight class to an in_progress solo row", () => {
    render(<TodoList steps={[step({ status: "in_progress", description: "running now" })]} progress={20} />)
    const li = screen.getByText("running now").closest("li") as HTMLElement
    expect(li.className).toContain("ring-blue-500/30")
    expect(li.className).toContain("bg-blue-500/10")
  })

  it("applies the dimmed opacity class to a completed solo row", () => {
    render(<TodoList steps={[step({ status: "completed", description: "all done" })]} progress={100} />)
    const li = screen.getByText("all done").closest("li") as HTMLElement
    expect(li.className).toContain("opacity-60")
    expect(li.className).not.toContain("ring-blue-500/30")
  })

  it("applies neither highlight nor dim class to a pending solo row", () => {
    render(<TodoList steps={[step({ status: "pending", description: "waiting" })]} progress={0} />)
    const li = screen.getByText("waiting").closest("li") as HTMLElement
    expect(li.className).not.toContain("ring-blue-500/30")
    expect(li.className).not.toContain("opacity-60")
  })

  it("applies neither highlight nor dim class to a failed solo row", () => {
    render(<TodoList steps={[step({ status: "failed", description: "broke", error: "x" })]} progress={0} />)
    const li = screen.getByText("broke").closest("li") as HTMLElement
    expect(li.className).not.toContain("ring-blue-500/30")
    expect(li.className).not.toContain("opacity-60")
  })

  it("renders multiple solo steps in order as distinct list items", () => {
    const { container } = render(
      <TodoList
        steps={[
          step({ id: "a", description: "first" }),
          step({ id: "b", description: "second" }),
          step({ id: "c", description: "third" }),
        ]}
        progress={0}
      />,
    )
    const items = container.querySelectorAll("ol > li")
    expect(items).toHaveLength(3)
    expect(within(items[0] as HTMLElement).getByText("first")).toBeInTheDocument()
    expect(within(items[2] as HTMLElement).getByText("third")).toBeInTheDocument()
  })
})

// ── Parallel grouping ─────────────────────────────────────────────────────────

describe("TodoList - parallel groups", () => {
  /** Two peers sharing a parallel_group should collapse into a single node. */
  function group(statuses: TodoStatus[], sig = "g1"): TodoItem[] {
    return statuses.map((status, index) =>
      step({ id: `${sig}-${index}`, description: `${sig} peer ${index}`, status, parallel_group: sig }),
    )
  }

  it("collapses peers sharing a parallel_group into one 'Parallel (N steps)' node", () => {
    const { container } = render(
      <TodoList steps={group(["pending", "pending", "pending"])} progress={0} />,
    )
    // One outer <li> for the whole group, not three.
    expect(container.querySelectorAll("ol > li")).toHaveLength(1)
    expect(screen.getByText("Parallel (3 steps)")).toBeInTheDocument()
  })

  it("renders the X/N completed sub-counter without a running suffix when nothing is in progress", () => {
    render(<TodoList steps={group(["completed", "pending"])} progress={0} />)
    expect(screen.getByText("1/2 completed")).toBeInTheDocument()
  })

  it("appends the '· K running' suffix when peers are in progress", () => {
    render(<TodoList steps={group(["completed", "in_progress", "in_progress"])} progress={0} />)
    // The sub-counter text node concatenates "1/3 completed" + " · 2 running".
    expect(screen.getByText(/1\/3 completed/)).toBeInTheDocument()
    expect(screen.getByText(/· 2 running/)).toBeInTheDocument()
  })

  it("marks the group failed when any peer has failed (highest precedence)", () => {
    const { container } = render(
      <TodoList steps={group(["completed", "in_progress", "failed"])} progress={0} />,
    )
    const li = screen.getByText("Parallel (3 steps)").closest("li") as HTMLElement
    // failed group → red X icon at the group head, and no highlight/dim class.
    expect(iconCount(li, "circle-x")).toBeGreaterThanOrEqual(1)
    expect(li.className).not.toContain("ring-blue-500/30")
    expect(li.className).not.toContain("opacity-60")
    // sanity: the failing peer is still present in the expandable subtree.
    expect(within(li).getByText("g1 peer 2")).toBeInTheDocument()
    // The group-head svg specifically is the red X.
    expect(container.querySelector("ol > li > svg")?.classList.contains("text-red-400")).toBe(true)
  })

  it("marks the group completed (dimmed) when every peer is completed", () => {
    const { container } = render(
      <TodoList steps={group(["completed", "completed"])} progress={100} />,
    )
    const li = screen.getByText("Parallel (2 steps)").closest("li") as HTMLElement
    expect(li.className).toContain("opacity-60")
    expect(container.querySelector("ol > li > svg")?.classList.contains("text-green-400")).toBe(true)
  })

  it("marks the group in_progress (blue ring) when a peer is running but none failed/all-complete", () => {
    const { container } = render(
      <TodoList steps={group(["completed", "in_progress"])} progress={50} />,
    )
    const li = screen.getByText("Parallel (2 steps)").closest("li") as HTMLElement
    expect(li.className).toContain("ring-blue-500/30")
    expect(container.querySelector("ol > li > svg")?.classList.contains("text-blue-400")).toBe(true)
  })

  it("marks the group pending when no peer is failed/completed-all/running", () => {
    const { container } = render(
      <TodoList steps={group(["pending", "pending"])} progress={0} />,
    )
    const li = screen.getByText("Parallel (2 steps)").closest("li") as HTMLElement
    expect(li.className).not.toContain("ring-blue-500/30")
    expect(li.className).not.toContain("opacity-60")
    expect(container.querySelector("ol > li > svg")?.classList.contains("text-zinc-600")).toBe(true)
  })

  it("reveals each peer's description and icon when the <details> is expanded", async () => {
    const user = userEvent.setup()
    render(<TodoList steps={group(["completed", "in_progress", "pending"])} progress={0} />)

    const summary = screen.getByText("expand")
    await user.click(summary)

    // All three peer descriptions are now present in the expanded subtree.
    expect(screen.getByText("g1 peer 0")).toBeInTheDocument()
    expect(screen.getByText("g1 peer 1")).toBeInTheDocument()
    expect(screen.getByText("g1 peer 2")).toBeInTheDocument()
  })

  it("renders one status icon per peer inside the expanded group subtree", () => {
    const { container } = render(
      <TodoList steps={group(["completed", "in_progress", "failed"])} progress={0} />,
    )
    const li = screen.getByText("Parallel (3 steps)").closest("li") as HTMLElement
    const detailsList = li.querySelector("details ul") as HTMLElement
    expect(detailsList).toBeTruthy()
    // Inside the expandable peer list: one icon per peer.
    expect(detailsList.querySelectorAll("svg")).toHaveLength(3)
    expect(iconCount(detailsList, "circle-check")).toBe(1)
    expect(iconCount(detailsList, "loader-circle")).toBe(1)
    expect(iconCount(detailsList, "circle-x")).toBe(1)
  })

  it("keeps independent parallel groups as separate nodes", () => {
    const steps = [
      ...group(["completed", "completed"], "alpha"),
      ...group(["in_progress", "pending"], "beta"),
    ]
    const { container } = render(<TodoList steps={steps} progress={50} />)
    expect(container.querySelectorAll("ol > li")).toHaveLength(2)
    expect(screen.getAllByText(/Parallel \(2 steps\)/)).toHaveLength(2)
  })

  it("interleaves solo steps and grouped steps preserving first-seen order", () => {
    const steps: TodoItem[] = [
      step({ id: "solo-1", description: "solo one" }),
      ...group(["pending", "pending"], "gx"),
      step({ id: "solo-2", description: "solo two", status: "completed" }),
    ]
    const { container } = render(<TodoList steps={steps} progress={25} />)
    const items = container.querySelectorAll("ol > li")
    expect(items).toHaveLength(3)
    expect(within(items[0] as HTMLElement).getByText("solo one")).toBeInTheDocument()
    expect(within(items[1] as HTMLElement).getByText("Parallel (2 steps)")).toBeInTheDocument()
    expect(within(items[2] as HTMLElement).getByText("solo two")).toBeInTheDocument()
  })

  it("treats a lone member of a parallel_group as a solo row (peers.length === 1)", () => {
    // A single step carrying a parallel_group has no peers, so it renders as a
    // plain solo row, not a 'Parallel (1 steps)' node.
    render(
      <TodoList
        steps={[step({ id: "lonely", description: "the only one", parallel_group: "solo-sig" })]}
        progress={0}
      />,
    )
    expect(screen.getByText("the only one")).toBeInTheDocument()
    expect(screen.queryByText(/Parallel \(/)).toBeNull()
  })

  it("dedupes repeated signatures so a group is emitted exactly once (seen set)", () => {
    // Three peers in one group, all sharing the signature, must yield a single
    // group node - the `seen` guard skips the 2nd and 3rd occurrences.
    const { container } = render(
      <TodoList steps={group(["pending", "in_progress", "completed"])} progress={33} />,
    )
    expect(container.querySelectorAll("ol > li")).toHaveLength(1)
    expect(screen.getByText("Parallel (3 steps)")).toBeInTheDocument()
    // 1 completed of 3, plus a "· 1 running" suffix (one in_progress peer)
    // that splits the text node - match each fragment independently.
    expect(screen.getByText(/1\/3 completed/)).toBeInTheDocument()
    expect(screen.getByText(/· 1 running/)).toBeInTheDocument()
  })
})

// ── Re-render / memo stability ────────────────────────────────────────────────

describe("TodoList - re-render behaviour", () => {
  it("recomputes the grouping when the steps prop changes", () => {
    const { rerender, container } = render(
      <TodoList steps={[step({ id: "x", description: "before" })]} progress={0} />,
    )
    expect(screen.getByText("before")).toBeInTheDocument()

    rerender(
      <TodoList
        steps={[
          step({ id: "y1", description: "after a", parallel_group: "p" }),
          step({ id: "y2", description: "after b", parallel_group: "p" }),
        ]}
        progress={10}
      />,
    )
    expect(screen.queryByText("before")).toBeNull()
    expect(container.querySelectorAll("ol > li")).toHaveLength(1)
    expect(screen.getByText("Parallel (2 steps)")).toBeInTheDocument()
  })

  it("updates the header counter when progress and completion change on re-render", () => {
    const { rerender } = render(
      <TodoList steps={[step({ id: "a", status: "pending" })]} progress={0} />,
    )
    expect(screen.getByText("0/1 · 0%")).toBeInTheDocument()

    rerender(<TodoList steps={[step({ id: "a", status: "completed" })]} progress={100} />)
    expect(screen.getByText("1/1 · 100%")).toBeInTheDocument()
  })
})
