import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Activity, AlertTriangle, Clock, DollarSign, ChevronDown, ChevronRight } from "../components/lucide"
import { TasksPanel } from "./Tasks"
import { EventsPanel } from "./Events"
import { useTasks } from "../hooks/useTasks"
import type { Task } from "../types/api"

// Section that shows a 5-row quick-overview preview by default, with "Show all"
// to expand into the full interactive panel.
function PreviewSection({ title, subtitle, preview, children }: {
  title: string; subtitle?: string; preview: React.ReactNode; children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <span className="text-sm font-medium text-sc-muted">{title}</span>
        {subtitle && <span className="text-xs text-sc-dim">- {subtitle}</span>}
        <button
          onClick={() => setOpen((v) => !v)}
          className="ml-auto text-xs text-sc-accent hover:brightness-110 inline-flex items-center gap-0.5"
        >
          {open ? <>Show less <ChevronDown size={13} /></> : <>Show all <ChevronRight size={13} /></>}
        </button>
      </div>
      <div className="px-4 pb-3">{open ? children : preview}</div>
    </div>
  )
}

const LEVEL_COLORS: Record<string, string> = {
  error: "text-red-400", warn: "text-yellow-400", info: "text-sc-accent", debug: "text-sc-dim",
}

// Compact log rows for the quick-overview previews (reads /v1/logs).
function LogList({ level, limit }: { level?: string; limit: number }) {
  const params = new URLSearchParams()
  if (level) params.set("level", level)
  params.set("limit", String(limit))
  const { data, isLoading } = useQuery({
    queryKey: ["logs-preview", level ?? "all", limit],
    queryFn: () => apiFetch<{ entries: LogEntry[]; total: number }>(`/v1/logs?${params.toString()}`),
    refetchInterval: 30_000,
  })
  if (isLoading) return <p className="text-xs text-sc-dim py-2">Loading…</p>
  const entries = data?.entries ?? []
  if (entries.length === 0) return <p className="text-xs text-sc-dim py-2">{level === "error" ? "No recent errors 🎉" : "No recent events"}</p>
  return (
    <div className="space-y-0">
      {entries.map((e) => (
        <div key={e.id} className={`flex gap-2 py-1.5 border-b border-sc-border/40 text-xs last:border-0 ${e.level === "error" ? "bg-red-500/5" : ""}`}>
          <span className="text-sc-meta w-16 shrink-0 font-mono">{new Date(e.created_at).toLocaleTimeString()}</span>
          <span className={`${LEVEL_COLORS[e.level] ?? "text-sc-muted"} w-10 shrink-0 font-medium uppercase text-[10px] pt-0.5`}>{e.level}</span>
          <span className="text-sc-dim w-20 shrink-0 truncate">{e.component}</span>
          <span className="text-sc-text-secondary truncate flex-1">{e.message}</span>
        </div>
      ))}
    </div>
  )
}

const STATUS_COLORS: Record<string, string> = {
  completed: "text-green-400", executing: "text-yellow-400", planning: "text-sc-accent",
  failed: "text-red-400", awaiting_input: "text-purple-400",
}

// Compact recent-task rows for the Tasks quick-overview preview.
function TasksPreview({ limit }: { limit: number }) {
  const { data, isLoading } = useTasks({ limit, offset: 0 })
  if (isLoading) return <p className="text-xs text-sc-dim py-2">Loading…</p>
  const tasks = (data?.tasks ?? []) as Task[]
  if (tasks.length === 0) return <p className="text-xs text-sc-dim py-2">No tasks yet</p>
  return (
    <div className="space-y-0">
      {tasks.slice(0, limit).map((t) => (
        <div key={t.id as string} className="flex gap-2 py-1.5 border-b border-sc-border/40 text-xs last:border-0">
          <span className="text-sc-meta w-16 shrink-0 font-mono">{new Date(t.created_at as string).toLocaleTimeString()}</span>
          <span className={`${STATUS_COLORS[t.status as string] ?? "text-sc-muted"} w-20 shrink-0 font-medium`}>{t.status as string}</span>
          <span className="text-sc-text-secondary truncate flex-1">{(t.message as string) ?? ""}</span>
        </div>
      ))}
    </div>
  )
}

interface Metrics {
  period: string
  tasks: { total: number; completed: number; failed: number; success_rate: number; avg_latency_ms: number }
  cost: { total_usd: number; avg_per_task: number }
  models: Array<{ name: string; calls: number; avg_latency_ms: number; cost_usd: number; error_rate: number }>
  assistants: Array<{ slug: string; tasks: number; success_rate: number; cost_usd: number }>
  tools: Array<{ name: string; executions: number; success_rate: number; avg_duration_ms: number }>
  errors: { total: number; by_component: Record<string, number>; top_categories: Array<{ category: string; count: number }> }
}

interface LogEntry {
  id: string; level: string; component: string; message: string
  task_id: string | null; created_at: string; metadata: Record<string, unknown>
}

interface StatusData {
  health: Record<string, string>
  tasks: Record<string, number>
}

function HealthBar() {
  const { data } = useQuery({ queryKey: ["status"], queryFn: () => apiFetch<StatusData>("/v1/status") })
  if (!data) return null
  const h = data.health
  const services = [
    { name: "Database", ok: h.database === "ok" },
    { name: "Redis", ok: h.redis === "ok" },
    { name: "LLM", ok: h.llm === "ok" },
  ]
  return (
    <div className="flex flex-wrap gap-3">
      {services.map((s) => (
        <div key={s.name} className={`px-3 py-1.5 rounded text-xs font-medium ${s.ok ? "bg-green-500/10 text-green-400" : "bg-red-500/10 text-red-400"}`}>
          {s.ok ? "\u2705" : "\u274C"} {s.name}
        </div>
      ))}
      <div className="px-3 py-1.5 rounded text-xs bg-sc-elevated text-sc-text-secondary">Active: {data.tasks.active}</div>
    </div>
  )
}

function ErrorChart({ metrics }: { metrics: Metrics }) {
  // Component error breakdown as a horizontal bar list - reads cleanly whether
  // there's one component or ten, and fills the card width (a vertical bar
  // chart looked sparse when only one or two components had errors).
  const components = Object.entries(metrics.errors.by_component).sort((a, b) => b[1] - a[1])
  const maxCount = Math.max(1, ...components.map(([, c]) => c))

  if (components.length === 0) {
    return <div className="text-xs text-sc-dim py-6 text-center">No errors this period 🎉</div>
  }

  return (
    <div className="space-y-2">
      {components.map(([comp, count]) => {
        const pct = (count / maxCount) * 100
        const color = count <= 3 ? "bg-yellow-500" : "bg-red-500"
        return (
          <div key={comp} className="flex items-center gap-3">
            <span className="text-xs text-sc-text-secondary w-24 shrink-0 truncate" title={comp}>{comp}</span>
            <div className="flex-1 h-2 rounded-full bg-sc-elevated overflow-hidden">
              <div className={`h-full rounded-full ${color}`} style={{ width: `${Math.max(pct, 6)}%` }} />
            </div>
            <span className="text-xs font-medium text-sc-muted w-6 text-right shrink-0">{count}</span>
          </div>
        )
      })}
    </div>
  )
}

export default function Observability() {
  const { data: metrics } = useQuery({
    queryKey: ["metrics", "week"],
    queryFn: () => apiFetch<Metrics>("/v1/metrics?period=week"),
    refetchInterval: 30_000,
  })

  return (
    <div className="space-y-4 max-w-6xl">
      <h1 className="text-xl font-bold text-white">Observability</h1>

      {/* System Health + Errors by Component - one module, side by side so the
          health badges no longer sit alone with empty space to the right. */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <div className="grid md:grid-cols-2 gap-x-6 gap-y-4">
          <div>
            <h2 className="text-sm font-medium text-sc-muted mb-3">System Health</h2>
            <HealthBar />
          </div>
          <div className="md:border-l md:border-sc-border md:pl-6">
            <h2 className="text-sm font-medium text-sc-muted mb-3">Errors by Component</h2>
            {metrics ? <ErrorChart metrics={metrics} /> : <p className="text-xs text-sc-dim">Loading…</p>}
          </div>
        </div>
      </div>

      {/* Performance - full width, metrics spread across so it fills the row. */}
      {metrics && (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Performance (7 days)</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="flex items-center gap-2">
              <Activity size={14} className="text-sc-accent" />
              <div>
                <div className="text-lg font-bold text-white">{metrics.tasks.total}</div>
                <div className="text-[10px] text-sc-dim">tasks ({metrics.tasks.success_rate}% success)</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Clock size={14} className="text-yellow-400" />
              <div>
                <div className="text-lg font-bold text-white">{metrics.tasks.avg_latency_ms > 0 ? `${(metrics.tasks.avg_latency_ms / 1000).toFixed(1)}s` : "N/A"}</div>
                <div className="text-[10px] text-sc-dim">avg latency</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <DollarSign size={14} className="text-green-400" />
              <div>
                <div className="text-lg font-bold text-white">${metrics.cost.total_usd.toFixed(2)}</div>
                <div className="text-[10px] text-sc-dim">total spend (${metrics.cost.avg_per_task.toFixed(4)}/task)</div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <AlertTriangle size={14} className="text-red-400" />
              <div>
                <div className="text-lg font-bold text-white">{metrics.errors.total}</div>
                <div className="text-[10px] text-sc-dim">errors</div>
              </div>
            </div>
          </div>
          {metrics.models.length > 0 && (
            <div className="mt-3 pt-3 border-t border-sc-border text-xs text-sc-dim">
              Top model: <span className="text-sc-text-secondary">{metrics.models[0].name}</span> ({metrics.models[0].calls} calls)
              {metrics.assistants.length > 0 && (
                <> | Top assistant: <span className="text-sc-text-secondary">{metrics.assistants[0].slug}</span> ({metrics.assistants[0].tasks} tasks)</>
              )}
            </div>
          )}
        </div>
      )}

      {/* Quick-overview sections: 5 rows each, "Show all" for the full panel. */}
      <PreviewSection title="Recent Errors" subtitle="latest 5" preview={<LogList level="error" limit={5} />}>
        <LogList level="error" limit={25} />
      </PreviewSection>

      <PreviewSection title="System Events" subtitle="latest 5" preview={<LogList limit={5} />}>
        <EventsPanel />
      </PreviewSection>

      <PreviewSection title="Tasks" subtitle="latest 5" preview={<TasksPreview limit={5} />}>
        <TasksPanel />
      </PreviewSection>
    </div>
  )
}
