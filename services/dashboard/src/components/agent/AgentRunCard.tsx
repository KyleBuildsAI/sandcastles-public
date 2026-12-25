/**
 * Simple-view card for an agent run.
 *
 * Cinematic, dark-mode-first. Tells the user what the agent is doing
 * in plain English. The card has four bands (top → bottom):
 *
 *   1. Header - agent name, task, status chip
 *   2. Hero   - ThinkingOrb + the activity summary as the page focal point
 *   3. Story  - collapsed Run Story narrative + completed milestones + next
 *   4. Footer - compact metrics
 *
 * Premium feel cues: gradient background, status-tinted ring with a
 * gentle glow, soft animated radial behind the orb when running.
 * Nothing distracting - calm motion, no aggressive bouncing.
 */
import {
  CheckCircle2, Loader2, AlertTriangle, Clock, Coins,
  ArrowRight, Hourglass, Sparkles,
} from "../../components/lucide"
import type { AgentProgress } from "../../lib/agent-progress"

const STATUS_TONE: Record<AgentProgress["status"], {
  dot: string; ring: string; chipBg: string; chipText: string; label: string;
  orbCore: string; orbHalo: string; barFrom: string; barTo: string;
}> = {
  running:     { dot: "bg-sc-accent",                 ring: "ring-sc-accent/30 shadow-[0_0_50px_-12px_rgba(59,130,246,0.55)]",  chipBg: "bg-sc-accent/15 border-sc-accent/30",   chipText: "text-sc-accent",   label: "Running",
                 orbCore: "from-sc-accent via-sc-accent-hover to-sc-accent-hover", orbHalo: "bg-sc-accent/30",
                 barFrom: "from-sc-accent", barTo: "to-sc-accent-hover" },
  completed:   { dot: "bg-emerald-400",              ring: "ring-emerald-500/25",                                              chipBg: "bg-emerald-500/15 border-emerald-500/30", chipText: "text-emerald-200", label: "Completed",
                 orbCore: "from-emerald-300 to-emerald-500", orbHalo: "bg-emerald-500/15",
                 barFrom: "from-emerald-500", barTo: "to-emerald-400" },
  failed:      { dot: "bg-red-400",                  ring: "ring-red-500/25",                                                  chipBg: "bg-red-500/15 border-red-500/30",     chipText: "text-red-200",    label: "Failed",
                 orbCore: "from-red-400 to-rose-500", orbHalo: "bg-red-500/15",
                 barFrom: "from-red-500", barTo: "to-rose-500" },
  waiting:     { dot: "bg-amber-400",                ring: "ring-amber-500/25",                                                chipBg: "bg-amber-500/15 border-amber-500/30", chipText: "text-amber-200",  label: "Paused",
                 orbCore: "from-amber-300 to-orange-500", orbHalo: "bg-amber-500/15",
                 barFrom: "from-amber-500", barTo: "to-orange-500" },
  needs_input: { dot: "bg-purple-400 animate-pulse", ring: "ring-purple-500/30 shadow-[0_0_50px_-12px_rgba(168,85,247,0.55)]", chipBg: "bg-purple-500/15 border-purple-500/30", chipText: "text-purple-200", label: "Needs input",
                 orbCore: "from-purple-300 to-fuchsia-500", orbHalo: "bg-purple-500/25",
                 barFrom: "from-purple-500", barTo: "to-fuchsia-500" },
  blocked:     { dot: "bg-amber-400",                ring: "ring-amber-500/30",                                                chipBg: "bg-amber-500/15 border-amber-500/30", chipText: "text-amber-200",  label: "Blocked",
                 orbCore: "from-amber-300 to-orange-500", orbHalo: "bg-amber-500/15",
                 barFrom: "from-amber-500", barTo: "to-orange-500" },
}

/**
 * The "agent is thinking" visual. Three concentric layers:
 *   - outer halo - soft, slow pulse for a breathing effect
 *   - middle aurora ring - slowly rotating gradient when active
 *   - inner orb - sharp gradient, a steady focal point
 * On terminal states the motion stops; the orb still renders but reads
 * as a finished sigil rather than active activity.
 */
function ThinkingOrb({ status, tone }: { status: AgentProgress["status"]; tone: typeof STATUS_TONE[AgentProgress["status"]] }) {
  const animated = status === "running" || status === "needs_input"
  return (
    <div className="relative w-14 h-14 shrink-0">
      <div className={`absolute inset-[-8px] rounded-full ${tone.orbHalo} blur-xl ${animated ? "animate-pulse" : ""}`} />
      <div className={`absolute inset-0 rounded-full bg-gradient-to-br ${tone.orbCore} ${animated ? "[mask-image:radial-gradient(circle,black_55%,transparent_70%)]" : ""} ${animated ? "animate-[spin_8s_linear_infinite]" : ""}`} />
      <div className={`absolute inset-[6px] rounded-full bg-gradient-to-br ${tone.orbCore} shadow-inner`} />
      <div className="absolute inset-0 rounded-full ring-1 ring-white/10" />
    </div>
  )
}

interface Props {
  agentName: string
  taskTitle: string
  progress: AgentProgress
  /** Effective per-run caps the runner is enforcing. Optional so legacy
   *  callers (and runs created pre-migration-061) still render. When
   *  present, the metrics row shows "X / Y" against each limit so the
   *  user sees how close the run is to its budget. */
  caps?: {
    maxIterations?: number
    maxCostUsd?: number
    maxDurationSeconds?: number | null
  }
  /** When the run stopped because of a specific cap, the page passes the
   *  reason so the card can render a clear "Stopped because…" line. */
  capStopReason?: "steps" | "cost" | "time" | null
  /** Live, pause-aware elapsed string (migration 062). Overrides
   *  progress.metrics.elapsed so the tile ticks at 1s instead of the
   *  backend poll cadence. */
  liveElapsed?: string
  /** True when the run is paused, awaiting input, or blocked. Drives
   *  the amber tint on the Elapsed tile. */
  isPaused?: boolean
}

export function AgentRunCard({ agentName, taskTitle, progress, caps, capStopReason, liveElapsed, isPaused }: Props) {
  const elapsedDisplay = liveElapsed ?? progress.metrics.elapsed
  const tone = STATUS_TONE[progress.status]
  const story = progress.story
  const stepsLimit = caps?.maxIterations
  const costLimit = caps?.maxCostUsd
  const timeLimitSec = caps?.maxDurationSeconds ?? null
  const stopReasonText = capStopReason === "steps"
    ? "Stopped because it reached the max step limit."
    : capStopReason === "cost"
      ? "Stopped because it reached the cost limit."
      : capStopReason === "time"
        ? "Stopped because it reached the time limit."
        : null

  return (
    <div
      className={`relative rounded-3xl border border-sc-border/80 bg-gradient-to-br from-sc-surface/90 via-sc-surface/70 to-sc-bg p-6 ring-1 ${tone.ring} overflow-hidden`}
      aria-label={`Agent ${agentName} working on: ${taskTitle}`}
    >
      {/* Subtle scanning sheen for running state - drifts slowly L→R */}
      {progress.status === "running" && (
        <div className="pointer-events-none absolute inset-0 opacity-[0.07]">
          <div className="absolute inset-y-0 -left-1/3 w-1/3 bg-gradient-to-r from-transparent via-white to-transparent blur-2xl animate-[shimmer_6s_linear_infinite]" />
          <style>{`@keyframes shimmer { 0% { transform: translateX(0%); } 100% { transform: translateX(400%); } }`}</style>
        </div>
      )}

      {/* Band 1 - Header */}
      <div className="relative flex items-start justify-between gap-4 mb-6">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-sc-dim mb-1.5">
            <Sparkles size={10} className="text-sc-muted" /> Agent run
          </div>
          <h2 className="text-2xl font-semibold text-white tracking-tight truncate">{agentName}</h2>
          {/* Page header is the single source of truth for the full
              prompt/specification - no helper line rendered here.
              `taskTitle` is retained in props (and used in aria-label
              on the card root) for accessibility and future logic. */}
        </div>
        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium ${tone.chipBg} ${tone.chipText}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${tone.dot}`} />
          {tone.label}
        </span>
      </div>

      {/* Band 2 - Hero (orb + activity summary) */}
      <div className="relative flex items-start gap-5 mb-6">
        <ThinkingOrb status={progress.status} tone={tone} />
        <div className="flex-1 min-w-0">
          <div className="text-[10px] uppercase tracking-wider text-sc-dim mb-1">{progress.currentStageLabel}</div>
          <p className="text-base text-sc-text-strong leading-snug font-medium">{progress.activitySummary}</p>
          {progress.nextAction && progress.status === "running" && (
            <div className="mt-3 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sc-elevated/60 border border-sc-border-strong/60 text-[11px] text-sc-text-secondary">
              <ArrowRight size={11} className="text-sc-dim" />
              <span className="text-sc-dim">Up next:</span>
              <span className="text-sc-text-strong font-medium truncate max-w-[40ch]">{progress.nextAction}</span>
            </div>
          )}
        </div>
      </div>

      {/* Progress bar - slim, gradient, with shimmer overlay */}
      <div className="relative mb-6">
        <div className="flex items-baseline justify-between mb-1.5">
          <span className="text-[10px] text-sc-dim uppercase tracking-wider">Progress</span>
          <span className="text-xs text-sc-text-secondary tabular-nums font-medium">{progress.progressPct}%</span>
        </div>
        <div className="h-1.5 bg-sc-elevated/80 rounded-full overflow-hidden relative">
          <div
            className={`h-full rounded-full transition-all duration-700 ease-out bg-gradient-to-r ${tone.barFrom} ${tone.barTo}`}
            style={{ width: `${progress.progressPct}%` }}
          />
          {progress.status === "running" && progress.progressPct > 0 && progress.progressPct < 100 && (
            <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/20 to-transparent animate-pulse" />
          )}
        </div>
      </div>

      {/* Blocker / warning panel */}
      {progress.blockerMessage && (
        <div className="relative mb-6 p-3.5 rounded-xl bg-amber-500/5 border border-amber-500/30 flex items-start gap-2.5">
          <AlertTriangle size={14} className="text-amber-400 mt-0.5 shrink-0" />
          <div className="text-xs text-amber-100 leading-relaxed">{progress.blockerMessage}</div>
        </div>
      )}

      {/* Band 3a - Run Story */}
      {(story.understood || story.checked || story.found || story.now || story.next) && (
        <div className="relative mb-6 rounded-2xl border border-sc-border/70 bg-sc-bg/40 p-4">
          <div className="text-[10px] uppercase tracking-wider text-sc-dim mb-2.5">Run story</div>
          <ul className="space-y-1.5 text-xs leading-relaxed">
            {story.understood && <StoryLine label="Understood" body={story.understood} />}
            {story.checked    && <StoryLine label="Checked"    body={story.checked} />}
            {story.found      && <StoryLine label="Found"      body={story.found} />}
            {story.now        && <StoryLine label="Now"        body={story.now} accent />}
            {story.next       && <StoryLine label="Next"       body={story.next} />}
          </ul>
        </div>
      )}

      {/* Band 3b - Completed milestones (satisfying check list) */}
      {(progress.completedMilestones.length > 0 || progress.currentMilestone) && (
        <div className="relative mb-6">
          <div className="text-[10px] uppercase tracking-wider text-sc-dim mb-2.5">Milestones</div>
          <ul className="space-y-2">
            {progress.completedMilestones.slice(-4).map((m) => (
              <li key={m.id} className="flex items-start gap-2.5 text-xs">
                <span className="relative inline-flex w-4 h-4 items-center justify-center rounded-full bg-emerald-500/15 ring-1 ring-emerald-500/40 shrink-0 mt-0.5">
                  <CheckCircle2 size={10} className="text-emerald-300" />
                </span>
                <span className="flex-1">
                  <span className="text-sc-text-bright">{m.label}</span>
                  {m.detail && <span className="text-sc-dim"> - {m.detail}</span>}
                </span>
              </li>
            ))}
            {progress.currentMilestone && (
              <li className="flex items-start gap-2.5 text-xs">
                <span className="relative inline-flex w-4 h-4 items-center justify-center rounded-full bg-sc-accent/15 ring-1 ring-sc-accent/50 shrink-0 mt-0.5">
                  <span className="absolute inset-0 rounded-full bg-sc-accent/30 animate-ping" />
                  <Loader2 size={10} className="relative text-sc-accent animate-spin" />
                </span>
                <span className="flex-1 text-sc-text-strong font-medium">
                  {progress.currentMilestone.label}
                  {progress.currentMilestone.detail && <span className="text-sc-dim font-normal"> - {progress.currentMilestone.detail}</span>}
                </span>
              </li>
            )}
          </ul>
        </div>
      )}

      {/* Stop-reason banner - appears only when a cap actually stopped the run */}
      {stopReasonText && (
        <div className="relative mb-5 px-3 py-2 rounded-xl bg-amber-500/5 border border-amber-500/30 text-xs text-amber-100 flex items-center gap-2">
          <AlertTriangle size={12} className="text-amber-400" />
          {stopReasonText}
        </div>
      )}

      {/* Band 4 - Compact metrics. When caps are known, render "X / Y"
          so the user sees how close the run is to its budget. */}
      <div className="relative grid grid-cols-4 gap-3 pt-5 border-t border-sc-border/80">
        <Metric
          icon={<Hourglass size={11} />}
          label={isPaused ? "Elapsed (paused)" : "Elapsed"}
          value={elapsedDisplay}
          limit={timeLimitSec ? formatDurationShort(timeLimitSec) : undefined}
          tone={isPaused ? "amber" : "default"}
        />
        <Metric
          icon={<CheckCircle2 size={11} />}
          label="Steps"
          value={progress.metrics.steps.toString()}
          limit={stepsLimit != null ? stepsLimit.toString() : undefined}
        />
        <Metric
          icon={<Coins size={11} />}
          label="Cost"
          value={`$${progress.metrics.cost.toFixed(4)}`}
          limit={costLimit != null ? `$${costLimit.toFixed(2)}` : undefined}
        />
        <Metric
          icon={<Clock size={11} />}
          label="Tokens"
          value={shortNum(progress.metrics.tokensIn + progress.metrics.tokensOut)}
          tooltip={`${progress.metrics.tokensIn.toLocaleString()} input + ${progress.metrics.tokensOut.toLocaleString()} output`}
        />
      </div>
    </div>
  )
}

function formatDurationShort(totalSec: number): string {
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600)
    const m = Math.round((totalSec % 3600) / 60)
    return m === 0 ? `${h}h` : `${h}h ${m}m`
  }
  return `${Math.round(totalSec / 60)}m`
}

function StoryLine({ label, body, accent }: { label: string; body: string; accent?: boolean }) {
  return (
    <li className="flex items-start gap-2">
      <span className={`text-[10px] uppercase tracking-wider mt-0.5 w-[68px] shrink-0 ${accent ? "text-sc-accent" : "text-sc-dim"}`}>{label}</span>
      <span className={accent ? "text-sc-text-strong font-medium" : "text-sc-text-secondary"}>{body}</span>
    </li>
  )
}

function Metric({ icon, label, value, limit, tone, tooltip }: { icon: React.ReactNode; label: string; value: string; limit?: string; tone?: "default" | "amber"; tooltip?: string }) {
  const valueClass = tone === "amber" ? "text-amber-300" : "text-sc-text-strong"
  return (
    <div className="min-w-0" title={tooltip}>
      <div className="flex items-center gap-1 text-[10px] text-sc-dim uppercase tracking-wider mb-1">
        {icon} {label}
      </div>
      <div className={`text-sm font-semibold tabular-nums truncate ${valueClass}`}>
        {value}
        {limit && <span className="text-sc-dim font-normal text-xs"> / {limit}</span>}
      </div>
    </div>
  )
}

function shortNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return n.toString()
}

// Re-export so AgentRunDetail can show a tiny variant inline if needed.
export { ThinkingOrb }
