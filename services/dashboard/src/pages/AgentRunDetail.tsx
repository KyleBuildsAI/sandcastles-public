import { useState, useEffect, useRef, useMemo } from "react"
import { useParams, useNavigate } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { formatDateTime, formatTime } from "../lib/datetime"
import { transformAgentProgress } from "../lib/agent-progress"
import { AgentRunCard } from "../components/agent/AgentRunCard"
import { AgentKanbanBoard } from "../components/agent/AgentKanbanBoard"
import { deriveSubAgents } from "../lib/agent-subagents"
import { ActiveModelChip } from "../components/agent/ActiveModelChip"
import { StepExtensionPanel } from "../components/agent/StepExtensionPanel"
import { isRunningStatus, isPausedStatus } from "../lib/agent-status-groups"
import { AgentWorkflowGraph } from "../components/agent/AgentWorkflowGraph"
import { AgentDebugTrace } from "../components/agent/AgentDebugTrace"
import { AgentClarificationCard } from "../components/agent/AgentClarificationCard"
import { parseLlmError } from "../lib/llm-errors"
import {
  CheckCircle2, XCircle, Loader2,
  Pause, Play, X, ArrowLeft, Clock,
  Lock, AlertTriangle, Repeat, Brain as BrainIcon, ShieldAlert, FileWarning,
  Hourglass, Ban, Sparkles, Network as NetworkIcon, Bug as BugIcon,
  Layers as LayersIcon, Copy, Check, ChevronDown, ChevronUp,
} from "../components/lucide"

interface AgentStep {
  id: string; run_id: string; step_number: number; phase: string
  thought: string | null; action: unknown; observation: string | null
  plan_diff: unknown; status: string; tokens_in: number; tokens_out: number
  cost_usd: number; duration_ms: number | null; error: string | null; created_at: string
}

interface PlanItem {
  key: string; description: string; status: string; result?: string
}

interface AgentPlan {
  goal: string; items: PlanItem[]; reasoning: string
}

// v1.4.0 Phase B - constraints persisted on agent_runs.context.
interface Constraint {
  type: "exact_value" | "format" | "exclusion" | "threshold"
  verbatim: string
  value: unknown
  rationale: string
}

// v1.4.0 Phase A.1 + Phase E - BlockedReport persisted on tasks.error_details.
// v1.4.2 - added "duration_cap" for the per-run wall-clock cap.
//
// NOTE: this is a duplicate of the API's BlockedReport.reason union at
// services/api/src/lib/lifecycle.ts. Type drift between the two has
// already bitten once (this file lacked "duration_cap" when the API
// was extended). Tracked as a structural cleanup item - see backlog.
interface BlockedReport {
  reason: "stall_timeout" | "loop_detected" | "action_loop" | "chain_loop"
        | "semantic_loop" | "parse_loop" | "capability_gap"
        | "constraint_violation" | "tool_validation"
        | "awaiting_clarification"
        | "duration_cap" | "infra_error" | "other"
  summary: string
  phase?: string
  step?: string | number
  metadata?: Record<string, unknown>
  blocked?: boolean
}

interface RunDetail {
  id: string; agent_id: string; goal: string; status: string
  current_step: number; total_steps: number; plan: AgentPlan | null
  result: string | null; error: string | null; tokens_in: number; tokens_out: number
  cost_usd: number; started_at: string | null; completed_at: string | null
  created_at: string; agent_name: string; agent_slug: string; steps: AgentStep[]
  context: { project_dir?: string; project_name?: string; constraints?: Constraint[]; [key: string]: unknown }
  // v1.4.0 Phase F additions from the joined tasks row
  task_lifecycle_phase?: string | null
  task_error_details?: (BlockedReport & Record<string, unknown>) | null
  // v1.4.2 + migration 061 - effective caps the runner is enforcing
  // for THIS run. The route computes them from per-run override OR
  // agent default + extension. Used by the metrics panel to render
  // "Steps X / Y" and to surface the stop reason on terminal runs.
  max_duration_seconds?: number | null
  effective_max_iterations?: number
  effective_max_cost_usd?: number
  // Migration 062 - pause-aware active runtime in seconds. Computed
  // server-side from started_at, paused_at, completed_at, and
  // total_paused_seconds. NULL on legacy rows with no started_at.
  active_elapsed_seconds?: number | null
  total_paused_seconds?: number
  paused_at?: string | null
  // Migration 064 - model visibility fields. Drives ActiveModelChip
  // rendered across Simple/Workflow/Kanban/Debug headers.
  requested_model?: string | null
  active_model?: string | null
  models_used?: string[]
  any_fallback_used?: boolean
}

/**
 * Run-failure error panel. Replaces the previous bare `<div>{run.error}</div>`
 * which visually clipped LiteLLM's nested JSON envelope to gibberish like
 * `{"error":{"message":"litellm` at narrow widths. Routes the raw error
 * through parseLlmError to surface a human-readable title + body, plus a
 * collapsible technical-details panel that always shows the full string.
 *
 * Permanent fix for the recurring "I keep seeing truncated LiteLLM 400"
 * complaint: regardless of how the provider phrases the error, the user
 * gets a useful title, a one-line explanation, copy-to-clipboard, and the
 * full untouched payload one click away.
 */
function RunErrorPanel({
  error, stepsCompleted, stepsTotal, tokensIn, tokensOut, costUsd,
}: {
  error: string
  stepsCompleted: number
  stepsTotal: number
  tokensIn: number
  tokensOut: number
  costUsd: number
}) {
  const [showDetails, setShowDetails] = useState(false)
  const [copied, setCopied] = useState(false)
  const parsed = useMemo(() => parseLlmError(error), [error])

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(parsed.raw)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard API unavailable in non-secure contexts */ }
  }

  return (
    <div className="mt-4 p-4 bg-red-500/5 border border-red-500/20 rounded-lg">
      <div className="flex items-start gap-2 mb-3">
        <AlertTriangle size={16} className="text-red-400 mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-medium text-red-300">{parsed.title}</h3>
          <p className="text-sm text-sc-text-secondary mt-1 leading-relaxed">{parsed.body}</p>
        </div>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          onClick={onCopy}
          className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright inline-flex items-center gap-1"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? "Copied" : "Copy full error"}
        </button>
        <a href="/models" className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Open Models</a>
        <button
          onClick={() => setShowDetails((s) => !s)}
          className="text-xs text-red-300 hover:text-red-200 inline-flex items-center gap-1 ml-auto"
        >
          {showDetails ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {showDetails ? "Hide technical details" : "Show technical details"}
        </button>
      </div>
      {showDetails && (
        <pre className="mt-3 p-2 text-[11px] text-red-300/80 bg-sc-bg rounded border border-red-500/20 whitespace-pre-wrap break-all max-h-64 overflow-auto">
          {parsed.raw}
        </pre>
      )}
      <div className="text-xs text-sc-dim border-t border-red-500/10 pt-3 mt-3 space-y-1">
        <div>Completed {stepsCompleted} of {stepsTotal} steps before failing</div>
        <div>Used {tokensIn.toLocaleString()} input + {tokensOut.toLocaleString()} output tokens</div>
        <div>Cost: ${costUsd.toFixed(4)}</div>
      </div>
    </div>
  )
}

// Run-level header included in clipboard output of the Debug-trace
// Copy log button. Without this, a run that failed before the first
// step was persisted (e.g. JSON parse error on the planner's first
// LLM call) had nothing to copy - the previous handler iterated
// `steps` only and produced an empty string. Header always copied,
// step list appended below it when steps exist.
function buildRunCopyHeader(run: RunDetail): string {
  const lines: string[] = []
  lines.push(`Run ${run.id}`)
  lines.push(`Status: ${run.status}`)
  if (run.agent_slug) lines.push(`Agent: ${run.agent_name} (${run.agent_slug})`)
  if (run.active_model) lines.push(`Model: ${run.active_model}${run.any_fallback_used ? " (fallback used)" : ""}`)
  else if (run.requested_model) lines.push(`Model: ${run.requested_model} (requested)`)
  lines.push(`Tokens: ${run.tokens_in.toLocaleString()} in + ${run.tokens_out.toLocaleString()} out`)
  lines.push(`Cost: $${Number(run.cost_usd).toFixed(4)}`)
  lines.push(`Steps recorded: ${run.steps.length}${run.effective_max_iterations != null ? ` / ${run.effective_max_iterations}` : ""}`)
  if (run.error) lines.push(`Error: ${run.error}`)
  return lines.join("\n")
}

// v1.4.0 Phase F - parse the {summary, thought} envelope written by
// the runner. Pre-Phase-F rows store plain text; fall back to
// "first sentence or first 140 chars" so the timeline still renders.
function parseStepThought(raw: string | null): { summary: string; thought: string } {
  if (!raw) return { summary: "", thought: "" }
  // Try the structured envelope first.
  if (raw.startsWith("{") && raw.includes('"summary"')) {
    try {
      const obj = JSON.parse(raw) as { summary?: string; thought?: string }
      if (typeof obj.thought === "string") {
        return {
          summary: typeof obj.summary === "string" ? obj.summary : "",
          thought: obj.thought,
        }
      }
    } catch { /* fall through to plain text */ }
  }
  // Plain text fallback. Use the first sentence (or first ~140 chars) as a synthesized summary.
  const trimmed = raw.trim()
  const firstSentenceMatch = trimmed.match(/^[^.!?]{1,140}[.!?]/)
  const synthesized = firstSentenceMatch ? firstSentenceMatch[0] : trimmed.slice(0, 140)
  return { summary: synthesized, thought: trimmed }
}

const planItemIcons: Record<string, React.ReactNode> = {
  todo: <span className="w-3 h-3 rounded-full border border-sc-dim shrink-0" />,
  in_progress: <Loader2 size={12} className="text-yellow-400 animate-spin shrink-0" />,
  done: <CheckCircle2 size={12} className="text-green-400 shrink-0" />,
  failed: <XCircle size={12} className="text-red-400 shrink-0" />,
  skipped: <span className="w-3 h-3 rounded-full bg-sc-meta shrink-0" />,
}

// Per-step depth toggle preserved from previous UI - now lives inside
// the Debug view's toolbar instead of being the only display mode.
// v1.5 cleanup - Debug depth reduced to two modes ("off" removed).
// Local mirror of the union exported by components/agent/StepCard.
type StepViewMode = "summary" | "deep";

// (StepCard renderer + argSummary moved to components/agent/StepCard.tsx)


// v1.4.0 Phase F - distinct rendering for each Blocked sub-reason.
// Reasons come from BlockedReport.reason (Phases A.1 / A.6 / B / D / E).
const BLOCKED_REASON_META: Record<string, { icon: React.ReactNode; label: string; cta: string; tone: string }> = {
  action_loop: {
    icon: <Repeat size={16} className="text-orange-400" />,
    label: "Action loop",
    cta: "The agent retried the same tool with the same shape after the same error. Review the trace, then resume or cancel.",
    tone: "border-orange-500/40 bg-orange-500/5",
  },
  chain_loop: {
    icon: <Repeat size={16} className="text-orange-400" />,
    label: "Chain loop",
    cta: "Two consecutive steps had the same action signature. The agent isn't making progress.",
    tone: "border-orange-500/40 bg-orange-500/5",
  },
  semantic_loop: {
    icon: <BrainIcon size={16} className="text-purple-400" />,
    label: "Semantic loop",
    cta: "The last 3 reasoning blocks share high cosine similarity. The agent is rationalizing the same way repeatedly.",
    tone: "border-purple-500/40 bg-purple-500/5",
  },
  parse_loop: {
    icon: <FileWarning size={16} className="text-red-400" />,
    label: "Parse loop",
    cta: "Three consecutive responses failed JSON parse. Check for run-ons in the model's output.",
    tone: "border-red-500/40 bg-red-500/5",
  },
  capability_gap: {
    icon: <ShieldAlert size={16} className="text-amber-400" />,
    label: "Capability gap",
    cta: "The agent listed a tool that isn't granted. Grant the permission, replan without the tool, or abort.",
    tone: "border-amber-500/40 bg-amber-500/5",
  },
  constraint_violation: {
    icon: <Lock size={16} className="text-red-400" />,
    label: "Constraint violation",
    cta: "Plan generation violated a locked constraint after multiple retries. View the violation detail below.",
    tone: "border-red-500/40 bg-red-500/5",
  },
  stall_timeout: {
    icon: <Hourglass size={16} className="text-yellow-400" />,
    label: "Stall timeout",
    cta: "A phase exceeded its soft-timeout budget. The orphaned work was abandoned; you can resume or cancel.",
    tone: "border-yellow-500/40 bg-yellow-500/5",
  },
  tool_validation: {
    icon: <FileWarning size={16} className="text-amber-400" />,
    label: "Tool input needs your help",
    cta: "The agent tried to call a tool with missing or unverifiable arguments. Resume with a corrected query, skip this lookup, change the research direction, or cancel.",
    tone: "border-amber-500/40 bg-amber-500/5",
  },
  duration_cap: {
    icon: <Clock size={16} className="text-yellow-400" />,
    label: "Duration cap reached",
    cta: "The run hit its wall-clock budget. Extend the cap and resume, or stop the run here.",
    tone: "border-yellow-500/40 bg-yellow-500/5",
  },
  loop_detected: {
    icon: <Repeat size={16} className="text-orange-400" />,
    label: "Loop detected",
    cta: "Generic loop detection. See the report below for detail.",
    tone: "border-orange-500/40 bg-orange-500/5",
  },
  infra_error: {
    icon: <AlertTriangle size={16} className="text-red-400" />,
    label: "Infrastructure error",
    cta: "An infra-level failure (FK violation, DB transient) blocked the run.",
    tone: "border-red-500/40 bg-red-500/5",
  },
  other: {
    icon: <Ban size={16} className="text-sc-muted" />,
    label: "Blocked",
    cta: "The run was blocked. See the report below.",
    tone: "border-sc-dim/40 bg-sc-dim/5",
  },
};

function BlockedPanel({
  report,
  onResumeDuration,
  onCancel,
  isResuming,
  isCancelling,
}: {
  report: BlockedReport;
  onResumeDuration?: (extensionSeconds: number) => void;
  onCancel?: () => void;
  isResuming?: boolean;
  isCancelling?: boolean;
}) {
  const meta = BLOCKED_REASON_META[report.reason] ?? BLOCKED_REASON_META.other;
  const violations = report.metadata?.violations as Array<Record<string, unknown>> | undefined;
  const finalViolations = report.metadata?.final_violations as Array<Record<string, unknown>> | undefined;

  // v1.4.2 - duration_cap resume input. Default +30 minutes; user can
  // edit before clicking. UI bounds match server validation (5min-4hr).
  const [extendMinutes, setExtendMinutes] = useState(30);

  return (
    <div className={`p-4 border rounded-xl ${meta.tone}`}>
      <div className="flex items-center gap-2 mb-2">
        {meta.icon}
        <span className="text-sm font-medium text-sc-text-strong">{meta.label}</span>
        <span className="ml-auto text-[10px] text-sc-dim font-mono">reason={report.reason}</span>
      </div>
      <p className="text-sm text-sc-text-secondary mb-2">{report.summary}</p>
      <p className="text-xs text-sc-muted mb-3">{meta.cta}</p>
      {(report.phase || report.step !== undefined) && (
        <div className="text-[10px] text-sc-dim font-mono mb-2">
          {report.phase && <>phase={report.phase}{report.step !== undefined ? ", " : ""}</>}
          {report.step !== undefined && <>step={String(report.step)}</>}
        </div>
      )}
      {report.reason === "duration_cap" && onResumeDuration && (
        <div className="mt-3 pt-3 border-t border-yellow-500/20">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] text-sc-muted">Extend by</label>
            <input
              type="number"
              value={extendMinutes}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                if (Number.isFinite(n)) setExtendMinutes(Math.max(5, Math.min(240, n)));
              }}
              min={5}
              max={240}
              step={5}
              className="w-20 bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
            />
            <span className="text-[11px] text-sc-muted">minutes</span>
            <button
              onClick={() => onResumeDuration(extendMinutes * 60)}
              disabled={isResuming}
              className="ml-auto flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs bg-green-600 text-white hover:bg-green-500 disabled:opacity-50"
            >
              <Play size={12} /> {isResuming ? "Resuming..." : `Continue (+${extendMinutes} min)`}
            </button>
            {onCancel && (
              <button
                onClick={onCancel}
                disabled={isCancelling}
                className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs bg-red-600/10 text-red-400 hover:bg-red-600/20 disabled:opacity-50"
              >
                <X size={12} /> Stop
              </button>
            )}
          </div>
        </div>
      )}
      {finalViolations && finalViolations.length > 0 && (
        <div className="mt-3">
          <div className="text-[10px] text-sc-dim uppercase mb-1">Final violations</div>
          <ul className="text-xs text-sc-text-secondary space-y-1 list-disc pl-4">
            {finalViolations.map((v, i) => (
              <li key={i}>
                <span className="text-sc-muted">[{String(v.diagnosis)}]</span>{" "}
                <span className="font-mono">{String(v.constraint_verbatim ?? "?")}</span>
                {v.explanation != null && <span className="text-sc-muted"> - {String(v.explanation)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {violations && violations.length > 0 && !finalViolations && (
        <div className="mt-3">
          <div className="text-[10px] text-sc-dim uppercase mb-1">Violations</div>
          <ul className="text-xs text-sc-text-secondary space-y-1 list-disc pl-4">
            {violations.map((v, i) => (
              <li key={i}>
                <span className="text-sc-muted">[{String(v.kind ?? v.diagnosis)}]</span>{" "}
                <span className="font-mono">{String(v.tool ?? v.constraint_verbatim ?? "?")}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// v1.4.0 Phase F - Locked Constraints chips for the pinned header.
function ConstraintChips({ constraints }: { constraints: Constraint[] }) {
  if (constraints.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 mt-2">
      <span className="text-[10px] text-sc-dim uppercase tracking-wide">Locked constraints</span>
      {constraints.map((c, i) => (
        <span
          key={i}
          title={`${c.type} - ${c.rationale}`}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-sc-elevated border border-sc-border-strong text-sc-text-bright"
        >
          <Lock size={10} className="text-amber-400" />
          <span className="font-mono">{c.verbatim}</span>
          <span className="text-sc-dim">({c.type})</span>
        </span>
      ))}
    </div>
  );
}

/**
 * Active-elapsed timer (migration 062).
 *
 * Source of truth: backend's `active_elapsed_seconds`, refreshed every
 * 3s alongside the run query. Locally we tick a 1s counter ON TOP of
 * the backend value ONLY when the run is actively executing - paused,
 * awaiting_input, blocked, and terminal states all freeze.
 *
 * The legacy `(startedAt, completedAt)` signature is preserved as a
 * fallback for runs that pre-date migration 062 (their backend
 * response will have `active_elapsed_seconds === null`).
 */
function useElapsed(opts: {
  activeElapsedSeconds: number | null;
  isRunning: boolean;
  startedAt?: string | null;
  completedAt?: string | null;
  totalPausedSeconds?: number;
}): string {
  const { activeElapsedSeconds, isRunning, startedAt, completedAt, totalPausedSeconds } = opts
  // Local tick clock - only mounts an interval when actively running.
  // Paused/terminal states render the static base value with no
  // interval at all, so the displayed time can't drift upward.
  const [tickNow, setTickNow] = useState(() => Date.now())
  const baseAtRef = useRef<number>(Date.now())

  useEffect(() => {
    baseAtRef.current = Date.now()
    setTickNow(Date.now())
  }, [activeElapsedSeconds, isRunning])

  useEffect(() => {
    if (!isRunning) return
    const id = setInterval(() => setTickNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [isRunning])

  // Prefer the backend's pause-aware number when available.
  if (activeElapsedSeconds != null) {
    const localOffset = isRunning ? Math.floor((tickNow - baseAtRef.current) / 1000) : 0
    return formatElapsedSeconds(Math.max(0, activeElapsedSeconds + localOffset))
  }

  // Pre-migration-062 fallback. Best effort: subtract any total_paused
  // we know about; if we have no started_at, return blank.
  if (!startedAt) return ""
  const endMs = isRunning ? tickNow : completedAt ? new Date(completedAt).getTime() : tickNow
  const totalPausedMs = (totalPausedSeconds ?? 0) * 1000
  const ms = Math.max(0, endMs - new Date(startedAt).getTime() - totalPausedMs)
  return formatElapsedSeconds(Math.floor(ms / 1000))
}

function formatElapsedSeconds(secs: number): string {
  if (secs < 60) return `${secs}s`
  const mins = Math.floor(secs / 60)
  const remSecs = secs % 60
  if (mins < 60) return `${mins}m ${remSecs}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

export default function AgentRunDetail() {
  const { runId } = useParams<{ runId: string }>()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const bottomRef = useRef<HTMLDivElement>(null)
  // Top-level visibility mode: Simple is default; Workflow shows the
  // grouped milestone graph; Debug shows the raw step stream behind
  // filters. Persisted across page loads. The legacy off/summary/deep
  // toggle survives inside Debug view as the per-step depth control.
  type ViewMode = "simple" | "workflow" | "kanban" | "debug"
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    if (typeof window === "undefined") return "simple"
    const stored = window.localStorage.getItem("agentRunDetail.viewMode2")
    return (stored === "simple" || stored === "workflow" || stored === "kanban" || stored === "debug") ? stored : "simple"
  })
  const [stepDepth, setStepDepth] = useState<StepViewMode>(() => {
    if (typeof window === "undefined") return "summary"
    const stored = window.localStorage.getItem("agentRunDetail.stepDepth")
    // v1.5 migration: legacy "off" value (now removed) is silently
    // upgraded to "summary" so existing users see useful detail by
    // default instead of a header-only stream they didn't ask for.
    if (stored === "summary" || stored === "deep") return stored
    return "summary"
  })
  useEffect(() => {
    if (typeof window !== "undefined") {
      window.localStorage.setItem("agentRunDetail.viewMode2", viewMode)
      window.localStorage.setItem("agentRunDetail.stepDepth", stepDepth)
    }
  }, [viewMode, stepDepth])

  const isTerminal = (s: string) => ["completed", "failed", "cancelled"].includes(s)

  // Optimistic flag for the clarification submit. Flipped synchronously
  // on the AgentClarificationCard's onMutate hook (before the network
  // call) so blocked/paused styling clears within the same React tick
  // instead of waiting on the next 3s refetchInterval. Rolled back on
  // mutation failure so the card returns and the user can retry.
  const [pendingClarificationSubmit, setPendingClarificationSubmit] = useState(false)

  const { data: run, isLoading } = useQuery({
    queryKey: ["agent-run", runId],
    queryFn: () => apiFetch<RunDetail>(`/v1/agent-runs/${runId}`),
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status && isTerminal(status) ? false : 3000
    },
  })

  // Auto-clear the optimistic flag once the server confirms the run
  // is no longer awaiting clarification - covers the case where the
  // mutation's onSettled fires but the next poll lags by a tick.
  useEffect(() => {
    if (!pendingClarificationSubmit || !run) return
    const stillBlocked = run.task_lifecycle_phase === "blocked"
      || (run.task_error_details && (run.task_error_details as { blocked?: boolean }).blocked)
    if (!stillBlocked) setPendingClarificationSubmit(false)
  }, [run, pendingClarificationSubmit])

  const pauseMutation = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/pause`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  })

  const resumeMutation = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/resume`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  })

  const cancelMutation = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/cancel`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  })

  const continueMutation = useMutation({
    mutationFn: (opts: { steps?: number; cost?: number; duration_seconds?: number; message?: string }) => apiFetch(`/v1/agent-runs/${runId}/input`, {
      method: "POST",
      body: JSON.stringify({
        message: opts.message ?? "Continue working",
        ...(opts.steps !== undefined ? { extend_steps: opts.steps } : {}),
        ...(opts.cost !== undefined ? { extend_cost: opts.cost } : {}),
        ...(opts.duration_seconds !== undefined ? { extend_duration_seconds: opts.duration_seconds } : {}),
      }),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  })

  // v1.5 - clear a session auto-allow rule (single fingerprint or all).
  const clearAutoAllow = useMutation({
    mutationFn: (fingerprint: string | null) => apiFetch(`/v1/agent-runs/${runId}/auto-allow/clear`, {
      method: "POST",
      body: JSON.stringify(fingerprint ? { fingerprint } : {}),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
  })

  // v1.5 - single source of truth for "is this run actively running?"
  // Pre-fix used `run.status === "running"` strictly, which excluded
  // the brief "pending" window after resume - UX showed RUNNING in
  // the card label but the timer froze. Now both the page and the
  // transformer route through isRunningStatus / isPausedStatus so
  // every surface agrees.
  const isActivelyRunning = !!run && isRunningStatus({
    status: run.status,
    lifecycle_phase: run.task_lifecycle_phase,
  })
  // Optimistic running for the elapsed-counter tick. Resumes the 1Hz
  // local interval the moment the user clicks Submit, so the value
  // doesn't freeze for the 3s gap before the next poll arrives.
  const effectiveIsActivelyRunningForTick = isActivelyRunning || pendingClarificationSubmit
  const elapsed = useElapsed({
    activeElapsedSeconds: run?.active_elapsed_seconds ?? null,
    isRunning: effectiveIsActivelyRunningForTick,
    startedAt: run?.started_at ?? null,
    completedAt: run?.completed_at ?? null,
    totalPausedSeconds: run?.total_paused_seconds ?? 0,
  })

  // Auto-scroll to latest step
  useEffect(() => {
    if (run && !isTerminal(run.status)) {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" })
    }
  }, [run?.steps.length])

  // CRITICAL: every hook must run before any early return. The previous
  // version placed `useMemo(stepLabelLookup)` AFTER the `isLoading` early
  // return, so the first render registered N hooks and the second
  // registered N+1 - React error #310 (rendered more hooks than during
  // the previous render).
  //
  // Defensive .map over `run?.steps ?? []` keeps the hook callable in
  // both the loading state (run undefined) and the loaded state.
  // Models registry - used by ActiveModelChip to resolve provider +
  // local/api badge for the run's active model. Cached at the React
  // Query layer; cheap. Hook MUST run before any early return.
  const { data: modelsRegistryData } = useQuery({
    queryKey: ["models-registry-for-run-detail"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; provider?: string; tier?: string }> }>("/v1/models"),
  })
  const modelRegistry = modelsRegistryData?.models ?? []

  const stepLabelLookup = useMemo(() => {
    const m = new Map<string, string>()
    const steps = run?.steps ?? []
    for (const s of steps) {
      let label = ""
      if (s.phase === "think" && s.thought) {
        const decoded = parseStepThought(s.thought)
        label = decoded.summary || "Reasoning step"
      } else if (s.phase === "act" && s.action) {
        const tool = (s.action as { tool?: string }).tool
        label = tool ? `Called ${tool}` : "Action step"
      } else if (s.phase === "observe") {
        label = s.observation ? s.observation.slice(0, 80) : "Observation"
      } else if (s.phase === "replan") {
        label = "Re-planned"
      } else {
        label = s.phase
      }
      if (s.error) label = `${label} - failed`
      m.set(s.id, label)
    }
    return m
  }, [run?.steps])

  if (isLoading || !run) {
    return <div className="flex items-center justify-center h-96 text-sc-dim"><Loader2 size={24} className="animate-spin" /></div>
  }

  const progress = run.plan?.items ? (run.plan.items.filter((i) => i.status === "done").length / run.plan.items.length) * 100 : 0
  // Transform raw run → user-friendly view model for Simple/Workflow.
  const agentProgress = transformAgentProgress(run)

  // Sub-agent derivation for the Kanban view (no schema change yet -
  // each plan item maps to one sub-agent card with role + status +
  // dependency chain inferred from the data we already have).
  // Active plan item key is the first non-done item; drives the
  // "running"/"waiting" status bucket on the matching card.
  const activePlanItemKey = run.plan?.items.find((i) => i.status !== "done")?.key ?? null
  const subAgents = run.plan
    ? deriveSubAgents({
        planItems: run.plan.items,
        steps: run.steps,
        runStatus: run.status,
        blockerMessage: (run.task_error_details as { summary?: string } | null | undefined)?.summary ?? null,
        currentPlanItemKey: activePlanItemKey,
      })
    : []

  // v1.4.0 Phase F (guardrail #4) - drive UI state from
  // tasks.lifecycle_phase, not agent_runs.status. Phase D's preflight
  // and Phase E's loop detectors all flip the task to lifecycle_phase=
  // 'blocked' but the agent_runs.status column may lag. The dashboard
  // reflects ground truth.
  const blockedReport = run.task_error_details && run.task_error_details.blocked
    ? (run.task_error_details as BlockedReport)
    : null;
  const isBlocked = run.task_lifecycle_phase === "blocked" || blockedReport !== null;
  const constraints = run.context?.constraints ?? [];

  // Clarification questions (v1.5 human-in-loop). The runner writes
  // these to context.clarification_questions when it pauses on the
  // awaiting_clarification gate. Cast through unknown - RunDetail's
  // context type is intentionally loose ([key: string]: unknown).
  const clarificationQuestions = run.context?.clarification_questions as
    Array<{ key: string; prompt: string; recommended: string; options: Array<{ id: string; label: string; detail?: string }> }>
    | undefined;
  const clarificationReason = (run.context?.clarification_reason as string | null | undefined) ?? null;
  const clarificationInRun = run.context?.clarification_in_run === true;
  const isClarifying = blockedReport?.reason === "awaiting_clarification"
    && Array.isArray(clarificationQuestions) && clarificationQuestions.length > 0;

  // v1.5 - session auto-allow rules. When the user clicked "Always
  // allow for this agent session" on a prior pause, the rule lives
  // here. Surface a calm badge above the views with a Clear button.
  type SessionAutoAllowDisplay = {
    fingerprint: string; selected_option_label: string; tool_name: string | null;
    question_type: string; custom_text?: string;
  };
  const sessionAutoAllows = (Array.isArray(run.context?.session_auto_allows)
    ? run.context!.session_auto_allows as SessionAutoAllowDisplay[]
    : []);

  // Effective per-run caps (migration 061). The route already computes
  // these against per-run override → agent default → +extension, so we
  // just forward them to the card.
  const effectiveCaps = {
    maxIterations: run.effective_max_iterations,
    maxCostUsd: run.effective_max_cost_usd,
    maxDurationSeconds: run.max_duration_seconds,
  };

  // Detect WHICH cap stopped the run so we can render a clear
  // "Stopped because…" line. Order: explicit duration_cap blocked
  // report wins; otherwise infer from current_step / cost_usd vs the
  // effective caps for awaiting_input runs (the runner pauses on
  // step/cost via askUser, so awaiting_input + step≥cap == stopped on
  // steps).
  // v1.5 - single source of truth: the page, the transformer, and the
  // card all derive paused/running from the same helpers. Pending and
  // every other RUNNING_STATUSES entry are NOT paused - that closes
  // the post-resume "RUNNING label + frozen amber timer" mismatch.
  const isPausedForUI = isPausedStatus({
    status: run.status,
    lifecycle_phase: run.task_lifecycle_phase,
  });

  // Optimistic overlay. While the user's clarification submit is in
  // flight (or the next poll hasn't returned yet), present the run as
  // if it were already running so blocked/paused styling clears within
  // the same React tick. Every UI element below that previously read
  // isBlocked / isClarifying / isPausedForUI / isActivelyRunning /
  // agentProgress.{status,blockerMessage} reads the effective version.
  const effectiveIsBlocked = isBlocked && !pendingClarificationSubmit;
  const effectiveIsClarifying = isClarifying && !pendingClarificationSubmit;
  const effectiveIsPausedForUI = isPausedForUI && !pendingClarificationSubmit;
  const effectiveIsActivelyRunning = isActivelyRunning || pendingClarificationSubmit;
  // Override the progress view-model's status + blockerMessage so
  // AgentRunCard's STATUS_TONE selector picks the running palette
  // and the inner amber warning banner unmounts. Identity-preserving
  // when not pending, so AgentRunCard memoization (if any) holds.
  const effectiveAgentProgress = pendingClarificationSubmit
    ? { ...agentProgress, status: "running" as const, blockerMessage: null }
    : agentProgress;

  let capStopReason: "steps" | "cost" | "time" | null = null;
  if (blockedReport?.reason === "duration_cap") capStopReason = "time";
  else if (run.status === "awaiting_input") {
    if (run.effective_max_iterations != null && run.current_step >= run.effective_max_iterations) capStopReason = "steps";
    else if (run.effective_max_cost_usd != null && Number(run.cost_usd) >= run.effective_max_cost_usd) capStopReason = "cost";
  }

  // Five distinct render states: executing | completed | awaiting_input | blocked | failed
  // (paused folds into awaiting_input visually). Drive from lifecycle_phase
  // when present, else fall back to agent_runs.status.
  const displayStatus = effectiveIsBlocked ? "blocked"
    : run.task_lifecycle_phase === "deliver" || run.status === "completed" ? "completed"
    : run.status === "failed" ? "failed"
    : pendingClarificationSubmit ? "executing"
    : run.status === "awaiting_input" || run.status === "paused" ? "awaiting_input"
    : "executing";

  return (
    <div className="max-w-6xl">
      {/* Pinned header - Phase F */}
      <div className="flex items-center gap-3 mb-2">
        <button onClick={() => navigate("/agents")} className="p-1.5 text-sc-dim hover:text-white"><ArrowLeft size={18} /></button>
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-1">
            <h1 className="text-xl font-bold text-white">{run.agent_name}</h1>
            <span className={`text-xs px-2 py-0.5 rounded-full ${
              displayStatus === "executing" ? "bg-yellow-500/20 text-yellow-400" :
              displayStatus === "completed" ? "bg-green-500/20 text-green-400" :
              displayStatus === "failed" ? "bg-red-500/20 text-red-400" :
              displayStatus === "awaiting_input" ? "bg-purple-500/20 text-purple-400" :
              displayStatus === "blocked" ? "bg-amber-500/20 text-amber-400" :
              "bg-sc-border-strong text-sc-muted"
            }`}>
              {displayStatus === "executing" && <Loader2 size={10} className="inline animate-spin mr-1" />}
              {displayStatus === "blocked" && <AlertTriangle size={10} className="inline mr-1" />}
              {displayStatus}
            </span>
          </div>
          <p className="text-sm text-sc-muted">{run.goal}</p>
          <ConstraintChips constraints={constraints} />
        </div>
        <div className="flex items-center gap-2">
          {run.status === "running" && (
            <button onClick={() => pauseMutation.mutate()} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-sm bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong">
              <Pause size={14} /> Pause
            </button>
          )}
          {run.status === "paused" && (
            <button onClick={() => resumeMutation.mutate()} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover">
              <Play size={14} /> Resume
            </button>
          )}
          {!isTerminal(run.status) && (
            <button onClick={() => cancelMutation.mutate()} className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-sm bg-red-600/10 text-red-400 hover:bg-red-600/20">
              <X size={14} /> Cancel
            </button>
          )}
        </div>
      </div>

      {/* v1.5 - session auto-allow badges. One row per active rule
          with a Clear button. Only renders when at least one rule
          exists, so the page is calm in the common case. */}
      {sessionAutoAllows.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 px-3 py-2 rounded-lg bg-emerald-500/5 border border-emerald-500/20">
          <span className="text-[10px] uppercase tracking-wider text-emerald-300 font-medium">Session auto-allow active</span>
          {sessionAutoAllows.map((r) => (
            <span key={r.fingerprint} className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-200">
              <span className="font-mono text-emerald-400">{r.tool_name ?? r.question_type}</span>
              <span className="text-emerald-300/70">→</span>
              <span>{r.selected_option_label}</span>
              <button
                onClick={() => clearAutoAllow.mutate(r.fingerprint)}
                disabled={clearAutoAllow.isPending}
                title="Stop auto-applying this choice"
                className="ml-1 text-emerald-400/60 hover:text-emerald-200 disabled:opacity-50"
              >
                ×
              </button>
            </span>
          ))}
          {sessionAutoAllows.length > 1 && (
            <button
              onClick={() => clearAutoAllow.mutate(null)}
              disabled={clearAutoAllow.isPending}
              className="ml-auto text-[10px] text-emerald-300/70 hover:text-emerald-200"
            >
              Clear all
            </button>
          )}
        </div>
      )}

      {/* Segmented control: Simple | Workflow | Kanban | Debug */}
      <div className="mb-4 flex items-center justify-between">
        <div className="inline-flex rounded-xl border border-sc-border bg-sc-surface/60 p-1 text-xs">
          {([
            { key: "simple",   label: "Simple",   icon: Sparkles },
            { key: "workflow", label: "Workflow", icon: NetworkIcon },
            { key: "kanban",   label: "Kanban",   icon: LayersIcon },
            { key: "debug",    label: "Debug",    icon: BugIcon },
          ] as const).map((opt) => {
            const Ico = opt.icon
            const active = viewMode === opt.key
            return (
              <button key={opt.key} onClick={() => setViewMode(opt.key)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-colors ${
                  active ? "bg-sc-elevated text-white shadow-sm" : "text-sc-muted hover:text-sc-text-bright"
                }`}>
                <Ico size={12} /> {opt.label}
              </button>
            )
          })}
        </div>
        {/* Quick metrics chip - visible across all views */}
        <div className="hidden md:flex items-center gap-3 text-[11px] text-sc-dim">
          <ActiveModelChip
            requestedModel={run.requested_model}
            activeModel={run.active_model}
            modelsUsed={run.models_used}
            anyFallbackUsed={run.any_fallback_used}
            models={modelRegistry}
            compact
          />
          <span className={`inline-flex items-center gap-1 ${effectiveIsPausedForUI ? "text-amber-300" : ""}`} aria-live="off">
            <Clock size={11} /> {elapsed}
            {effectiveIsPausedForUI && <span className="text-[9px] uppercase tracking-wider">paused</span>}
          </span>
          <span>·</span>
          <span>{run.current_step} steps</span>
          <span>·</span>
          <span>${Number(run.cost_usd).toFixed(4)}</span>
        </div>
      </div>

      {/* Simple view - premium card */}
      {viewMode === "simple" && (
        <div className="space-y-4">
          <AgentRunCard
            agentName={run.agent_name}
            taskTitle={run.goal}
            progress={effectiveAgentProgress}
            caps={effectiveCaps}
            capStopReason={capStopReason}
            liveElapsed={elapsed}
            isPaused={effectiveIsPausedForUI}
          />

          {/* Mandatory clarification gate (v1.5). Renders BEFORE
              any other awaiting_input UX so the user sees the
              question card instead of the generic "extend by N
              steps" panel. Unmounts immediately on optimistic
              submit so the user sees instant confirmation. */}
          {blockedReport?.reason === "awaiting_clarification" && Array.isArray(clarificationQuestions) && clarificationQuestions.length > 0 && !pendingClarificationSubmit && (
            <AgentClarificationCard
              runId={run.id}
              questions={clarificationQuestions}
              reason={clarificationReason}
              inRun={clarificationInRun}
              onSubmitStart={() => setPendingClarificationSubmit(true)}
              onSubmitSettled={(success) => { if (!success) setPendingClarificationSubmit(false) }}
            />
          )}

          {/* v1.5 - dedicated step-cap extension panel. Replaces the
              bundled "Continue (+30 steps, +$3)" generic prompt for
              the steps-cap case. Quick +10/+25/+50, custom amount,
              Stop. POSTs extend_steps via the existing /input
              endpoint; runner stacks the extension on top of the
              existing per-run cap. Same panel rendered in Workflow
              and Kanban below for parity. */}
          {capStopReason === "steps" && run.effective_max_iterations != null && (
            <StepExtensionPanel
              currentStep={run.current_step}
              currentCap={run.effective_max_iterations}
              onExtend={(extra) => continueMutation.mutate({ steps: extra })}
              onCancel={() => cancelMutation.mutate()}
              isExtending={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}

          {/* Generic awaiting_input prompt - kept for the cost/other
              awaiting_input cases, but hidden when the dedicated
              step or duration panels handle the situation. */}
          {run.status === "awaiting_input"
            && capStopReason !== "steps"
            && blockedReport?.reason !== "duration_cap"
            && blockedReport?.reason !== "awaiting_clarification" && (
            <div className="p-4 bg-yellow-500/5 border border-yellow-500/20 rounded-xl">
              <div className="flex items-center gap-2 mb-3">
                <Pause size={16} className="text-yellow-400" />
                <span className="text-sm font-medium text-yellow-400">Agent paused</span>
              </div>
              <p className="text-sm text-sc-text-secondary mb-4">
                {run.steps.length > 0 && run.steps[run.steps.length - 1]?.observation
                  ? run.steps[run.steps.length - 1].observation
                  : "The agent needs your input to continue."}
              </p>
              <div className="flex flex-wrap gap-2">
                <button onClick={() => continueMutation.mutate({ steps: 30, cost: 3 })} disabled={continueMutation.isPending}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-green-600 text-white hover:bg-green-500 disabled:opacity-50">
                  <Play size={14} /> {continueMutation.isPending ? "Resuming..." : "Continue (+30 steps, +$3)"}
                </button>
                <button onClick={() => continueMutation.mutate({ steps: 10, cost: 1 })} disabled={continueMutation.isPending}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-sc-border-strong text-sc-text-bright hover:bg-sc-meta disabled:opacity-50">
                  <Play size={14} /> Small extension (+10 steps, +$1)
                </button>
                <button onClick={() => cancelMutation.mutate()} disabled={cancelMutation.isPending}
                  className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-red-600/10 text-red-400 hover:bg-red-600/20 disabled:opacity-50">
                  <X size={14} /> Stop here
                </button>
              </div>
            </div>
          )}

          {/* BlockedPanel - skip when clarification is active to
              avoid stacking two attention cards on the user. */}
          {blockedReport && blockedReport.reason !== "awaiting_clarification" && (
            <BlockedPanel
              report={blockedReport}
              onResumeDuration={
                blockedReport.reason === "duration_cap"
                  ? (extensionSeconds) => continueMutation.mutate({
                      duration_seconds: extensionSeconds,
                      message: `Continue (+${Math.round(extensionSeconds / 60)} minutes)`,
                    })
                  : undefined
              }
              onCancel={blockedReport.reason === "duration_cap" ? () => cancelMutation.mutate() : undefined}
              isResuming={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}

          {run.result && (
            <div className="p-5 bg-emerald-500/5 border border-emerald-500/20 rounded-2xl">
              <h3 className="text-sm font-medium text-emerald-300 mb-2 flex items-center gap-1.5">
                <CheckCircle2 size={14} /> Result
              </h3>
              <div className="text-sm text-sc-text-secondary whitespace-pre-wrap leading-relaxed">{run.result}</div>
            </div>
          )}
        </div>
      )}

      {/* Workflow view - node-based milestones. AgentRunCard removed
          here: it duplicated content the Workflow itself shows and
          ate vertical space. The top header (agent name + prompt) and
          the always-visible quick-metrics chip (model + timer +
          steps + cost) already carry the run context across views. */}
      {viewMode === "workflow" && (
        <div className="space-y-4">
          {/* Step-cap extension panel - same as Simple view, so the
              user doesn't have to switch tabs to extend the cap. */}
          {capStopReason === "steps" && run.effective_max_iterations != null && (
            <StepExtensionPanel
              currentStep={run.current_step}
              currentCap={run.effective_max_iterations}
              onExtend={(extra) => continueMutation.mutate({ steps: extra })}
              onCancel={() => cancelMutation.mutate()}
              isExtending={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}
          {effectiveIsClarifying && Array.isArray(clarificationQuestions) && clarificationQuestions.length > 0 && (
            <AgentClarificationCard
              runId={run.id}
              questions={clarificationQuestions}
              reason={clarificationReason}
              inRun={clarificationInRun}
              onSubmitStart={() => setPendingClarificationSubmit(true)}
              onSubmitSettled={(success) => { if (!success) setPendingClarificationSubmit(false) }}
            />
          )}
          <AgentWorkflowGraph
            milestones={[...agentProgress.completedMilestones, ...(agentProgress.currentMilestone ? [agentProgress.currentMilestone] : [])]}
            upcoming={agentProgress.upcomingMilestones}
            currentMilestone={agentProgress.currentMilestone}
            resolveStepLabel={(id) => stepLabelLookup.get(id) ?? id.slice(0, 8)}
            decisionLabel={effectiveIsClarifying
              ? (clarificationInRun ? "Pausing for in-run clarification" : "Pausing for pre-research clarification")
              : null}
          />

          {/* Plan checklist remains visible alongside the workflow for runs with explicit plans */}
          {run.plan && run.plan.items.length > 0 && (
            <div className="p-5 bg-sc-surface/60 border border-sc-border rounded-2xl">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-medium text-sc-text-bright">Plan checklist</h3>
                <span className="text-[10px] text-sc-dim">{Math.round(progress)}% complete</span>
              </div>
              <div className="space-y-2">
                {run.plan.items.map((item) => (
                  <div key={item.key} className="flex items-start gap-2">
                    {planItemIcons[item.status] ?? planItemIcons.todo}
                    <div className="flex-1 min-w-0">
                      <p className={`text-xs ${item.status === "done" ? "text-sc-dim line-through" : "text-sc-text-secondary"}`}>{item.description}</p>
                      {item.result && <p className="text-[10px] text-sc-meta mt-0.5 line-clamp-1">{item.result}</p>}
                    </div>
                  </div>
                ))}
              </div>
              <div className="mt-3 h-1 bg-sc-elevated rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500 rounded-full transition-all duration-500" style={{ width: `${progress}%` }} />
              </div>
            </div>
          )}

          {blockedReport && (
            <BlockedPanel
              report={blockedReport}
              onResumeDuration={
                blockedReport.reason === "duration_cap"
                  ? (s) => continueMutation.mutate({ duration_seconds: s, message: `Continue (+${Math.round(s / 60)} minutes)` })
                  : undefined
              }
              onCancel={blockedReport.reason === "duration_cap" ? () => cancelMutation.mutate() : undefined}
              isResuming={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}

          {run.result && (
            <div className="p-5 bg-emerald-500/5 border border-emerald-500/20 rounded-2xl">
              <h3 className="text-sm font-medium text-emerald-300 mb-2 flex items-center gap-1.5">
                <CheckCircle2 size={14} /> Result
              </h3>
              <div className="text-sm text-sc-text-secondary whitespace-pre-wrap leading-relaxed">{run.result}</div>
            </div>
          )}
        </div>
      )}

      {/* Kanban view - sub-agent board with dependency arrows.
          AgentRunCard removed here for the same reason as Workflow:
          the board IS the view; duplicating the Simple-style
          preview just pushed cards below the fold. */}
      {viewMode === "kanban" && (
        <div className="space-y-4">
          {/* Step-cap extension panel - same as Simple/Workflow. */}
          {capStopReason === "steps" && run.effective_max_iterations != null && (
            <StepExtensionPanel
              currentStep={run.current_step}
              currentCap={run.effective_max_iterations}
              onExtend={(extra) => continueMutation.mutate({ steps: extra })}
              onCancel={() => cancelMutation.mutate()}
              isExtending={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}
          {effectiveIsClarifying && Array.isArray(clarificationQuestions) && clarificationQuestions.length > 0 && (
            <AgentClarificationCard
              runId={run.id}
              questions={clarificationQuestions}
              reason={clarificationReason}
              inRun={clarificationInRun}
              onSubmitStart={() => setPendingClarificationSubmit(true)}
              onSubmitSettled={(success) => { if (!success) setPendingClarificationSubmit(false) }}
            />
          )}
          <AgentKanbanBoard
            subAgents={subAgents}
            resolveStepLabel={(id) => stepLabelLookup.get(id) ?? id.slice(0, 8)}
          />
          {blockedReport && blockedReport.reason !== "awaiting_clarification" && (
            <BlockedPanel
              report={blockedReport}
              onResumeDuration={
                blockedReport.reason === "duration_cap"
                  ? (s) => continueMutation.mutate({ duration_seconds: s, message: `Continue (+${Math.round(s / 60)} minutes)` })
                  : undefined
              }
              onCancel={blockedReport.reason === "duration_cap" ? () => cancelMutation.mutate() : undefined}
              isResuming={continueMutation.isPending}
              isCancelling={cancelMutation.isPending}
            />
          )}
          {run.result && (
            <div className="p-5 bg-emerald-500/5 border border-emerald-500/20 rounded-2xl">
              <h3 className="text-sm font-medium text-emerald-300 mb-2 flex items-center gap-1.5">
                <CheckCircle2 size={14} /> Result
              </h3>
              <div className="text-sm text-sc-text-secondary whitespace-pre-wrap leading-relaxed">{run.result}</div>
            </div>
          )}
        </div>
      )}

      {/* Debug view - full step stream behind filters */}
      {viewMode === "debug" && (
        <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
          <div className="lg:col-span-3">
            <AgentDebugTrace
              steps={run.steps}
              stepViewMode={stepDepth}
              onStepViewModeChange={setStepDepth}
              copyHeader={buildRunCopyHeader(run)}
            />
            {run.status === "running" && (
              <div className="mt-3 flex gap-3">
                <div className="flex flex-col items-center">
                  <div className="w-2 h-2 rounded-full mt-1.5 bg-yellow-400 animate-pulse" />
                </div>
                <div className="text-sm text-sc-dim flex items-center gap-2">
                  <Loader2 size={12} className="animate-spin" /> Thinking...
                </div>
              </div>
            )}
            {run.status === "awaiting_input" && blockedReport?.reason !== "duration_cap" && (
              <div className="mt-4 p-4 bg-yellow-500/5 border border-yellow-500/20 rounded-xl">
                <div className="flex items-center gap-2 mb-3">
                  <Pause size={16} className="text-yellow-400" />
                  <span className="text-sm font-medium text-yellow-400">Agent paused</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => continueMutation.mutate({ steps: 30, cost: 3 })} disabled={continueMutation.isPending}
                    className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs bg-green-600 text-white hover:bg-green-500 disabled:opacity-50">
                    <Play size={12} /> Continue (+30, +$3)
                  </button>
                  <button onClick={() => cancelMutation.mutate()}
                    className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs bg-red-600/10 text-red-400 hover:bg-red-600/20">
                    <X size={12} /> Stop
                  </button>
                </div>
              </div>
            )}
            {blockedReport && (
              <div className="mt-4">
                <BlockedPanel
                  report={blockedReport}
                  onResumeDuration={
                    blockedReport.reason === "duration_cap"
                      ? (s) => continueMutation.mutate({ duration_seconds: s, message: `Continue (+${Math.round(s / 60)} minutes)` })
                      : undefined
                  }
                  onCancel={blockedReport.reason === "duration_cap" ? () => cancelMutation.mutate() : undefined}
                  isResuming={continueMutation.isPending}
                  isCancelling={cancelMutation.isPending}
                />
              </div>
            )}
            {run.result && (
              <div className="mt-4 p-4 bg-green-500/5 border border-green-500/20 rounded-lg">
                <h3 className="text-sm font-medium text-green-400 mb-2">Result</h3>
                <div className="text-sm text-sc-text-secondary whitespace-pre-wrap">{run.result}</div>
              </div>
            )}
            {run.error && !blockedReport && (
              <RunErrorPanel
                error={run.error}
                stepsCompleted={run.steps.filter((s) => s.status === "completed").length}
                stepsTotal={run.steps.length}
                tokensIn={run.tokens_in}
                tokensOut={run.tokens_out}
                costUsd={Number(run.cost_usd)}
              />
            )}
            <div ref={bottomRef} />
          </div>

          <div className="lg:col-span-2 space-y-6">
            {run.plan && (
              <div className="p-4 bg-sc-surface border border-sc-border rounded-xl">
                <h3 className="text-sm font-medium text-sc-text-secondary mb-3">Plan</h3>
                <div className="space-y-2">
                  {run.plan.items.map((item) => (
                    <div key={item.key} className="flex items-start gap-2">
                      {planItemIcons[item.status] ?? planItemIcons.todo}
                      <div className="flex-1 min-w-0">
                        <p className={`text-xs ${item.status === "done" ? "text-sc-muted line-through" : "text-sc-text-secondary"}`}>{item.description}</p>
                        {item.result && <p className="text-[10px] text-sc-meta mt-0.5 line-clamp-1">{item.result}</p>}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="mt-3 h-1.5 bg-sc-elevated rounded-full overflow-hidden">
                  <div className="h-full bg-green-500 rounded-full transition-all duration-500" style={{ width: `${progress}%` }} />
                </div>
                <div className="text-[10px] text-sc-meta mt-1">{Math.round(progress)}% complete</div>
              </div>
            )}

            <div className="p-4 bg-sc-surface border border-sc-border rounded-xl">
              <h3 className="text-sm font-medium text-sc-text-secondary mb-3">Metrics</h3>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] text-sc-dim uppercase">Steps</div>
                  <div className="text-lg font-bold text-white">
                    {run.current_step}
                    {run.effective_max_iterations != null && (
                      <span className="text-xs font-normal text-sc-dim"> / {run.effective_max_iterations}</span>
                    )}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-sc-dim uppercase">Cost</div>
                  <div className="text-lg font-bold text-white">
                    ${Number(run.cost_usd).toFixed(4)}
                    {run.effective_max_cost_usd != null && (
                      <span className="text-xs font-normal text-sc-dim"> / ${run.effective_max_cost_usd.toFixed(2)}</span>
                    )}
                  </div>
                </div>
                {/* v1.5 - single Tokens tile (was split In/Out). Tooltip
                    surfaces the breakdown for Debug-View depth. */}
                <div title={`${run.tokens_in.toLocaleString()} input + ${run.tokens_out.toLocaleString()} output`}>
                  <div className="text-[10px] text-sc-dim uppercase">Tokens</div>
                  <div className="text-lg font-bold text-white">{(run.tokens_in + run.tokens_out).toLocaleString()}</div>
                </div>
              </div>
              {run.context?.project_dir && (() => {
                const projDir = run.context.project_dir as string
                const projSlug = (projDir.split("/").pop() ?? "").trim()
                // If this run wrote any previewable artifacts (html /
                // md / svg via file_write), surface a deep-link to
                // Canvas. Default to the first .html the agent wrote.
                const writtenHtml = run.steps
                  .filter((s) => s.phase === "act" && s.action && typeof s.action === "object")
                  .map((s) => s.action as { tool?: string; args?: { path?: string } })
                  .find((a) => a.tool === "file_write" && typeof a.args?.path === "string"
                          && /\.(html?|md|svg)$/i.test(a.args.path))
                return (
                  <div className="mt-3 p-2 bg-sc-elevated rounded-lg">
                    <div className="text-[10px] text-sc-dim mb-0.5">Project Directory</div>
                    <div className="text-xs text-sc-text-secondary font-mono truncate" title={projDir}>{run.context.project_name ?? projDir}</div>
                    {projSlug && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        <a
                          href={writtenHtml?.args?.path
                            ? `/canvas?project=${encodeURIComponent(projSlug)}&path=${encodeURIComponent(writtenHtml.args.path)}`
                            : `/canvas?project=${encodeURIComponent(projSlug)}`}
                          className="inline-flex items-center gap-1 text-[10px] px-2 py-0.5 rounded bg-sc-sand/15 border border-sc-sand/30 text-sc-sand hover:bg-sc-sand/25"
                          title={writtenHtml ? `Open ${writtenHtml.args!.path} in Canvas` : "Browse this project in Canvas"}
                        >
                          Open in Canvas →
                        </a>
                      </div>
                    )}
                  </div>
                )
              })()}
              {run.started_at && (
                <div className="mt-3 space-y-1">
                  <div className="text-xs text-sc-dim flex items-center gap-1">
                    <Clock size={10} /> Started {formatDateTime(run.started_at)}
                    {run.completed_at && <> &middot; Ended {formatTime(run.completed_at)}</>}
                  </div>
                  {elapsed && (
                    <div className={`text-sm font-mono flex items-center gap-1.5 ${effectiveIsPausedForUI ? "text-amber-300" : "text-white"}`} aria-live="off">
                      <Clock size={12} className={effectiveIsPausedForUI ? "text-amber-400" : effectiveIsActivelyRunning ? "text-sc-accent" : "text-sc-dim"} />
                      {elapsed}
                      {effectiveIsPausedForUI && <span className="text-[10px] uppercase tracking-wider text-amber-400/80">paused</span>}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
