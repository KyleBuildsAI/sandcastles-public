/**
 * CheckpointNode - leaf node that pauses the run for human review.
 *
 * Three render modes driven by data.__checkpoint (painted by the page):
 *
 *   undefined / no row matching this node id
 *     → Idle. Mirrors a leaf WorkflowNode at rest. Just label + icon.
 *
 *   { status: 'awaiting', ... }
 *     → Awaiting review. Amber border (sc-glyph-gold), pulsing icon,
 *       Continue button visible, collapsible "Inputs" panel showing
 *       the upstream snapshot.
 *
 *   { status: 'resumed', resumed_at, resumed_by }
 *     → Resolved. Green check, dim text "Resumed at <time>".
 *
 * Resume is wired via data.__resume (a function the page paints onto
 * the node when a checkpoint is awaiting). The button calls it; the
 * page-level useMutation handles loading/invalidation.
 *
 * Pure-data render target - no hooks here. Page owns all state.
 */
import { memo, useState } from "react"
import { Handle, Position } from "@xyflow/react"
import { PauseCircle, CheckCircle2, ChevronRight, Loader2 } from "../../components/lucide"
import type { RunCheckpointRow } from "../../hooks/useRunCheckpoints"

// TODO(brain): per-instance retry button - Prompt 05.
// TODO(brain): checkpoint inside group subgraph (executor throws today).
// TODO(brain): multi-input checkpoints - collectInput merges multi-edge
//   inputs into { sourceId → output }; the snapshot stored is whatever
//   that returns. Not validated this round.
// TODO(brain): approval comments + resumed_by surfacing on the resolved
//   card (today only the timestamp shows).

function GrabHandle({ type, position }: { type: "source" | "target"; position: Position }) {
  const isLeft = position === Position.Left
  return (
    <div
      className="absolute"
      style={{
        [isLeft ? "left" : "right"]: -12,
        top: "50%",
        transform: "translateY(-50%)",
        width: 24, height: 24,
        pointerEvents: "none",
      }}
    >
      <Handle
        type={type}
        position={position}
        style={{
          width: 24, height: 24, background: "transparent", border: "none",
          top: 0, [isLeft ? "left" : "right"]: 0, transform: "none",
          pointerEvents: "all",
        }}
      />
      <div
        className="absolute bg-sc-dim rounded-full pointer-events-none"
        style={{
          width: 10, height: 10,
          [isLeft ? "left" : "right"]: 7, top: 7,
          border: "1px solid rgb(63 63 70)",
        }}
      />
    </div>
  )
}

function previewSnapshot(v: unknown): string {
  if (v == null) return "null"
  if (typeof v === "string") return v
  try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}

function CheckpointNode({ data, selected }: { data: Record<string, unknown>; selected?: boolean }) {
  const label = (data.label as string) ?? "Checkpoint"
  const cp = data.__checkpoint as RunCheckpointRow | undefined
  const resume = data.__resume as (() => void) | undefined
  const resumeBusy = data.__resume_busy === true
  const [inputsOpen, setInputsOpen] = useState(false)

  const ring = selected ? "ring-2 ring-sc-accent/60" : ""
  // Awaiting state: amber accent. Existing sc-glyph-gold token covers
  // it without introducing a new color. Slightly translucent border
  // so the awaiting state reads as "soft attention" not "hard error".
  const stateBorder = cp?.status === "awaiting"
    ? "border-l-[#E6B800]"
    : cp?.status === "resumed"
      ? "border-l-sc-completion"
      : "border-l-zinc-600"

  return (
    <div
      className={`relative rounded-lg border border-sc-border-strong border-l-2 ${stateBorder} bg-sc-surface ${ring} shadow-lg cursor-pointer flex flex-col`}
      style={{ minWidth: 240 }}
    >
      <GrabHandle type="target" position={Position.Left} />
      <GrabHandle type="source" position={Position.Right} />

      {/* Header - label + icon. Icon pulses when awaiting. */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-sc-border">
        <PauseCircle
          size={14}
          className={cp?.status === "awaiting" ? "text-[#E6B800] animate-pulse" : cp?.status === "resumed" ? "text-sc-completion" : "text-sc-dim"}
        />
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium text-sc-text truncate">{label}</div>
          <div className="text-[9px] text-sc-dim">checkpoint</div>
        </div>
      </div>

      {/* Body - depends on state. */}
      {cp?.status === "awaiting" && (
        <div className="px-3 py-2 space-y-2">
          <div className="text-[10px] text-[#E6B800] font-medium">awaiting review</div>
          <button
            onClick={(e) => { e.stopPropagation(); resume?.() }}
            disabled={!resume || resumeBusy}
            className="w-full px-3 py-1.5 rounded text-xs font-medium bg-[#E6B800]/15 hover:bg-[#E6B800]/25 text-[#E6B800] border border-[#E6B800]/30 inline-flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {resumeBusy ? <><Loader2 size={11} className="animate-spin" /> Resuming…</> : "Continue"}
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); setInputsOpen((v) => !v) }}
            className="w-full text-[10px] text-sc-muted hover:text-sc-text inline-flex items-center gap-1"
          >
            <ChevronRight size={10} className={`transition-transform ${inputsOpen ? "rotate-90" : ""}`} />
            Inputs
          </button>
          {inputsOpen && (
            <pre
              className="bg-sc-code-bg border border-sc-border rounded p-2 text-[9px] text-sc-muted overflow-y-auto whitespace-pre-wrap break-all"
              style={{ maxHeight: 200 }}
            >
              {previewSnapshot(cp.upstream_snapshot)}
            </pre>
          )}
        </div>
      )}

      {cp?.status === "resumed" && (
        <div className="px-3 py-2 flex items-center gap-1.5">
          <CheckCircle2 size={11} className="text-sc-completion" />
          <span className="text-[10px] text-sc-dim truncate">
            Resumed{cp.resumed_at ? ` at ${new Date(cp.resumed_at).toLocaleTimeString()}` : ""}
          </span>
        </div>
      )}

      {!cp && (
        // Idle: nothing in the body. Keeps the card compact pre-run.
        <div className="px-3 py-2 text-[10px] text-sc-dim italic">no run active</div>
      )}
    </div>
  )
}
CheckpointNode.displayName = "CheckpointNode"

export default memo(CheckpointNode)
