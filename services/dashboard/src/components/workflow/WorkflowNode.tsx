/**
 * WorkflowNode - single factory for every node type on the canvas.
 *
 * Visual: dark card, colored left border, icon, label, type tag.
 *
 * Handles: the visible disc stays small (10px) to keep the card
 * tidy, but the *hit-target* is a 24×24 invisible div wrapped around
 * each Handle. Non-devs miss 10px circles all day; the bigger
 * grab-zone fixes that without changing the visual.
 *
 * Valid/invalid feedback: when a connection is being dragged, the
 * Handle component receives `connectionMode` state. We turn the disc
 * green when a hover-target validates and red when it doesn't.
 * isValidConnection on the canvas drives this - see Workflows.tsx.
 */
import { memo } from "react"
import { Handle, Position, type HandleType } from "@xyflow/react"
import {
  Users, Bot, Wrench, Puzzle, BookOpen, Zap, Flag,
  GitBranch, Repeat, Clock, Globe, Database, FunctionSquare, Webhook,
  Sparkles, Bell, Brain, UserCircle,
  Image as ImageIcon, MessagesSquare, Wallet,
  Eye,
} from "../../components/lucide"
import GroupNode from "./GroupNode"
import CheckpointNode from "./CheckpointNode"

const nodeStyles: Record<string, { border: string; icon: React.ReactNode; bg: string }> = {
  assistant: { border: "border-l-blue-500",    icon: <Users size={14} className="text-sc-accent" />,    bg: "bg-sc-accent/5" },
  agent:     { border: "border-l-yellow-500",  icon: <Bot size={14} className="text-yellow-400" />,    bg: "bg-yellow-500/5" },
  tool:      { border: "border-l-green-500",   icon: <Wrench size={14} className="text-green-400" />,  bg: "bg-green-500/5" },
  mcp:       { border: "border-l-purple-500",  icon: <Puzzle size={14} className="text-purple-400" />, bg: "bg-purple-500/5" },
  skill:     { border: "border-l-pink-500",    icon: <BookOpen size={14} className="text-pink-400" />, bg: "bg-pink-500/5" },
  trigger:   { border: "border-l-orange-500",  icon: <Zap size={14} className="text-orange-400" />,    bg: "bg-orange-500/5" },
  output:    { border: "border-l-emerald-500", icon: <Flag size={14} className="text-emerald-400" />,  bg: "bg-emerald-500/5" },
  model:     { border: "border-l-indigo-500",  icon: <Sparkles size={14} className="text-sc-accent" />, bg: "bg-sc-accent/5" },

  // Logic family
  condition: { border: "border-l-amber-500",   icon: <GitBranch size={14} className="text-amber-400" />, bg: "bg-amber-500/5" },
  loop:      { border: "border-l-amber-500",   icon: <Repeat size={14} className="text-amber-400" />,    bg: "bg-amber-500/5" },
  wait:      { border: "border-l-zinc-500",    icon: <Clock size={14} className="text-sc-text-secondary" />,      bg: "bg-sc-dim/5" },

  // IO family
  http:      { border: "border-l-cyan-500",    icon: <Globe size={14} className="text-cyan-400" />,    bg: "bg-cyan-500/5" },
  postgres:  { border: "border-l-teal-500",    icon: <Database size={14} className="text-teal-300" />, bg: "bg-teal-500/5" },
  transform: { border: "border-l-fuchsia-500", icon: <FunctionSquare size={14} className="text-fuchsia-400" />, bg: "bg-fuchsia-500/5" },
  webhook:   { border: "border-l-orange-500",  icon: <Webhook size={14} className="text-orange-400" />, bg: "bg-orange-500/5" },

  // Notify / memory / profile (Phase 1 expansion)
  notify:    { border: "border-l-rose-500",    icon: <Bell size={14} className="text-rose-400" />,     bg: "bg-rose-500/5" },
  memory:    { border: "border-l-violet-500",  icon: <Brain size={14} className="text-sc-accent" />,  bg: "bg-sc-accent/5" },
  profile:   { border: "border-l-sky-500",     icon: <UserCircle size={14} className="text-sky-400" />, bg: "bg-sky-500/5" },

  // Phase 2 - image / conversation / wallet
  image:        { border: "border-l-pink-500",   icon: <ImageIcon size={14} className="text-pink-400" />,    bg: "bg-pink-500/5" },
  conversation: { border: "border-l-blue-400",   icon: <MessagesSquare size={14} className="text-sc-accent" />, bg: "bg-sc-accent/5" },
  wallet:       { border: "border-l-yellow-400", icon: <Wallet size={14} className="text-yellow-300" />,     bg: "bg-yellow-400/5" },
  // Viewer - pure passthrough, but the card body renders the upstream
  // value as text / image / video / JSON. See the makeNode body for the
  // viewer-specific rendering branch.
  viewer:       { border: "border-l-cyan-300",   icon: <Eye size={14} className="text-cyan-300" />,         bg: "bg-cyan-500/5" },
}

interface NodePortConfig {
  inputs: number
  outputs: number
  /** Optional output handle ids when a node has multiple outputs
   *  (e.g. condition has "true" and "false"). */
  outputIds?: string[]
}

const nodePorts: Record<string, NodePortConfig> = {
  trigger:   { inputs: 0, outputs: 1 },
  webhook:   { inputs: 0, outputs: 1 },
  // Output used to be terminal (0 outputs). Now has a right-side port
  // so its emitted { file, format, value } shape can flow into a
  // downstream Viewer / Notify / Logic node. The executor still
  // captures the LAST output node's return as the run's final value,
  // so chaining past it doesn't change run semantics.
  output:    { inputs: 1, outputs: 1 },
  condition: { inputs: 1, outputs: 2, outputIds: ["true", "false"] },
  // everything else: 1 in, 1 out
}

/**
 * Wraps a Handle in a 24px hit-target. The visible 10px disc stays
 * centered; the larger zone catches imprecise drags without changing
 * the layout.
 */
function GrabHandle({ type, position, id, color }: {
  type: HandleType; position: Position; id?: string; color?: string
}) {
  const isLeft = position === Position.Left
  return (
    <div
      className="absolute"
      style={{
        [isLeft ? "left" : "right"]: -12,
        top: "50%",
        transform: "translateY(-50%)",
        width: 24,
        height: 24,
        // Important: pointer-events: auto on the wrapper, but the
        // Handle itself needs the events too. We just make the wrapper
        // a fat hit-area; the handle inside listens for actual
        // connection events.
        pointerEvents: "none",
      }}
    >
      <Handle
        type={type}
        position={position}
        id={id}
        style={{
          width: 24, height: 24,
          background: "transparent",
          border: "none",
          top: 0,
          [isLeft ? "left" : "right"]: 0,
          // React Flow's default CSS applies `transform: translate(±50%, -50%)`
          // for left/right handles, which would push the hit-target (and the
          // edge anchor it computes from getBoundingClientRect) 12px past the
          // wrapper's edge. Zero it out so the Handle fills the 24×24 wrapper
          // exactly - its center then aligns with the visible disc and the
          // edge connects with no visible gap.
          transform: "none",
          pointerEvents: "all",
        }}
      />
      {/* Visible disc - purely cosmetic, behind the invisible Handle. */}
      <div
        className={`absolute ${color ?? "bg-sc-dim"} rounded-full pointer-events-none transition-colors`}
        style={{
          width: 10, height: 10,
          [isLeft ? "left" : "right"]: 7,
          top: 7,
          border: "1px solid rgb(63 63 70)",
        }}
      />
    </div>
  )
}

function makeNode(nodeType: string, displayType = nodeType) {
  function WorkflowNode({ data, selected }: { data: Record<string, unknown>; selected?: boolean }) {
    const label = (data.label as string) ?? displayType
    const subtype = typeof data.subtype === "string" ? data.subtype : undefined
    const variantKey = subtype ?? displayType
    const style = nodeStyles[variantKey] ?? nodeStyles[displayType] ?? nodeStyles.tool
    const ports = nodePorts[variantKey] ?? nodePorts[displayType] ?? { inputs: 1, outputs: 1 }
    const ring = selected ? "ring-2 ring-sc-accent/60" : ""
    const missingRequired = data.__missing_required as string[] | undefined
    const validationError = data.__validation_error === true
    // Either a missing-required field on the node OR a graph-level
    // validation issue (loop without cap, condition without both
    // branches, disconnected required, etc.) paints the same red ring.
    const validationRing = (validationError || (missingRequired && missingRequired.length > 0))
      ? "ring-1 ring-red-500/60"
      : ""
    const runStatus = data.__run_status as ("pending"|"running"|"succeeded"|"failed"|"skipped"|undefined)
    const runRing = runStatus === "running" ? "ring-2 ring-sc-accent animate-pulse"
                  : runStatus === "succeeded" ? "ring-2 ring-emerald-500/70"
                  : runStatus === "failed"    ? "ring-2 ring-red-500"
                  : runStatus === "skipped"   ? "ring-1 ring-sc-dim/60 opacity-60"
                  : ""

    return (
      <div className={`relative rounded-lg border border-sc-border-strong border-l-2 ${style.border} ${style.bg} bg-sc-surface ${ring} ${runRing || validationRing} px-3 py-2 min-w-[176px] max-w-[220px] shadow-lg cursor-pointer transition-shadow`}>
        {ports.inputs > 0 && <GrabHandle type="target" position={Position.Left} color="bg-sc-dim" />}

        <div className="flex items-center gap-2">
          {style.icon}
          <div className="flex-1 min-w-0">
            <div className="text-xs font-medium text-white truncate">{label}</div>
            <div className="text-[9px] text-sc-dim capitalize">{subtype ?? displayType}</div>
          </div>
        </div>

        {/* Output handles. Single-output nodes get one disc on the
            right; multi-output (condition) get two stacked vertically
            with their handle-id as the discriminator. */}
        {ports.outputs === 1 && <GrabHandle type="source" position={Position.Right} color="bg-sc-dim" />}
        {ports.outputs > 1 && (ports.outputIds ?? Array.from({ length: ports.outputs }, (_, i) => `out-${i}`)).map((hid, i) => (
          <div
            key={hid}
            className="absolute"
            style={{ right: -12, top: 8 + i * 18, width: 24, height: 24 }}
          >
            <Handle
              type="source"
              position={Position.Right}
              id={hid}
              style={{
                width: 24, height: 24, background: "transparent", border: "none",
                right: 0, top: 0, transform: "none",
                pointerEvents: "all",
              }}
            />
            <div
              className={`absolute ${hid === "true" ? "bg-emerald-500" : hid === "false" ? "bg-red-500" : "bg-sc-dim"} rounded-full pointer-events-none`}
              style={{ width: 10, height: 10, right: 7, top: 7, border: "1px solid rgb(63 63 70)" }}
              title={hid}
            />
          </div>
        ))}

        {missingRequired && missingRequired.length > 0 && (
          <div className="mt-1 text-[9px] text-red-400 truncate" title={`Missing: ${missingRequired.join(", ")}`}>
            ⚠ {missingRequired.length} required field{missingRequired.length > 1 ? "s" : ""} missing
          </div>
        )}
        {runStatus && (
          <div className={`mt-1 text-[9px] ${
            runStatus === "running" ? "text-sc-accent"
            : runStatus === "succeeded" ? "text-emerald-300"
            : runStatus === "failed" ? "text-red-300"
            : "text-sc-dim"
          }`}>
            {runStatus === "running" ? "● running…"
             : runStatus === "succeeded" ? "✓ ok"
             : runStatus === "failed" ? `✗ ${(data.__run_error as string | undefined ?? "failed").slice(0, 40)}`
             : runStatus === "skipped" ? "- skipped"
             : ""}
          </div>
        )}

        {/* Viewer preview - auto-detects text / image / video / object
            from the input that flowed into this node on the most recent
            run. The Workflows page paints data.__output_payload on every
            node after a run; for everyone else it's ignored, but the
            viewer card uses it to render an inline preview. */}
        {nodeType === "viewer" && data.__output_payload != null && (
          <ViewerPreview payload={data.__output_payload} maxChars={Number(data.preview_chars ?? 280) || 280} />
        )}
      </div>
    )
  }
  WorkflowNode.displayName = `WorkflowNode_${nodeType}`
  return memo(WorkflowNode)
}

// ── ViewerPreview ──────────────────────────────────────────────────
//
// Detects content type from the upstream payload and renders something
// useful on the canvas card. The viewer node passes its input through
// unchanged at the executor level - this component is purely visual.
//
//   string                                   → first N chars
//   { value: <something> }                   → recurse on .value
//   { file: { id, mime_type, ... } }         → image / video / audio / file chip
//   { content: "..." }                       → recurse on .content
//   array / object                           → pretty JSON snippet
function ViewerPreview({ payload, maxChars }: { payload: unknown; maxChars: number }) {
  // Unwrap the common executor return shapes so the user doesn't have
  // to think about whether they're looking at .value or .content.
  let v: unknown = payload
  for (let i = 0; i < 3; i++) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      // File-shape always wins - a Viewer connected to an image node
      // should show the image, not the wrapping object.
      if (obj.file && typeof obj.file === "object") { v = obj.file; break }
      if (typeof obj.content === "string") { v = obj.content; break }
      if (obj.text != null) { v = obj.text; break }
      if ("value" in obj) { v = obj.value; continue }
    }
    break
  }

  const cap = Math.min(Math.max(maxChars, 40), 2000)
  const cls = "mt-2 rounded bg-sc-bg border border-sc-border overflow-hidden"

  // File payload - image / video / audio / generic file chip
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>
    const fileId = typeof obj.id === "string" ? obj.id : null
    const mime   = typeof obj.mime_type === "string" ? obj.mime_type : ""
    const fname  = typeof obj.filename === "string" ? obj.filename : "file"
    if (fileId && mime.startsWith("image/")) {
      return (
        <div className={cls}>
          <img src={`/v1/files/${fileId}/serve`} alt={fname}
            style={{ display: "block", width: "100%", maxHeight: 180, objectFit: "contain", background: "#000" }} />
          <div className="text-[9px] text-sc-dim px-2 py-1 truncate">{fname}</div>
        </div>
      )
    }
    if (fileId && mime.startsWith("video/")) {
      return (
        <div className={cls}>
          <video src={`/v1/files/${fileId}/serve`} controls preload="metadata"
            style={{ display: "block", width: "100%", maxHeight: 200 }} />
          <div className="text-[9px] text-sc-dim px-2 py-1 truncate">{fname}</div>
        </div>
      )
    }
    if (fileId && mime.startsWith("audio/")) {
      return (
        <div className={cls + " p-2"}>
          <audio src={`/v1/files/${fileId}/serve`} controls preload="metadata"
            style={{ display: "block", width: "100%" }} />
          <div className="text-[9px] text-sc-dim mt-1 truncate">{fname}</div>
        </div>
      )
    }
    if (fileId) {
      return (
        <a href={`/v1/files/${fileId}/serve`} target="_blank" rel="noopener noreferrer"
          className={cls + " block px-2 py-1.5 text-[10px] text-sc-accent hover:text-sc-accent-hover truncate"}
          onClick={(e) => e.stopPropagation()}>
          📎 {fname}
        </a>
      )
    }
    // Generic object - pretty JSON snippet
    const pretty = JSON.stringify(obj, null, 2)
    const text = pretty.length > cap ? pretty.slice(0, cap) + "…" : pretty
    return <pre className={cls + " px-2 py-1 text-[9px] text-sc-text-secondary max-h-32 overflow-hidden whitespace-pre-wrap break-all"}>{text}</pre>
  }

  // String - text / markdown preview
  if (typeof v === "string") {
    const text = v.length > cap ? v.slice(0, cap) + "…" : v
    return <div className={cls + " px-2 py-1.5 text-[10px] text-sc-text-bright max-h-32 overflow-hidden whitespace-pre-wrap break-words"}>{text}</div>
  }

  // Number / boolean / array
  const text = JSON.stringify(v, null, 2) ?? "null"
  const truncated = text.length > cap ? text.slice(0, cap) + "…" : text
  return <pre className={cls + " px-2 py-1 text-[9px] text-sc-text-secondary max-h-32 overflow-hidden whitespace-pre-wrap break-all"}>{truncated}</pre>
}

// IMPORTANT: do NOT register a custom node under the literal name
// "output" - see the historical comment retained from the previous
// version. The canvas-side code in pages/Workflows.tsx remaps every
// stored `type: "output"` to `workflowOutput` on load (and back to
// "output" on save) so the persisted contract is unchanged.
export const nodeTypes = {
  assistant: makeNode("assistant"),
  agent: makeNode("agent"),
  tool: makeNode("tool"),
  mcp: makeNode("mcp"),
  skill: makeNode("skill"),
  model: makeNode("model"),
  trigger: makeNode("trigger"),
  workflowOutput: makeNode("workflowOutput", "output"),
  // Logic + IO families. These render the same card; the sub-icon +
  // sub-color come from the data.subtype field (condition / loop /
  // wait / http / postgres / transform / webhook).
  logic: makeNode("logic"),
  io: makeNode("io"),
  // Phase 1 - Notify (telegram/push), Memory (core/facts CRUD), Profile.
  // notify + memory are subtype-discriminated like logic + io;
  // profile is a single read-only node.
  notify: makeNode("notify"),
  memory: makeNode("memory"),
  profile: makeNode("profile"),
  // Phase 2 - Image generation, Conversation read/write, Wallet gate.
  // conversation is subtype-discriminated; image + wallet are bare.
  image: makeNode("image"),
  conversation: makeNode("conversation"),
  wallet: makeNode("wallet"),
  // Viewer - passthrough that renders the upstream value on the card.
  viewer: makeNode("viewer"),
  // Group - labeled container that holds child nodes via xyflow's
  // native parentId / extent='parent' layout. Visual + drag-in/drag-out
  // mechanics this round; runtime fan-out lands in Prompt 02.
  group: GroupNode,
  // Checkpoint - pauses the run for human review. Continue button on
  // the card resumes via POST /v1/workflows/runs/:id/checkpoints/
  // :nodeId/resume. See lib/workflows/executor.ts (resumeWorkflow).
  checkpoint: CheckpointNode,
}

export const NODE_PORT_CONFIG = nodePorts
