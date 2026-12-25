import { useState, useCallback, useMemo } from "react"
import { useParams, Link } from "react-router-dom"
import { useTask } from "../hooks/useTasks"
import type { TaskDetail as TaskDetailType } from "../types/api"
import { useWebSocket } from "../hooks/useWebSocket"
import { useQueryClient, useQuery } from "@tanstack/react-query"
import SubtaskGraph from "../components/SubtaskGraph"
import ApprovalBanner from "../components/ApprovalBanner"
import TraceTimeline from "../components/TraceTimeline"
import { ArrowLeft } from "../components/lucide"
import { apiFetch } from "../lib/api"
import PlanCard from "../components/lifecycle/PlanCard"
import TodoList from "../components/lifecycle/TodoList"
import ActivityFeed from "../components/lifecycle/ActivityFeed"
import PermissionPrompt from "../components/lifecycle/PermissionPrompt"
import type {
  PlanCardData, TodoItem, ActivityEntry, TrustPromptPayload,
} from "../components/lifecycle/types"

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    completed: "bg-green-500/20 text-green-400", executing: "bg-yellow-500/20 text-yellow-400",
    planning: "bg-sc-accent/20 text-sc-accent", failed: "bg-red-500/20 text-red-400",
    awaiting_input: "bg-purple-500/20 text-purple-400",
  }
  return <span className={`px-2 py-0.5 rounded text-xs font-medium ${colors[status] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{status}</span>
}

export default function TaskDetail() {
  const { id } = useParams<{ id: string }>()
  const { data, isLoading } = useTask(id ?? "")
  const qc = useQueryClient()
  const [subtaskStates, setSubtaskStates] = useState<Record<string, string>>({})
  const [activity, setActivity] = useState<ActivityEntry[]>([])
  const [trustPrompt, setTrustPrompt] = useState<TrustPromptPayload | null>(null)
  const [phase, setPhase] = useState<string | null>(null)

  // Plan Card lookup - fires only when the task's lifecycle_phase
  // suggests one might exist. The route returns 404 when there's no
  // plan_cards row, which the query swallows silently.
  const { data: planCardData } = useQuery({
    queryKey: ["plan-card", id],
    queryFn: () => apiFetch<{ plan_card: PlanCardData; history: PlanCardData[] }>(`/v1/tasks/${id}/plan-card`),
    enabled: !!id,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const currentPlanCard = planCardData?.plan_card

  const handleWsEvent = useCallback((ev: { type: string; task_id: string; data: Record<string, unknown>; timestamp: string }) => {
    if (ev.task_id !== id) return
    // Existing handlers
    if (ev.type === "subtask_update") {
      setSubtaskStates((prev) => ({ ...prev, [ev.data.subtask_key as string]: ev.data.status as string }))
      // Add an activity-feed entry per subtask transition.
      setActivity((prev) => [...prev, {
        id: `${ev.timestamp}-${ev.data.subtask_key}`,
        timestamp: ev.timestamp,
        agent: String(ev.data.subtask_key ?? "subtask"),
        action: `→ ${ev.data.status}`,
        level: ev.data.status === "failed" ? "error" : "info",
      }])
    }
    if (ev.type === "task_complete" || ev.type === "task_failed" || ev.type === "task_update") {
      qc.invalidateQueries({ queryKey: ["task", id] })
    }
    // Chapter 30 events
    if (ev.type === "task_phase_changed") {
      setPhase(String(ev.data.newPhase))
      qc.invalidateQueries({ queryKey: ["task", id] })
      qc.invalidateQueries({ queryKey: ["plan-card", id] })
    }
    if (ev.type === "plan_card_ready") {
      qc.invalidateQueries({ queryKey: ["plan-card", id] })
    }
    if (ev.type === "todo_updated") {
      qc.invalidateQueries({ queryKey: ["task", id] })
    }
    if (ev.type === "activity_entry") {
      const entry = ev.data as Partial<ActivityEntry> & { id?: string }
      setActivity((prev) => [...prev, {
        id: entry.id ?? `${ev.timestamp}-${prev.length}`,
        timestamp: ev.timestamp,
        agent: entry.agent ?? "system",
        action: entry.action ?? "",
        duration_ms: entry.duration_ms,
        cost_usd: entry.cost_usd,
        level: entry.level ?? "info",
      }])
    }
    if (ev.type === "trust_prompt_required") {
      const d = ev.data as Partial<TrustPromptPayload>
      setTrustPrompt({
        taskId: ev.task_id,
        callDescription: d.callDescription ?? "Pending call",
        scopeButtons: d.scopeButtons,
        hardLimitTier: d.hardLimitTier,
      })
    }
  }, [id, qc])

  useWebSocket(handleWsEvent)

  if (isLoading || !data) return <p className="text-sc-dim">Loading...</p>

  const task = data as TaskDetailType
  interface SubtaskData { key: string; description: string; assistant_slug: string; status: string; output: string | null; depends_on: string[]; latency_ms: number | null }
  const subtasks: SubtaskData[] = ((task.subtasks as SubtaskData[]) ?? []).map((s) => ({
    ...s,
    status: subtaskStates[s.key] ?? s.status,
  }))
  const plan = task.plan as { reasoning: string; subtasks: unknown[] } | null
  const approvalRaw = task.approval_pending as Record<string, unknown> | null
  const approval = approvalRaw ? { id: String(approvalRaw.id), tier: Number(approvalRaw.tier), category: String(approvalRaw.category), summary: String(approvalRaw.summary), pin_required: Boolean(approvalRaw.pin_required) } : null

  // Build the live Todo view from subtasks, mirroring the Chapter 30
  // grouping rule (parallel jobs share a depends_on signature → one
  // visually-emphasized node).
  const todoSteps = useMemo<TodoItem[]>(() => {
    return subtasks.map((s) => {
      const status: TodoItem["status"] =
        s.status === "completed" ? "completed" :
        s.status === "executing" || s.status === "running" || s.status === "in_progress" ? "in_progress" :
        s.status === "failed" ? "failed" : "pending"
      const sig = (s.depends_on ?? []).slice().sort().join(",")
      return {
        id: s.key,
        description: s.description,
        agent_type: s.assistant_slug,
        status,
        parallel_group: sig || undefined,
      }
    })
  }, [subtasks])

  const completedCount = todoSteps.filter((t) => t.status === "completed").length
  const progressPct = todoSteps.length === 0 ? 0 : (completedCount / todoSteps.length) * 100

  // Show the three-pane lifecycle layout when:
  //   - we have a Plan Card OR
  //   - the task is mid-execution (subtasks present) OR
  //   - the WS phase shows we're past intake
  const showLifecycleView =
    !!currentPlanCard
    || todoSteps.length > 0
    || (phase !== null && phase !== "intake")

  const lifecyclePhase = phase ?? String((task as unknown as { lifecycle_phase?: string }).lifecycle_phase ?? "")

  return (
    <div className="space-y-4 max-w-6xl">
      <Link to="/tasks" className="inline-flex items-center gap-1 text-sm text-sc-dim hover:text-sc-text-secondary"><ArrowLeft size={14} /> Back to tasks</Link>

      {/* Permission prompt slide-in */}
      {trustPrompt && (
        <PermissionPrompt
          payload={trustPrompt}
          onResolved={() => setTrustPrompt(null)}
        />
      )}

      {/* Chapter 30 three-pane lifecycle view */}
      {showLifecycleView && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          {/* Left: Plan Card OR Todo List */}
          <div className="lg:col-span-2 space-y-3">
            {currentPlanCard && currentPlanCard.status === "pending_approval" && id ? (
              <PlanCard
                taskId={id}
                planCard={currentPlanCard}
                onResolved={() => qc.invalidateQueries({ queryKey: ["plan-card", id] })}
              />
            ) : todoSteps.length > 0 ? (
              <TodoList steps={todoSteps} progress={progressPct} />
            ) : null}
            {lifecyclePhase && (
              <p className="text-[10px] text-sc-dim font-mono uppercase tracking-wider">
                lifecycle phase: {lifecyclePhase}
              </p>
            )}
          </div>
          {/* Right: Activity Feed */}
          <div className="min-h-[200px]">
            <ActivityFeed entries={activity} />
          </div>
        </div>
      )}

      {/* Header */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <div className="flex items-center gap-3 mb-2">
          <h1 className="text-lg font-bold text-white font-mono">{String(task.id).slice(0, 12)}...</h1>
          <StatusBadge status={String(task.status)} />
          {!!task.is_orchestrated && <span className="px-2 py-0.5 rounded bg-sc-accent/10 text-sc-accent text-xs">orchestrated</span>}
        </div>
        <p className="text-sm text-sc-text-secondary mb-2">{String(task.message)}</p>
        <div className="flex gap-4 text-xs text-sc-dim">
          <span>Created: {new Date(String(task.created_at)).toLocaleString()}</span>
          {task.completed_at ? <span>Completed: {new Date(String(task.completed_at)).toLocaleString()}</span> : null}
          {task.model_used ? <span>Model: {String(task.model_used)}</span> : null}
        </div>
      </div>

      {/* Plan reasoning */}
      {plan?.reasoning ? (
        <div className="p-3 rounded-lg border border-sc-border bg-sc-surface/50">
          <span className="text-xs text-sc-dim">Plan: </span>
          <span className="text-sm text-sc-text-secondary">{plan.reasoning}</span>
        </div>
      ) : null}

      {/* Approval banner */}
      {approval ? <ApprovalBanner approval={approval} /> : null}

      {/* Subtask graph */}
      {subtasks.length > 0 && (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Subtasks ({subtasks.length})</h2>
          <SubtaskGraph subtasks={subtasks} />
        </div>
      )}

      {/* Result */}
      {task.result ? (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Result</h2>
          <div className="text-sm text-sc-text-secondary whitespace-pre-wrap font-mono leading-relaxed">{String(task.result)}</div>
        </div>
      ) : null}

      {/* Error */}
      {task.status === "failed" && (
        <div className="p-4 rounded-lg border-2 border-red-500/30 bg-red-500/5">
          <h2 className="text-sm font-medium text-red-400 mb-2">Error</h2>
          <p className="text-sm text-sc-text-secondary">{JSON.stringify(task.error_details ?? "Task failed")}</p>
        </div>
      )}

      {/* Subtask outputs (collapsible) */}
      {subtasks.some((s) => s.output) && (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Subtask Outputs</h2>
          {subtasks.filter((s) => s.output).map((s) => (
            <details key={s.key} className="mb-2">
              <summary className="cursor-pointer text-sm text-sc-muted hover:text-sc-text-bright">{s.key} ({s.assistant_slug})</summary>
              <div className="mt-1 p-3 rounded bg-sc-bg text-xs text-sc-muted whitespace-pre-wrap font-mono">{s.output}</div>
            </details>
          ))}
        </div>
      )}

      {/* Execution Trace */}
      {id ? (
        <details className="rounded-lg border border-sc-border bg-sc-surface">
          <summary className="p-4 cursor-pointer text-sm font-medium text-sc-muted hover:text-sc-text-bright">Execution Trace</summary>
          <div className="px-4 pb-4">
            <TraceTimeline taskId={id} />
          </div>
        </details>
      ) : null}
    </div>
  )
}
