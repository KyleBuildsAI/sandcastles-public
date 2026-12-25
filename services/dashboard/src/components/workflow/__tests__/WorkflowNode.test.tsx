/**
 * WorkflowNode - flow-node factory coverage.
 *
 * WorkflowNode.tsx exports a `nodeTypes` map: every entry is a memoized React
 * component produced by `makeNode(nodeType, displayType)` (plus the GroupNode
 * and CheckpointNode siblings). Each component takes a ReactFlow `data` bag
 * (+ optional `selected`) and renders a card: icon + label + type eyebrow,
 * input/output GrabHandles, an optional missing-required warning, an optional
 * run-status line, and - for the viewer node - an inline ViewerPreview of the
 * upstream payload.
 *
 * The only external seam is `@xyflow/react` (Handle / Position / HandleType).
 * Handle needs a ReactFlow store to render for real, so we mock it with a light
 * stub: Handle → a div surfacing its type/position/id so we can assert the port
 * wiring per node type; Position → the Left/Right enum the component compares by
 * identity (component imports Position from this same mocked module, so the
 * stub members are used on both sides).
 *
 * Branch surface we cover:
 *   - makeNode card: label fallback vs. provided; subtype eyebrow vs. displayType;
 *     style lookup via subtype, via displayType, and the nodeStyles.tool fallback
 *     for an unknown variant.
 *   - Ports: trigger (0 in / 1 out), workflowOutput (1 in / 1 out), condition via
 *     subtype (1 in / 2 out with true/false handle ids), and the default 1-in/1-out.
 *   - selected → blue ring; unselected → none.
 *   - Validation rings: __validation_error, __missing_required (non-empty), and the
 *     singular vs. plural "N required field(s) missing" copy; none when clean.
 *   - Run rings + status lines: pending (line omitted), running, succeeded, failed
 *     (with __run_error slice + the default "failed"), skipped.
 *   - ViewerPreview (only rendered for the viewer node + non-null __output_payload):
 *     string; number/boolean/array; generic object JSON; unwrap .value/.content/.text;
 *     file-shape image / video / audio / generic file chip; preview_chars clamp.
 *   - The GroupNode + CheckpointNode entries of nodeTypes render (export wiring).
 *
 * The component lives at src/components/workflow/; this test is one level deeper
 * (workflow/__tests__/), so its import of the component is "../WorkflowNode".
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts).
 */
import { describe, it, expect, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"

// ── Mock @xyflow/react ───────────────────────────────────────────────────────
//
// WorkflowNode (and the GroupNode/CheckpointNode siblings it re-exports) import
// only Handle + Position + the HandleType type. Handle needs a ReactFlow store
// to render for real; stub it as a div that surfaces type/position/id so the
// port wiring is assertable. Position mirrors the real enum's string values -
// the component compares `position === Position.Left` by identity, and imports
// Position from this same mocked module, so identity holds.
vi.mock("@xyflow/react", () => {
  const Position = { Left: "left", Right: "right", Top: "top", Bottom: "bottom" } as const
  const Handle = ({ type, position, id }: { type: string; position: string; id?: string }) => (
    <div
      data-testid="rf-handle"
      data-handle-type={type}
      data-handle-position={position}
      data-handle-id={id ?? ""}
    />
  )
  return { Handle, Position }
})

import { nodeTypes, NODE_PORT_CONFIG } from "../WorkflowNode"

// ── Helpers ──────────────────────────────────────────────────────────────────

type NodeKey = keyof typeof nodeTypes

/** Render one of the exported node components with a data bag + selected flag. */
function renderNode(
  key: NodeKey,
  data: Record<string, unknown> = {},
  selected = false,
) {
  const Comp = nodeTypes[key] as React.ComponentType<{
    data: Record<string, unknown>
    selected?: boolean
  }>
  return render(<Comp data={data} selected={selected} />)
}

/** The outermost card div carries the styling classes we assert on. */
function card(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement
}

function handles(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('[data-testid="rf-handle"]')) as HTMLElement[]
}

function targetHandles(container: HTMLElement): HTMLElement[] {
  return handles(container).filter((h) => h.getAttribute("data-handle-type") === "target")
}

function sourceHandles(container: HTMLElement): HTMLElement[] {
  return handles(container).filter((h) => h.getAttribute("data-handle-type") === "source")
}

// ── Card identity: label / eyebrow / icon ────────────────────────────────────

describe("WorkflowNode - card identity", () => {
  it("renders the provided label and the type eyebrow", () => {
    const { container } = renderNode("agent", { label: "Research Agent" })
    expect(within(card(container)).getByText("Research Agent")).toBeInTheDocument()
    // The eyebrow shows the subtype-or-displayType; here it's the displayType.
    expect(within(card(container)).getByText("agent")).toBeInTheDocument()
  })

  it("falls back to the display type as the label when data.label is absent", () => {
    const { container } = renderNode("tool", {})
    // Both the label (fallback = displayType) and the eyebrow read "tool".
    expect(within(card(container)).getAllByText("tool")).toHaveLength(2)
  })

  it("uses the remapped display type ('output') for the workflowOutput node", () => {
    const { container } = renderNode("workflowOutput", {})
    // makeNode("workflowOutput", "output") → label + eyebrow both read "output".
    expect(within(card(container)).getAllByText("output")).toHaveLength(2)
  })

  it("renders an svg icon inside the card", () => {
    const { container } = renderNode("assistant", { label: "Helper" })
    expect(card(container).querySelector("svg")).not.toBeNull()
  })
})

// ── Subtype-driven variant + style fallback chain ─────────────────────────────

describe("WorkflowNode - variant + style lookup", () => {
  it("uses the subtype as the eyebrow and variant style for a logic node", () => {
    // logic + subtype "condition" → eyebrow "condition", amber border.
    const { container } = renderNode("logic", { label: "Branch", subtype: "condition" })
    expect(within(card(container)).getByText("condition")).toBeInTheDocument()
    expect(card(container).className).toContain("border-l-amber-500")
  })

  it("uses the subtype style for an io node (http → cyan border)", () => {
    const { container } = renderNode("io", { label: "Fetch", subtype: "http" })
    expect(within(card(container)).getByText("http")).toBeInTheDocument()
    expect(card(container).className).toContain("border-l-cyan-500")
  })

  it("falls back to the displayType style when the subtype has no entry", () => {
    // "memory" with no subtype → nodeStyles.memory (violet border).
    const { container } = renderNode("memory", { label: "Recall" })
    expect(card(container).className).toContain("border-l-violet-500")
  })

  it("falls back to nodeStyles.tool (green) for an unknown variant key", () => {
    // A subtype that is in neither the subtype nor the displayType slot of
    // nodeStyles → style resolves to nodeStyles.tool.
    const { container } = renderNode("logic", { label: "Weird", subtype: "definitely-not-a-real-variant" })
    expect(within(card(container)).getByText("definitely-not-a-real-variant")).toBeInTheDocument()
    expect(card(container).className).toContain("border-l-green-500")
  })
})

// ── Port wiring (GrabHandle counts + condition multi-output) ──────────────────

describe("WorkflowNode - ports", () => {
  it("a default node has one input and one output handle", () => {
    const { container } = renderNode("tool", { label: "Default" })
    expect(targetHandles(container)).toHaveLength(1)
    expect(sourceHandles(container)).toHaveLength(1)
  })

  it("a trigger node has no input handle and one output handle", () => {
    const { container } = renderNode("trigger", { label: "Start" })
    expect(targetHandles(container)).toHaveLength(0)
    expect(sourceHandles(container)).toHaveLength(1)
  })

  it("the output node has one input and one output handle", () => {
    const { container } = renderNode("workflowOutput", { label: "Out" })
    expect(targetHandles(container)).toHaveLength(1)
    expect(sourceHandles(container)).toHaveLength(1)
  })

  it("a condition node (via subtype) has one input and two named source handles", () => {
    const { container } = renderNode("logic", { label: "If", subtype: "condition" })
    expect(targetHandles(container)).toHaveLength(1)
    const sources = sourceHandles(container)
    expect(sources).toHaveLength(2)
    const ids = sources.map((h) => h.getAttribute("data-handle-id")).sort()
    expect(ids).toEqual(["false", "true"])
  })

  it("labels the condition's true/false output discs with a title attribute", () => {
    const { container } = renderNode("logic", { label: "If", subtype: "condition" })
    expect(card(container).querySelector('[title="true"]')).not.toBeNull()
    expect(card(container).querySelector('[title="false"]')).not.toBeNull()
  })

  it("exposes the raw nodePorts map via NODE_PORT_CONFIG", () => {
    expect(NODE_PORT_CONFIG.trigger).toEqual({ inputs: 0, outputs: 1 })
    expect(NODE_PORT_CONFIG.condition).toEqual({ inputs: 1, outputs: 2, outputIds: ["true", "false"] })
    expect(NODE_PORT_CONFIG.output).toEqual({ inputs: 1, outputs: 1 })
  })
})

// ── Selected ring ─────────────────────────────────────────────────────────────

describe("WorkflowNode - selection ring", () => {
  it("adds the blue selection ring when selected", () => {
    const { container } = renderNode("agent", { label: "A" }, true)
    expect(card(container).className).toContain("ring-blue-400/60")
  })

  it("omits the selection ring when not selected", () => {
    const { container } = renderNode("agent", { label: "A" }, false)
    expect(card(container).className).not.toContain("ring-blue-400/60")
  })
})

// ── Validation rings + missing-required copy ──────────────────────────────────

describe("WorkflowNode - validation", () => {
  it("paints the red validation ring when __validation_error is true", () => {
    const { container } = renderNode("agent", { label: "A", __validation_error: true })
    expect(card(container).className).toContain("ring-red-500/60")
  })

  it("paints the red validation ring when __missing_required is non-empty", () => {
    const { container } = renderNode("agent", { label: "A", __missing_required: ["model"] })
    expect(card(container).className).toContain("ring-red-500/60")
  })

  it("renders the singular missing-required copy for one field", () => {
    const { container } = renderNode("agent", { label: "A", __missing_required: ["model"] })
    expect(within(card(container)).getByText(/1 required field missing/)).toBeInTheDocument()
  })

  it("renders the plural missing-required copy for multiple fields", () => {
    const { container } = renderNode("agent", { label: "A", __missing_required: ["model", "prompt"] })
    expect(within(card(container)).getByText(/2 required fields missing/)).toBeInTheDocument()
    // The title surfaces the comma-joined field list.
    const warn = within(card(container)).getByText(/required fields missing/)
    expect(warn).toHaveAttribute("title", "Missing: model, prompt")
  })

  it("does not render the warning or red ring when nothing is missing", () => {
    const { container } = renderNode("agent", { label: "A", __missing_required: [] })
    expect(card(container).className).not.toContain("ring-red-500/60")
    expect(within(card(container)).queryByText(/required field/)).not.toBeInTheDocument()
  })
})

// ── Run status rings + status line ────────────────────────────────────────────

describe("WorkflowNode - run status", () => {
  it("shows the running ring + line", () => {
    const { container } = renderNode("agent", { label: "A", __run_status: "running" })
    expect(card(container).className).toContain("animate-pulse")
    expect(within(card(container)).getByText(/running/)).toBeInTheDocument()
  })

  it("shows the succeeded ring + ok line", () => {
    const { container } = renderNode("agent", { label: "A", __run_status: "succeeded" })
    expect(card(container).className).toContain("ring-emerald-500/70")
    expect(within(card(container)).getByText(/ok/)).toBeInTheDocument()
  })

  it("shows the failed ring + the truncated error text", () => {
    const longErr = "x".repeat(80)
    const { container } = renderNode("agent", { label: "A", __run_status: "failed", __run_error: longErr })
    expect(card(container).className).toContain("ring-red-500")
    // The status line slices the error to the first 40 chars.
    const line = within(card(container)).getByText(/✗/)
    expect(line.textContent).toContain("x".repeat(40))
    expect(line.textContent).not.toContain("x".repeat(41))
  })

  it("falls back to 'failed' when a failed status has no __run_error", () => {
    const { container } = renderNode("agent", { label: "A", __run_status: "failed" })
    expect(within(card(container)).getByText(/✗ failed/)).toBeInTheDocument()
  })

  it("shows the skipped ring + skipped line", () => {
    const { container } = renderNode("agent", { label: "A", __run_status: "skipped" })
    expect(card(container).className).toContain("opacity-60")
    expect(within(card(container)).getByText(/skipped/)).toBeInTheDocument()
  })

  it("renders no run-status line when there is no __run_status", () => {
    const { container } = renderNode("agent", { label: "A" })
    expect(within(card(container)).queryByText(/running|skipped|✓ ok|✗/)).not.toBeInTheDocument()
  })

  it("prefers the run ring over the validation ring when both apply", () => {
    const { container } = renderNode("agent", {
      label: "A",
      __run_status: "failed",
      __validation_error: true,
    })
    // runRing wins (it is placed first in the `${runRing || validationRing}` slot).
    expect(card(container).className).toContain("ring-red-500")
    expect(card(container).className).not.toContain("ring-red-500/60")
  })
})

// ── ViewerPreview (only on the viewer node) ───────────────────────────────────

describe("WorkflowNode - viewer preview", () => {
  it("renders nothing extra when the viewer has no __output_payload", () => {
    const { container } = renderNode("viewer", { label: "Preview" })
    expect(card(container).querySelector("pre")).toBeNull()
    expect(card(container).querySelector("img")).toBeNull()
  })

  it("does NOT render a preview for a non-viewer node even with __output_payload", () => {
    const { container } = renderNode("agent", { label: "A", __output_payload: "hello there" })
    expect(within(card(container)).queryByText("hello there")).not.toBeInTheDocument()
  })

  it("renders a string payload as a text preview", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: "hello world" })
    expect(within(card(container)).getByText("hello world")).toBeInTheDocument()
  })

  it("truncates a long string payload to preview_chars and appends an ellipsis", () => {
    const long = "a".repeat(500)
    const { container } = renderNode("viewer", { label: "P", __output_payload: long, preview_chars: 50 })
    const node = within(card(container)).getByText(/a+…$/)
    expect(node.textContent).toBe("a".repeat(50) + "…")
  })

  it("clamps an out-of-range preview_chars up to the floor of 40", () => {
    const long = "b".repeat(500)
    // preview_chars below the 40 floor is clamped up to 40.
    const { container } = renderNode("viewer", { label: "P", __output_payload: long, preview_chars: 5 })
    const node = within(card(container)).getByText(/b+…$/)
    expect(node.textContent).toBe("b".repeat(40) + "…")
  })

  it("uses the default cap (280) when preview_chars is absent", () => {
    const long = "c".repeat(500)
    const { container } = renderNode("viewer", { label: "P", __output_payload: long })
    const node = within(card(container)).getByText(/c+…$/)
    expect(node.textContent).toBe("c".repeat(280) + "…")
  })

  it("unwraps a { value: string } payload before previewing", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: { value: "unwrapped value" } })
    expect(within(card(container)).getByText("unwrapped value")).toBeInTheDocument()
  })

  it("unwraps a { content: string } payload", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: { content: "content body" } })
    expect(within(card(container)).getByText("content body")).toBeInTheDocument()
  })

  it("unwraps a { text } payload (text-wins branch)", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: { text: "text body" } })
    expect(within(card(container)).getByText("text body")).toBeInTheDocument()
  })

  it("renders a number payload as JSON text", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: 42 })
    expect(within(card(container)).getByText("42")).toBeInTheDocument()
  })

  it("renders a boolean payload as JSON text", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: true })
    expect(within(card(container)).getByText("true")).toBeInTheDocument()
  })

  it("renders an array payload as pretty JSON", () => {
    const { container } = renderNode("viewer", { label: "P", __output_payload: [1, 2, 3] })
    const pre = card(container).querySelector("pre")
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toContain("1")
    expect(pre?.textContent).toContain("3")
  })

  it("renders a generic object payload as a pretty-JSON snippet", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { alpha: "one", beta: 2 },
    })
    const pre = card(container).querySelector("pre")
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toContain("alpha")
    expect(pre?.textContent).toContain("beta")
  })

  it("truncates a large generic-object JSON snippet to the cap", () => {
    // A big object whose pretty JSON exceeds the default 280 cap.
    const big: Record<string, string> = {}
    for (let i = 0; i < 40; i++) big[`field_${i}`] = "value-".repeat(5)
    const { container } = renderNode("viewer", { label: "P", __output_payload: big })
    const pre = card(container).querySelector("pre")
    expect(pre?.textContent?.endsWith("…")).toBe(true)
  })

  it("renders an image file payload as an <img> served from /v1/files", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { file: { id: "file-1", mime_type: "image/png", filename: "shot.png" } },
    })
    const img = card(container).querySelector("img") as HTMLImageElement
    expect(img).not.toBeNull()
    expect(img.getAttribute("src")).toBe("/v1/files/file-1/serve")
    expect(img.getAttribute("alt")).toBe("shot.png")
    expect(within(card(container)).getByText("shot.png")).toBeInTheDocument()
  })

  it("renders a video file payload as a <video>", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { file: { id: "vid-1", mime_type: "video/mp4", filename: "clip.mp4" } },
    })
    const video = card(container).querySelector("video") as HTMLVideoElement
    expect(video).not.toBeNull()
    expect(video.getAttribute("src")).toBe("/v1/files/vid-1/serve")
    expect(within(card(container)).getByText("clip.mp4")).toBeInTheDocument()
  })

  it("renders an audio file payload as an <audio>", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { file: { id: "aud-1", mime_type: "audio/mpeg", filename: "song.mp3" } },
    })
    const audio = card(container).querySelector("audio") as HTMLAudioElement
    expect(audio).not.toBeNull()
    expect(audio.getAttribute("src")).toBe("/v1/files/aud-1/serve")
    expect(within(card(container)).getByText("song.mp3")).toBeInTheDocument()
  })

  it("renders a generic (non-media) file payload as a download chip link", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { file: { id: "doc-1", mime_type: "application/pdf", filename: "report.pdf" } },
    })
    const link = card(container).querySelector("a") as HTMLAnchorElement
    expect(link).not.toBeNull()
    expect(link.getAttribute("href")).toBe("/v1/files/doc-1/serve")
    expect(link.textContent).toContain("report.pdf")
  })

  it("falls back to the 'file' filename when none is provided on the file shape", () => {
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { file: { id: "f-1", mime_type: "image/png" } },
    })
    const img = card(container).querySelector("img") as HTMLImageElement
    expect(img.getAttribute("alt")).toBe("file")
  })

  it("file-shape wins over a sibling content/value on the same object", () => {
    // obj.file is checked before content/value, so the image renders.
    const { container } = renderNode("viewer", {
      label: "P",
      __output_payload: { content: "ignore me", file: { id: "f-9", mime_type: "image/jpeg", filename: "p.jpg" } },
    })
    expect(card(container).querySelector("img")).not.toBeNull()
    expect(within(card(container)).queryByText("ignore me")).not.toBeInTheDocument()
  })
})

// ── Sibling node entries wired into nodeTypes (export coverage) ────────────────

describe("WorkflowNode - nodeTypes export", () => {
  it("exposes every documented node key", () => {
    for (const key of [
      "assistant", "agent", "tool", "mcp", "skill", "model", "trigger",
      "workflowOutput", "logic", "io", "notify", "memory", "profile",
      "image", "conversation", "wallet", "viewer", "group", "checkpoint",
    ] as NodeKey[]) {
      expect(nodeTypes[key]).toBeDefined()
    }
  })

  it("renders the GroupNode entry from nodeTypes", () => {
    const { container } = renderNode("group", { label: "Batch" })
    expect(within(card(container)).getByText("Batch")).toBeInTheDocument()
    expect(within(card(container)).getByText("group")).toBeInTheDocument()
  })

  it("renders the CheckpointNode entry from nodeTypes", () => {
    const { container } = renderNode("checkpoint", { label: "Review" })
    expect(within(card(container)).getByText("Review")).toBeInTheDocument()
    expect(within(card(container)).getByText("checkpoint")).toBeInTheDocument()
  })
})
