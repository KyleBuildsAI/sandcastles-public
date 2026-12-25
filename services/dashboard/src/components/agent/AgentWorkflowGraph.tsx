/**
 * Workflow view - visual map of an agent run.
 *
 * Layout: a vertical PhaseRail (left, 40px wide) showing all 8 fixed
 * stages as connected discs, paired with a content column on the
 * right that holds:
 *
 *   - one NowPlayingCard for the active phase (gradient + soft glow)
 *   - per-phase summary cards for completed work (one per stage,
 *     not per milestone - counts roll up so 5 searches in one card)
 *   - DecisionDiamond markers between cards when the run paused
 *
 * Replaces the prior milestone-stack design which read as a
 * repetitive list of similar rows. The phase rail is the spatial
 * "you are here" cue; the content cards explain what happened.
 *
 * All copy is user-safe (Stage labels + count chips). No raw thought
 * is exposed. The expand-to-step-ids drawer is the same as before.
 */
import { useMemo, useState } from "react"
import {
  Brain, Compass, MessageCircleQuestion, Search, Wrench, Eye, PenLine, Flag,
  CheckCircle2, Loader2, XCircle, Clock, ChevronDown, ChevronRight,
  Sparkles, AlertTriangle, Diamond,
} from "../../components/lucide"
import {
  STAGE_LABEL, STAGE_ORDER, rollupPhases,
  type Milestone, type Stage, type MilestoneStatus, type PhaseSummary,
} from "../../lib/agent-progress"

interface Props {
  milestones: Milestone[]
  upcoming: Milestone[]
  currentMilestone?: Milestone | null
  resolveStepLabel?: (stepId: string) => string
  /** Optional inline marker - when present, renders a DecisionDiamond
   *  beneath the active phase card. Use for the awaiting_clarification
   *  pause; the page already renders the AgentClarificationCard above. */
  decisionLabel?: string | null
}

const STAGE_GLYPH: Record<Stage, { icon: typeof Brain; tint: string; pillBg: string; ring: string; glow: string }> = {
  understanding: { icon: Brain,                  tint: "text-sc-accent",    pillBg: "bg-sc-accent/10",    ring: "ring-sc-accent/30",    glow: "shadow-[0_0_24px_-8px_rgba(59,130,246,0.55)]" },
  planning:      { icon: Compass,                tint: "text-purple-300",  pillBg: "bg-purple-500/10",  ring: "ring-purple-500/30",  glow: "shadow-[0_0_24px_-8px_rgba(168,85,247,0.55)]" },
  clarifying:    { icon: MessageCircleQuestion,  tint: "text-fuchsia-300", pillBg: "bg-fuchsia-500/10", ring: "ring-fuchsia-500/30", glow: "shadow-[0_0_24px_-8px_rgba(217,70,239,0.55)]" },
  researching:   { icon: Search,                 tint: "text-cyan-300",    pillBg: "bg-cyan-500/10",    ring: "ring-cyan-500/30",    glow: "shadow-[0_0_24px_-8px_rgba(34,211,238,0.55)]" },
  tools:         { icon: Wrench,                 tint: "text-amber-300",   pillBg: "bg-amber-500/10",   ring: "ring-amber-500/30",   glow: "shadow-[0_0_24px_-8px_rgba(251,191,36,0.55)]" },
  checking:      { icon: Eye,                    tint: "text-pink-300",    pillBg: "bg-pink-500/10",    ring: "ring-pink-500/30",    glow: "shadow-[0_0_24px_-8px_rgba(236,72,153,0.55)]" },
  synthesizing:  { icon: PenLine,                tint: "text-sc-accent",  pillBg: "bg-sc-accent/10",  ring: "ring-sc-accent/30",  glow: "shadow-[0_0_24px_-8px_rgba(139,92,246,0.55)]" },
  finalizing:    { icon: Flag,                   tint: "text-emerald-300", pillBg: "bg-emerald-500/10", ring: "ring-emerald-500/30", glow: "shadow-[0_0_24px_-8px_rgba(16,185,129,0.55)]" },
}

const STATUS_BADGE: Record<MilestoneStatus, { label: string; cls: string; icon: typeof CheckCircle2 }> = {
  queued:    { label: "Queued",    cls: "bg-sc-elevated/50 text-sc-dim",                                          icon: Clock },
  running:   { label: "Running",   cls: "bg-sc-accent/20 text-sc-accent ring-1 ring-sc-accent/40",                  icon: Loader2 },
  completed: { label: "Done",      cls: "bg-emerald-500/15 text-emerald-200 ring-1 ring-emerald-500/30",          icon: CheckCircle2 },
  failed:    { label: "Failed",    cls: "bg-red-500/20 text-red-200 ring-1 ring-red-500/40",                      icon: XCircle },
  skipped:   { label: "Skipped",   cls: "bg-sc-elevated/50 text-sc-dim",                                          icon: Clock },
}

// ── Phase Rail ──────────────────────────────────────────────────────────
//
// Eight discs down the left, connected by a continuous vertical line.
// Active disc glows. Completed discs are filled. Queued discs are
// dim outlines. The rail mirrors the cards on the right one-to-one
// when scrolled into view.

interface PhaseRailDisc { stage: Stage; status: MilestoneStatus; isCurrent: boolean }
function PhaseRail({ discs }: { discs: PhaseRailDisc[] }) {
  return (
    <div className="relative shrink-0 w-10 flex flex-col items-center pt-1">
      {/* Continuous spine line */}
      <div className="absolute top-3 bottom-3 left-1/2 -translate-x-1/2 w-px bg-gradient-to-b from-sc-elevated via-sc-border-strong to-sc-elevated" />
      {discs.map((d, i) => {
        const meta = STAGE_GLYPH[d.stage]
        const Ico = meta.icon
        const isLast = i === discs.length - 1
        return (
          <div key={d.stage} className={`relative ${isLast ? "" : "mb-12"}`}>
            <div className={`relative w-7 h-7 rounded-full flex items-center justify-center ring-1 transition-all
              ${d.status === "completed" ? `${meta.pillBg} ${meta.ring}` :
                d.status === "running"   ? `${meta.pillBg} ${meta.ring} ${meta.glow}` :
                d.status === "failed"    ? "bg-red-500/15 ring-red-500/40" :
                                           "bg-sc-surface ring-sc-border"}`}
            >
              <Ico size={12} className={
                d.status === "completed" || d.status === "running" ? meta.tint :
                d.status === "failed"    ? "text-red-300" :
                                           "text-sc-meta"
              } />
              {d.isCurrent && (
                <span className={`absolute inset-0 rounded-full ring-2 ring-sc-accent/40 animate-ping`} />
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

// ── Now Playing card - visually dominant for the active phase ──────────

function NowPlayingCard({ phase, onToggleExpand, expanded, resolveStepLabel }: {
  phase: PhaseSummary
  expanded: boolean
  onToggleExpand: () => void
  resolveStepLabel?: (id: string) => string
}) {
  const meta = STAGE_GLYPH[phase.stage]
  const Ico = meta.icon
  return (
    <div className={`relative rounded-2xl border border-sc-border bg-gradient-to-br from-sc-surface/90 to-sc-bg p-5 ring-1 ${meta.ring} ${meta.glow}`}>
      <div className="flex items-start gap-3 mb-3">
        <div className={`relative inline-flex w-11 h-11 items-center justify-center rounded-xl ring-1 ${meta.pillBg} ${meta.ring}`}>
          <Ico size={18} className={meta.tint} />
          <span className={`absolute inset-0 rounded-xl ring-2 ring-sc-accent/30 animate-pulse`} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-sc-dim mb-1">
            <Sparkles size={10} className={meta.tint} /> Now playing
          </div>
          <h3 className={`text-base font-semibold ${meta.tint} truncate`}>{phase.label}</h3>
        </div>
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-sc-accent/15 text-sc-accent ring-1 ring-sc-accent/30">
          <Loader2 size={10} className="animate-spin" /> Running
        </span>
      </div>
      <CountChips counts={phase.counts} stepCount={phase.stepIds.length} tone="active" />
      {phase.stepIds.length > 0 && (
        <button onClick={onToggleExpand}
          className="mt-3 inline-flex items-center gap-1 text-[10px] text-sc-muted hover:text-sc-text-bright transition-colors">
          {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          {expanded ? "Hide step detail" : `View ${phase.stepIds.length} step${phase.stepIds.length === 1 ? "" : "s"}`}
        </button>
      )}
      {expanded && phase.stepIds.length > 0 && (
        <ul className="mt-3 pl-3 space-y-1 border-l border-sc-border/60">
          {phase.stepIds.map((sid, idx) => (
            <li key={sid} className="text-[11px] text-sc-text-secondary flex items-baseline gap-2 leading-relaxed">
              <span className="text-sc-meta font-mono tabular-nums shrink-0">{String(idx + 1).padStart(2, "0")}</span>
              <span>{resolveStepLabel ? resolveStepLabel(sid) : `Step ${sid.slice(0, 8)}`}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── Compact phase card - for completed/failed phases ───────────────────

function PhaseCard({ phase, expanded, onToggleExpand, resolveStepLabel }: {
  phase: PhaseSummary
  expanded: boolean
  onToggleExpand: () => void
  resolveStepLabel?: (id: string) => string
}) {
  const meta = STAGE_GLYPH[phase.stage]
  const Ico = meta.icon
  const badge = STATUS_BADGE[phase.status]
  const BadgeIcon = badge.icon
  const ringTone = phase.status === "failed"
    ? "border-red-500/40 bg-red-500/5"
    : "border-sc-border bg-sc-surface/40"
  return (
    <div className={`relative rounded-xl border p-4 transition-colors ${ringTone}`}>
      <button
        onClick={onToggleExpand}
        disabled={phase.stepIds.length === 0}
        className="w-full flex items-start gap-3 text-left disabled:cursor-default group"
      >
        <span className={`inline-flex w-9 h-9 shrink-0 items-center justify-center rounded-xl ring-1 ${meta.pillBg} ${meta.ring}`}>
          <Ico size={14} className={meta.tint} />
        </span>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium text-sc-text-strong">{phase.label}</span>
            <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] uppercase tracking-wider ${badge.cls}`}>
              <BadgeIcon size={9} className={phase.status === "running" ? "animate-spin" : ""} />
              {badge.label}
            </span>
          </div>
          <div className="mt-1.5">
            <CountChips counts={phase.counts} stepCount={phase.stepIds.length} tone="muted" />
          </div>
        </div>
        {phase.stepIds.length > 0 && (
          <span className="mt-1 text-sc-dim group-hover:text-sc-text-secondary transition-colors">
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        )}
      </button>
      {expanded && phase.stepIds.length > 0 && (
        <ul className="mt-3 ml-12 pl-3 space-y-1 border-l border-sc-border/60">
          {phase.stepIds.map((sid, idx) => (
            <li key={sid} className="text-[11px] text-sc-text-secondary flex items-baseline gap-2 leading-relaxed">
              <span className="text-sc-meta font-mono tabular-nums shrink-0">{String(idx + 1).padStart(2, "0")}</span>
              <span>{resolveStepLabel ? resolveStepLabel(sid) : `Step ${sid.slice(0, 8)}`}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── Queued phase card - placeholder for upcoming work ──────────────────

function QueuedPhaseCard({ stage }: { stage: Stage }) {
  const meta = STAGE_GLYPH[stage]
  const Ico = meta.icon
  return (
    <div className="rounded-xl border border-dashed border-sc-border bg-sc-surface/20 p-3 opacity-70 flex items-center gap-3">
      <span className="inline-flex w-7 h-7 shrink-0 items-center justify-center rounded-lg bg-sc-surface ring-1 ring-sc-border">
        <Ico size={11} className="text-sc-meta" />
      </span>
      <div className="flex-1 min-w-0">
        <span className="text-xs text-sc-dim">{STAGE_LABEL[stage]}</span>
      </div>
      <span className="text-[9px] uppercase tracking-wider text-sc-meta">Queued</span>
    </div>
  )
}

// ── Decision diamond - inline marker between phases ────────────────────

function DecisionDiamond({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 my-1">
      <div className="w-10 flex justify-center">
        <span className="relative w-5 h-5 rotate-45 bg-fuchsia-500/15 ring-1 ring-fuchsia-500/40 flex items-center justify-center">
          <Diamond size={10} className="-rotate-45 text-fuchsia-300" />
        </span>
      </div>
      <div className="flex-1 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-fuchsia-500/5 border border-fuchsia-500/20 text-[11px] text-fuchsia-200">
        <MessageCircleQuestion size={11} className="shrink-0" />
        <span>{label}</span>
      </div>
    </div>
  )
}

// ── Count chips - single row of summary stats per phase ────────────────

function CountChips({ counts, stepCount, tone }: {
  counts: PhaseSummary["counts"]; stepCount: number; tone: "active" | "muted"
}) {
  const chips: Array<{ key: string; label: string; bg: string; text: string }> = []
  const muted = tone === "muted"
  if (counts.searches > 0) chips.push({ key: "s", label: `${counts.searches} search${counts.searches === 1 ? "" : "es"}`, bg: muted ? "bg-sc-elevated/60" : "bg-cyan-500/15", text: muted ? "text-sc-muted" : "text-cyan-200" })
  if (counts.sources > 0)  chips.push({ key: "src", label: `${counts.sources} source${counts.sources === 1 ? "" : "s"} reviewed`, bg: muted ? "bg-sc-elevated/60" : "bg-cyan-500/15", text: muted ? "text-sc-muted" : "text-cyan-200" })
  if (counts.tools > 0)    chips.push({ key: "t", label: `${counts.tools} tool call${counts.tools === 1 ? "" : "s"}`, bg: muted ? "bg-sc-elevated/60" : "bg-amber-500/15", text: muted ? "text-sc-muted" : "text-amber-200" })
  if (counts.retries > 0)  chips.push({ key: "r", label: `${counts.retries} retr${counts.retries === 1 ? "y" : "ies"}`, bg: muted ? "bg-sc-elevated/60" : "bg-orange-500/15", text: muted ? "text-sc-muted" : "text-orange-200" })
  if (chips.length === 0)  chips.push({ key: "n", label: `${stepCount} step${stepCount === 1 ? "" : "s"}`, bg: "bg-sc-elevated/60", text: "text-sc-muted" })
  return (
    <div className="flex flex-wrap gap-1.5">
      {chips.map((c) => (
        <span key={c.key} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium ${c.bg} ${c.text}`}>{c.label}</span>
      ))}
    </div>
  )
}

// ── Main component ─────────────────────────────────────────────────────

export function AgentWorkflowGraph({
  milestones, upcoming, currentMilestone, resolveStepLabel, decisionLabel,
}: Props) {
  const [expandedStage, setExpandedStage] = useState<Stage | null>(null)

  // Build current milestone from props if caller didn't pass it
  // explicitly. Maintains backwards compat with the page's original
  // call site that just appends current to milestones.
  const inferredCurrent = currentMilestone ?? (milestones.length > 0 && milestones[milestones.length - 1].status === "running"
    ? milestones[milestones.length - 1]
    : null)

  const phases = useMemo(
    () => rollupPhases(milestones, inferredCurrent),
    [milestones, inferredCurrent],
  )
  const phaseStages = new Set(phases.map((p) => p.stage))
  const upcomingStages = STAGE_ORDER.filter((s) => !phaseStages.has(s))
  const currentStage = inferredCurrent?.stage ?? null

  // Build the rail discs in canonical order. Every stage gets a slot
  // even if it never fires - this is the "you can see the whole arc"
  // affordance from the redesign brief.
  const discs: PhaseRailDisc[] = STAGE_ORDER.map((stage) => {
    const phase = phases.find((p) => p.stage === stage)
    const status: MilestoneStatus = phase
      ? phase.status
      : (currentStage && STAGE_ORDER.indexOf(stage) < STAGE_ORDER.indexOf(currentStage)
          ? "skipped"
          : "queued")
    return { stage, status, isCurrent: stage === currentStage }
  })

  // Empty state - keep the rail visible so the user understands
  // the structure even before the first step runs.
  if (phases.length === 0 && upcoming.length === 0) {
    return (
      <div className="rounded-2xl border border-sc-border bg-sc-bg/60 p-5">
        <div className="flex items-center justify-between mb-5">
          <h3 className="text-sm font-medium text-sc-text-strong">Workflow</h3>
          <span className="text-[10px] text-sc-dim">{STAGE_ORDER.length} stages</span>
        </div>
        <div className="flex gap-4">
          <PhaseRail discs={discs} />
          <div className="flex-1 space-y-2">
            <div className="rounded-2xl border border-dashed border-sc-border bg-sc-surface/20 p-8 text-center">
              <Compass size={18} className="mx-auto text-sc-meta mb-2" />
              <p className="text-sm text-sc-text-secondary">Workflow map ready</p>
              <p className="text-xs text-sc-dim mt-1">Each stage lights up as the agent reaches it.</p>
            </div>
            {STAGE_ORDER.slice(0, 4).map((s) => <QueuedPhaseCard key={s} stage={s} />)}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-2xl border border-sc-border bg-sc-bg/60 p-5">
      <div className="flex items-center justify-between mb-5">
        <h3 className="text-sm font-medium text-sc-text-strong">Workflow</h3>
        <span className="text-[10px] text-sc-dim">
          {phases.filter((p) => p.status === "completed").length}/{STAGE_ORDER.length} stages complete
          {phases.some((p) => p.hasFailure) && <span className="ml-2 text-red-300">· {phases.filter((p) => p.hasFailure).length} blocked</span>}
        </span>
      </div>

      <div className="flex gap-4">
        <PhaseRail discs={discs} />

        <div className="flex-1 space-y-3 min-w-0">
          {phases.map((phase) => {
            const isCurrent = phase.stage === currentStage && phase.status === "running"
            const expanded = expandedStage === phase.stage
            return (
              <div key={phase.stage}>
                {isCurrent ? (
                  <NowPlayingCard
                    phase={phase}
                    expanded={expanded}
                    onToggleExpand={() => setExpandedStage(expanded ? null : phase.stage)}
                    resolveStepLabel={resolveStepLabel}
                  />
                ) : (
                  <PhaseCard
                    phase={phase}
                    expanded={expanded}
                    onToggleExpand={() => setExpandedStage(expanded ? null : phase.stage)}
                    resolveStepLabel={resolveStepLabel}
                  />
                )}
                {/* Decision marker - surfaced when the run paused at this phase */}
                {isCurrent && decisionLabel && <DecisionDiamond label={decisionLabel} />}
              </div>
            )
          })}

          {/* Upcoming stages get dim placeholder cards so the user
              sees the full arc, not just where the run has been. */}
          {upcomingStages.length > 0 && upcomingStages.map((stage) => (
            <QueuedPhaseCard key={stage} stage={stage} />
          ))}

          {phases.some((p) => p.hasFailure) && (
            <div className="mt-3 p-3 rounded-xl bg-red-500/5 border border-red-500/30 text-xs text-red-200 flex items-start gap-2">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" />
              <span>One or more stages had errors. Check the Debug View for the technical detail.</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
