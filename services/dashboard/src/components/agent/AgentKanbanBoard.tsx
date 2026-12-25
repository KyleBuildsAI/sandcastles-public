/**
 * Agent Run Kanban - visualizes the run's plan as a 5-column board
 * of sub-agent cards with SVG dependency arrows between them.
 *
 * Inspired by Cline's kanban (cline/kanban): cards stay compact by
 * default, arrows route through column gaps with elbow joints, and
 * lane density is kept high so the user sees the whole board at
 * once. Adapted for our dark-mode palette and our derived sub-agent
 * model (no real backend sub_agents table yet - see
 * lib/agent-subagents.ts for the interim derivation strategy).
 *
 * Arrows are drawn as a single absolutely-positioned SVG overlay
 * sized to the board's content rect. We measure each card's actual
 * DOM rect via ref + ResizeObserver so the arrows survive layout
 * changes without a graph library dependency.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  Search, ScanText, PenLine, ShieldCheck, Wrench, Globe, Bot,
  CheckCircle2, Loader2, Hourglass, Clock, AlertTriangle,
  ChevronDown, ChevronRight, Layers,
} from "../../components/lucide"
import { KANBAN_COLUMNS, type SubAgent, type SubAgentRole, type SubAgentStatus } from "../../lib/agent-subagents"

interface Props {
  subAgents: SubAgent[]
  /** Resolves a step id to a one-line user-safe label (same fn the
   *  Workflow view uses). Drives the per-card expandable step list. */
  resolveStepLabel?: (stepId: string) => string
}

const ROLE_META: Record<SubAgentRole, { label: string; icon: typeof Search; tint: string; rail: string }> = {
  researcher:    { label: "Researcher",     icon: Search,      tint: "text-cyan-300",    rail: "bg-cyan-500" },
  evaluator:     { label: "Evaluator",      icon: ScanText,    tint: "text-pink-300",    rail: "bg-pink-500" },
  synthesizer:   { label: "Synthesizer",    icon: PenLine,     tint: "text-sc-accent",  rail: "bg-sc-accent" },
  fact_checker:  { label: "Fact checker",   icon: ShieldCheck, tint: "text-emerald-300", rail: "bg-emerald-500" },
  tool_operator: { label: "Tool operator",  icon: Wrench,      tint: "text-amber-300",   rail: "bg-amber-500" },
  browser:       { label: "Browser",        icon: Globe,       tint: "text-sc-accent",    rail: "bg-sc-accent" },
  generalist:    { label: "Generalist",     icon: Bot,         tint: "text-sc-text-secondary",    rail: "bg-sc-dim" },
}

const STATUS_META: Record<SubAgentStatus, {
  dot: string; label: string; chip: string; arrow: string; cardRing: string
}> = {
  planned: { dot: "bg-sc-meta",                  label: "Planned",  chip: "bg-sc-elevated/60 text-sc-muted",                              arrow: "stroke-sc-border-strong",     cardRing: "border-sc-border bg-sc-surface/40" },
  ready:   { dot: "bg-sc-accent",                  label: "Ready",    chip: "bg-sc-accent/15 text-sc-accent ring-1 ring-sc-accent/30",     arrow: "stroke-blue-500/60",  cardRing: "border-sc-accent/30 bg-sc-surface/60" },
  running: { dot: "bg-sc-accent animate-pulse",    label: "Running",  chip: "bg-sc-accent/20 text-sc-accent ring-1 ring-sc-accent/40",     arrow: "stroke-blue-500/80",  cardRing: "border-sc-accent/40 bg-sc-accent/[0.04] shadow-[0_0_24px_-8px_rgba(59,130,246,0.5)]" },
  waiting: { dot: "bg-amber-400 animate-pulse",   label: "Waiting",  chip: "bg-amber-500/20 text-amber-100 ring-1 ring-amber-500/40",   arrow: "stroke-amber-500/70", cardRing: "border-amber-500/40 bg-amber-500/[0.04] shadow-[0_0_18px_-8px_rgba(251,191,36,0.45)]" },
  done:    { dot: "bg-emerald-400",               label: "Done",     chip: "bg-emerald-500/15 text-emerald-200 ring-1 ring-emerald-500/30", arrow: "stroke-emerald-500/40", cardRing: "border-emerald-500/30 bg-sc-surface/40" },
}

interface CardRect { id: string; left: number; top: number; right: number; bottom: number; width: number; height: number }

export function AgentKanbanBoard({ subAgents, resolveStepLabel }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const [rects, setRects] = useState<CardRect[]>([])
  const [containerSize, setContainerSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [expanded, setExpanded] = useState<string | null>(null)

  // Group sub-agents by column (stable order via index for tie-breaks)
  const grouped = useMemo(() => {
    const m = new Map<SubAgentStatus, SubAgent[]>()
    for (const col of KANBAN_COLUMNS) m.set(col.status, [])
    for (const sa of subAgents) {
      const list = m.get(sa.status)
      if (list) list.push(sa)
    }
    for (const list of m.values()) list.sort((a, b) => a.index - b.index)
    return m
  }, [subAgents])

  // Measure card positions whenever cards mount/move/resize so the
  // SVG arrow overlay knows where each card is. Uses a single
  // ResizeObserver on the container + per-card ref reads on each
  // tick. Cheap for the small boards we expect (≤20 cards typical).
  const measure = () => {
    const container = containerRef.current
    if (!container) return
    const cRect = container.getBoundingClientRect()
    setContainerSize({ w: container.scrollWidth, h: container.scrollHeight })
    const next: CardRect[] = []
    for (const [id, el] of cardRefs.current) {
      const r = el.getBoundingClientRect()
      next.push({
        id,
        left: r.left - cRect.left + container.scrollLeft,
        top: r.top - cRect.top + container.scrollTop,
        right: r.right - cRect.left + container.scrollLeft,
        bottom: r.bottom - cRect.top + container.scrollTop,
        width: r.width,
        height: r.height,
      })
    }
    setRects(next)
  }

  useLayoutEffect(() => { measure() /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [subAgents, expanded])
  useEffect(() => {
    if (typeof window === "undefined") return
    const el = containerRef.current
    if (!el) return
    const obs = new ResizeObserver(() => measure())
    obs.observe(el)
    window.addEventListener("scroll", measure, true)
    window.addEventListener("resize", measure)
    return () => { obs.disconnect(); window.removeEventListener("scroll", measure, true); window.removeEventListener("resize", measure) }
  }, [])

  const rectById = useMemo(() => {
    const m = new Map<string, CardRect>()
    for (const r of rects) m.set(r.id, r)
    return m
  }, [rects])

  // Build arrow paths. Three layout cases need distinct elbow
  // shapes so an arrow always renders, regardless of where the
  // dependent card sits relative to its predecessor:
  //
  //   1. successor RIGHT of predecessor (forward flow):
  //        elbow through column-gap midpoint
  //   2. successor BELOW predecessor in the SAME column (sub-task
  //      cascade): straight-down arrow inside the column
  //   3. successor LEFT or OVERLAP of predecessor (e.g., predecessor
  //      moved to "Done" while successor still in "Ready"): back-elbow
  //      that leaves the predecessor's left edge, hooks below the row,
  //      and re-enters the successor's right edge
  //
  // Pre-fix had `if (endX <= startX + 4) continue` which silently
  // dropped cases 2 and 3 - the most common reason users reported
  // "no arrows showing." Now all three render.
  const arrows = useMemo(() => {
    const out: Array<{ id: string; d: string; tone: string; depId: string; targetId: string }> = []
    for (const sa of subAgents) {
      const target = rectById.get(sa.id)
      if (!target) continue
      for (const depId of sa.dependsOn) {
        const source = rectById.get(depId)
        if (!source) continue
        const sCx = source.left + source.width / 2
        const tCx = target.left + target.width / 2
        const sameColumn = Math.abs(sCx - tCx) < 8
        const forward = tCx > sCx + 8
        let d: string
        if (sameColumn) {
          // Vertical cascade - bottom-of-source to top-of-target
          const startX = sCx
          const startY = source.bottom
          const endX = tCx
          const endY = target.top
          d = `M ${startX} ${startY} L ${endX} ${endY}`
        } else if (forward) {
          // Forward flow - out the right, elbow through column gap, in the left
          const startX = source.right
          const startY = source.top + source.height / 2
          const endX = target.left
          const endY = target.top + target.height / 2
          const midX = startX + (endX - startX) / 2
          d = `M ${startX} ${startY} L ${midX} ${startY} L ${midX} ${endY} L ${endX} ${endY}`
        } else {
          // Back flow - leave predecessor's LEFT, hook around the
          // bottom, re-enter target's right side. Used when a
          // dependency moved further along (e.g. predecessor done
          // while successor still ready).
          const startX = source.left
          const startY = source.top + source.height / 2
          const endX = target.right
          const endY = target.top + target.height / 2
          const dipY = Math.max(source.bottom, target.bottom) + 16
          const leftPad = Math.min(source.left, target.left) - 12
          d = `M ${startX} ${startY} L ${leftPad} ${startY} L ${leftPad} ${dipY} L ${endX + 12} ${dipY} L ${endX + 12} ${endY} L ${endX} ${endY}`
        }
        const dep = subAgents.find((s) => s.id === depId)
        // Arrow tone follows the *predecessor* status - completed
        // arrows feel "settled", running arrows feel "live", failed
        // are amber/red.
        const tone = STATUS_META[dep?.status ?? "planned"].arrow
        out.push({ id: `${depId}->${sa.id}`, d, tone, depId, targetId: sa.id })
      }
    }
    return out
  }, [subAgents, rectById])

  // Hover state - when the user hovers a card, fade arrows that
  // don't touch it. Keeps the board readable when many arrows exist.
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const arrowOpacityFor = (a: { depId: string; targetId: string }): number => {
    if (!hoveredId) return 1
    return a.depId === hoveredId || a.targetId === hoveredId ? 1 : 0.2
  }

  if (subAgents.length === 0) {
    return (
      <div className="rounded-2xl border border-sc-border bg-sc-bg/60 p-8 text-center">
        <Layers size={20} className="mx-auto text-sc-meta mb-2" />
        <p className="text-sm text-sc-text-secondary">Sub-agents will appear here once planning completes.</p>
        <p className="text-xs text-sc-dim mt-1">Each plan item becomes a sub-agent card with a role, status, and dependency chain.</p>
      </div>
    )
  }

  return (
    <div className="rounded-2xl border border-sc-border bg-sc-bg/60 p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-medium text-sc-text-strong flex items-center gap-2">
          <Layers size={14} className="text-sc-muted" /> Sub-agent board
        </h3>
        <span className="text-[10px] text-sc-dim">
          {subAgents.length} sub-agent{subAgents.length === 1 ? "" : "s"}
          {" · "}
          {subAgents.filter((s) => s.status === "done").length} done
          {subAgents.some((s) => s.status === "waiting") && (
            <span className="ml-2 text-amber-300">· {subAgents.filter((s) => s.status === "waiting").length} waiting on you</span>
          )}
        </span>
      </div>

      <div ref={containerRef} className="relative overflow-x-auto">
        {/* SVG arrow overlay - sits behind the columns content
            with pointer-events disabled so card hovers work. */}
        <svg
          className="absolute inset-0 pointer-events-none"
          width={containerSize.w}
          height={containerSize.h}
          style={{ minWidth: "100%" }}
        >
          <defs>
            <marker id="kanban-arrowhead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" className="text-sc-dim" />
            </marker>
          </defs>
          {arrows.map((a) => (
            <path
              key={a.id}
              d={a.d}
              className={a.tone}
              fill="none"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              markerEnd="url(#kanban-arrowhead)"
              opacity={arrowOpacityFor(a)}
              style={{ transition: "opacity 120ms ease-out" }}
            />
          ))}
        </svg>

        <div className="relative grid grid-cols-5 gap-4 min-w-[1000px]">
          {KANBAN_COLUMNS.map((col) => {
            const cards = grouped.get(col.status) ?? []
            return (
              <div key={col.status} className="flex flex-col">
                <div className="flex items-center justify-between mb-2 px-1">
                  <div className="flex items-center gap-2">
                    <span className={`w-1.5 h-1.5 rounded-full ${STATUS_META[col.status].dot}`} />
                    <span className="text-[10px] uppercase tracking-wider text-sc-muted font-medium">{col.label}</span>
                  </div>
                  <span className="text-[10px] text-sc-meta tabular-nums">{cards.length}</span>
                </div>
                <div className="space-y-2.5 min-h-[60px]">
                  {cards.length === 0 && (
                    <div className="rounded-lg border border-dashed border-sc-border/70 bg-sc-surface/20 p-3 text-center">
                      <span className="text-[10px] text-sc-meta">No cards</span>
                    </div>
                  )}
                  {cards.map((sa) => (
                    <SubAgentCard
                      key={sa.id}
                      subAgent={sa}
                      expanded={expanded === sa.id}
                      onToggle={() => setExpanded(expanded === sa.id ? null : sa.id)}
                      resolveStepLabel={resolveStepLabel}
                      registerRef={(el) => {
                        if (el) cardRefs.current.set(sa.id, el)
                        else cardRefs.current.delete(sa.id)
                      }}
                      onHover={setHoveredId}
                    />
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Honest footer - multiple cards can sit in Ready/Planned at
          the same time, but the runner currently executes
          sequentially. This sets expectations honestly while the
          parallel scheduler ships. */}
      <p className="mt-3 text-[10px] text-sc-meta leading-relaxed">
        Sub-agents are derived from plan items. Arrows show dependencies.
        Hover a card to highlight its incoming/outgoing arrows.
        Cards marked <span className="text-emerald-400">Parallel-ready</span> have no prerequisites and would run alongside siblings once the scheduler ships;
        the runner currently executes sub-agents sequentially.
      </p>
    </div>
  )
}

// ── Card ─────────────────────────────────────────────────────────────────

function SubAgentCard({ subAgent, expanded, onToggle, resolveStepLabel, registerRef, onHover }: {
  subAgent: SubAgent
  expanded: boolean
  onToggle: () => void
  resolveStepLabel?: (id: string) => string
  registerRef: (el: HTMLDivElement | null) => void
  /** Bubble hover state up so the board can fade unrelated arrows. */
  onHover?: (id: string | null) => void
}) {
  const role = ROLE_META[subAgent.role]
  const status = STATUS_META[subAgent.status]
  const RoleIcon = role.icon
  const StatusIcon = subAgent.status === "running" ? Loader2
    : subAgent.status === "waiting" ? Hourglass
    : subAgent.status === "done" ? CheckCircle2
    : subAgent.status === "ready" ? Clock
    : Clock

  return (
    <div
      ref={registerRef}
      onMouseEnter={() => onHover?.(subAgent.id)}
      onMouseLeave={() => onHover?.(null)}
      className={`relative rounded-lg border p-3 transition-all ${status.cardRing}`}
    >
      {/* Role accent rail down the left edge */}
      <div className={`absolute inset-y-2 left-0 w-0.5 rounded-r ${role.rail} opacity-70`} />

      <button onClick={onToggle} className="w-full text-left">
        <div className="flex items-start gap-2">
          <span className={`inline-flex w-6 h-6 shrink-0 items-center justify-center rounded ring-1 ring-sc-border bg-sc-surface`}>
            <RoleIcon size={11} className={role.tint} />
          </span>
          <div className="flex-1 min-w-0">
            <div className="text-[11px] uppercase tracking-wider text-sc-dim mb-0.5 flex items-center gap-1">
              <span className={role.tint}>{role.label}</span>
            </div>
            <h4 className="text-xs text-sc-text-strong font-medium leading-snug line-clamp-2">{subAgent.title}</h4>
          </div>
          <span className={`shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] uppercase tracking-wider ${status.chip}`}>
            <StatusIcon size={9} className={subAgent.status === "running" ? "animate-spin" : ""} />
            {status.label}
          </span>
        </div>
      </button>

      {/* Always-visible second-line context: dependency count, step
          count, and "Parallel-ready" badge for cards with no
          predecessors. Tells the user a card could run alongside its
          siblings if/when concurrent execution ships. */}
      <div className="mt-2 flex items-center gap-2 flex-wrap text-[10px] text-sc-dim">
        {subAgent.dependsOn.length > 0 ? (
          <span className="inline-flex items-center gap-1">
            <ChevronRight size={9} className="text-sc-meta" />
            depends on {subAgent.dependsOn.length}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/20 text-[9px] uppercase tracking-wider">
            Parallel-ready
          </span>
        )}
        {subAgent.stepIds.length > 0 && (
          <span>{subAgent.stepIds.length} step{subAgent.stepIds.length === 1 ? "" : "s"}</span>
        )}
      </div>

      {/* Blocker banner - always visible when waiting (don't make
          the user click to find out they're being asked something) */}
      {subAgent.blocker && (
        <div className="mt-2 p-2 rounded bg-amber-500/5 border border-amber-500/30 text-[10px] text-amber-200 flex items-start gap-1.5">
          <AlertTriangle size={10} className="mt-0.5 shrink-0 text-amber-400" />
          <span className="leading-snug">{subAgent.blocker}</span>
        </div>
      )}

      {/* Expanded drawer - objective, dep ids, summary, step list */}
      {expanded && (
        <div className="mt-3 pt-3 border-t border-sc-border/60 space-y-2">
          <div>
            <div className="text-[9px] uppercase tracking-wider text-sc-dim mb-1">Objective</div>
            <p className="text-[11px] text-sc-text-secondary leading-relaxed">{subAgent.objective}</p>
          </div>
          {subAgent.dependsOn.length > 0 && (
            <div>
              <div className="text-[9px] uppercase tracking-wider text-sc-dim mb-1">Depends on</div>
              <div className="flex flex-wrap gap-1">
                {subAgent.dependsOn.map((d) => (
                  <span key={d} className="text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted font-mono">{d}</span>
                ))}
              </div>
            </div>
          )}
          {subAgent.summary && (
            <div>
              <div className="text-[9px] uppercase tracking-wider text-sc-dim mb-1">Result</div>
              <p className="text-[11px] text-sc-text-secondary leading-relaxed">{subAgent.summary}</p>
            </div>
          )}
          {subAgent.stepIds.length > 0 && (
            <div>
              <div className="text-[9px] uppercase tracking-wider text-sc-dim mb-1">Steps</div>
              <ul className="space-y-0.5">
                {subAgent.stepIds.map((sid, idx) => (
                  <li key={sid} className="text-[10px] text-sc-muted flex items-baseline gap-1.5">
                    <span className="text-sc-meta font-mono tabular-nums shrink-0">{String(idx + 1).padStart(2, "0")}</span>
                    <span className="leading-snug">{resolveStepLabel ? resolveStepLabel(sid) : `Step ${sid.slice(0, 8)}`}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <button onClick={onToggle} className="mt-2 inline-flex items-center gap-1 text-[10px] text-sc-dim hover:text-sc-text-secondary">
        {expanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
        {expanded ? "Hide details" : "Show details"}
      </button>
    </div>
  )
}
