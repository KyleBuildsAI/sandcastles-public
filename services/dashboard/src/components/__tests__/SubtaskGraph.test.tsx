/**
 * SubtaskGraph - props-only graph/layout component coverage.
 *
 * SubtaskGraph is a pure, props-only React component: no router, no
 * react-query, no fetch, no @xyflow. Its only collaborators are the
 * `lucide-react` ArrowDown icon (renders an inert SVG in jsdom) and the
 * private SubtaskCard / StatusBadge helpers (rendered for real). So these
 * tests are render-and-assert: build realistic Subtask fixtures and walk
 * every branch.
 *
 * Branch surface we cover:
 *   - Empty input → renders nothing (the `!subtasks.length` early return).
 *   - Roots (depends_on.length === 0) laid out in the parallel flex band;
 *     dependents (depends_on.length > 0) stacked below.
 *   - The connector ArrowDown gate: shown only when BOTH roots AND deps
 *     exist; omitted when roots-only or deps-only.
 *   - StatusBadge color map: every known status (completed / executing /
 *     pending / failed / awaiting_input) plus the unknown-status fallback.
 *   - SubtaskCard: key + assistant_slug rendering, the latency_ms suffix
 *     (truthy → "· N.Ns", null and 0 → no suffix), and the depends_on line
 *     (present → "depends: a, b"; empty → omitted).
 *
 * Repeated-text safety: status labels, assistant slugs, and "depends:" can
 * appear on multiple cards, so every per-card assertion is scoped with
 * `within(card)` (cards located via their unique mono `key` text) and
 * negative/multiplicity assertions use queryAllByText / getAllByText.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Test lives in
 * src/components/__tests__, so the component imports as "../SubtaskGraph".
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import SubtaskGraph from "../SubtaskGraph"

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Subtask {
  key: string
  description: string
  assistant_slug: string
  status: string
  output: string | null
  depends_on: string[]
  latency_ms: number | null
}

function subtask(over: Partial<Subtask> = {}): Subtask {
  return {
    key: "st-1",
    description: "Do the thing",
    assistant_slug: "researcher",
    status: "pending",
    output: null,
    depends_on: [],
    latency_ms: null,
    ...over,
  }
}

/**
 * Find the card <div> for a subtask by its unique mono `key` text. Every card
 * renders its key exactly once, so this is a stable, unambiguous anchor. We
 * walk up to the card root (the min-w-[200px] padded container) and scope all
 * per-card assertions to it.
 */
function card(key: string): HTMLElement {
  const keyEl = screen.getByText(key)
  // key span → header row (flex) → card root
  const root = keyEl.closest("div.min-w-\\[200px\\]") as HTMLElement
  expect(root).not.toBeNull()
  return root
}

// ── Empty / early return ──────────────────────────────────────────────────────

describe("SubtaskGraph - empty input", () => {
  it("renders nothing when there are no subtasks", () => {
    const { container } = render(<SubtaskGraph subtasks={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})

// ── Roots-only layout ─────────────────────────────────────────────────────────

describe("SubtaskGraph - roots only", () => {
  it("renders each root subtask card and omits the connector arrow", () => {
    const { container } = render(
      <SubtaskGraph
        subtasks={[
          subtask({ key: "root-a", assistant_slug: "alpha", status: "completed" }),
          subtask({ key: "root-b", assistant_slug: "beta", status: "executing" }),
        ]}
      />,
    )

    // Both root keys are present.
    expect(screen.getByText("root-a")).toBeInTheDocument()
    expect(screen.getByText("root-b")).toBeInTheDocument()

    // Per-card content scoped to avoid cross-card duplicate-text collisions.
    expect(within(card("root-a")).getByText("alpha")).toBeInTheDocument()
    expect(within(card("root-a")).getByText("completed")).toBeInTheDocument()
    expect(within(card("root-b")).getByText("beta")).toBeInTheDocument()
    expect(within(card("root-b")).getByText("executing")).toBeInTheDocument()

    // No deps → no ArrowDown connector (lucide renders an <svg>).
    expect(container.querySelector("svg")).toBeNull()

    // No depends line on any card.
    expect(screen.queryAllByText(/^depends:/)).toHaveLength(0)
  })
})

// ── Deps-only layout ──────────────────────────────────────────────────────────

describe("SubtaskGraph - dependents only", () => {
  it("renders dependent cards with their depends line and omits the arrow when there are no roots", () => {
    const { container } = render(
      <SubtaskGraph
        subtasks={[
          subtask({ key: "dep-a", depends_on: ["x"], status: "pending" }),
          subtask({ key: "dep-b", depends_on: ["x", "y"], status: "failed" }),
        ]}
      />,
    )

    expect(screen.getByText("dep-a")).toBeInTheDocument()
    expect(screen.getByText("dep-b")).toBeInTheDocument()

    // depends_on join → comma-separated, scoped per card.
    expect(within(card("dep-a")).getByText("depends: x")).toBeInTheDocument()
    expect(within(card("dep-b")).getByText("depends: x, y")).toBeInTheDocument()

    // roots.length === 0 → the (roots && deps) arrow gate is false.
    expect(container.querySelector("svg")).toBeNull()
  })
})

// ── Roots + deps → connector arrow ─────────────────────────────────────────────

describe("SubtaskGraph - mixed roots and dependents", () => {
  it("renders the ArrowDown connector exactly once when both groups are present", () => {
    const { container } = render(
      <SubtaskGraph
        subtasks={[
          subtask({ key: "root-1", depends_on: [] }),
          subtask({ key: "dep-1", depends_on: ["root-1"] }),
        ]}
      />,
    )

    expect(screen.getByText("root-1")).toBeInTheDocument()
    expect(screen.getByText("dep-1")).toBeInTheDocument()

    // Both a root and a dep exist → the single connector SVG is rendered.
    const svgs = container.querySelectorAll("svg")
    expect(svgs).toHaveLength(1)

    // The dependent card carries its depends line; the root does not.
    expect(within(card("dep-1")).getByText("depends: root-1")).toBeInTheDocument()
    expect(within(card("root-1")).queryByText(/^depends:/)).toBeNull()
  })

  it("preserves input order across multiple roots and multiple dependents", () => {
    render(
      <SubtaskGraph
        subtasks={[
          subtask({ key: "r1", depends_on: [] }),
          subtask({ key: "r2", depends_on: [] }),
          subtask({ key: "d1", depends_on: ["r1"] }),
          subtask({ key: "d2", depends_on: ["r1", "r2"] }),
        ]}
      />,
    )
    for (const key of ["r1", "r2", "d1", "d2"]) {
      expect(screen.getByText(key)).toBeInTheDocument()
    }
    expect(within(card("d2")).getByText("depends: r1, r2")).toBeInTheDocument()
  })
})

// ── StatusBadge color map (every known status + fallback) ──────────────────────

describe("SubtaskGraph - StatusBadge color variants", () => {
  const known: Array<[string, string]> = [
    ["completed", "green"],
    ["executing", "yellow"],
    ["pending", "zinc"],
    ["failed", "red"],
    ["awaiting_input", "purple"],
  ]

  it.each(known)("renders the %s status with its mapped color classes", (status, hue) => {
    render(<SubtaskGraph subtasks={[subtask({ key: `k-${status}`, status })]} />)
    const badge = within(card(`k-${status}`)).getByText(status)
    expect(badge.className).toContain(hue)
  })

  it("falls back to the neutral zinc classes for an unknown status", () => {
    render(<SubtaskGraph subtasks={[subtask({ key: "k-weird", status: "weird_state" })]} />)
    const badge = within(card("k-weird")).getByText("weird_state")
    // Fallback string is "bg-zinc-700 text-zinc-300 border-zinc-600".
    expect(badge.className).toContain("bg-zinc-700")
    expect(badge.className).toContain("text-zinc-300")
    expect(badge.className).toContain("border-zinc-600")
  })
})

// ── SubtaskCard latency formatting ─────────────────────────────────────────────

describe("SubtaskGraph - latency suffix", () => {
  it("appends a formatted seconds suffix when latency_ms is a positive number", () => {
    render(<SubtaskGraph subtasks={[subtask({ key: "lat-1", assistant_slug: "worker", latency_ms: 2500 })]} />)
    // assistant_slug + " · 2.5s" share the same text node.
    expect(within(card("lat-1")).getByText("worker · 2.5s")).toBeInTheDocument()
  })

  it("omits the suffix when latency_ms is null", () => {
    render(<SubtaskGraph subtasks={[subtask({ key: "lat-null", assistant_slug: "solo", latency_ms: null })]} />)
    const slugLine = within(card("lat-null")).getByText("solo")
    expect(slugLine.textContent).toBe("solo")
  })

  it("omits the suffix when latency_ms is 0 (falsy, not formatted)", () => {
    render(<SubtaskGraph subtasks={[subtask({ key: "lat-zero", assistant_slug: "zero", latency_ms: 0 })]} />)
    const slugLine = within(card("lat-zero")).getByText("zero")
    expect(slugLine.textContent).toBe("zero")
  })

  it("rounds the seconds suffix to one decimal place via toFixed(1)", () => {
    render(<SubtaskGraph subtasks={[subtask({ key: "lat-round", assistant_slug: "rnd", latency_ms: 1234 })]} />)
    expect(within(card("lat-round")).getByText("rnd · 1.2s")).toBeInTheDocument()
  })
})

// ── Dense smoke render ─────────────────────────────────────────────────────────

describe("SubtaskGraph - dense mixed smoke render", () => {
  it("renders every card, the connector, and every distinct status without collision", () => {
    const { container } = render(
      <SubtaskGraph
        subtasks={[
          subtask({ key: "research", assistant_slug: "researcher", status: "completed", latency_ms: 4200, depends_on: [] }),
          subtask({ key: "scaffold", assistant_slug: "builder", status: "executing", latency_ms: null, depends_on: [] }),
          subtask({ key: "review", assistant_slug: "reviewer", status: "awaiting_input", latency_ms: 900, depends_on: ["research"] }),
          subtask({ key: "ship", assistant_slug: "shipper", status: "failed", latency_ms: null, depends_on: ["scaffold", "review"] }),
        ]}
      />,
    )

    // All four cards present.
    for (const key of ["research", "scaffold", "review", "ship"]) {
      expect(screen.getByText(key)).toBeInTheDocument()
    }

    // Connector present (roots + deps both exist).
    expect(container.querySelectorAll("svg")).toHaveLength(1)

    // Status badges, each scoped to its own card.
    expect(within(card("research")).getByText("completed")).toBeInTheDocument()
    expect(within(card("scaffold")).getByText("executing")).toBeInTheDocument()
    expect(within(card("review")).getByText("awaiting_input")).toBeInTheDocument()
    expect(within(card("ship")).getByText("failed")).toBeInTheDocument()

    // Latency present on the roots that have it; absent on the null ones.
    expect(within(card("research")).getByText("researcher · 4.2s")).toBeInTheDocument()
    expect(within(card("scaffold")).getByText("builder").textContent).toBe("builder")

    // Dependents carry their joined depends lines.
    expect(within(card("review")).getByText("depends: research")).toBeInTheDocument()
    expect(within(card("ship")).getByText("depends: scaffold, review")).toBeInTheDocument()

    // Exactly two cards render a depends line (the two dependents).
    expect(screen.getAllByText(/^depends:/)).toHaveLength(2)
  })
})
