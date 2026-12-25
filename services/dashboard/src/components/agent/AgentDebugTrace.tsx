/**
 * Debug-view trace.
 *
 * The full Think/Act/Observe stream. Powerful but tucked behind the
 * segmented control so non-technical users never see it by default.
 *
 * Toolbar (top) holds:
 *   - left:  filter chips (with live counts) + Errors-only + Collapse
 *   - right: per-step depth toggle (off / summary / deep) + copy buttons
 *
 * The body groups consecutive same-phase steps into a single header
 * row when "Collapse repeats" is on, otherwise renders each step
 * individually. Error rows render with a red ring and a left rail
 * so they're impossible to miss in a long stream.
 */
import { useMemo, useState } from "react"
import {
  Brain, Zap, Eye, RefreshCw, AlertTriangle, Filter, Copy, Check,
  ChevronDown, ChevronRight, Wrench,
} from "../../components/lucide"
import { StepCard, type AgentStep, type StepViewMode } from "./StepCard"

interface Props {
  steps: AgentStep[]
  /** Per-step display mode - preserved from existing code. */
  stepViewMode: StepViewMode
  onStepViewModeChange: (m: StepViewMode) => void
  /**
   * Optional run-level header text. Prepended to clipboard output by
   * the Copy log / Errors-only buttons so a zero-step failure (run
   * died before any step persisted) still copies the run id, model,
   * tokens, cost, and top-level error - i.e. enough to file a bug.
   */
  copyHeader?: string
}

type PhaseFilter = "think" | "act" | "observe" | "replan" | "tool"

const PHASE_FILTERS: Array<{
  key: PhaseFilter; label: string; icon: typeof Brain; activeRing: string; activeText: string
}> = [
  { key: "think",   label: "Think",   icon: Brain,     activeRing: "bg-purple-500/15 border-purple-500/40", activeText: "text-purple-200" },
  { key: "act",     label: "Act",     icon: Zap,       activeRing: "bg-amber-500/15 border-amber-500/40",   activeText: "text-amber-200" },
  { key: "observe", label: "Observe", icon: Eye,       activeRing: "bg-sc-accent/15 border-sc-accent/40",     activeText: "text-sc-accent" },
  { key: "replan",  label: "Replan",  icon: RefreshCw, activeRing: "bg-orange-500/15 border-orange-500/40", activeText: "text-orange-200" },
  { key: "tool",    label: "Tool",    icon: Wrench,    activeRing: "bg-cyan-500/15 border-cyan-500/40",     activeText: "text-cyan-200" },
]

function isToolStep(s: AgentStep): boolean {
  return s.phase === "act" && !!s.action && typeof s.action === "object" && typeof (s.action as { tool?: unknown }).tool === "string"
}

function matchesFilter(s: AgentStep, active: Set<PhaseFilter>): boolean {
  if (active.size === 0) return true
  if (active.has("tool") && isToolStep(s)) return true
  return active.has(s.phase as PhaseFilter)
}

interface RowGroup { phase: string; steps: AgentStep[] }
function groupConsecutive(steps: AgentStep[]): RowGroup[] {
  const out: RowGroup[] = []
  for (const s of steps) {
    const last = out[out.length - 1]
    if (last && last.phase === s.phase) last.steps.push(s)
    else out.push({ phase: s.phase, steps: [s] })
  }
  return out
}

export function AgentDebugTrace({ steps, stepViewMode, onStepViewModeChange, copyHeader }: Props) {
  const [active, setActive] = useState<Set<PhaseFilter>>(new Set())
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [collapseRepeats, setCollapseRepeats] = useState(false)
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null)
  const [copied, setCopied] = useState<"all" | "errors" | null>(null)

  // Per-phase counts for filter chip badges
  const counts = useMemo(() => {
    const c: Record<PhaseFilter | "error", number> = { think: 0, act: 0, observe: 0, replan: 0, tool: 0, error: 0 }
    for (const s of steps) {
      if (s.phase === "think") c.think++
      else if (s.phase === "act") { c.act++; if (isToolStep(s)) c.tool++ }
      else if (s.phase === "observe") c.observe++
      else if (s.phase === "replan") c.replan++
      if (s.error || s.status === "failed") c.error++
    }
    return c
  }, [steps])

  const filtered = useMemo(() => {
    return steps.filter((s) => {
      if (errorsOnly && !s.error && s.status !== "failed") return false
      return matchesFilter(s, active)
    })
  }, [steps, active, errorsOnly])

  const groups = useMemo(() => groupConsecutive(filtered), [filtered])

  const toggleFilter = (k: PhaseFilter) => {
    setActive((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k); else next.add(k)
      return next
    })
  }

  const copy = (mode: "all" | "errors") => {
    const rows = mode === "errors"
      ? steps.filter((s) => s.error || s.status === "failed")
      : steps
    const stepText = rows.map((s) =>
      `[${s.step_number}] ${s.phase} (${s.status})${s.duration_ms != null ? ` ${(s.duration_ms / 1000).toFixed(1)}s` : ""}\n` +
      (s.thought ? `  thought: ${s.thought.slice(0, 500)}\n` : "") +
      (s.action ? `  action: ${JSON.stringify(s.action).slice(0, 500)}\n` : "") +
      (s.observation ? `  observation: ${s.observation.slice(0, 500)}\n` : "") +
      (s.error ? `  error: ${s.error}\n` : "")
    ).join("\n")
    // Always include the run header so zero-step failures (parse
    // errors before the first persisted step) still copy something
    // useful. Without this, the user clicked Copy log on a failed
    // run and got an empty clipboard.
    const parts: string[] = []
    if (copyHeader) parts.push(copyHeader)
    if (stepText) parts.push(stepText)
    else if (rows.length === 0 && steps.length === 0) parts.push("(no steps recorded - run failed before the first step was persisted)")
    const text = parts.join("\n\n")
    navigator.clipboard.writeText(text).then(() => {
      setCopied(mode)
      setTimeout(() => setCopied(null), 1800)
    }).catch(() => {})
  }

  return (
    <div className="rounded-2xl border border-sc-border bg-sc-bg/40 p-4">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4 pb-3 border-b border-sc-border/70">
        <div className="flex items-center gap-1.5 flex-wrap">
          <Filter size={11} className="text-sc-dim mr-0.5" />
          {PHASE_FILTERS.map((f) => {
            const Ico = f.icon
            const isActive = active.has(f.key)
            const n = counts[f.key]
            return (
              <button key={f.key} onClick={() => toggleFilter(f.key)}
                className={`text-[10px] inline-flex items-center gap-1.5 px-2 py-1 rounded-full border transition-all ${
                  isActive
                    ? `${f.activeRing} ${f.activeText} font-medium`
                    : "bg-sc-surface/60 border-sc-border text-sc-muted hover:text-sc-text-bright hover:border-sc-border-strong"
                }`}>
                <Ico size={10} /> {f.label}
                <span className={`tabular-nums text-[9px] ${isActive ? "opacity-80" : "text-sc-meta"}`}>{n}</span>
              </button>
            )
          })}
          <button onClick={() => setErrorsOnly(!errorsOnly)} disabled={counts.error === 0}
            className={`text-[10px] inline-flex items-center gap-1.5 px-2 py-1 rounded-full border transition-all disabled:opacity-40 ${
              errorsOnly
                ? "bg-red-500/15 border-red-500/40 text-red-200 font-medium shadow-[0_0_12px_-6px_rgba(239,68,68,0.5)]"
                : "bg-sc-surface/60 border-sc-border text-sc-muted hover:text-sc-text-bright hover:border-sc-border-strong"
            }`}>
            <AlertTriangle size={10} /> Errors only
            {counts.error > 0 && <span className="tabular-nums text-[9px]">{counts.error}</span>}
          </button>
          <span className="w-px h-4 bg-sc-elevated mx-1" />
          <button onClick={() => setCollapseRepeats(!collapseRepeats)}
            className={`text-[10px] px-2 py-1 rounded-full border transition-all ${
              collapseRepeats
                ? "bg-sc-border-strong/60 border-sc-meta text-sc-text-strong font-medium"
                : "bg-sc-surface/60 border-sc-border text-sc-muted hover:text-sc-text-bright hover:border-sc-border-strong"
            }`}>
            Collapse repeats
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-sc-border bg-sc-surface/80 p-0.5 text-[10px]">
            {(["summary", "deep"] as const).map((m) => (
              <button key={m} onClick={() => onStepViewModeChange(m)}
                title={
                  m === "summary"
                    ? "Compact safe summaries per step"
                    : "Full technical detail: tool args, observations, errors, timings, payload previews"
                }
                className={`px-2.5 py-1 rounded transition-colors ${
                  stepViewMode === m
                    ? "bg-sc-border-strong text-sc-text-strong font-medium"
                    : "text-sc-dim hover:text-sc-text-bright"
                }`}>
                {m}
              </button>
            ))}
          </div>
          <button onClick={() => copy("all")}
            className="text-[10px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sc-surface/80 border border-sc-border text-sc-text-secondary hover:bg-sc-elevated hover:border-sc-border-strong transition-colors">
            {copied === "all"
              ? <><Check size={10} className="text-emerald-400" /> Copied log</>
              : <><Copy size={10} /> Copy log</>}
          </button>
          <button onClick={() => copy("errors")} disabled={counts.error === 0}
            className="text-[10px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-sc-surface/80 border border-sc-border text-sc-text-secondary hover:bg-sc-elevated hover:border-sc-border-strong transition-colors disabled:opacity-40 disabled:cursor-not-allowed">
            {copied === "errors"
              ? <><Check size={10} className="text-emerald-400" /> Copied errors</>
              : <><Copy size={10} /> Errors only</>}
          </button>
        </div>
      </div>

      {/* Empty states */}
      {steps.length === 0 && (
        <div className="text-center py-12 text-xs text-sc-dim">
          <div className="mx-auto w-9 h-9 rounded-full bg-sc-surface/60 flex items-center justify-center mb-2">
            <Brain size={14} className="text-sc-meta" />
          </div>
          <p>No steps yet.</p>
          <p className="text-sc-meta mt-1">Live steps will appear here as the agent runs.</p>
        </div>
      )}
      {steps.length > 0 && filtered.length === 0 && (
        <div className="text-center py-8 text-xs text-sc-dim">
          No steps match the current filters.
        </div>
      )}

      {/* Body - flat */}
      {!collapseRepeats && filtered.map((step) => (
        <div key={step.id} className={step.error || step.status === "failed" ? "rounded-lg ring-1 ring-red-500/30 bg-red-500/[0.04] pl-2 -ml-2 mb-1" : ""}>
          <StepCard step={step} viewMode={stepViewMode} />
        </div>
      ))}

      {/* Body - grouped */}
      {collapseRepeats && groups.map((g, idx) => {
        if (g.steps.length === 1) {
          const s = g.steps[0]
          return (
            <div key={s.id} className={s.error || s.status === "failed" ? "rounded-lg ring-1 ring-red-500/30 bg-red-500/[0.04] pl-2 -ml-2 mb-1" : ""}>
              <StepCard step={s} viewMode={stepViewMode} />
            </div>
          )
        }
        const groupId = `g-${idx}-${g.phase}`
        const isOpen = expandedGroup === groupId
        const failedCount = g.steps.filter((s) => s.error || s.status === "failed").length
        const phaseMeta = PHASE_FILTERS.find((p) => p.key === g.phase as PhaseFilter)
        const PhaseIcon = phaseMeta?.icon ?? Brain
        return (
          <div key={groupId} className={`mb-1.5 rounded-lg border ${failedCount > 0 ? "border-red-500/30 bg-red-500/[0.04]" : "border-sc-border/70 bg-sc-surface/30"}`}>
            <button onClick={() => setExpandedGroup(isOpen ? null : groupId)}
              className="w-full flex items-center gap-2.5 px-3 py-2 text-left hover:bg-sc-elevated/30 rounded-lg">
              <PhaseIcon size={12} className={phaseMeta?.activeText ?? "text-sc-muted"} />
              <span className="text-xs text-sc-text-bright capitalize font-medium">{g.phase}</span>
              <span className="text-[10px] text-sc-dim">×{g.steps.length} consecutive</span>
              {failedCount > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] text-red-300 bg-red-500/10 ring-1 ring-red-500/30 px-1.5 py-0.5 rounded">
                  <AlertTriangle size={9} /> {failedCount} failed
                </span>
              )}
              <span className="ml-auto text-sc-dim text-[10px]">
                {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              </span>
            </button>
            {isOpen && (
              <div className="px-3 pb-2 space-y-0">
                {g.steps.map((s) => <StepCard key={s.id} step={s} viewMode={stepViewMode} />)}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
