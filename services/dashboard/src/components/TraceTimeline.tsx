import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"

interface TraceEvent {
  timestamp: string
  type: "subtask_start" | "subtask_complete" | "subtask_fail" | "llm_call" | "tool_call" | "approval" | "log"
  details: Record<string, unknown>
}

interface TaskTrace {
  task: { id: string; status: string; input: string; result: string | null; created_at: string; completed_at: string | null }
  plan: unknown
  events: TraceEvent[]
}

const typeBadge: Record<string, { label: string; color: string }> = {
  subtask_start: { label: "Subtask", color: "bg-sc-meta text-sc-text-bright" },
  subtask_complete: { label: "Subtask", color: "bg-green-600/30 text-green-400" },
  subtask_fail: { label: "Subtask", color: "bg-red-600/30 text-red-400" },
  llm_call: { label: "LLM", color: "bg-sc-accent/30 text-sc-accent" },
  tool_call: { label: "Tool", color: "bg-purple-600/30 text-purple-400" },
  approval: { label: "Approval", color: "bg-yellow-600/30 text-yellow-400" },
  log: { label: "Log", color: "bg-sc-border-strong/50 text-sc-muted" },
}

function EventRow({ event }: { event: TraceEvent }) {
  const badge = typeBadge[event.type] ?? { label: event.type, color: "bg-sc-border-strong text-sc-text-secondary" }
  const d = event.details
  const time = new Date(event.timestamp).toLocaleTimeString()

  let detail = ""
  switch (event.type) {
    case "llm_call":
      detail = `${d.model} - ${d.input_tokens}/${d.output_tokens} tokens - $${Number(d.cost_usd ?? 0).toFixed(4)} - ${d.latency_ms}ms`
      break
    case "tool_call":
      detail = `${d.tool} [${d.status}] - ${d.duration_ms}ms${d.input_preview ? ` - ${String(d.input_preview).slice(0, 60)}` : ""}`
      break
    case "subtask_start":
      detail = `Started: ${String(d.key)} - ${String(d.description ?? "").slice(0, 80)}`
      break
    case "subtask_complete":
      detail = `Completed: ${d.key}${d.model ? ` (${d.model})` : ""}${d.latency_ms ? ` - ${d.latency_ms}ms` : ""}`
      break
    case "subtask_fail":
      detail = `Failed: ${d.key} - ${JSON.stringify(d.error ?? "").slice(0, 100)}`
      break
    case "approval":
      detail = `Tier ${d.tier}: ${d.summary} [${d.status}]`
      break
    case "log": {
      const levelColor = d.level === "error" ? "text-red-400" : d.level === "warn" ? "text-yellow-400" : "text-sc-muted"
      return (
        <div className={`flex gap-3 py-1.5 border-b border-sc-border/50 ${d.level === "error" ? "bg-red-500/5" : ""}`}>
          <span className="text-xs text-sc-meta w-20 shrink-0 font-mono">{time}</span>
          <span className={`text-xs px-1.5 py-0.5 rounded ${badge.color} shrink-0`}>{String(d.level)}</span>
          <span className={`text-xs ${levelColor} truncate`}>[{String(d.component)}] {String(d.message)}</span>
        </div>
      )
    }
    default:
      detail = JSON.stringify(d).slice(0, 100)
  }

  return (
    <div className={`flex gap-3 py-1.5 border-b border-sc-border/50 ${event.type === "subtask_fail" ? "bg-red-500/5" : ""}`}>
      <span className="text-xs text-sc-meta w-20 shrink-0 font-mono">{time}</span>
      <span className={`text-xs px-1.5 py-0.5 rounded ${badge.color} shrink-0`}>{badge.label}</span>
      <span className="text-xs text-sc-text-secondary truncate">{detail}</span>
    </div>
  )
}

export default function TraceTimeline({ taskId }: { taskId: string }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["task-trace", taskId],
    queryFn: () => apiFetch<TaskTrace>(`/v1/tasks/${taskId}/trace`),
    enabled: !!taskId,
  })

  if (isLoading) return <p className="text-xs text-sc-dim">Loading trace...</p>
  if (error) return <p className="text-xs text-red-400">Failed to load trace</p>
  if (!data || data.events.length === 0) return <p className="text-xs text-sc-dim">No trace events</p>

  return (
    <div className="space-y-0">
      <div className="text-xs text-sc-dim mb-2">{data.events.length} events</div>
      {data.events.map((ev, i) => (
        <EventRow key={i} event={ev} />
      ))}
    </div>
  )
}
