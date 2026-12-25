import { useState, useCallback, useRef, useMemo, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  ReactFlow, Background, Controls, MiniMap, addEdge, reconnectEdge,
  useNodesState, useEdgesState, ConnectionMode,
  type Connection, type Node, type Edge,
} from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import "../components/workflow/workflow.css"
import { nodeTypes } from "../components/workflow/WorkflowNode"
import { useRunInstances, type RunInstanceRow } from "../hooks/useRunInstances"
import { useRunCheckpoints, type RunCheckpointRow } from "../hooks/useRunCheckpoints"
import { useUndoStack, useUndoHotkeys } from "../components/workflow/useUndoStack"
import { specFor, missingRequired, fieldsBySection, type NodeSpec, type FieldSection } from "../components/workflow/node-specs"
import { Field, type EntityItem } from "../components/workflow/Field"
import { validateGraph, type ValidationIssue } from "../components/workflow/validation"
import { getSelectableModels } from "../lib/model-selection"
import {
  Plus, ArrowLeft, Save, Trash2, Search, Loader2, Check,
  Users, Bot, Wrench, Puzzle, BookOpen, Zap, Flag,
  ChevronRight, ChevronDown, ChevronLeft, GripVertical, Sparkles, Send, X,
  Undo2, Redo2, Play, AlertCircle, FlaskConical, RefreshCw,
  ArrowRightCircle, ArrowLeftCircle, Link as LinkIcon,
  GitBranch, Globe,
  ScrollText, Bell, Brain, Image as ImageIcon, MessagesSquare, Wallet,
  Eye, History, CheckCircle2, XCircle, CircleSlash,
  Layers, PauseCircle, Copy, Archive, ArchiveRestore,
} from "../components/lucide"

// Practical-unlimited cap (matches the API). The earlier 500 limit
// blocked real long-form descriptions; the counter only renders when
// the user is approaching the cap.
const MAX_PROMPT_LENGTH = 50000
const EXAMPLE_PROMPTS = [
  "When a webhook fires, route to the research assistant, then summarize and email the result",
  "Trigger nightly: pull GitHub issues, classify with the triage agent, post a digest",
  "On user message: route through the assistant, hand off to the calendar tool if needed, output a reply",
]
const CANVAS_OUTPUT_TYPE = "workflowOutput"
const WORKFLOW_NODE_TYPES = new Set(["assistant", "agent", "tool", "mcp", "skill", "trigger", "output", "logic", "io", CANVAS_OUTPUT_TYPE])
const TRANSPARENT_NODE_STYLE = {
  background: "transparent",
  backgroundColor: "transparent",
  border: "none",
  boxShadow: "none",
  padding: 0,
  width: "auto",
  height: "auto",
}

// ===== Types =====

interface Workflow {
  id: string; name: string; slug: string; description: string | null
  nodes: Node[]; edges: Edge[]; enabled: boolean
  archived?: boolean; archived_at?: string | null
  node_count?: number; edge_count?: number
  created_at: string; updated_at: string
}

interface PaletteItem { type: string; label: string; entityId?: string; entitySlug?: string; subtype?: string }
// EntityItem is exported from components/workflow/Field.tsx - re-importing
// the type would shadow the local type alias used by older parts of this
// file. We just trust the imported one.
interface PaletteCategory { key: string; label: string; icon: React.ReactNode; items: PaletteItem[] }

function toCanvasNode(node: Node): Node {
  const rawType = typeof node.type === "string" ? node.type.trim() : ""
  const lowerType = rawType.toLowerCase()
  const data = (node.data ?? {}) as Record<string, unknown>
  const isOutput =
    rawType === CANVAS_OUTPUT_TYPE ||
    lowerType === "output" ||
    data.entitySlug === "output" ||
    (typeof data.label === "string" && data.label.toLowerCase() === "output")

  const normalizedType = isOutput
    ? CANVAS_OUTPUT_TYPE
    : WORKFLOW_NODE_TYPES.has(lowerType)
      ? lowerType
      : rawType || "tool"

  if (normalizedType !== CANVAS_OUTPUT_TYPE) {
    return normalizedType === node.type ? node : { ...node, type: normalizedType }
  }

  const outputNode = { ...node } as Node & { parentNode?: string; expandParent?: boolean }
  delete outputNode.parentId
  delete outputNode.parentNode
  delete outputNode.extent
  delete outputNode.expandParent

  return {
    ...outputNode,
    type: CANVAS_OUTPUT_TYPE,
    style: { ...(node.style ?? {}), ...TRANSPARENT_NODE_STYLE },
  }
}

function toPersistedNode(node: Node): Node {
  if (node.type !== CANVAS_OUTPUT_TYPE) return node
  const outputNode = { ...node } as Node & { parentNode?: string; expandParent?: boolean }
  delete outputNode.parentId
  delete outputNode.parentNode
  delete outputNode.extent
  delete outputNode.expandParent
  delete outputNode.style
  return { ...outputNode, type: "output" }
}

function sanitizeWorkflowNodes(rawNodes: Node[]): Node[] {
  const seenIds = new Set<string>()
  const nodes: Node[] = []

  for (const rawNode of rawNodes) {
    if (seenIds.has(rawNode.id)) continue
    seenIds.add(rawNode.id)
    nodes.push(toCanvasNode(rawNode))
  }

  return reorderForParenting(nodes)
}

/** xyflow requires every parent node to appear before its children
 *  in the nodes array, otherwise the child renders detached at the
 *  origin. Group nodes plus any node with parentId form the
 *  hierarchy this function flattens: parents first (in original
 *  order), then children (in original order). One pass; stable. */
function reorderForParenting(input: Node[]): Node[] {
  const parents: Node[] = []
  const children: Node[] = []
  const parentIds = new Set<string>()
  for (const n of input) {
    const pid = (n as Node & { parentId?: string }).parentId
    if (pid) {
      children.push(n)
      parentIds.add(pid)
    } else {
      parents.push(n)
    }
  }
  void parentIds // reserved for nested-group future use
  return [...parents, ...children]
}

// ===== Palette Sidebar =====

const PALETTE_CATEGORIES: PaletteCategory[] = [
  { key: "triggers", label: "Triggers", icon: <Zap size={14} className="text-orange-400" />,
    items: [
      { type: "trigger", label: "Start", entitySlug: "start" },
      { type: "io", label: "Webhook trigger", entitySlug: "webhook", subtype: "webhook" } as PaletteItem,
      { type: "output", label: "Output", entitySlug: "output" },
    ] },
  // Logic family - control flow primitives.
  { key: "logic", label: "Logic", icon: <GitBranch size={14} className="text-amber-400" />,
    items: [
      { type: "logic", label: "Condition", entitySlug: "condition", subtype: "condition" } as PaletteItem,
      { type: "logic", label: "Loop", entitySlug: "loop", subtype: "loop" } as PaletteItem,
      { type: "logic", label: "Wait", entitySlug: "wait", subtype: "wait" } as PaletteItem,
    ] },
  // IO family - generic-purpose nodes that don't bind to a SandCastles
  // entity. The same `io` type renders different icons + forms based
  // on the data.subtype the palette item carries.
  { key: "io", label: "I/O", icon: <Globe size={14} className="text-cyan-400" />,
    items: [
      { type: "io", label: "HTTP request", entitySlug: "http", subtype: "http" } as PaletteItem,
      { type: "io", label: "Postgres query", entitySlug: "postgres", subtype: "postgres" } as PaletteItem,
      { type: "io", label: "Transform (JS)", entitySlug: "transform", subtype: "transform" } as PaletteItem,
    ] },
  // Notify - subtype-discriminated single node "type".
  { key: "notify", label: "Notify", icon: <Bell size={14} className="text-rose-400" />,
    items: [
      { type: "notify", label: "Telegram message", entitySlug: "telegram", subtype: "telegram" } as PaletteItem,
      { type: "notify", label: "Discord message",  entitySlug: "discord",  subtype: "discord"  } as PaletteItem,
      { type: "notify", label: "Push notification", entitySlug: "push",     subtype: "push" } as PaletteItem,
    ] },
  // Memory & profile - core memory CRUD, fact search, and a profile read.
  { key: "memory", label: "Memory & Profile", icon: <Brain size={14} className="text-sc-accent" />,
    items: [
      { type: "memory",  label: "Read core memory",   entitySlug: "core-read",    subtype: "core-read" } as PaletteItem,
      { type: "memory",  label: "Save to core memory", entitySlug: "core-write",   subtype: "core-write" } as PaletteItem,
      { type: "memory",  label: "Delete core memory",  entitySlug: "core-delete",  subtype: "core-delete" } as PaletteItem,
      { type: "memory",  label: "Search facts",       entitySlug: "facts-search", subtype: "facts-search" } as PaletteItem,
      { type: "profile", label: "Read user profile",  entitySlug: "profile" },
    ] },
  // Media - image generation. Voice deferred (no provider wired).
  { key: "media", label: "Media", icon: <ImageIcon size={14} className="text-pink-400" />,
    items: [
      { type: "image", label: "Generate image", entitySlug: "image" },
    ] },
  // Conversations - append messages, read history.
  { key: "conversation", label: "Conversations", icon: <MessagesSquare size={14} className="text-sc-accent" />,
    items: [
      { type: "conversation", label: "Append message",       entitySlug: "append-message", subtype: "append-message" } as PaletteItem,
      { type: "conversation", label: "Read recent messages", entitySlug: "read-recent",    subtype: "read-recent" } as PaletteItem,
    ] },
  // Cost guards - gate by provider wallet balance.
  { key: "cost", label: "Cost & Limits", icon: <Wallet size={14} className="text-yellow-300" />,
    items: [
      { type: "wallet", label: "Wallet gate", entitySlug: "wallet" },
    ] },
  // Viewer - sits in its own category since it's a UI-only node, not
  // a transformation. Drag, connect, run, see the value inline.
  { key: "viewer", label: "Viewer", icon: <Eye size={14} className="text-cyan-300" />,
    items: [
      { type: "viewer", label: "Show output", entitySlug: "viewer" },
    ] },
  // Group - labeled container that holds child nodes. Visual + drag-
  // mechanics this round; runtime fan-out is Prompt 02.
  { key: "group", label: "Group", icon: <Layers size={14} className="text-amber-400" />,
    items: [
      { type: "group", label: "Group", entitySlug: "group" },
    ] },
  // Checkpoint - pauses the run for human review. Continue button on
  // the card resumes execution downstream.
  { key: "checkpoint", label: "Checkpoint", icon: <PauseCircle size={14} className="text-[#E6B800]" />,
    items: [
      { type: "checkpoint", label: "Checkpoint", entitySlug: "checkpoint" },
    ] },
]

function PaletteSidebar({ onDragStart }: { onDragStart: (e: React.DragEvent, item: PaletteItem) => void }) {
  const [search, setSearch] = useState("")
  const [expandedCat, setExpandedCat] = useState<string | null>("triggers")
  // Collapse state persisted per-user in localStorage so the sidebar
  // stays out of the way once you've made room for the canvas. On phones
  // the palette starts collapsed (unless the user explicitly expanded it)
  // so the canvas gets the width.
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false
    const saved = window.localStorage.getItem("sc.workflow.paletteCollapsed")
    if (saved !== null) return saved === "1"
    return window.innerWidth < 1024
  })
  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev
      try { window.localStorage.setItem("sc.workflow.paletteCollapsed", next ? "1" : "0") } catch { /* ignore */ }
      return next
    })
  }

  const { data: assistants } = useQuery({ queryKey: ["wf-assistants"], queryFn: () => apiFetch<{ assistants: EntityItem[] }>("/v1/assistants") })
  const { data: agents } = useQuery({ queryKey: ["wf-agents"], queryFn: () => apiFetch<{ agents: EntityItem[] }>("/v1/agents") })
  const { data: tools } = useQuery({ queryKey: ["wf-tools"], queryFn: () => apiFetch<{ tools: EntityItem[] }>("/v1/tools?enabled=true") })
  const { data: mcps } = useQuery({ queryKey: ["wf-mcps"], queryFn: () => apiFetch<{ servers: EntityItem[] }>("/v1/mcp") })
  const { data: skills } = useQuery({ queryKey: ["wf-skills"], queryFn: () => apiFetch<{ skills: EntityItem[] }>("/v1/skills?enabled=true") })
  // Models palette + entity dropdown source. Filtered to favorited +
  // enabled + healthy so we don't dump 165 rows on the user. The
  // model's `name` field doubles as its slug for entity-picker consumers.
  const { data: models } = useQuery({
    queryKey: ["wf-models"],
    queryFn: async () => {
      const r = await apiFetch<{ models: Array<{ id: string; name: string; provider: string; favorited: boolean; enabled: boolean; health_status: string }> }>("/v1/models?enabled=true")
      const ms = (r.models ?? [])
        .filter((m) => m.favorited && m.enabled && m.health_status === "working")
        .map((m) => ({ id: m.id, name: `${m.name} (${m.provider})`, slug: m.name }))
      return { models: ms as EntityItem[] }
    },
  })

  const categories = useMemo(() => {
    const cats = [...PALETTE_CATEGORIES]
    const add = (key: string, label: string, icon: React.ReactNode, type: string, items: EntityItem[] | undefined) => {
      cats.push({ key, label, icon, items: (items ?? []).map((i) => ({ type, label: i.name, entityId: i.id, entitySlug: i.slug })) })
    }
    add("assistants", "Assistants", <Users size={14} className="text-sc-accent" />, "assistant", assistants?.assistants)
    add("agents", "Agents", <Bot size={14} className="text-yellow-400" />, "agent", agents?.agents)
    add("models", "AI Models", <Sparkles size={14} className="text-sc-accent" />, "model", models?.models)
    add("tools", "Tools", <Wrench size={14} className="text-green-400" />, "tool", tools?.tools)
    add("mcps", "MCPs", <Puzzle size={14} className="text-purple-400" />, "mcp", mcps?.servers)
    add("skills", "Skills", <BookOpen size={14} className="text-pink-400" />, "skill", skills?.skills)
    return cats
  }, [assistants, agents, tools, mcps, skills, models])

  const q = search.toLowerCase()

  // Collapsed view - a thin rail with category icons only. Each icon
  // is clickable; clicking expands the sidebar AND focuses that
  // category. Keeps the canvas wide while still surfacing the node
  // catalog at a glance.
  if (collapsed) {
    return (
      <div className="w-10 bg-sc-surface border-r border-sc-border flex flex-col shrink-0 h-full items-center py-2 gap-1">
        <button
          onClick={toggleCollapsed}
          title="Show node palette"
          className="w-8 h-8 flex items-center justify-center text-sc-muted hover:text-white hover:bg-sc-elevated rounded"
        >
          <ChevronRight size={14} />
        </button>
        <div className="w-6 border-t border-sc-border my-1" />
        {categories.map((cat) => (
          <button
            key={cat.key}
            onClick={() => { toggleCollapsed(); setExpandedCat(cat.key) }}
            title={cat.label}
            className="w-8 h-8 flex items-center justify-center text-sc-muted hover:text-white hover:bg-sc-elevated rounded"
          >
            {cat.icon}
          </button>
        ))}
      </div>
    )
  }

  return (
    <div className="w-56 bg-sc-surface border-r border-sc-border flex flex-col shrink-0 h-full">
      <div className="p-2 space-y-2">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] text-sc-dim uppercase tracking-wide pl-1">Nodes</span>
          <button
            onClick={toggleCollapsed}
            title="Collapse palette"
            className="text-sc-dim hover:text-white p-1 rounded hover:bg-sc-elevated"
          >
            <ChevronLeft size={12} />
          </button>
        </div>
        <div className="relative">
          <Search size={12} className="absolute left-2 top-2 text-sc-meta" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search nodes..."
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 pl-6 text-xs text-sc-text-secondary" />
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        {categories.map((cat) => {
          const filtered = q ? cat.items.filter((i) => i.label.toLowerCase().includes(q) || i.type.includes(q)) : cat.items
          if (q && filtered.length === 0) return null
          return (
            <div key={cat.key}>
              <button onClick={() => setExpandedCat(expandedCat === cat.key ? null : cat.key)}
                className="w-full flex items-center gap-2 px-3 py-2 text-xs text-sc-muted hover:text-white hover:bg-sc-elevated">
                {cat.icon} <span className="flex-1 text-left font-medium">{cat.label}</span>
                <span className="text-[10px] text-sc-meta">{filtered.length}</span>
                <ChevronRight size={10} className={`transition-transform ${expandedCat === cat.key ? "rotate-90" : ""}`} />
              </button>
              {(expandedCat === cat.key || q) && filtered.map((item, i) => (
                <div key={`${item.type}-${i}`}
                  draggable
                  onDragStart={(e) => onDragStart(e, item)}
                  className="flex items-center gap-2 px-4 py-1.5 text-xs text-sc-text-secondary hover:bg-sc-elevated cursor-grab active:cursor-grabbing">
                  <GripVertical size={10} className="text-sc-meta" />
                  <span className="truncate">{item.label}</span>
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ===== AI Generate Dialog =====

interface GeneratedGraph { nodes: Node[]; edges: Edge[] }

function AIGenerateDialog({
  onClose,
  onGenerated,
  onSaveAsNew,
}: {
  onClose: () => void
  onGenerated: (result: GeneratedGraph & { prompt: string }) => Promise<void> | void
  /** Optional second action - when provided, the dialog renders a
   *  "Save as new workflow" button after a successful generation
   *  alongside the primary action. Used by the editor so users can
   *  capture the AI result as its own workflow row instead of
   *  overwriting the current canvas. */
  onSaveAsNew?: (result: GeneratedGraph & { prompt: string }) => Promise<void> | void
}) {
  const [prompt, setPrompt] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Hold the last successful result so the user can pick an action.
  // Cleared when they re-prompt.
  const [pendingResult, setPendingResult] = useState<(GeneratedGraph & { prompt: string }) | null>(null)
  // Per-call model override. Empty string → backend default
  // (claude-sonnet-4-6). Mirrors the Draw AI Generate dialog pattern.
  const [selectedModel, setSelectedModel] = useState<string>("")

  const { data: modelsData } = useQuery({
    queryKey: ["models-for-workflow-generate"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  // Favorites-only execution selector - Models page is the discovery surface.
  const availableModels = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  const submit = async (retry = false) => {
    const desc = prompt.trim()
    if (!desc || busy) return
    setBusy(true); setError(null); setPendingResult(null)
    try {
      const result = await apiFetch<GeneratedGraph>("/v1/workflows/generate", {
        method: "POST",
        body: JSON.stringify({
          description: desc,
          retry,
          ...(selectedModel ? { model: selectedModel } : {}),
        }),
      })
      const withPrompt = { ...result, prompt: desc }
      // When the caller offers a "Save as new" alternative, hold the
      // result and let the user pick. When there's only one action,
      // fire it immediately (preserves the list-page behavior).
      if (onSaveAsNew) {
        setPendingResult(withPrompt)
      } else {
        await onGenerated(withPrompt)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const accept = async (mode: "into-canvas" | "as-new") => {
    if (!pendingResult) return
    setBusy(true)
    try {
      if (mode === "into-canvas") await onGenerated(pendingResult)
      else                        await onSaveAsNew?.(pendingResult)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => !busy && onClose()}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-xl w-full p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Sparkles size={18} className="text-purple-400" />
            <h2 className="text-base font-semibold text-white">Generate workflow with AI</h2>
          </div>
          <button onClick={() => !busy && onClose()} className="text-sc-dim hover:text-white" disabled={busy}><X size={16} /></button>
        </div>
        <p className="text-xs text-sc-dim mb-3">
          Describe the process. Claude assembles a graph from your registered assistants, agents, tools, MCPs, and skills, then drops it on the canvas ready to edit.
        </p>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit() }}
          rows={6}
          autoFocus
          disabled={busy}
          placeholder="Describe the workflow in as much detail as you want - what triggers it, what it should produce, which assistants/agents/tools to use."
          className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright mb-1 disabled:opacity-50"
        />
        {/* Counter only when approaching the cap - the user shouldn't
            see a number ticking up for normal-length prompts. */}
        {prompt.length > MAX_PROMPT_LENGTH * 0.9 && (
          <div className="text-[10px] text-amber-400 text-right mb-3">{prompt.length.toLocaleString()} / {MAX_PROMPT_LENGTH.toLocaleString()}</div>
        )}
        {prompt.length <= MAX_PROMPT_LENGTH * 0.9 && <div className="mb-3" />}
        <div className="mb-3">
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1.5">Try one of these</div>
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLE_PROMPTS.map((ex) => (
              <button key={ex} type="button" onClick={() => setPrompt(ex)} disabled={busy}
                className="text-[11px] px-2.5 py-1 rounded-full bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong hover:border-sc-meta transition-colors disabled:opacity-50">
                {ex}
              </button>
            ))}
          </div>
        </div>
        <div className="mb-3">
          <label className="text-[10px] text-sc-dim uppercase tracking-wide block mb-1.5">Model</label>
          <select
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            disabled={busy}
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50"
          >
            <option value="">Default (claude-sonnet-4-6)</option>
            {availableModels
              .filter((m) => m.name !== "claude-sonnet-4-6")
              .map((m) => (
                <option key={m.name} value={m.name}>
                  {m.favorited ? "★ " : ""}{m.name} - {m.provider} / {m.tier}
                </option>
              ))}
          </select>
        </div>
        {error && (
          <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-300 flex items-center justify-between gap-2">
            <span className="truncate">{error}</span>
            <button onClick={() => submit(true)} disabled={busy}
              className="shrink-0 text-[10px] px-2 py-0.5 rounded bg-red-500/20 hover:bg-red-500/30 text-red-200">
              Retry
            </button>
          </div>
        )}
        {/* Result preview + two-action picker. Only renders when the
            parent supplied an onSaveAsNew callback AND we have a
            successful generation pending. */}
        {pendingResult && (
          <div className="mb-3 p-3 rounded-lg bg-emerald-500/5 border border-emerald-500/30">
            <div className="text-[11px] text-emerald-200 font-medium mb-1.5 inline-flex items-center gap-1.5">
              <Sparkles size={11} /> Generated {pendingResult.nodes.length} node{pendingResult.nodes.length === 1 ? "" : "s"}, {pendingResult.edges.length} edge{pendingResult.edges.length === 1 ? "" : "s"}
            </div>
            <ul className="text-[10px] text-sc-muted space-y-0.5 mb-2 max-h-24 overflow-y-auto">
              {pendingResult.nodes.slice(0, 8).map((n) => (
                <li key={n.id} className="truncate">
                  <span className="text-sc-dim">·</span>{" "}
                  <span className="text-sc-text-secondary">{((n.data as Record<string, unknown> | undefined)?.label as string) ?? n.id}</span>{" "}
                  <span className="text-sc-meta">({n.type})</span>
                </li>
              ))}
              {pendingResult.nodes.length > 8 && <li className="text-sc-meta">… and {pendingResult.nodes.length - 8} more</li>}
            </ul>
            <div className="flex gap-2 flex-wrap">
              <button
                onClick={() => accept("into-canvas")}
                disabled={busy}
                className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent hover:bg-sc-accent-hover text-white disabled:opacity-50"
              >
                Add to this canvas
              </button>
              <button
                onClick={() => accept("as-new")}
                disabled={busy}
                className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent hover:bg-sc-accent-hover text-white disabled:opacity-50"
              >
                <Save size={12} /> Save as new workflow
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between">
          <span className="text-[10px] text-sc-meta">⌘/Ctrl + Enter to generate</span>
          <div className="flex gap-2">
            <button onClick={onClose} disabled={busy}
              className="px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-white">{pendingResult ? "Done" : "Cancel"}</button>
            <button onClick={() => submit()} disabled={!prompt.trim() || busy}
              className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white hover:brightness-110 disabled:opacity-50">
              {busy ? <><Loader2 size={12} className="animate-spin" /> Generating…</> : <><Send size={12} /> {pendingResult ? "Generate again" : "Generate"}</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== Create Dialog =====

function CreateDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, slug: string) => void }) {
  const [name, setName] = useState("")
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-4">New Workflow</h2>
        <div className="space-y-3">
          <div>
            <label className="text-xs text-sc-dim block mb-1">Name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="My Workflow"
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright" autoFocus />
          </div>
          <div className="text-xs text-sc-dim">Slug: <span className="font-mono text-sc-muted">{slug || "..."}</span></div>
        </div>
        <div className="flex justify-end gap-2 mt-4">
          <button onClick={onClose} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button onClick={() => name.trim() && onCreate(name.trim(), slug)} disabled={!name.trim()}
            className="px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">Create</button>
        </div>
      </div>
    </div>
  )
}

// ===== Node Inspector =====
//
// Right-side panel that appears when a node is clicked. Lets the user
// edit the node's label, the entity it points at, and (for a few
// types) supporting fields. Edits are local - they go into the
// editor's `nodes` state via `onUpdate` and only persist when the user
// hits the Save button on the toolbar.

// ── SpecForm ────────────────────────────────────────────────────────
//
// Drives the inspector body from a NodeSpec. One <Field> per spec
// field; required fields get a red asterisk and a red border when
// empty; secret fields render as password inputs; credentials use
// the CredentialPicker; entity fields resolve against the right
// API list. JSON fields validate on blur.
function SpecForm({
  spec, data, displayType, entityResolvers, onUpdate, nodeId, nodeType, nodeSubtype, nodeIssues, graphNodes, graphEdges,
}: {
  spec: NodeSpec | null
  data: Record<string, unknown>
  displayType: string
  entityResolvers: {
    assistants?: EntityItem[]; agents?: EntityItem[]; tools?: EntityItem[]; mcp?: EntityItem[]; skills?: EntityItem[]; models?: EntityItem[]; workflows?: EntityItem[]
  }
  onUpdate: (patch: Record<string, unknown>) => void
  nodeId: string
  nodeType: string
  nodeSubtype?: string
  /** Issues scoped to THIS node from the global validation walker. */
  nodeIssues: ValidationIssue[]
  /** Source-picker context - the full graph so the picker can list
   *  upstream nodes by id + label and walk back through edges. */
  graphNodes: Node[]
  graphEdges: Edge[]
}) {
  const missing = useMemo(() => spec ? missingRequired(spec, data) : [], [spec, data])
  const grouped = useMemo(() => spec ? fieldsBySection(spec) : null, [spec])
  // VISIBLE-fields-only view of each section. A field is visible iff it
  // has no `visibleIf` gate, OR the gate returns true against the
  // current node data. Every section that gets a header/badge in the
  // panel below renders against THIS, not `grouped` - so empty sections
  // don't show a "· N" count from gated-out fields, and a section with
  // every field hidden doesn't render a header at all.
  const visible = useMemo(() => {
    if (!grouped) return null
    const filterVisible = (fields: typeof grouped.required) =>
      fields.filter((f) => !f.visibleIf || f.visibleIf(data))
    return {
      required: filterVisible(grouped.required),
      behavior: filterVisible(grouped.behavior),
      advanced: filterVisible(grouped.advanced),
      developer: filterVisible(grouped.developer),
      inputs: filterVisible(grouped.inputs),
      outputs: filterVisible(grouped.outputs),
    }
  }, [grouped, data])
  const [openSections, setOpenSections] = useState<Record<FieldSection, boolean>>({
    required: true, inputs: false, outputs: false, behavior: false, advanced: false, developer: false,
  })
  const toggleSection = (s: FieldSection) =>
    setOpenSections((prev) => ({ ...prev, [s]: !prev[s] }))

  // Developer Mode is a global, per-user toggle. Off by default. When
  // off, the `developer` section is hidden entirely. When on, it renders
  // with a clearly-labeled header so users understand what they're
  // looking at. Persisted in localStorage so the choice survives reloads.
  const [developerMode, setDeveloperMode] = useState<boolean>(() => {
    if (typeof window === "undefined") return false
    return window.localStorage.getItem("sc.workflow.developerMode") === "1"
  })
  const toggleDeveloperMode = () => {
    setDeveloperMode((prev) => {
      const next = !prev
      try { window.localStorage.setItem("sc.workflow.developerMode", next ? "1" : "0") } catch { /* ignore */ }
      return next
    })
  }

  // Sync the missing-required list onto the node's data so the card
  // can paint the warning ring + badge from WorkflowNode.tsx.
  useEffect(() => {
    const cur = (data.__missing_required as string[] | undefined) ?? []
    if (cur.length !== missing.length || cur.some((k, i) => k !== missing[i])) {
      onUpdate({ __missing_required: missing })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing.join(",")])

  if (!spec || !grouped || !visible) {
    return (
      <div className="flex-1 overflow-y-auto p-3 text-xs text-sc-dim">
        No parameter spec for type "{displayType}".
      </div>
    )
  }

  const renderFields = (fields: typeof grouped.required) => fields.map((field) => (
    <Field
      key={field.key}
      field={field}
      value={data[field.key]}
      isMissing={missing.includes(field.key)}
      entityResolvers={entityResolvers}
      allData={data}
      onChange={(v, extra) => onUpdate({ [field.key]: v, ...(extra ?? {}) })}
      graph={{ nodes: graphNodes, edges: graphEdges, currentNodeId: nodeId, developerMode }}
    />
  ))

  return (
    <div className="flex-1 overflow-y-auto p-3 space-y-3">
      {spec.description && <div className="text-[11px] text-sc-muted leading-snug">{spec.description}</div>}

      {/* Required - always rendered, no collapse header (it's the meat). */}
      {visible.required.length > 0 && (
        <div className="space-y-3">
          {renderFields(visible.required)}
        </div>
      )}

      {/* Behavior - retry / timeout / on-error. Right above Advanced
          because the user fiddles with these more often than raw config. */}
      {visible.behavior.length > 0 && (
        <CollapsibleSection
          label="Behavior"
          count={visible.behavior.length}
          open={openSections.behavior}
          onToggle={() => toggleSection("behavior")}
          icon={<RefreshCw size={12} className="text-purple-400" />}
        >
          <div className="space-y-3 pt-2">{renderFields(visible.behavior)}</div>
        </CollapsibleSection>
      )}

      {/* The "Advanced" section was removed deliberately - it was a
          dumping-ground header that made the panel feel developer-y.
          Every former-advanced field has been relocated: behavior
          knobs to Behavior, power-user/internal fields to Developer.
          If you find yourself reaching for it, you probably want
          Behavior or Developer instead. */}

      {/* Developer mode - only renders when the user has explicitly
          turned it on AND there is at least one currently-visible
          developer field. Houses raw cron, generated schemas, and any
          other power-user fields that would clutter the default UI. */}
      {developerMode && visible.developer.length > 0 && (
        <CollapsibleSection
          label="Developer"
          count={visible.developer.length}
          open={openSections.developer}
          onToggle={() => toggleSection("developer")}
          icon={<Wrench size={12} className="text-sc-muted" />}
        >
          <div className="space-y-3 pt-2">{renderFields(visible.developer)}</div>
        </CollapsibleSection>
      )}

      {/* Inputs - declared (read-only docs from spec.inputs) plus any
          inputs-section fields that are currently visible. */}
      {((spec.inputs?.length ?? 0) + visible.inputs.length) > 0 && (
        <CollapsibleSection
          label="Inputs"
          count={(spec.inputs?.length ?? 0) + visible.inputs.length}
          open={openSections.inputs}
          onToggle={() => toggleSection("inputs")}
          icon={<ArrowRightCircle size={12} className="text-sc-accent" />}
        >
          <div className="space-y-2 pt-2">
            {spec.inputs?.map((io) => (
              <div key={io.key} className="text-[11px]">
                <span className="font-mono text-sc-text-secondary">{io.label}</span>
                <span className="text-sc-dim"> : {io.type}</span>
                {io.description && <div className="text-[10px] text-sc-dim mt-0.5">{io.description}</div>}
              </div>
            ))}
            {visible.inputs.length > 0 && <div className="space-y-3">{renderFields(visible.inputs)}</div>}
          </div>
        </CollapsibleSection>
      )}

      {/* Outputs - read-only docs from spec.outputs (variable picker uses these in PR B). */}
      {spec.outputs && spec.outputs.length > 0 && (
        <CollapsibleSection
          label="Outputs"
          count={spec.outputs.length}
          open={openSections.outputs}
          onToggle={() => toggleSection("outputs")}
          icon={<ArrowLeftCircle size={12} className="text-emerald-400" />}
        >
          <div className="space-y-1 pt-2">
            {spec.outputs.map((io) => (
              <div key={io.key} className="text-[11px]">
                <span className="font-mono text-emerald-300">{io.label}</span>
                <span className="text-sc-dim"> : {io.type}</span>
                {io.description && <div className="text-[10px] text-sc-dim mt-0.5">{io.description}</div>}
              </div>
            ))}
            <div className="text-[10px] text-sc-meta mt-2 leading-snug">
              Reference these from a downstream node with{" "}
              <code className="text-sc-muted font-mono">{`{{${nodeId.slice(0, 8)}.field}}`}</code>.
            </div>
          </div>
        </CollapsibleSection>
      )}

      {/* Connection rules - short prose from the spec. */}
      {spec.connectionRules && (
        <div className="bg-sc-bg/50 border border-sc-border rounded p-2 flex items-start gap-2">
          <LinkIcon size={12} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="text-[10px] text-sc-muted leading-snug">{spec.connectionRules}</div>
        </div>
      )}

      {/* Test this node - Developer Mode only. The default workflow
          builder UI doesn't show per-node testing because it pushes
          the panel toward feeling like a debug console rather than a
          configuration screen. The workflow-level Run button + pre-run
          validation cover the normal path; per-node testing is a
          power-user concern. */}
      {developerMode && spec.testable && (
        <TestNodePanel nodeType={nodeType} nodeSubtype={nodeSubtype} data={data} />
      )}

      {/* Per-node validation. Renders friendly issues scoped to this
          node so the user doesn't have to open the global panel to see
          what's wrong. */}
      {nodeIssues.length > 0 && (
        <div className="bg-sc-bg/50 border border-sc-border rounded p-2">
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1.5 flex items-center gap-1">
            <AlertCircle size={11} className="text-amber-400" /> Validation
          </div>
          <ul className="space-y-1">
            {nodeIssues.map((it, i) => (
              <li key={i} className="text-[11px] leading-snug flex items-start gap-1.5">
                <span className={it.severity === "error" ? "text-red-400" : "text-amber-400"}>
                  {it.severity === "error" ? "✗" : "⚠"}
                </span>
                <span className="text-sc-text-secondary">{it.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Developer Mode toggle - global, persisted. Shows raw cron,
          generated schemas, and other power-user fields under the
          'Developer mode' section above. Off by default. */}
      <div className="pt-2 border-t border-sc-border">
        <label className="flex items-center justify-between gap-2 cursor-pointer text-[11px] text-sc-muted hover:text-sc-text-bright">
          <span className="flex items-center gap-1.5">
            <Wrench size={11} className="text-sc-dim" />
            Developer mode
          </span>
          <input
            type="checkbox"
            checked={developerMode}
            onChange={toggleDeveloperMode}
            className="accent-sc-accent"
          />
        </label>
        <p className="text-[10px] text-sc-meta mt-1 leading-snug">
          {developerMode
            ? "Raw cron, generated schemas, and debug fields are visible."
            : "Hide raw cron, generated schemas, and debug fields."}
        </p>
      </div>

      {/* Identity (raw node id) is a debug detail, not user-facing.
          Default users never see it. Developer Mode reveals it for
          template authoring + support reference. The shortened prefix
          shown in the Outputs section above is enough for normal
          users to write {{nodeIdPrefix.field}} templates. */}
      {developerMode && (
        <div className="pt-2 border-t border-sc-border">
          <div className="text-[10px] text-sc-meta mb-1">Identity</div>
          <div className="text-[10px] text-sc-dim font-mono break-all">{nodeId}</div>
        </div>
      )}
    </div>
  )
}

function CollapsibleSection({ label, count, open, onToggle, icon, children }: {
  label: string
  count?: number
  open: boolean
  onToggle: () => void
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="border border-sc-border rounded">
      <button
        type="button"
        onClick={onToggle}
        className="w-full flex items-center justify-between px-2 py-1.5 text-[11px] text-sc-text-secondary hover:bg-sc-elevated/40 rounded-t"
      >
        <div className="flex items-center gap-1.5">
          {icon ?? null}
          <span>{label}</span>
          {typeof count === "number" && <span className="text-sc-meta">· {count}</span>}
        </div>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <div className="px-2 pb-2">{children}</div>}
    </div>
  )
}

function TestNodePanel({ nodeType, nodeSubtype, data }: {
  nodeType: string
  nodeSubtype?: string
  data: Record<string, unknown>
}) {
  const [sampleInput, setSampleInput] = useState("{}")
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; output?: unknown; error?: string; duration_ms?: number } | null>(null)

  const run = async () => {
    setBusy(true); setResult(null)
    let parsedInput: unknown = {}
    try {
      parsedInput = sampleInput.trim() ? JSON.parse(sampleInput) : {}
    } catch (err) {
      setResult({ ok: false, error: `sample input is not valid JSON: ${err instanceof Error ? err.message : err}` })
      setBusy(false); return
    }
    try {
      const r = await apiFetch<{ ok: boolean; output?: unknown; error?: string; duration_ms: number }>(
        "/v1/workflows/test-node",
        {
          method: "POST",
          body: JSON.stringify({
            node: { id: "test", type: nodeType, data: nodeSubtype ? { ...data, subtype: nodeSubtype } : data },
            input: parsedInput,
            payload: parsedInput,
          }),
        },
      )
      setResult(r)
    } catch (err) {
      setResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="border border-sc-border rounded p-2 bg-sc-bg/30">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[11px] text-sc-text-secondary flex items-center gap-1.5">
          <FlaskConical size={12} className="text-amber-400" /> Test this node
        </div>
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="text-[10px] px-2 py-1 rounded bg-sc-accent hover:bg-sc-accent-hover disabled:opacity-50 text-white inline-flex items-center gap-1"
        >
          {busy ? <Loader2 size={10} className="animate-spin" /> : <Play size={10} />}
          Run
        </button>
      </div>
      <label className="block text-[10px] text-sc-dim mb-1">Sample input (JSON)</label>
      <textarea
        value={sampleInput}
        onChange={(e) => setSampleInput(e.target.value)}
        rows={2}
        className="w-full bg-sc-surface border border-sc-border rounded px-2 py-1 text-[11px] text-sc-text-bright font-mono"
      />
      {result && (
        <div className={`mt-2 rounded p-2 text-[11px] font-mono whitespace-pre-wrap break-all ${result.ok ? "bg-emerald-500/10 text-emerald-200 border border-emerald-500/30" : "bg-red-500/10 text-red-200 border border-red-500/30"}`}>
          {result.ok
            ? `${typeof result.output === "string" ? result.output : JSON.stringify(result.output, null, 2)}\n\n${result.duration_ms ?? 0}ms`
            : result.error}
        </div>
      )}
    </div>
  )
}


// ===== Validation panel =====
//
// Banner that drops below the toolbar when the graph has errors or
// warnings. Each row is clickable and focuses the offending node in
// the inspector. Errors block Run; warnings inform.

function ValidationPanel({ issues, onJumpToNode, onClose }: {
  issues: ValidationIssue[]
  onJumpToNode: (nodeId: string) => void
  onClose: () => void
}) {
  return (
    <div className="border-b border-sc-border bg-sc-surface/95 backdrop-blur max-h-56 overflow-y-auto">
      <div className="flex items-center justify-between px-4 py-1.5 border-b border-sc-border">
        <div className="text-[11px] text-sc-muted inline-flex items-center gap-1.5">
          <AlertCircle size={12} className="text-red-400" />
          {issues.filter((i) => i.severity === "error").length} errors,{" "}
          {issues.filter((i) => i.severity === "warning").length} warnings
        </div>
        <button onClick={onClose} className="text-sc-dim hover:text-white text-xs"><X size={12} /></button>
      </div>
      <ul className="divide-y divide-sc-border/60">
        {issues.map((issue, i) => (
          <li
            key={i}
            className={`px-4 py-1.5 text-xs flex items-start gap-2 ${issue.nodeId ? "cursor-pointer hover:bg-sc-elevated/50" : ""}`}
            onClick={() => issue.nodeId && onJumpToNode(issue.nodeId)}
          >
            <span className={`mt-0.5 inline-block w-1.5 h-1.5 rounded-full shrink-0 ${issue.severity === "error" ? "bg-red-400" : "bg-amber-400"}`} />
            <div className="flex-1 min-w-0">
              <div className={issue.severity === "error" ? "text-red-200" : "text-amber-200"}>
                {issue.message}
              </div>
              {issue.nodeId && (
                <div className="text-[10px] text-sc-dim font-mono mt-0.5">
                  → {issue.nodeId}{issue.fieldKey ? `.${issue.fieldKey}` : ""}
                </div>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ── RunResultPanel ─────────────────────────────────────────────────
//
// Renders the outcome of the latest workflow run - status, duration,
// generated file (if any), and any error / passthrough value. Auto-
// opens via the parent's effect when the run leaves the "running"
// state. Mirrors ValidationPanel's drop-down placement under the
// toolbar.
//
// File handling: when run.output contains a `file` ref (the shape
// runOutputNode emits for docx/xlsx/pdf/etc), render Open + Download
// buttons that hit /v1/files/<id>/serve. Same-origin so the existing
// auth cookie just works - no extra fetch dance, no blob shuffling.

interface RunRowMin {
  id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  output: unknown;
  error_message: string | null;
  duration_ms: number | null;
}
interface NodeRunRowMin {
  id: string;
  node_id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "skipped";
  error_message: string | null;
  duration_ms: number | null;
}

function RunResultPanel({ run, nodes, onClose }: {
  run: RunRowMin
  nodes: NodeRunRowMin[]
  onClose: () => void
}) {
  // Try to extract a file ref from the run output. The Output node
  // returns { file: { id, filename, mime_type, size_bytes, ... } } for
  // file formats; fall back to a string preview for legacy text-only
  // outputs.
  const output = run.output && typeof run.output === "object" ? run.output as Record<string, unknown> : null
  const file = output?.file && typeof output.file === "object"
    ? output.file as { id?: string; filename?: string; mime_type?: string; size_bytes?: number }
    : null
  const passthrough = output?.value
  const failedNodes = nodes.filter((n) => n.status === "failed")

  const statusColor =
    run.status === "succeeded" ? "text-emerald-300"
    : run.status === "failed"    ? "text-red-300"
    : "text-sc-text-secondary"
  const statusIcon =
    run.status === "succeeded" ? "✓"
    : run.status === "failed"    ? "✗"
    : "●"

  const human = (n: number) => n < 1024 ? `${n} B`
    : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB`
    : `${(n / (1024 * 1024)).toFixed(2)} MB`

  return (
    <div className="border-b border-sc-border bg-sc-surface/95 backdrop-blur max-h-72 overflow-y-auto">
      <div className="flex items-center justify-between px-4 py-1.5 border-b border-sc-border">
        <div className="text-[11px] text-sc-muted inline-flex items-center gap-2">
          <span className={`font-semibold ${statusColor}`}>{statusIcon} {run.status}</span>
          {run.duration_ms != null && <span className="text-sc-dim">in {run.duration_ms} ms</span>}
        </div>
        <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={12} /></button>
      </div>

      <div className="px-4 py-3 space-y-3">
        {/* File output card - what the user came here for. */}
        {file && file.id && (
          <div className="bg-sc-bg border border-sc-border-strong rounded p-3 flex items-start gap-3">
            <div className="bg-emerald-500/10 border border-emerald-500/40 rounded p-2 shrink-0">
              <ScrollText size={18} className="text-emerald-300" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-sm text-sc-text-strong font-medium truncate">{file.filename ?? "Output file"}</div>
              <div className="text-[10px] text-sc-dim mt-0.5">
                {file.mime_type ?? "unknown type"}
                {typeof file.size_bytes === "number" ? ` · ${human(file.size_bytes)}` : ""}
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <a
                href={`/v1/files/${file.id}/serve`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs px-2 py-1 rounded bg-sc-accent hover:bg-sc-accent-hover text-white"
              >Open</a>
              <a
                href={`/v1/files/${file.id}/serve?download=1`}
                download={file.filename ?? "output"}
                className="text-xs px-2 py-1 rounded bg-sc-border-strong hover:bg-sc-meta text-sc-text-strong"
              >Download</a>
            </div>
          </div>
        )}

        {/* Error message - if any node or the run itself failed. */}
        {run.status === "failed" && (
          <div className="bg-red-950/30 border border-red-700/50 rounded p-2 text-[11px] text-red-200">
            <div className="font-semibold mb-0.5">Run failed</div>
            <div className="font-mono leading-snug whitespace-pre-wrap break-all">{run.error_message ?? "No error message recorded."}</div>
            {failedNodes.length > 0 && (
              <div className="mt-1.5 text-[10px] text-red-300">
                Failed at: {failedNodes.map((n) => n.node_id).join(", ")}
              </div>
            )}
          </div>
        )}

        {/* Passthrough text/value - when no file output exists. */}
        {!file && passthrough != null && (
          <div className="bg-sc-bg border border-sc-border rounded p-3">
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Output value</div>
            <pre className="text-[11px] text-sc-text-bright font-mono whitespace-pre-wrap break-all max-h-48 overflow-y-auto">
              {typeof passthrough === "string" ? passthrough : JSON.stringify(passthrough, null, 2)}
            </pre>
          </div>
        )}

        {/* Empty state - succeeded but no output at all. */}
        {!file && passthrough == null && run.status === "succeeded" && (
          <div className="text-[11px] text-sc-dim italic">
            Run finished with no output value. (Add an Output node and pick a Format to produce a file.)
          </div>
        )}
      </div>
    </div>
  )
}


function NodeInspector({ node, onUpdate, onDelete, onClose, nodeIssues, graphNodes, graphEdges }: {
  node: Node
  onUpdate: (patch: Record<string, unknown>) => void
  onDelete: () => void
  onClose: () => void
  nodeIssues: ValidationIssue[]
  graphNodes: Node[]
  graphEdges: Edge[]
}) {
  // Pull the same entity lists the palette uses; React Query dedupes
  // by key so this is free against the existing fetches.
  const { data: assistants } = useQuery({ queryKey: ["wf-assistants"], queryFn: () => apiFetch<{ assistants: EntityItem[] }>("/v1/assistants") })
  const { data: agents } = useQuery({ queryKey: ["wf-agents"], queryFn: () => apiFetch<{ agents: EntityItem[] }>("/v1/agents") })
  const { data: tools } = useQuery({ queryKey: ["wf-tools"], queryFn: () => apiFetch<{ tools: EntityItem[] }>("/v1/tools?enabled=true") })
  const { data: mcps } = useQuery({ queryKey: ["wf-mcps"], queryFn: () => apiFetch<{ servers: EntityItem[] }>("/v1/mcp") })
  const { data: skills } = useQuery({ queryKey: ["wf-skills"], queryFn: () => apiFetch<{ skills: EntityItem[] }>("/v1/skills?enabled=true") })
  // Workflows list for the workflow:invoke node's target picker (Prompt C).
  // Project to the EntityItem shape ({id, name, slug}) the entity field uses.
  const { data: workflowsList } = useQuery({
    queryKey: ["wf-workflows"],
    queryFn: async () => {
      const r = await apiFetch<{ workflows: Array<{ id: string; name: string; slug: string }> }>("/v1/workflows")
      return { workflows: (r.workflows ?? []).map((w) => ({ id: w.id, name: w.name, slug: w.slug })) }
    },
  })
  // Same model query as the palette - React Query dedupes by key.
  const { data: models } = useQuery({
    queryKey: ["wf-models"],
    queryFn: async () => {
      const r = await apiFetch<{ models: Array<{ id: string; name: string; provider: string; favorited: boolean; enabled: boolean; health_status: string }> }>("/v1/models?enabled=true")
      const ms = (r.models ?? [])
        .filter((m) => m.favorited && m.enabled && m.health_status === "working")
        .map((m) => ({ id: m.id, name: `${m.name} (${m.provider})`, slug: m.name }))
      return { models: ms as EntityItem[] }
    },
  })

  const data = (node.data ?? {}) as Record<string, unknown>
  const rawType = typeof node.type === "string" ? node.type : "tool"
  const displayType = rawType === CANVAS_OUTPUT_TYPE ? "output" : rawType
  const subtype = typeof data.subtype === "string" ? data.subtype : undefined

  return (
    <div className="fixed inset-x-0 bottom-0 z-40 w-full max-h-[75vh] rounded-t-2xl border-t border-sc-border bg-sc-surface flex flex-col shadow-2xl shrink-0 lg:static lg:inset-auto lg:z-auto lg:w-80 lg:max-h-none lg:h-full lg:rounded-none lg:border-t-0 lg:border-l lg:shadow-none">
      <div className="flex items-center justify-between p-3 border-b border-sc-border">
        <div>
          <div className="text-[10px] text-sc-dim uppercase tracking-wide">Node</div>
          <div className="text-sm font-semibold text-white capitalize">
            {subtype ?? displayType}
          </div>
        </div>
        <button onClick={onClose} className="text-sc-dim hover:text-white" title="Close inspector"><X size={16} /></button>
      </div>

      <SpecForm
        spec={specFor(rawType, subtype)}
        data={data}
        displayType={displayType}
        nodeType={rawType === CANVAS_OUTPUT_TYPE ? "output" : rawType}
        nodeSubtype={subtype}
        entityResolvers={{
          assistants: assistants?.assistants,
          agents: agents?.agents,
          tools: tools?.tools,
          mcp: mcps?.servers,
          skills: skills?.skills,
          models: models?.models,
          workflows: workflowsList?.workflows,
        }}
        onUpdate={onUpdate}
        nodeId={node.id}
        nodeIssues={nodeIssues}
        graphNodes={graphNodes}
        graphEdges={graphEdges}
      />

      <div className="p-3 border-t border-sc-border">
        <button
          onClick={onDelete}
          className="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 rounded text-xs bg-red-500/10 border border-red-500/30 text-red-300 hover:bg-red-500/20"
        >
          <Trash2 size={12} /> Delete node
        </button>
      </div>
    </div>
  )
}

// ===== Editable workflow name (inline rename) =====
//
// Click the title to edit. Enter saves; Escape cancels; blur saves.
// Persisted via PUT /v1/workflows/:id which already supports updating
// just the `name` field. Uses optimistic display - input shows the
// current edit value immediately; on save, the workflows list query
// is invalidated so the list page reflects the rename.

function EditableWorkflowName({ workflowId, initial, onRenamed }: {
  workflowId: string
  initial: string
  onRenamed: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(initial)
  const [saving, setSaving] = useState(false)

  // Re-sync if the upstream `initial` changes (e.g. another tab edited).
  useEffect(() => { setValue(initial) }, [initial])

  const commit = useCallback(async () => {
    const next = value.trim()
    if (!next || next === initial) { setEditing(false); setValue(initial); return }
    setSaving(true)
    try {
      await apiFetch(`/v1/workflows/${workflowId}`, {
        method: "PUT",
        body: JSON.stringify({ name: next }),
      })
      onRenamed()
      setEditing(false)
    } catch {
      // Revert on failure - keep the user in editing mode so they can retry.
      setSaving(false)
      return
    }
    setSaving(false)
  }, [value, initial, workflowId, onRenamed])

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => setEditing(true)}
        title="Click to rename"
        className="text-sm font-semibold text-white truncate max-w-[42vw] sm:max-w-[260px] hover:text-sc-accent-hover transition-colors text-left"
      >
        {initial}
      </button>
    )
  }
  return (
    <input
      type="text"
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") { e.preventDefault(); commit() }
        if (e.key === "Escape") { e.preventDefault(); setValue(initial); setEditing(false) }
      }}
      disabled={saving}
      className="text-sm font-semibold text-white bg-sc-elevated border border-sc-border-strong rounded px-2 py-0.5 w-[46vw] sm:w-[260px] disabled:opacity-50"
    />
  )
}

// ===== Workflow Editor =====

function WorkflowEditor({ workflow, onBack }: { workflow: Workflow; onBack: () => void }) {
  const qc = useQueryClient()
  const reactFlowWrapper = useRef<HTMLDivElement>(null)
  const [nodes, setNodes, onNodesChange] = useNodesState(sanitizeWorkflowNodes(workflow.nodes ?? []))
  const [edges, setEdges, onEdgesChange] = useEdgesState(workflow.edges ?? [])

  // Undo / redo. Snapshots fire on commit-shaped events: drop a node,
  // connect, reconnect, delete, paste. Continuous drags don't push
  // per-mousemove - we only snapshot at the end of a drag (handled
  // in the onNodesChange wrapper below).
  const history = useUndoStack({ nodes, edges })
  const wrappedOnNodesChange = useCallback((changes: Parameters<typeof onNodesChange>[0]) => {
    // Push a snapshot when a position drag ends OR a node is removed.
    const isCommit = changes.some((c) => (c.type === "position" && c.dragging === false) || c.type === "remove")
    if (isCommit) history.push({ nodes, edges })
    onNodesChange(changes)
  }, [onNodesChange, history, nodes, edges])
  const wrappedOnEdgesChange = useCallback((changes: Parameters<typeof onEdgesChange>[0]) => {
    const isCommit = changes.some((c) => c.type === "remove")
    if (isCommit) history.push({ nodes, edges })
    onEdgesChange(changes)
  }, [onEdgesChange, history, nodes, edges])
  const onUndo = useCallback(() => {
    const snap = history.undo()
    if (snap) { setNodes(snap.nodes); setEdges(snap.edges) }
  }, [history, setNodes, setEdges])
  const onRedo = useCallback(() => {
    const snap = history.redo()
    if (snap) { setNodes(snap.nodes); setEdges(snap.edges) }
  }, [history, setNodes, setEdges])
  useUndoHotkeys({ containerRef: reactFlowWrapper, onUndo, onRedo })

  // ── Run / trace ──────────────────────────────────────────────────
  // Single-shot run: POST execute, then poll the run until done. Per-
  // node statuses paint the card via data.__run_status; the bottom
  // panel renders the full trace.
  const [activeRunId, setActiveRunId] = useState<string | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  // Auto-opens when a run completes so the user immediately sees what
  // came out - file metadata, error message, or pure passthrough value.
  const [resultOpen, setResultOpen] = useState(false)
  // AI Generate dialog inside the editor - same component the list
  // page uses, but here the result REPLACES (or merges into) the
  // current canvas instead of creating a new workflow.
  const [aiOpen, setAiOpen] = useState(false)
  interface NodeRunRow {
    id: string; node_id: string; node_type: string; node_subtype: string | null;
    status: "pending"|"running"|"succeeded"|"failed"|"skipped";
    output_payload: unknown; error_message: string | null; duration_ms: number | null
  }
  interface RunRow {
    id: string; status: "running"|"succeeded"|"failed"|"cancelled";
    output: unknown; error_message: string | null; duration_ms: number | null
  }
  const { data: runData } = useQuery({
    queryKey: ["wf-run", activeRunId],
    queryFn: () => apiFetch<{ run: RunRow; nodes: NodeRunRow[] }>(`/v1/workflows/runs/${activeRunId}`),
    enabled: !!activeRunId,
    refetchInterval: (q) => {
      const d = q.state.data
      if (!d) return 1000
      return d.run.status === "running" ? 1000 : false
    },
  })
  // Paint per-node status onto data.__run_status so the WorkflowNode
  // card can show a colored pill. Also paint __output_payload so the
  // Viewer node's card body can render the upstream value (text /
  // image / video / JSON) inline. Cleared when a new run starts.
  // Payloads are capped to ~12KB to keep canvas memory reasonable -
  // the Viewer's pretty-print + truncation already deals with long
  // values, but we don't want to ship megabyte-shaped row arrays
  // through React state on every poll tick.
  useEffect(() => {
    if (!runData) return
    const byNode: Record<string, NodeRunRow> = {}
    for (const n of runData.nodes) byNode[n.node_id] = n
    const PAYLOAD_CAP = 12 * 1024
    setNodes((nds) => nds.map((n) => {
      const ns = byNode[n.id]
      if (!ns) return n
      let payload = ns.output_payload
      try {
        if (payload != null) {
          const s = JSON.stringify(payload)
          if (s.length > PAYLOAD_CAP) {
            // Best-effort: keep file blocks intact (they're tiny + the
            // Viewer needs the file id), drop everything else.
            const v = payload as Record<string, unknown> | null
            if (v && typeof v === "object" && !Array.isArray(v) && (v as { file?: unknown }).file) {
              payload = { file: (v as { file: unknown }).file, __truncated: true }
            } else {
              payload = { __truncated: true, __preview: s.slice(0, PAYLOAD_CAP) + "…" }
            }
          }
        }
      } catch { /* if it doesn't stringify, keep as-is */ }
      return { ...n, data: { ...(n.data ?? {}), __run_status: ns.status, __run_error: ns.error_message, __output_payload: payload } }
    }))
  }, [runData, setNodes])

  // Per-element fan-out trace for group nodes in the active run.
  // Polls workflow_run_instances every 2s while any instance is
  // still pending|running, then stops. Painted onto each group
  // node's data.__instances exactly like __run_status above so
  // GroupNode stays a pure-data render target.
  //
  // Same pass paints data.__retry (closure that POSTs the retry
  // endpoint for one instance id) and data.__retry_busy_id (the
  // instance currently in flight) so the row's retry button can
  // wire to the page-level mutation without each node holding its
  // own QueryClient.
  //
  // Same pass also toggles `hidden: true` on any node whose parentId
  // points at a group that has materialized instance rows. xyflow's
  // absolute child-positioning would otherwise overlap the rows;
  // hiding the children for the duration is the symmetric inverse
  // of "rows replace the body" (Prompt 03 known-artifact fix).
  const { data: instancesData } = useRunInstances(activeRunId)
  const retryInstance = useMutation({
    mutationFn: async (instanceId: string) => {
      if (!activeRunId) throw new Error("no active run")
      return apiFetch<{ instance: RunInstanceRow; groupOutput: unknown[] }>(
        `/v1/workflows/runs/${activeRunId}/instances/${instanceId}/retry`,
        { method: "POST" },
      )
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["workflow-run-instances", activeRunId] })
      qc.invalidateQueries({ queryKey: ["wf-run", activeRunId] })
    },
  })
  const retryBusyId = retryInstance.isPending ? (retryInstance.variables ?? null) : null

  useEffect(() => {
    if (!instancesData) return
    const byGroup: Record<string, RunInstanceRow[]> = {}
    for (const inst of instancesData.instances) {
      ;(byGroup[inst.group_node_id] ??= []).push(inst)
    }
    const groupsWithInstances = new Set(Object.keys(byGroup))
    setNodes((nds) => nds.map((n) => {
      if (n.type === "group") {
        const rows = byGroup[n.id] ?? []
        const prev = (n.data?.__instances as RunInstanceRow[] | undefined) ?? []
        const sameRows = prev.length === rows.length && prev.every((p, i) => p.id === rows[i].id && p.status === rows[i].status)
        const sameBusy = (n.data?.__retry_busy_id ?? null) === retryBusyId
        if (sameRows && sameBusy) return n
        return {
          ...n,
          data: {
            ...(n.data ?? {}),
            __instances: rows,
            __retry: (instId: string) => retryInstance.mutate(instId),
            __retry_busy_id: retryBusyId,
          },
        }
      }
      // Hide / unhide group children based on whether their parent
      // group has materialized rows.
      const pid = (n as Node & { parentId?: string }).parentId
      if (pid && groupsWithInstances.has(pid)) {
        return n.hidden ? n : { ...n, hidden: true }
      }
      if (pid && n.hidden) {
        return { ...n, hidden: false }
      }
      return n
    }))
  }, [instancesData, setNodes, retryBusyId, retryInstance])

  // Checkpoints painter - mirror of the instances painter above.
  // Paints data.__checkpoint onto each matching checkpoint node, plus
  // data.__resume (a closure that fires the resume mutation) and
  // data.__resume_busy (so the button can show its spinner). The
  // mutation lives at page level so it can invalidate the right
  // queries on success without each node re-instantiating QueryClient.
  const { data: checkpointsData } = useRunCheckpoints(activeRunId)
  const resumeCheckpoint = useMutation({
    mutationFn: async (checkpointNodeId: string) => {
      if (!activeRunId) throw new Error("no active run")
      // Long-running: same shape as /execute, blocks for the full
      // downstream tail. Browser fetch holds the connection - no
      // custom timeout, mirrors the existing run-trigger pattern.
      return apiFetch<{ runId: string; status: string; output: unknown; error: string | null; durationMs: number }>(
        `/v1/workflows/runs/${activeRunId}/checkpoints/${checkpointNodeId}/resume`,
        { method: "POST" },
      )
    },
    onSuccess: () => {
      // Re-fetch the run, instances, and checkpoints so the canvas
      // re-renders with the new state. If the resume hit another
      // checkpoint downstream, the polling refresh will pick it up.
      qc.invalidateQueries({ queryKey: ["wf-run", activeRunId] })
      qc.invalidateQueries({ queryKey: ["workflow-run-instances", activeRunId] })
      qc.invalidateQueries({ queryKey: ["workflow-run-checkpoints", activeRunId] })
    },
  })

  useEffect(() => {
    if (!checkpointsData) return
    const byNode: Record<string, RunCheckpointRow> = {}
    for (const cp of checkpointsData.checkpoints) byNode[cp.checkpoint_node_id] = cp
    setNodes((nds) => nds.map((n) => {
      if (n.type !== "checkpoint") return n
      const cp = byNode[n.id]
      const prev = n.data?.__checkpoint as RunCheckpointRow | undefined
      // Identity-stable closures: a fresh closure every render would
      // re-trigger React Flow's memoization. Compare status + id and
      // only repaint when the meaningful fields changed.
      if (prev && cp && prev.id === cp.id && prev.status === cp.status && (n.data?.__resume_busy === resumeCheckpoint.isPending)) {
        return n
      }
      const nextData: Record<string, unknown> = { ...(n.data ?? {}) }
      if (cp) {
        nextData.__checkpoint = cp
        nextData.__resume = cp.status === "awaiting" ? () => resumeCheckpoint.mutate(n.id) : undefined
        nextData.__resume_busy = resumeCheckpoint.isPending
      } else {
        nextData.__checkpoint = undefined
        nextData.__resume = undefined
        nextData.__resume_busy = false
      }
      return { ...n, data: nextData }
    }))
  }, [checkpointsData, resumeCheckpoint, setNodes])

  // Auto-open the Run Result panel the moment a run leaves "running".
  // Lets the user see the file / error / passthrough value without
  // hunting for it.
  const runStatus = runData?.run.status
  useEffect(() => {
    if (runStatus === "succeeded" || runStatus === "failed") {
      setResultOpen(true)
    }
  }, [runStatus])

  // Pre-run validation. Re-runs cheaply on every nodes/edges change.
  const validation = useMemo(() => validateGraph(nodes, edges), [nodes, edges])
  const [validationOpen, setValidationOpen] = useState(false)

  const runWorkflow = useCallback(async () => {
    setRunError(null)
    // Hard gate: never run when there are validation errors. The
    // ValidationPanel below shows what's wrong and lets the user
    // click an issue to focus the offending node.
    if (validation.errors.length > 0) {
      setValidationOpen(true)
      return
    }
    // Clear old per-node status, group fan-out instances, checkpoint
    // state, and any stale child-hidden flags before kickoff.
    setNodes((nds) => nds.map((n) => {
      const cleared = { ...n, data: { ...(n.data ?? {}), __run_status: undefined, __run_error: undefined, __output_payload: undefined, __instances: undefined, __checkpoint: undefined, __resume: undefined, __resume_busy: false } }
      // Restore visibility on group children that may have been
      // hidden during a prior run.
      if (n.hidden) cleared.hidden = false
      return cleared
    }))
    try {
      // Save first so the executor reads the latest graph spec.
      await apiFetch(`/v1/workflows/${workflow.id}`, { method: "PUT", body: JSON.stringify({ nodes: nodes.map(toPersistedNode), edges }) })
      const r = await apiFetch<{ runId: string; status: string; error: string | null }>(
        `/v1/workflows/${workflow.id}/execute`,
        { method: "POST", body: JSON.stringify({ payload: {} }) },
      )
      setActiveRunId(r.runId)
      if (r.status === "failed" && r.error) setRunError(r.error)
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err))
    }
  }, [workflow.id, nodes, edges, setNodes, validation.errors.length])
  const [saving, setSaving] = useState(false)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const canvasNodes = useMemo(() => {
    const sanitized = sanitizeWorkflowNodes(nodes)
    // Decorate each card with whether the validation walker flagged it.
    // WorkflowNode.tsx already paints data.__missing_required; this
    // adds a graph-level signal so disconnected/loop/condition issues
    // also turn the card red.
    if (validation.errorNodeIds.size === 0) return sanitized
    return sanitized.map((n) => validation.errorNodeIds.has(n.id)
      ? { ...n, data: { ...(n.data ?? {}), __validation_error: true } }
      : n)
  }, [nodes, validation.errorNodeIds])
  const selectedNode = useMemo(
    () => (selectedNodeId ? nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [selectedNodeId, nodes],
  )

  // ── Connection validation ──────────────────────────────────────────
  // React Flow calls isValidConnection on hover during a drag; the
  // result drives the green/red ring on the candidate target. We
  // also re-check on commit (onConnect) since users can release
  // off-handle when connectionMode is loose.
  const isValidConnection = useCallback((c: Connection | Edge): boolean => {
    const source = (c as Connection).source ?? (c as Edge).source
    const target = (c as Connection).target ?? (c as Edge).target
    if (!source || !target) return false
    if (source === target) return false                                    // no self-loops
    const src = nodes.find((n) => n.id === source)
    const tgt = nodes.find((n) => n.id === target)
    if (!src || !tgt) return false
    const srcRaw = (typeof src.type === "string" ? src.type : "tool").toLowerCase()
    const tgtRaw = (typeof tgt.type === "string" ? tgt.type : "tool").toLowerCase()
    const srcType = srcRaw === CANVAS_OUTPUT_TYPE ? "output" : srcRaw
    const tgtType = tgtRaw === CANVAS_OUTPUT_TYPE ? "output" : tgtRaw
    // Output / terminal nodes can't emit. Triggers can't receive.
    if (srcType === "output") return false
    if (tgtType === "trigger") return false
    // Duplicate edges between the same (source, target, sourceHandle)
    // tuple aren't useful - they re-fire the same downstream once. A
    // condition node has two source handles (true / false), so we
    // include sourceHandle in the dedupe key.
    const sh = (c as Connection).sourceHandle ?? null
    const th = (c as Connection).targetHandle ?? null
    const dup = edges.some((e) =>
      e.source === source && e.target === target
      && (e.sourceHandle ?? null) === sh
      && (e.targetHandle ?? null) === th,
    )
    if (dup) return false
    return true
  }, [nodes, edges])

  const onConnect = useCallback((params: Connection) => {
    if (!isValidConnection(params)) return
    history.push({ nodes, edges })
    setEdges((eds) => addEdge({ ...params, animated: true, style: { stroke: "#3b82f6", strokeWidth: 2 } }, eds))
  }, [setEdges, isValidConnection, history, nodes, edges])

  // Reconnect: dragging an edge endpoint moves it instead of dropping
  // the whole edge into oblivion. Standard React Flow reconnect dance:
  // track whether the drag finished on a valid target via a ref.
  const reconnectSucceeded = useRef(true)
  const onReconnectStart = useCallback(() => { reconnectSucceeded.current = false }, [])
  const onReconnect = useCallback((oldEdge: Edge, newConnection: Connection) => {
    if (!isValidConnection(newConnection)) return
    reconnectSucceeded.current = true
    setEdges((eds) => reconnectEdge(oldEdge, newConnection, eds))
  }, [setEdges, isValidConnection])
  const onReconnectEnd = useCallback((_: unknown, edge: Edge) => {
    if (!reconnectSucceeded.current) {
      // Released into empty space → delete the edge.
      setEdges((eds) => eds.filter((e) => e.id !== edge.id))
    }
    reconnectSucceeded.current = true
  }, [setEdges])

  // Right-click context menu - opens when the user right-clicks a
  // group node. Page-level state so a click outside / escape can
  // close it. Only renders for group nodes; right-clicking any other
  // node is a no-op (xyflow's default browser menu still appears for
  // those - acceptable; richer per-node menus are out of scope).
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; nodeId: string } | null>(null)
  const onNodeContextMenu = useCallback((e: React.MouseEvent, node: Node) => {
    if (node.type !== "group") return
    e.preventDefault()
    setContextMenu({ x: e.clientX, y: e.clientY, nodeId: node.id })
  }, [])
  const closeContextMenu = useCallback(() => setContextMenu(null), [])

  // Duplicate Group: deep-clone the source group + every child node
  // whose parentId points at it + every edge whose endpoints are
  // BOTH children of the source. Edges crossing the group boundary
  // (one endpoint inside, one outside) are intentionally dropped -
  // the user wires the duplicate back into the workflow themselves.
  // Per Brain decision: crypto.randomUUID() avoids the Date.now()
  // tick-collision risk that the existing palette-create id pattern
  // has when generating multiple ids in one tick.
  // TODO(brain): migrate node id generation to crypto.randomUUID()
  //   across the canvas (Date.now() pattern stays in single-create
  //   paths for now to keep this PR's blast radius small).
  const duplicateGroup = useCallback((sourceId: string) => {
    const source = nodes.find((n) => n.id === sourceId)
    if (!source || source.type !== "group") return

    const children = nodes.filter((n) => (n as Node & { parentId?: string }).parentId === sourceId)
    const idMap = new Map<string, string>()
    idMap.set(sourceId, crypto.randomUUID())
    for (const c of children) idMap.set(c.id, crypto.randomUUID())

    const newGroup: Node = {
      ...source,
      id: idMap.get(sourceId)!,
      position: { x: source.position.x + 40, y: source.position.y + 40 },
      data: {
        // Strip ALL run-state painted fields so the duplicate is a
        // clean design-time copy with no instance rows / retry plumbing.
        label: source.data?.label ?? "Group",
        concurrency: source.data?.concurrency ?? 1,
        inputArrayPath: source.data?.inputArrayPath ?? null,
      },
      selected: false,
    }
    const newChildren: Node[] = children.map((c) => ({
      ...c,
      id: idMap.get(c.id)!,
      parentId: idMap.get(sourceId)!,
      // Position stays the same (parent-relative coords don't change
      // when the parent moves).
      selected: false,
      // Strip run-state from children too.
      data: { ...(c.data ?? {}), __run_status: undefined, __run_error: undefined, __output_payload: undefined },
      hidden: false,
    }))
    const internalEdges = edges.filter((e) => idMap.has(e.source) && idMap.has(e.target))
    const newEdges: Edge[] = internalEdges.map((e) => ({
      ...e,
      id: crypto.randomUUID(),
      source: idMap.get(e.source)!,
      target: idMap.get(e.target)!,
    }))

    history.push({ nodes, edges })
    // Group prepended (xyflow's "parents before children" invariant);
    // children appended at the end maintains stable existing order.
    setNodes((nds) => [newGroup, ...nds, ...newChildren])
    setEdges((eds) => [...eds, ...newEdges])
  }, [nodes, edges, setNodes, setEdges, history])

  // Escape closes the context menu. Click-outside is handled by the
  // overlay backdrop the menu renders below.
  useEffect(() => {
    if (!contextMenu) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeContextMenu() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [contextMenu, closeContextMenu])

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNodeId(node.id)
  }, [])
  const onPaneClick = useCallback(() => setSelectedNodeId(null), [])

  // Patch a single field on the selected node's `data` blob, keeping
  // every other field intact. Used by the inspector for label /
  // entitySlug edits.
  const updateNodeData = useCallback((nodeId: string, patch: Record<string, unknown>) => {
    setNodes((nds) => nds.map((n) => n.id === nodeId
      ? { ...n, data: { ...(n.data ?? {}), ...patch } }
      : n,
    ))
  }, [setNodes])

  const deleteNode = useCallback((nodeId: string) => {
    history.push({ nodes, edges })
    setNodes((nds) => nds.filter((n) => n.id !== nodeId))
    setEdges((eds) => eds.filter((e) => e.source !== nodeId && e.target !== nodeId))
    setSelectedNodeId(null)
  }, [setNodes, setEdges, history, nodes, edges])

  // ── Group nesting via drag-stop ────────────────────────────────
  //
  // When a leaf node is dropped inside a group's bounds we set its
  // parentId; when it's dropped outside its current parent we clear
  // it. Position is converted to/from parent-relative so xyflow renders
  // the node in the right place after the assignment.
  //
  // Why drag-stop and not extent: 'parent': extent: 'parent' would
  // confine the child inside the group permanently, which prevents the
  // drag-out half of the spec. Listening here gives both halves.
  //
  // TODO(brain): nested groups (group inside another group). Skipped
  // this round - only leaf nodes can be nested.
  const onNodeDragStop = useCallback((_event: unknown, draggedNode: Node) => {
    // Group nodes themselves don't get nested. (Also: the workflowOutput
    // canvas alias scrubs parentId/parentNode/extent on save - see
    // toCanvasNode/toPersistedNode at top of file - so even if a future
    // edit accidentally parents an output, persistence stays clean.)
    if (draggedNode.type === "group" || draggedNode.type === CANVAS_OUTPUT_TYPE) return

    // Compute the dragged node's absolute position. If it's currently
    // parented, position is parent-relative - add the parent's position.
    const draggedAbs = (() => {
      if (!draggedNode.parentId) return draggedNode.position
      const parent = nodes.find((n) => n.id === draggedNode.parentId)
      if (!parent) return draggedNode.position
      return { x: draggedNode.position.x + parent.position.x, y: draggedNode.position.y + parent.position.y }
    })()

    // Use the node's center point for hit-testing; falls back to the
    // top-left if width/height haven't been measured yet.
    const w = (draggedNode.width ?? 180)
    const h = (draggedNode.height ?? 60)
    const center = { x: draggedAbs.x + w / 2, y: draggedAbs.y + h / 2 }

    // Find the topmost group whose bounds contain the center point.
    // Iterate in array order; later additions render on top, so we
    // pick the LAST hit for nested-group future-compat.
    let target: Node | null = null
    for (const n of nodes) {
      if (n.type !== "group" || n.id === draggedNode.id) continue
      const gx = n.position.x
      const gy = n.position.y
      const gw = (n.style?.width as number | undefined) ?? n.width ?? 320
      const gh = (n.style?.height as number | undefined) ?? n.height ?? 200
      if (center.x >= gx && center.x <= gx + gw && center.y >= gy && center.y <= gy + gh) {
        target = n
      }
    }

    const currentParentId = draggedNode.parentId ?? null
    const targetParentId = target?.id ?? null

    if (currentParentId === targetParentId) return // no change

    history.push({ nodes, edges })

    if (target) {
      // Drag-IN: position becomes relative to the new parent.
      const relPos = { x: draggedAbs.x - target.position.x, y: draggedAbs.y - target.position.y }
      setNodes((nds) => {
        const updated = nds.map((n) =>
          n.id === draggedNode.id
            ? { ...n, parentId: target!.id, position: relPos }
            : n,
        )
        // Maintain xyflow ordering invariant: parents must come before
        // their children. Stable-sort children to the end relative to
        // any node they're parented to.
        return reorderForParenting(updated)
      })
    } else {
      // Drag-OUT: clear parentId, convert back to absolute coords.
      setNodes((nds) =>
        nds.map((n) => {
          if (n.id !== draggedNode.id) return n
          const next = { ...n, position: draggedAbs }
          delete (next as Node & { parentId?: string }).parentId
          return next
        }),
      )
    }
  }, [nodes, edges, setNodes, history])

  const onDragOver = useCallback((e: React.DragEvent) => { e.preventDefault(); e.dataTransfer.dropEffect = "move" }, [])

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    const raw = e.dataTransfer.getData("application/json")
    if (!raw) return
    const item = JSON.parse(raw) as PaletteItem

    const bounds = reactFlowWrapper.current?.getBoundingClientRect()
    if (!bounds) return

    history.push({ nodes, edges })
    // Logic + IO families ship a `subtype` on data so the node card
    // picks the right icon/color (and the inspector picks the right
    // form). Plain palette items leave subtype undefined.
    const subtype = (item as PaletteItem & { subtype?: string }).subtype
    const isGroup = item.type === "group"
    const newNode: Node = {
      id: `${item.type}-${Date.now()}`,
      type: item.type === "output" ? CANVAS_OUTPUT_TYPE : item.type,
      position: { x: e.clientX - bounds.left - 80, y: e.clientY - bounds.top - 20 },
      data: isGroup
        ? { label: item.label, concurrency: 1, inputArrayPath: null }
        : {
            label: item.label,
            entityId: item.entityId,
            entitySlug: item.entitySlug,
            ...(subtype ? { subtype } : {}),
          },
      // Group needs explicit width/height in style so xyflow knows the
      // container's bounds for parent-child layout. Leaf nodes are
      // auto-sized from the card content.
      ...(isGroup ? { style: { width: 320, height: 200 } } : {}),
    }
    // New group nodes go to the FRONT of the array so they render
    // behind any existing children. xyflow requires parent nodes to
    // appear before their children in the nodes array; keeping groups
    // first makes future parentId assignments order-correct without
    // re-shuffling on every drag-stop.
    setNodes((nds) => isGroup ? [newNode, ...nds] : [...nds, newNode])
  }, [setNodes, history, nodes, edges])

  const handleDragStart = (e: React.DragEvent, item: PaletteItem) => {
    e.dataTransfer.setData("application/json", JSON.stringify(item))
    e.dataTransfer.effectAllowed = "move"
  }

  const [saved, setSaved] = useState(false)

  const save = useMutation({
    mutationFn: () => {
      setSaving(true)
      return apiFetch(`/v1/workflows/${workflow.id}`, { method: "PUT", body: JSON.stringify({ nodes: nodes.map(toPersistedNode), edges }) })
    },
    onSettled: () => setSaving(false),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["workflows"] })
      qc.invalidateQueries({ queryKey: ["workflow-detail", workflow.id] })
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    },
  })

  return (
    <div className="flex h-[calc(100vh-8rem)]">
      <PaletteSidebar onDragStart={handleDragStart} />
      <div className="flex-1 flex flex-col">
        {/* Toolbar - wraps on mobile so no buttons get pushed off-screen. */}
        <div className="flex items-center justify-between gap-2 flex-wrap gap-y-2 px-3 sm:px-4 py-2 bg-sc-surface border-b border-sc-border">
          <div className="flex items-center gap-3 min-w-0">
            <button onClick={onBack} className="p-1.5 text-sc-dim hover:text-white shrink-0"><ArrowLeft size={16} /></button>
            <EditableWorkflowName
              workflowId={workflow.id}
              initial={workflow.name}
              onRenamed={() => qc.invalidateQueries({ queryKey: ["workflows"] })}
            />
            <span className="text-[10px] text-sc-dim shrink-0 hidden sm:inline">{nodes.length} nodes &middot; {edges.length} edges</span>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <button onClick={onUndo} disabled={!history.canUndo()}
              title="Undo (Cmd/Ctrl+Z)"
              className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-elevated disabled:opacity-30 disabled:cursor-not-allowed"
            ><Undo2 size={14} /></button>
            <button onClick={onRedo} disabled={!history.canRedo()}
              title="Redo (Cmd/Ctrl+Shift+Z)"
              className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-elevated disabled:opacity-30 disabled:cursor-not-allowed"
            ><Redo2 size={14} /></button>
          <button onClick={() => save.mutate()} disabled={saving}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-white disabled:opacity-50 transition-colors ${saved ? "bg-green-600" : "bg-sc-accent hover:bg-sc-accent-hover"}`}>
            {saving ? <Loader2 size={12} className="animate-spin" /> : saved ? <><Check size={12} /> Saved</> : <><Save size={12} /> Save</>}
          </button>
          {/* AI Generate - opens the same dialog the list page uses,
              but here the result replaces (or merges with) the current
              canvas. The user can undo if they don't like it; we push
              the current state onto the history stack first. */}
          <button
            onClick={() => setAiOpen(true)}
            title="Generate workflow nodes from a description (Ctrl+Z to undo)"
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-purple-600/90 hover:bg-purple-500 text-white"
          >
            <Sparkles size={12} /> AI Generate
          </button>
          {/* Validation badge - clickable, opens the panel. */}
          {(validation.errors.length > 0 || validation.warnings.length > 0) && (
            <button
              onClick={() => setValidationOpen((v) => !v)}
              title="Open validation panel"
              className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs text-white ${validation.errors.length > 0 ? "bg-red-600/80 hover:bg-red-600" : "bg-amber-600/80 hover:bg-amber-600"}`}
            >
              <AlertCircle size={12} />
              {validation.errors.length > 0
                ? `${validation.errors.length} error${validation.errors.length === 1 ? "" : "s"}`
                : `${validation.warnings.length} warning${validation.warnings.length === 1 ? "" : "s"}`}
            </button>
          )}
          <button
            onClick={runWorkflow}
            disabled={runData?.run.status === "running" || validation.errors.length > 0}
            title={validation.errors.length > 0
              ? `Fix ${validation.errors.length} validation error${validation.errors.length === 1 ? "" : "s"} before running`
              : "Save + run this workflow synchronously. 5min budget, $5 cost cap."}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-white bg-sc-accent hover:bg-sc-accent-hover disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {runData?.run.status === "running"
              ? <><Loader2 size={12} className="animate-spin" /> Running…</>
              : <><Play size={12} /> Run</>}
          </button>
          {/* View result - appears once we have a run to show. Auto-
              opens after a run completes (see useEffect above) but the
              user can re-toggle here. */}
          {runData && (
            <button
              onClick={() => setResultOpen((v) => !v)}
              title="Show the run result - file, error, or output value"
              className={`flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-xs ${
                runData.run.status === "succeeded" ? "bg-emerald-700/40 hover:bg-emerald-700/60 text-emerald-100"
                : runData.run.status === "failed"  ? "bg-red-700/40 hover:bg-red-700/60 text-red-100"
                : "bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright"
              }`}
            >
              <ScrollText size={12} /> {resultOpen ? "Hide result" : "View result"}
            </button>
          )}
          </div>
        </div>
        {runError && (
          <div className="px-4 py-1.5 bg-red-500/10 border-b border-red-500/30 text-xs text-red-300 inline-flex items-center gap-1.5">
            <AlertCircle size={12} /> Run error: {runError}
          </div>
        )}
        {validationOpen && (validation.errors.length > 0 || validation.warnings.length > 0) && (
          <ValidationPanel
            issues={[...validation.errors, ...validation.warnings]}
            onJumpToNode={(id) => { setSelectedNodeId(id); setValidationOpen(false) }}
            onClose={() => setValidationOpen(false)}
          />
        )}
        {resultOpen && runData && (
          <RunResultPanel run={runData.run} nodes={runData.nodes} onClose={() => setResultOpen(false)} />
        )}
        {/* Canvas */}
        <div ref={reactFlowWrapper} className="flex-1" onDragOver={onDragOver} onDrop={onDrop}>
          <ReactFlow
            nodes={canvasNodes} edges={edges}
            onNodesChange={wrappedOnNodesChange} onEdgesChange={wrappedOnEdgesChange}
            onConnect={onConnect}
            isValidConnection={isValidConnection}
            connectionMode={ConnectionMode.Loose}
            onReconnectStart={onReconnectStart}
            onReconnect={onReconnect}
            onReconnectEnd={onReconnectEnd}
            edgesReconnectable
            nodeTypes={nodeTypes}
            onNodeClick={onNodeClick}
            onPaneClick={onPaneClick}
            onNodeContextMenu={onNodeContextMenu}
            onNodeDragStop={onNodeDragStop}
            fitView
            className="workflow-flow bg-sc-bg"
            defaultEdgeOptions={{ animated: true, style: { stroke: "#3b82f6", strokeWidth: 2 } }}
          >
            <Background color="var(--color-sc-border)" gap={20} size={1} />
            <Controls className="!bg-sc-elevated !border-sc-border-strong !rounded-lg [&>button]:!bg-sc-elevated [&>button]:!border-sc-border-strong [&>button]:!text-sc-muted [&>button:hover]:!bg-sc-border-strong" />
            <MiniMap
              nodeColor={(n) => {
                const colors: Record<string, string> = { assistant: "#3b82f6", agent: "#eab308", tool: "#22c55e", mcp: "#a855f7", skill: "#ec4899", trigger: "#f97316", output: "#10b981", workflowOutput: "#10b981" }
                return colors[n.type ?? ""] ?? "#71717a"
              }}
              className="!bg-sc-surface !border-sc-border !rounded-lg"
              maskColor="rgba(0,0,0,0.7)"
            />
          </ReactFlow>
          {/* Floating context menu - opens on right-click of a group
              node (no existing pattern in the codebase to mirror, so
              this is the first one). Backdrop layer catches click-
              outside; Escape via the page-level keyboard listener.
              z-50 sits above ReactFlow's controls. */}
          {contextMenu && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={closeContextMenu}
                onContextMenu={(e) => { e.preventDefault(); closeContextMenu() }}
              />
              <div
                className="fixed z-50 bg-sc-elevated border border-sc-border-strong rounded-lg shadow-lg py-1 min-w-[180px]"
                style={{ left: contextMenu.x, top: contextMenu.y }}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  onClick={() => { duplicateGroup(contextMenu.nodeId); closeContextMenu() }}
                  className="w-full text-left px-3 py-1.5 text-xs text-sc-text hover:bg-sc-border-strong flex items-center gap-2"
                >
                  <Copy size={12} className="text-sc-muted" />
                  Duplicate Group
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {selectedNode && (
        <NodeInspector
          node={selectedNode}
          onUpdate={(patch) => updateNodeData(selectedNode.id, patch)}
          onDelete={() => deleteNode(selectedNode.id)}
          onClose={() => setSelectedNodeId(null)}
          nodeIssues={[...validation.errors, ...validation.warnings].filter((it) => it.nodeId === selectedNode.id)}
          graphNodes={nodes}
          graphEdges={edges}
        />
      )}

      {/* AI Generate dialog inside the editor.
          The dialog now offers TWO actions after a successful generation:
            1. "Add to this canvas"  - merges (or replaces if empty)
                                       into the current canvas. The user
                                       still hits Save to persist to the
                                       current workflow row. Undo works.
            2. "Save as new workflow" - POSTs /v1/workflows directly with
                                       the generated graph and navigates
                                       to the new workflow. Original
                                       canvas is untouched. */}
      {aiOpen && (
        <AIGenerateDialog
          onClose={() => setAiOpen(false)}
          onGenerated={async ({ nodes: genNodes, edges: genEdges }) => {
            const cleanNew = sanitizeWorkflowNodes(genNodes)
            history.push({ nodes, edges })

            if (nodes.length === 0) {
              setNodes(cleanNew)
              setEdges(genEdges)
            } else {
              // Merge into existing canvas. Offset positions so the new
              // graph lands to the RIGHT, prefix ids to avoid collision,
              // remap edges to the prefixed ids.
              const existingMaxX = Math.max(0, ...nodes.map((n) => (n.position?.x ?? 0) + 200))
              const offsetX = existingMaxX + 80
              const idMap = new Map<string, string>()
              for (const n of cleanNew) idMap.set(n.id, `ai-${Date.now().toString(36)}-${n.id}`)
              const remappedNodes = cleanNew.map((n) => ({
                ...n,
                id: idMap.get(n.id)!,
                position: { x: (n.position?.x ?? 0) + offsetX, y: n.position?.y ?? 0 },
              }))
              const remappedEdges = genEdges.map((e, i) => ({
                ...e,
                id: `ai-${Date.now().toString(36)}-e${i}`,
                source: idMap.get(e.source) ?? e.source,
                target: idMap.get(e.target) ?? e.target,
              }))
              setNodes([...nodes, ...remappedNodes])
              setEdges([...edges, ...remappedEdges])
            }
            setAiOpen(false)
          }}
          onSaveAsNew={async ({ nodes: genNodes, edges: genEdges, prompt }) => {
            const name = prompt.length > 60 ? prompt.slice(0, 60).trim() + "…" : prompt
            const baseSlug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "ai-workflow"
            const slug = `${baseSlug}-${Date.now().toString(36).slice(-5)}`
            const cleanNodes = sanitizeWorkflowNodes(genNodes).map(toPersistedNode)
            await apiFetch<Workflow>("/v1/workflows", {
              method: "POST",
              body: JSON.stringify({
                name, slug,
                description: `Generated from: ${prompt}`,
                nodes: cleanNodes, edges: genEdges,
              }),
            })
            qc.invalidateQueries({ queryKey: ["workflows"] })
            setAiOpen(false)
            // Stay on the current workflow - the user explicitly chose
            // "save as new", so the current canvas should remain
            // untouched. The new workflow is reachable from the list.
          }}
        />
      )}
    </div>
  )
}

// ===== Workflow Card (list-page row) =====
//
// Each workflow tile on the list page now has a Run button alongside
// the existing Open Editor - a one-click trigger that POSTs to
// /v1/workflows/:id/execute and pops up a result modal showing what
// came out (status + duration + generated file with Open / Download).
//
// Mobile sizing: the card layout already responds via the parent
// grid (md:grid-cols-2 lg:grid-cols-3 → single column on mobile).
// The Run + Open buttons sit side-by-side in a flex row that wraps
// on narrow widths; touch targets stay >= 36px tall.

function WorkflowCard({ wf, onOpen, onDelete, onArchive }: {
  wf: Workflow; onOpen: () => void; onDelete: () => void; onArchive: () => void
}) {
  return (
    <div className="p-4 bg-sc-surface border border-sc-border rounded-xl hover:border-sc-meta transition-colors group">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-semibold text-white truncate">{wf.name}</h3>
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <button onClick={(e) => { e.stopPropagation(); onArchive() }}
            title={wf.archived ? "Restore workflow" : "Archive workflow"}
            className="p-1 text-sc-meta hover:text-sc-accent">
            {wf.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
          </button>
          <button onClick={(e) => { e.stopPropagation(); onDelete() }}
            title="Delete workflow"
            className="p-1 text-sc-meta hover:text-red-400">
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      {wf.description && <p className="text-xs text-sc-dim mb-2 line-clamp-1">{wf.description}</p>}
      <div className="flex items-center gap-3 text-[10px] text-sc-meta mb-3">
        <span>{wf.node_count ?? 0} nodes</span>
        <span>{wf.edge_count ?? 0} edges</span>
        <span>{new Date(wf.updated_at).toLocaleDateString()}</span>
      </div>
      {/* Single primary action. Active cards open the workflow via View;
          archived cards swap it for Restore (their primary action). Sized
          for thumb-tap on mobile (36px min height). */}
      {wf.archived ? (
        <button
          onClick={(e) => { e.stopPropagation(); onArchive() }}
          title="Restore this workflow to the active list"
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-sc-accent hover:bg-sc-accent-hover text-white shadow-sm shadow-black/40 transition-colors min-h-[36px]"
        >
          <ArchiveRestore size={12} /> Restore
        </button>
      ) : (
        <button
          onClick={onOpen}
          title="View this workflow"
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-sc-accent hover:bg-sc-accent-hover text-white shadow-sm shadow-black/40 transition-colors min-h-[36px]"
        >
          <Eye size={12} /> View
        </button>
      )}
    </div>
  )
}

// ===== Cross-workflow Runs surface =====

interface CrossRunRow {
  id: string
  workflow_id: string
  workflow_name: string
  workflow_slug: string
  status: string
  triggered_by: string
  started_at: string
  completed_at: string | null
  duration_ms: number | null
  cost_usd: string | null
  error_message: string | null
}

const STATUS_FILTERS = ["all", "succeeded", "failed", "running"] as const
const TRIGGER_FILTERS = ["all", "manual", "schedule", "webhook", "cron", "chat_message", "file_uploaded", "project_event", "agent", "test"] as const

function statusPill(status: string) {
  if (status === "succeeded") return <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-green-500/10 text-green-400"><CheckCircle2 size={10} />succeeded</span>
  if (status === "failed") return <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-400"><XCircle size={10} />failed</span>
  if (status === "running") return <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-sc-accent/10 text-sc-accent"><Loader2 size={10} className="animate-spin" />running</span>
  return <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted"><CircleSlash size={10} />{status}</span>
}

function fmtRelative(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

function fmtDuration(ms: number | null): string {
  if (ms == null) return "-"
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.round(ms / 1000)}s`
}

function RunsList({ onOpenWorkflow }: { onOpenWorkflow: (workflowId: string) => void }) {
  const [status, setStatus] = useState<typeof STATUS_FILTERS[number]>("all")
  const [trig, setTrig] = useState<typeof TRIGGER_FILTERS[number]>("all")
  const [search, setSearch] = useState("")

  const params = new URLSearchParams()
  if (status !== "all") params.set("status", status)
  if (trig !== "all") params.set("triggered_by", trig)
  if (search.trim()) params.set("search", search.trim())
  params.set("limit", "100")

  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ["workflow-runs", status, trig, search],
    queryFn: () => apiFetch<{ runs: CrossRunRow[]; counts: Record<string, number> }>(`/v1/workflows/runs?${params.toString()}`),
    refetchInterval: 10_000,
  })
  const runs = data?.runs ?? []
  const counts = data?.counts ?? {}

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <div className="flex items-center gap-1 bg-sc-surface border border-sc-border rounded-lg p-1">
          {STATUS_FILTERS.map((s) => (
            <button key={s} onClick={() => setStatus(s)}
              className={`px-2 py-0.5 rounded text-[11px] ${status === s ? "bg-sc-border-strong text-white" : "text-sc-muted hover:text-white"}`}>
              {s}{s !== "all" && counts[s] != null ? ` (${counts[s]})` : ""}
            </button>
          ))}
        </div>
        <select value={trig} onChange={(e) => setTrig(e.target.value as typeof TRIGGER_FILTERS[number])}
          className="bg-sc-surface border border-sc-border rounded px-2 py-1 text-xs text-sc-text-secondary">
          {TRIGGER_FILTERS.map((t) => <option key={t} value={t}>{t === "all" ? "any trigger" : t}</option>)}
        </select>
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search workflow name…"
          className="bg-sc-surface border border-sc-border rounded px-2 py-1 text-xs text-sc-text-secondary flex-1 min-w-[180px]" />
        <button onClick={() => refetch()} disabled={isFetching}
          className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-elevated disabled:opacity-50" title="Refresh">
          <RefreshCw size={14} className={isFetching ? "animate-spin" : ""} />
        </button>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center h-48 text-sc-dim"><Loader2 size={20} className="animate-spin" /></div>
      ) : runs.length === 0 ? (
        <div className="p-12 rounded-xl border border-sc-border bg-sc-surface text-center">
          <History size={28} className="mx-auto mb-2 text-sc-meta" />
          <p className="text-xs text-sc-dim">No runs match the current filters.</p>
        </div>
      ) : (
        <div className="border border-sc-border rounded-lg overflow-hidden">
          <table className="w-full text-xs">
            <thead className="bg-sc-surface text-sc-muted">
              <tr>
                <th className="text-left px-3 py-2 font-medium">Workflow</th>
                <th className="text-left px-2 py-2 font-medium">Status</th>
                <th className="text-left px-2 py-2 font-medium">Trigger</th>
                <th className="text-left px-2 py-2 font-medium">Started</th>
                <th className="text-left px-2 py-2 font-medium">Duration</th>
                <th className="text-left px-2 py-2 font-medium">Run ID</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-t border-sc-border hover:bg-sc-surface/50 cursor-pointer"
                  onClick={() => onOpenWorkflow(r.workflow_id)}>
                  <td className="px-3 py-2 text-sc-text-bright truncate max-w-[260px]" title={r.workflow_name}>{r.workflow_name}</td>
                  <td className="px-2 py-2">{statusPill(r.status)}</td>
                  <td className="px-2 py-2 text-sc-muted font-mono text-[10px]">{r.triggered_by}</td>
                  <td className="px-2 py-2 text-sc-muted" title={r.started_at}>{fmtRelative(r.started_at)}</td>
                  <td className="px-2 py-2 text-sc-muted">{fmtDuration(r.duration_ms)}</td>
                  <td className="px-2 py-2 text-sc-meta font-mono text-[10px]">{r.id.slice(0, 8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ===== Main Page =====

export default function Workflows() {
  const qc = useQueryClient()
  const [editId, setEditId] = useState<string | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [tab, setTab] = useState<"workflows" | "runs" | "archived">("workflows")
  const showArchived = tab === "archived"

  const { data, isLoading } = useQuery({
    queryKey: ["workflows", showArchived ? "archived" : "active"],
    queryFn: () => apiFetch<{ workflows: Workflow[] }>(`/v1/workflows${showArchived ? "?archived=true" : ""}`),
  })
  const workflows = data?.workflows ?? []

  const { data: editData } = useQuery({
    queryKey: ["workflow-detail", editId],
    queryFn: () => apiFetch<Workflow>(`/v1/workflows/${editId}`),
    enabled: !!editId,
  })

  const createMutation = useMutation({
    mutationFn: ({ name, slug }: { name: string; slug: string }) =>
      apiFetch<Workflow>("/v1/workflows", { method: "POST", body: JSON.stringify({ name, slug }) }),
    onSuccess: (data) => { qc.invalidateQueries({ queryKey: ["workflows"] }); setShowCreate(false); setEditId(data.id) },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/workflows/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["workflows"] }),
  })

  const archiveMutation = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      apiFetch(`/v1/workflows/${id}`, { method: "PUT", body: JSON.stringify({ archived }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["workflows"] }),
  })

  // Editor view
  if (editId && editData) {
    return <WorkflowEditor workflow={editData} onBack={() => setEditId(null)} />
  }

  // List view
  if (isLoading) return <div className="flex items-center justify-center h-96 text-sc-dim"><Loader2 size={24} className="animate-spin" /></div>

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-2xl font-bold text-white">Workflows</h1>
          <div className="flex items-center gap-1 bg-sc-surface border border-sc-border rounded-lg p-1">
            <button onClick={() => setTab("workflows")}
              className={`px-2.5 py-1 rounded text-xs ${tab === "workflows" ? "bg-sc-border-strong text-white" : "text-sc-muted hover:text-white"}`}>
              Workflows
            </button>
            <button onClick={() => setTab("runs")}
              className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs ${tab === "runs" ? "bg-sc-border-strong text-white" : "text-sc-muted hover:text-white"}`}>
              <History size={12} /> Runs
            </button>
            <button onClick={() => setTab("archived")}
              className={`flex items-center gap-1 px-2.5 py-1 rounded text-xs ${tab === "archived" ? "bg-sc-border-strong text-white" : "text-sc-muted hover:text-white"}`}>
              <Archive size={12} /> Archived
            </button>
          </div>
        </div>
        {tab === "workflows" && (
          <div className="flex items-center gap-2">
            <button onClick={() => setAiOpen(true)}
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white text-sm hover:brightness-110"
              title="Generate a new workflow from a description">
              <Sparkles size={14} /> AI Generate
            </button>
            <button onClick={() => setShowCreate(true)}
              className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sc-accent text-white text-sm hover:bg-sc-accent-hover">
              <Plus size={14} /> New Workflow
            </button>
          </div>
        )}
      </div>

      {tab === "runs" ? (
        <RunsList onOpenWorkflow={(id) => setEditId(id)} />
      ) : workflows.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {workflows.map((wf) => (
            <WorkflowCard key={wf.id} wf={wf} onOpen={() => setEditId(wf.id)}
              onDelete={() => deleteMutation.mutate(wf.id)}
              onArchive={() => archiveMutation.mutate({ id: wf.id, archived: !wf.archived })} />
          ))}
        </div>
      ) : showArchived ? (
        <div className="p-16 rounded-xl border border-sc-border bg-sc-surface text-center">
          <Archive size={36} className="mx-auto mb-3 text-sc-meta" />
          <h3 className="text-sm font-medium text-white mb-1">No archived workflows</h3>
          <p className="text-xs text-sc-dim">Workflows you archive show up here. You can restore them anytime.</p>
        </div>
      ) : (
        <div className="p-16 rounded-xl border border-sc-border bg-sc-surface text-center">
          <Flag size={36} className="mx-auto mb-3 text-sc-meta" />
          <h3 className="text-sm font-medium text-white mb-1">No workflows yet</h3>
          <p className="text-xs text-sc-dim mb-4">Create a workflow to visually connect your assistants, agents, tools, and more.</p>
          <button onClick={() => setShowCreate(true)}
            className="px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover">
            Create your first workflow
          </button>
        </div>
      )}

      {showCreate && <CreateDialog onClose={() => setShowCreate(false)} onCreate={(name, slug) => createMutation.mutate({ name, slug })} />}

      {aiOpen && (
        <AIGenerateDialog
          onClose={() => setAiOpen(false)}
          onGenerated={async ({ nodes, edges, prompt }) => {
            const name = prompt.length > 60 ? prompt.slice(0, 60).trim() + "…" : prompt
            const baseSlug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "ai-workflow"
            const slug = `${baseSlug}-${Date.now().toString(36).slice(-5)}`
            const cleanNodes = sanitizeWorkflowNodes(nodes).map(toPersistedNode)

            const created = await apiFetch<Workflow>("/v1/workflows", {
              method: "POST",
              body: JSON.stringify({
                name,
                slug,
                description: `Generated from: ${prompt}`,
                nodes: cleanNodes,
                edges,
              }),
            })
            qc.invalidateQueries({ queryKey: ["workflows"] })
            setAiOpen(false)
            setEditId(created.id)
          }}
        />
      )}
    </div>
  )
}
