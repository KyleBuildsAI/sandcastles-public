/**
 * CheckpointNode - workflow flow-node coverage.
 *
 * CheckpointNode is a near-pure presentational node: it takes a ReactFlow
 * `data` bag (+ optional `selected`) and renders one of three states driven
 * by `data.__checkpoint.status`:
 *
 *   - undefined  → Idle ("no run active", dim zinc accent)
 *   - "awaiting" → amber accent, pulsing icon, Continue button, collapsible
 *                  Inputs panel (previewSnapshot of upstream_snapshot)
 *   - "resumed"  → green check + "Resumed at <time>" (or bare "Resumed")
 *
 * Resume is wired via `data.__resume` (a callback the page paints on); the
 * button is disabled when there is no callback or `data.__resume_busy` is
 * true (then it shows a "Resuming…" spinner). The only external seam is
 * `@xyflow/react`'s `Handle`/`Position`, which need a ReactFlow context to
 * render for real - we mock them with light stubs (Handle → a div carrying
 * its type/position, Position → the Left/Right enum the component compares
 * against by identity).
 *
 * Branch surface we cover:
 *   - label fallback ("Checkpoint") vs. provided label; the "checkpoint"
 *     eyebrow.
 *   - selected → blue ring; unselected → no ring.
 *   - stateBorder + icon tint across awaiting / resumed / idle.
 *   - GrabHandle: left target + right source handles both render (mocked).
 *   - Awaiting body: "awaiting review", Continue button enabled/disabled
 *     (resume present, resume absent, resume_busy → "Resuming…" + spinner),
 *     resume() fired on click, e.stopPropagation wired.
 *   - Inputs toggle: closed by default, opens the <pre>, chevron rotate class,
 *     and previewSnapshot for null / string / object / unserializable input.
 *   - Resumed body: with resumed_at → "Resumed at <time>"; without → "Resumed".
 *   - Idle body: "no run active".
 *
 * The component lives at src/components/workflow/; this test is one level
 * deeper (workflow/__tests__/), so its import of the component is "../".
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── Mock @xyflow/react ───────────────────────────────────────────────────────
//
// The component imports only Handle + Position. Handle needs a ReactFlow store
// to render for real; we stub it as a div that surfaces its type/position so we
// can assert both grab handles are wired. Position mirrors the real enum's
// string values - the component compares `position === Position.Left` by
// identity, so the stub object's own members must be used on both sides (they
// are: the component imports Position from this same mocked module).
vi.mock("@xyflow/react", () => {
  const Position = { Left: "left", Right: "right", Top: "top", Bottom: "bottom" } as const
  const Handle = ({ type, position }: { type: string; position: string }) => (
    <div data-testid="rf-handle" data-handle-type={type} data-handle-position={position} />
  )
  return { Handle, Position }
})

import CheckpointNode from "../CheckpointNode"
import type { RunCheckpointRow } from "../../../hooks/useRunCheckpoints"

// ── Fixtures ─────────────────────────────────────────────────────────────────

function checkpoint(over: Partial<RunCheckpointRow> = {}): RunCheckpointRow {
  return {
    id: "cp-1",
    checkpoint_node_id: "node-1",
    status: "awaiting",
    upstream_snapshot: { foo: "bar", count: 3 },
    paused_at: "2026-05-01T20:42:00.000Z",
    resumed_at: null,
    resumed_by: null,
    ...over,
  }
}

type NodeData = Record<string, unknown>

function renderNode(data: NodeData = {}, selected?: boolean) {
  return render(<CheckpointNode data={data} selected={selected} />)
}

afterEach(() => {
  vi.clearAllMocks()
})

// ── Header: label + eyebrow ──────────────────────────────────────────────────

describe("CheckpointNode - header", () => {
  it("renders the provided label and the 'checkpoint' eyebrow", () => {
    renderNode({ label: "Human review gate" })
    expect(screen.getByText("Human review gate")).toBeInTheDocument()
    expect(screen.getByText("checkpoint")).toBeInTheDocument()
  })

  it("falls back to 'Checkpoint' when no label is supplied", () => {
    renderNode({})
    expect(screen.getByText("Checkpoint")).toBeInTheDocument()
  })
})

// ── Grab handles (mocked @xyflow Handle) ─────────────────────────────────────

describe("CheckpointNode - grab handles", () => {
  it("renders a left target handle and a right source handle", () => {
    renderNode({ label: "X" })
    const handles = screen.getAllByTestId("rf-handle")
    expect(handles).toHaveLength(2)

    const target = handles.find((h) => h.getAttribute("data-handle-type") === "target")
    const source = handles.find((h) => h.getAttribute("data-handle-type") === "source")
    expect(target).toBeDefined()
    expect(source).toBeDefined()
    expect(target).toHaveAttribute("data-handle-position", "left")
    expect(source).toHaveAttribute("data-handle-position", "right")
  })
})

// ── selected ring ────────────────────────────────────────────────────────────

describe("CheckpointNode - selection ring", () => {
  it("applies the blue ring when selected", () => {
    const { container } = renderNode({ label: "X" }, true)
    expect(container.querySelector(".ring-2")).not.toBeNull()
    expect(container.querySelector(".ring-blue-400\\/60")).not.toBeNull()
  })

  it("omits the ring when not selected", () => {
    const { container } = renderNode({ label: "X" }, false)
    expect(container.querySelector(".ring-2")).toBeNull()
  })

  it("omits the ring when selected is undefined", () => {
    const { container } = renderNode({ label: "X" })
    expect(container.querySelector(".ring-2")).toBeNull()
  })
})

// ── Idle state (no __checkpoint) ─────────────────────────────────────────────

describe("CheckpointNode - idle state", () => {
  it("renders the 'no run active' body when there is no checkpoint row", () => {
    renderNode({ label: "Gate" })
    expect(screen.getByText("no run active")).toBeInTheDocument()
    // None of the active-state affordances are present.
    expect(screen.queryByText("awaiting review")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /Continue/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/Resumed/)).not.toBeInTheDocument()
  })

  it("uses the dim zinc left-border accent when idle", () => {
    const { container } = renderNode({ label: "Gate" })
    expect(container.querySelector(".border-l-zinc-600")).not.toBeNull()
  })

  it("renders the idle icon with the dim tint (not amber, not completion)", () => {
    const { container } = renderNode({ label: "Gate" })
    expect(container.querySelector(".text-sc-dim")).not.toBeNull()
    expect(container.querySelector(".animate-pulse")).toBeNull()
  })
})

// ── Awaiting state ───────────────────────────────────────────────────────────

describe("CheckpointNode - awaiting state", () => {
  it("renders 'awaiting review' and a Continue button", () => {
    renderNode({ label: "Gate", __checkpoint: checkpoint({ status: "awaiting" }), __resume: vi.fn() })
    expect(screen.getByText("awaiting review")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument()
    expect(screen.queryByText("no run active")).not.toBeInTheDocument()
  })

  it("uses the amber left-border accent and a pulsing icon when awaiting", () => {
    const { container } = renderNode({ label: "Gate", __checkpoint: checkpoint({ status: "awaiting" }) })
    expect(container.querySelector(".border-l-\\[\\#E6B800\\]")).not.toBeNull()
    // The PauseCircle icon pulses while awaiting.
    expect(container.querySelector(".animate-pulse")).not.toBeNull()
  })

  it("fires data.__resume when Continue is clicked", async () => {
    const user = userEvent.setup()
    const resume = vi.fn()
    renderNode({ label: "Gate", __checkpoint: checkpoint({ status: "awaiting" }), __resume: resume })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it("disables Continue when no __resume callback is painted on the node", () => {
    renderNode({ label: "Gate", __checkpoint: checkpoint({ status: "awaiting" }) })
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
  })

  it("shows the 'Resuming…' spinner and disables the button when __resume_busy is true", async () => {
    const user = userEvent.setup()
    const resume = vi.fn()
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting" }),
      __resume: resume,
      __resume_busy: true,
    })
    const btn = screen.getByRole("button", { name: /Resuming/ })
    expect(btn).toBeDisabled()
    // The spinner (Loader2) carries animate-spin.
    expect(container.querySelector(".animate-spin")).not.toBeNull()
    // Clicking a disabled button is a no-op → resume is never called.
    await user.click(btn)
    expect(resume).not.toHaveBeenCalled()
  })

  it("treats a non-true __resume_busy as not busy (shows 'Continue')", () => {
    renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting" }),
      __resume: vi.fn(),
      __resume_busy: false,
    })
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument()
    expect(screen.queryByText(/Resuming/)).not.toBeInTheDocument()
  })
})

// ── Inputs panel (collapsible) ───────────────────────────────────────────────

describe("CheckpointNode - inputs panel", () => {
  it("keeps the Inputs panel collapsed by default", () => {
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: { foo: "bar" } }),
    })
    // The Inputs toggle button is present...
    expect(screen.getByRole("button", { name: /Inputs/ })).toBeInTheDocument()
    // ...but the <pre> snapshot body is not yet rendered.
    expect(container.querySelector("pre")).toBeNull()
  })

  it("opens the snapshot <pre> when Inputs is clicked and rotates the chevron", async () => {
    const user = userEvent.setup()
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: { foo: "bar", count: 3 } }),
    })
    await user.click(screen.getByRole("button", { name: /Inputs/ }))
    const pre = container.querySelector("pre")
    expect(pre).not.toBeNull()
    // Object snapshots are pretty-printed JSON.
    expect(pre?.textContent).toContain('"foo": "bar"')
    expect(pre?.textContent).toContain('"count": 3')
    // The chevron gains the rotate-90 class while open.
    expect(container.querySelector(".rotate-90")).not.toBeNull()
  })

  it("collapses the panel again on a second Inputs click", async () => {
    const user = userEvent.setup()
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: { foo: "bar" } }),
    })
    const toggle = screen.getByRole("button", { name: /Inputs/ })
    await user.click(toggle)
    expect(container.querySelector("pre")).not.toBeNull()
    await user.click(toggle)
    expect(container.querySelector("pre")).toBeNull()
  })

  it("renders a string snapshot verbatim (no JSON quoting)", async () => {
    const user = userEvent.setup()
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: "plain text payload" }),
    })
    await user.click(screen.getByRole("button", { name: /Inputs/ }))
    expect(container.querySelector("pre")?.textContent).toBe("plain text payload")
  })

  it("renders a null snapshot as the literal 'null'", async () => {
    const user = userEvent.setup()
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: null }),
    })
    await user.click(screen.getByRole("button", { name: /Inputs/ }))
    expect(container.querySelector("pre")?.textContent).toBe("null")
  })

  it("falls back to String(v) when the snapshot cannot be JSON-serialized", async () => {
    const user = userEvent.setup()
    // A circular object makes JSON.stringify throw → catch → String(v).
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "awaiting", upstream_snapshot: circular }),
    })
    await user.click(screen.getByRole("button", { name: /Inputs/ }))
    expect(container.querySelector("pre")?.textContent).toBe("[object Object]")
  })
})

// ── Resumed state ────────────────────────────────────────────────────────────

describe("CheckpointNode - resumed state", () => {
  it("renders 'Resumed at <time>' with a green check when resumed_at is set", () => {
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "resumed", resumed_at: "2026-05-01T20:45:00.000Z", resumed_by: "alex" }),
    })
    const expectedTime = new Date("2026-05-01T20:45:00.000Z").toLocaleTimeString()
    expect(screen.getByText(`Resumed at ${expectedTime}`)).toBeInTheDocument()
    // No Continue button / awaiting affordances in the resolved card.
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument()
    expect(screen.queryByText("awaiting review")).not.toBeInTheDocument()
    // The completion-tinted check icon is present.
    expect(container.querySelector(".text-sc-completion")).not.toBeNull()
  })

  it("renders a bare 'Resumed' when resumed_at is null", () => {
    renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "resumed", resumed_at: null }),
    })
    expect(screen.getByText("Resumed")).toBeInTheDocument()
    expect(screen.queryByText(/Resumed at/)).not.toBeInTheDocument()
  })

  it("uses the completion left-border accent when resumed", () => {
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "resumed", resumed_at: null }),
    })
    expect(container.querySelector(".border-l-sc-completion")).not.toBeNull()
    // Icon is not pulsing in the resolved state.
    expect(container.querySelector(".animate-pulse")).toBeNull()
  })
})

// ── Cancelled / unknown status falls through to idle-style border ────────────

describe("CheckpointNode - non-awaiting/non-resumed status", () => {
  it("renders neither the awaiting nor resumed body for a 'cancelled' checkpoint", () => {
    const { container } = renderNode({
      label: "Gate",
      __checkpoint: checkpoint({ status: "cancelled" }),
    })
    // status is truthy so the idle "no run active" body is NOT shown (cp exists)
    expect(screen.queryByText("no run active")).not.toBeInTheDocument()
    // ...and neither awaiting nor resumed bodies render.
    expect(screen.queryByText("awaiting review")).not.toBeInTheDocument()
    expect(screen.queryByText(/Resumed/)).not.toBeInTheDocument()
    // The border falls through to the zinc default (not amber, not completion).
    expect(container.querySelector(".border-l-zinc-600")).not.toBeNull()
  })
})
