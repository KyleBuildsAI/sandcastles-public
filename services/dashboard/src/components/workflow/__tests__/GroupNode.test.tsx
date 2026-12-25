/**
 * GroupNode - labeled fan-out container node coverage.
 *
 * GroupNode is a pure, props-only React component: it takes a `data` bag
 * (Record<string, unknown>) plus an optional `selected` flag and renders a
 * three-mode card (empty / waiting / row list) with a header summary and a
 * config footer. No router, no react-query, no fetch, and although it lives in
 * the @xyflow/react node world it does NOT touch any xyflow runtime API
 * (no Handle, no useReactFlow) - so it renders standalone with zero providers.
 * The only collaborators are lucide-react icons. These tests are therefore
 * render-and-assert over realistic `data` fixtures, walking every branch:
 *
 *   - label default ("Group") vs. supplied; group eyebrow always present.
 *   - concurrency: default 1 (non-number) vs. supplied number (incl. 0).
 *   - inputArrayPath: present → "input: <path>"; absent → "no input array".
 *   - selected → ring-2 ring class; unselected → no ring.
 *   - Body mode 1: __instances === undefined → empty body, no header summary,
 *     no "Waiting" line, no rows.
 *   - Body mode 2: __instances === [] → "Waiting for upstream array…" line +
 *     a "0 / 0 complete" header summary (instances !== undefined).
 *   - Body mode 3: __instances === [...] → one row per element, header summary
 *     "complete / total" with the failed suffix only when failed > 0.
 *   - StatusGlyph + rowToneClass across all five statuses (pending / running /
 *     succeeded / failed / skipped): glyph svg presence + tone class on the row.
 *   - previewInput branches: null/undefined → "-", short string verbatim, long
 *     string truncated with "…", object → JSON, long object JSON truncated,
 *     unserializable (circular) → String(v).
 *   - Failed-row inline error: shown only on failed+error, truncated > 80 chars
 *     with the full text in the title attr; absent on non-failed or no error.
 *   - Retry button: only on failed rows AND only when data.__retry is painted;
 *     disabled when retryBusyId === inst.id (spinner) else enabled (RotateCcw);
 *     click fires retry(inst.id) and stops propagation to the card.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom. Labels like the instance index, the
 * "complete" summary, and status glyphs can repeat across rows, so duplicate-
 * prone lookups are scoped with within(...) / getAllByText.
 */
import { describe, it, expect, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import GroupNode from "../GroupNode"

// ── Fixtures ─────────────────────────────────────────────────────────────────

type RunInstanceStatus = "pending" | "running" | "succeeded" | "failed" | "skipped"

interface RunInstanceRow {
  id: string
  group_node_id: string
  instance_index: number
  status: RunInstanceStatus
  input: unknown
  output: unknown
  error: string | null
  started_at: string | null
  completed_at: string | null
}

let idSeq = 0
function instance(over: Partial<RunInstanceRow> = {}): RunInstanceRow {
  idSeq += 1
  return {
    id: `inst-${idSeq}`,
    group_node_id: "grp-1",
    instance_index: idSeq,
    status: "pending",
    input: null,
    output: null,
    error: null,
    started_at: null,
    completed_at: null,
    ...over,
  }
}

function renderNode(
  data: Record<string, unknown> = {},
  selected?: boolean,
) {
  return render(<GroupNode data={data} selected={selected} />)
}

// The card root is the only top-level child of the render container.
function root(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement
}

// Header is the first child of the card; footer is the last.
function header(container: HTMLElement): HTMLElement {
  return root(container).firstElementChild as HTMLElement
}
function footer(container: HTMLElement): HTMLElement {
  return root(container).lastElementChild as HTMLElement
}

// ── Header: label + eyebrow ───────────────────────────────────────────────────

describe("GroupNode - header label", () => {
  it("falls back to 'Group' when no label is supplied", () => {
    const { container } = renderNode({})
    expect(within(header(container)).getByText("Group")).toBeInTheDocument()
    expect(within(header(container)).getByText("group")).toBeInTheDocument()
  })

  it("renders the supplied label", () => {
    const { container } = renderNode({ label: "Per-file fan-out" })
    expect(within(header(container)).getByText("Per-file fan-out")).toBeInTheDocument()
  })
})

// ── Footer: concurrency + inputArrayPath ──────────────────────────────────────

describe("GroupNode - footer config", () => {
  it("defaults concurrency to 1 when not a number", () => {
    const { container } = renderNode({ concurrency: "nope" })
    expect(within(footer(container)).getByText("concurrency:")).toBeInTheDocument()
    expect(within(footer(container)).getByText("1")).toBeInTheDocument()
  })

  it("renders a supplied numeric concurrency (including 0)", () => {
    const { container } = renderNode({ concurrency: 0 })
    expect(within(footer(container)).getByText("0")).toBeInTheDocument()
  })

  it("shows the input array path when present", () => {
    const { container } = renderNode({ inputArrayPath: "$.items" })
    const foot = footer(container)
    expect(within(foot).getByText("input:")).toBeInTheDocument()
    expect(within(foot).getByText("$.items")).toBeInTheDocument()
    expect(within(foot).queryByText("no input array")).not.toBeInTheDocument()
  })

  it("shows the 'no input array' placeholder when the path is absent / non-string", () => {
    const { container } = renderNode({ inputArrayPath: 123 })
    expect(within(footer(container)).getByText("no input array")).toBeInTheDocument()
  })
})

// ── Selected ring ─────────────────────────────────────────────────────────────

describe("GroupNode - selection ring", () => {
  it("adds the ring classes when selected", () => {
    const { container } = renderNode({ label: "G" }, true)
    expect(root(container).className).toContain("ring-2")
    expect(root(container).className).toContain("ring-blue-400/60")
  })

  it("omits the ring when not selected", () => {
    const { container } = renderNode({ label: "G" }, false)
    expect(root(container).className).not.toContain("ring-2")
  })

  it("omits the ring when selected is undefined", () => {
    const { container } = renderNode({ label: "G" })
    expect(root(container).className).not.toContain("ring-2")
  })
})

// ── Body mode 1: no run (instances === undefined) ─────────────────────────────

describe("GroupNode - body: pre-run (no instances)", () => {
  it("renders an empty body with no header summary and no rows", () => {
    const { container } = renderNode({ label: "G", concurrency: 3 })
    // No progress summary in the header.
    expect(within(header(container)).queryByText(/complete/)).not.toBeInTheDocument()
    // No waiting line.
    expect(screen.queryByText("Waiting for upstream array…")).not.toBeInTheDocument()
    // No instance rows.
    expect(screen.queryByText(/^#/)).not.toBeInTheDocument()
  })
})

// ── Body mode 2: run active, executor not yet reached (instances === []) ──────

describe("GroupNode - body: waiting (empty instances array)", () => {
  it("renders the 'Waiting for upstream array…' line and a 0/0 header summary", () => {
    const { container } = renderNode({ label: "G", __instances: [] })
    expect(screen.getByText("Waiting for upstream array…")).toBeInTheDocument()
    // Header summary appears because instances !== undefined: "0 / 0 complete".
    const summary = within(header(container)).getByText(/complete/)
    expect(summary.textContent).toContain("0 / 0 complete")
    // No failed suffix when there are no failures.
    expect(summary.textContent).not.toContain("failed")
  })
})

// ── Body mode 3: populated rows + header summary ──────────────────────────────

describe("GroupNode - body: populated rows", () => {
  it("renders one row per instance with its zero-padded index marker", () => {
    const { container } = renderNode({
      label: "G",
      __instances: [
        instance({ instance_index: 0, input: "alpha" }),
        instance({ instance_index: 1, input: "beta" }),
        instance({ instance_index: 2, input: "gamma" }),
      ],
    })
    expect(screen.getByText("#0")).toBeInTheDocument()
    expect(screen.getByText("#1")).toBeInTheDocument()
    expect(screen.getByText("#2")).toBeInTheDocument()
    expect(screen.getByText("alpha")).toBeInTheDocument()
    expect(screen.getByText("beta")).toBeInTheDocument()
    expect(screen.getByText("gamma")).toBeInTheDocument()
    // Header summary reflects the mixed terminal/in-flight counts.
    expect(within(header(container)).getByText(/complete/).textContent).toContain("0 / 3 complete")
  })

  it("counts succeeded + failed + skipped as complete and shows the failed suffix", () => {
    const { container } = renderNode({
      label: "G",
      __instances: [
        instance({ status: "succeeded", input: "a" }),
        instance({ status: "failed", input: "b", error: "nope" }),
        instance({ status: "skipped", input: "c" }),
        instance({ status: "running", input: "d" }),
        instance({ status: "pending", input: "e" }),
      ],
    })
    // 3 terminal (succeeded+failed+skipped) of 5 total, 1 failed.
    const summary = within(header(container)).getByText(/complete/)
    expect(summary.textContent).toContain("3 / 5 complete")
    expect(summary.textContent).toContain("· 1 failed")
  })

  it("omits the failed suffix when no instance failed", () => {
    const { container } = renderNode({
      label: "G",
      __instances: [instance({ status: "succeeded" }), instance({ status: "running" })],
    })
    const summary = within(header(container)).getByText(/complete/)
    expect(summary.textContent).toContain("1 / 2 complete")
    expect(summary.textContent).not.toContain("failed")
  })
})

// ── StatusGlyph + rowToneClass across all five statuses ───────────────────────

describe("GroupNode - per-status glyph + row tone", () => {
  // Each row is the [glyph][index][body] flex container. Scope by the index
  // marker's row so repeated glyphs across rows don't collide.
  function rowFor(container: HTMLElement, idx: number): HTMLElement {
    return screen.getByText(`#${idx}`).closest("div.flex.items-start") as HTMLElement
  }

  const cases: Array<[RunInstanceStatus, string]> = [
    ["pending", "text-sc-dim"],
    ["running", "animate-pulse"],
    ["succeeded", "text-sc-text"],
    ["failed", "text-sc-text"],
    ["skipped", "line-through"],
  ]

  it.each(cases)("status %s applies the %s tone and renders a glyph svg", (status, toneFragment) => {
    const { container } = renderNode({
      label: "G",
      __instances: [instance({ instance_index: 7, status, input: "row", error: status === "failed" ? "boom" : null })],
    })
    const row = rowFor(container, 7)
    expect(row.className).toContain(toneFragment)
    // The StatusGlyph renders exactly one lucide svg in the glyph cell.
    expect(row.querySelector("svg")).not.toBeNull()
  })

  it("renders distinct glyphs for a mixed-status list (one svg per status cell)", () => {
    const { container } = renderNode({
      label: "G",
      __instances: [
        instance({ instance_index: 0, status: "pending" }),
        instance({ instance_index: 1, status: "running" }),
        instance({ instance_index: 2, status: "succeeded" }),
        instance({ instance_index: 3, status: "skipped" }),
      ],
    })
    // Four rows, each with its own glyph svg.
    const rows = root(container).querySelectorAll("div.flex.items-start")
    expect(rows.length).toBe(4)
    rows.forEach((r) => expect(r.querySelector("svg")).not.toBeNull())
  })
})

// ── previewInput branches ─────────────────────────────────────────────────────

describe("GroupNode - previewInput", () => {
  it("renders an em-dash for null input", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: null })] })
    expect(screen.getByText("-")).toBeInTheDocument()
  })

  it("renders an em-dash for undefined input", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: undefined })] })
    expect(screen.getByText("-")).toBeInTheDocument()
  })

  it("renders a short string verbatim", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: "hello world" })] })
    expect(screen.getByText("hello world")).toBeInTheDocument()
  })

  it("truncates a long string to 60 chars with an ellipsis", () => {
    const long = "x".repeat(120)
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: long })] })
    expect(screen.getByText("x".repeat(60) + "…")).toBeInTheDocument()
  })

  it("renders an object input as JSON", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: { a: 1 } })] })
    expect(screen.getByText('{"a":1}')).toBeInTheDocument()
  })

  it("truncates long JSON to 60 chars with an ellipsis", () => {
    const big = { value: "y".repeat(120) }
    const expected = JSON.stringify(big).slice(0, 60) + "…"
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: big })] })
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it("falls back to String(v) when the input cannot be JSON-serialized", () => {
    // A circular reference throws inside JSON.stringify → catch → String(v).
    const circular: Record<string, unknown> = {}
    circular.self = circular
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, input: circular })] })
    expect(screen.getByText("[object Object]")).toBeInTheDocument()
  })
})

// ── Failed-row inline error ───────────────────────────────────────────────────

describe("GroupNode - failed-row error line", () => {
  function rowFor(idx: number): HTMLElement {
    return screen.getByText(`#${idx}`).closest("div.flex.items-start") as HTMLElement
  }

  it("renders a short error inline below the input", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, status: "failed", input: "in", error: "kaboom" })] })
    expect(within(rowFor(0)).getByText("kaboom")).toBeInTheDocument()
  })

  it("truncates a long error to 80 chars with the full text kept in the title", () => {
    const longErr = "e".repeat(200)
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, status: "failed", input: "in", error: longErr })] })
    const errEl = within(rowFor(0)).getByText("e".repeat(80) + "…")
    expect(errEl).toBeInTheDocument()
    expect(errEl).toHaveAttribute("title", longErr)
  })

  it("does not render an error line for a failed row with no error text", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, status: "failed", input: "in", error: null })] })
    // Only the input preview exists in the body cell - no extra error sub-line.
    const row = rowFor(0)
    expect(within(row).getByText("in")).toBeInTheDocument()
    expect(row.querySelector("[title]")).toBeNull()
  })

  it("does not render an error line for a non-failed row even if error is set", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, status: "succeeded", input: "in", error: "stale" })] })
    expect(screen.queryByText("stale")).not.toBeInTheDocument()
  })
})

// ── Retry button ──────────────────────────────────────────────────────────────

describe("GroupNode - retry button", () => {
  function rowFor(idx: number): HTMLElement {
    return screen.getByText(`#${idx}`).closest("div.flex.items-start") as HTMLElement
  }

  it("does not render a retry button when no retry closure is painted", () => {
    renderNode({ label: "G", __instances: [instance({ instance_index: 0, status: "failed", input: "x", error: "boom" })] })
    expect(screen.queryByRole("button", { name: "Retry this instance" })).not.toBeInTheDocument()
  })

  it("does not render a retry button on a non-failed row even with a retry closure", () => {
    renderNode({
      label: "G",
      __retry: vi.fn(),
      __instances: [instance({ instance_index: 0, status: "succeeded", input: "x" })],
    })
    expect(screen.queryByRole("button", { name: "Retry this instance" })).not.toBeInTheDocument()
  })

  it("renders an enabled retry button on a failed row when a retry closure is present", () => {
    renderNode({
      label: "G",
      __retry: vi.fn(),
      __instances: [instance({ instance_index: 0, status: "failed", input: "x", error: "boom" })],
    })
    const btn = within(rowFor(0)).getByRole("button", { name: "Retry this instance" })
    expect(btn).toBeEnabled()
  })

  it("disables the retry button while its instance is the busy id (and spins)", () => {
    const inst = instance({ id: "busy-inst", instance_index: 0, status: "failed", input: "x", error: "boom" })
    const { container } = renderNode({
      label: "G",
      __retry: vi.fn(),
      __retry_busy_id: "busy-inst",
      __instances: [inst],
    })
    const btn = within(rowFor(0)).getByRole("button", { name: "Retry this instance" })
    expect(btn).toBeDisabled()
    // The busy button swaps RotateCcw for the spinning Loader2.
    expect(btn.querySelector(".animate-spin")).not.toBeNull()
  })

  it("only disables the row whose id matches the busy id", () => {
    renderNode({
      label: "G",
      __retry: vi.fn(),
      __retry_busy_id: "other-id",
      __instances: [instance({ id: "this-id", instance_index: 0, status: "failed", input: "x", error: "boom" })],
    })
    expect(within(rowFor(0)).getByRole("button", { name: "Retry this instance" })).toBeEnabled()
  })

  it("fires retry(instanceId) and stops propagation to the parent on click", async () => {
    const user = userEvent.setup()
    const retry = vi.fn()
    const parentClick = vi.fn()
    const inst = instance({ id: "ret-me", instance_index: 0, status: "failed", input: "x", error: "boom" })
    // Wrap in a parent with a React onClick - that is exactly the bubbling path
    // the handler's e.stopPropagation() is meant to cut off (React delegates
    // through the synthetic event, so a parent React onClick is the faithful probe).
    render(
      <div onClick={parentClick}>
        <GroupNode data={{ label: "G", __retry: retry, __instances: [inst] }} />
      </div>,
    )

    await user.click(within(rowFor(0)).getByRole("button", { name: "Retry this instance" }))
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledWith("ret-me")
    // stopPropagation in the handler keeps the click off the surrounding parent.
    expect(parentClick).not.toHaveBeenCalled()
  })

  it("renders a retry button per failed row but not on non-failed siblings", () => {
    renderNode({
      label: "G",
      __retry: vi.fn(),
      __instances: [
        instance({ instance_index: 0, status: "failed", input: "a", error: "e1" }),
        instance({ instance_index: 1, status: "succeeded", input: "b" }),
        instance({ instance_index: 2, status: "failed", input: "c", error: "e2" }),
      ],
    })
    expect(screen.getAllByRole("button", { name: "Retry this instance" })).toHaveLength(2)
  })
})
