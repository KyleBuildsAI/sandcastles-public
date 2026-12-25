/**
 * Single-step renderer for the Debug view.
 *
 * Two view modes (was three - "off" removed in v1.5 cleanup; the
 * header-only mode hid too much to be useful for actual debugging):
 *   - "summary" header + one-line summary (default)
 *   - "deep"    header + summary + full expanded card (full thought
 *               envelope, full action JSON, full observation, errors,
 *               timings, payload previews - never raw hidden CoT
 *               unless the runner explicitly persisted it as a safe
 *               debug field)
 */
import {
  Brain, Zap, Eye, RefreshCw, CheckCircle2, XCircle, Loader2,
  Clock, AlertTriangle,
} from "../../components/lucide"
import { formatDateTime } from "../../lib/datetime"

export interface AgentStep {
  id: string
  run_id: string
  step_number: number
  phase: string
  /** Canonical Context -> Observe -> Reason -> Act stage for this phase (from the API). */
  cora_stage?: string
  thought: string | null
  action: unknown
  observation: string | null
  plan_diff: unknown
  status: string
  tokens_in: number
  tokens_out: number
  cost_usd: number
  duration_ms: number | null
  error: string | null
  created_at: string
  // Migration 064 - per-step active model + fallback flag.
  model?: string | null
  fallback_used?: boolean
}

export type StepViewMode = "summary" | "deep"

const phaseIcons: Record<string, React.ReactNode> = {
  think:   <Brain size={14} className="text-purple-400" />,
  act:     <Zap size={14} className="text-yellow-400" />,
  observe: <Eye size={14} className="text-sc-accent" />,
  replan:  <RefreshCw size={14} className="text-orange-400" />,
  final:   <CheckCircle2 size={14} className="text-green-400" />,
  error:   <XCircle size={14} className="text-red-400" />,
}

const statusDot: Record<string, string> = {
  completed: "bg-green-500",
  running:   "bg-yellow-400 animate-pulse",
  failed:    "bg-red-500",
  pending:   "bg-sc-dim",
}

export function parseStepThought(raw: string | null): { summary: string; thought: string } {
  if (!raw) return { summary: "", thought: "" }
  if (raw.startsWith("{") && raw.includes('"summary"')) {
    try {
      const obj = JSON.parse(raw) as { summary?: string; thought?: string }
      if (typeof obj.thought === "string") {
        return {
          summary: typeof obj.summary === "string" ? obj.summary : "",
          thought: obj.thought,
        }
      }
    } catch { /* fall through */ }
  }
  const firstSentence = raw.split(/[.\n]/)[0].slice(0, 140)
  return { summary: firstSentence, thought: raw }
}

export function argSummary(action: unknown): string {
  if (!action || typeof action !== "object") return ""
  const args = (action as { args?: unknown }).args
  if (!args || typeof args !== "object") return ""
  const entries = Object.entries(args as Record<string, unknown>).slice(0, 2)
  return entries
    .map(([k, v]) => `${k}=${typeof v === "string" ? `"${v.slice(0, 40)}"` : JSON.stringify(v).slice(0, 40)}`)
    .join(", ")
}

export function StepCard({ step, viewMode }: { step: AgentStep; viewMode: StepViewMode }) {
  const decoded = step.phase === "think" ? parseStepThought(step.thought) : null
  const headlineSummary = decoded?.summary
    || (step.phase === "act" && step.action
        ? `${(step.action as { tool?: string }).tool ?? "action"}(${argSummary(step.action)})`
        : "")
    || (step.phase === "observe" && step.observation
        ? step.observation.slice(0, 140)
        : "")
    || (step.phase === "replan" ? "Planner re-generated the plan" : "")

  const toolName = step.phase === "act" && step.action
    ? (step.action as { tool?: string }).tool ?? null
    : null

  const outputPreview = step.phase === "observe" && typeof step.observation === "string"
    ? step.observation.slice(0, 280)
    : null

  return (
    <div className="flex gap-3">
      <div className="flex flex-col items-center">
        <div className={`w-2 h-2 rounded-full mt-1.5 ${statusDot[step.status] ?? "bg-sc-dim"}`} />
        <div className="w-px flex-1 bg-sc-elevated" />
      </div>
      <div className="flex-1 pb-4">
        <div className="flex items-center gap-2 text-sm">
          {phaseIcons[step.phase] ?? <Zap size={14} />}
          <span className={`capitalize ${step.status === "failed" ? "text-red-400" : "text-sc-text-secondary"}`}>{step.phase}</span>
          {step.cora_stage && (
            <span
              className="text-[9px] uppercase tracking-wide text-sc-dim px-1.5 py-0.5 rounded bg-sc-elevated"
              title="Context -> Observe -> Reason -> Act stage"
            >
              {step.cora_stage}
            </span>
          )}
          <span className="text-[10px] text-sc-meta">#{step.step_number}</span>
          {step.status === "failed" && (
            <span className="text-[10px] text-red-400 bg-red-500/10 px-1.5 py-0.5 rounded">failed</span>
          )}
          {step.model && (
            <span title={step.fallback_used ? "Fallback model used after primary failed" : "Model that produced this step"}
              className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                step.fallback_used
                  ? "bg-amber-500/10 text-amber-300 border border-amber-500/30"
                  : "bg-sc-elevated text-sc-muted"
              }`}>
              {step.fallback_used ? "↻ " : ""}{step.model}
            </span>
          )}
          {step.duration_ms != null && step.duration_ms > 0 && (
            <span className="text-[10px] text-sc-meta ml-auto">{(step.duration_ms / 1000).toFixed(1)}s</span>
          )}
        </div>
        {headlineSummary && (
          <p className="text-xs text-sc-dim mt-1 line-clamp-1">{headlineSummary}</p>
        )}
        {viewMode === "deep" && (
          <div className="mt-2 p-3 bg-sc-surface border border-sc-border rounded-lg text-xs space-y-2">
            {step.created_at && (
              <div className="text-[10px] text-sc-dim font-mono flex items-center gap-1">
                <Clock size={10} /> {formatDateTime(step.created_at)}
              </div>
            )}
            {headlineSummary && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Summary</div>
                <div className="text-sc-text-bright">{headlineSummary}</div>
              </div>
            )}
            {toolName && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Tool</div>
                <div className="text-sc-text-bright font-mono">{toolName}({argSummary(step.action)})</div>
              </div>
            )}
            {outputPreview && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Output preview</div>
                <div className="text-sc-text-secondary whitespace-pre-wrap line-clamp-3 font-mono">{outputPreview}</div>
              </div>
            )}
            {step.error && (
              <div>
                <div className="text-[10px] text-red-400 uppercase mb-1 flex items-center gap-1"><AlertTriangle size={10} /> Error</div>
                <div className="text-red-300 whitespace-pre-wrap font-mono">{step.error}</div>
              </div>
            )}
            {decoded?.thought && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Full think trace</div>
                <div className="text-sc-text-secondary whitespace-pre-wrap font-mono max-h-80 overflow-y-auto">{decoded.thought}</div>
              </div>
            )}
            {step.action != null && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Full action</div>
                <pre className="text-sc-text-secondary whitespace-pre-wrap font-mono max-h-60 overflow-y-auto">{JSON.stringify(step.action, null, 2)}</pre>
              </div>
            )}
            {step.observation && step.observation.length > 280 && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase mb-1">Full observation</div>
                <div className="text-sc-text-secondary whitespace-pre-wrap font-mono max-h-60 overflow-y-auto">{step.observation}</div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** Loader pulse used at the bottom of a running list. */
export function StepLoadingPulse() {
  return (
    <div className="flex gap-3">
      <div className="flex flex-col items-center">
        <div className="w-2 h-2 rounded-full mt-1.5 bg-yellow-400 animate-pulse" />
      </div>
      <div className="text-sm text-sc-dim flex items-center gap-2">
        <Loader2 size={12} className="animate-spin" /> Thinking...
      </div>
    </div>
  )
}
