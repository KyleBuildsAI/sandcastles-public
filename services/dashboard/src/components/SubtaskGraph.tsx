import { ArrowDown } from "../components/lucide"

interface Subtask {
  key: string
  description: string
  assistant_slug: string
  status: string
  output: string | null
  depends_on: string[]
  latency_ms: number | null
}

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    completed: "bg-green-500/20 text-green-400 border-green-500/30",
    executing: "bg-yellow-500/20 text-yellow-400 border-yellow-500/30",
    pending: "bg-sc-border-strong/20 text-sc-muted border-sc-border-strong/30",
    failed: "bg-red-500/20 text-red-400 border-red-500/30",
    awaiting_input: "bg-purple-500/20 text-purple-400 border-purple-500/30",
  }
  return <span className={`px-2 py-0.5 rounded border text-xs font-medium ${colors[status] ?? "bg-sc-border-strong text-sc-text-secondary border-sc-meta"}`}>{status}</span>
}

export default function SubtaskGraph({ subtasks }: { subtasks: Subtask[] }) {
  if (!subtasks.length) return null

  // Group: roots (no deps), then dependent subtasks
  const roots = subtasks.filter((s) => s.depends_on.length === 0)
  const deps = subtasks.filter((s) => s.depends_on.length > 0)

  return (
    <div className="space-y-2">
      {/* Root subtasks (parallel) */}
      {roots.length > 0 && (
        <div className="flex flex-wrap gap-3">
          {roots.map((s) => (
            <SubtaskCard key={s.key} subtask={s} />
          ))}
        </div>
      )}

      {/* Arrow */}
      {roots.length > 0 && deps.length > 0 && (
        <div className="flex justify-center py-1"><ArrowDown size={16} className="text-sc-meta" /></div>
      )}

      {/* Dependent subtasks */}
      {deps.map((s) => (
        <div key={s.key}>
          <SubtaskCard subtask={s} />
        </div>
      ))}
    </div>
  )
}

function SubtaskCard({ subtask }: { subtask: Subtask }) {
  return (
    <div className="flex-1 min-w-[200px] p-3 rounded-lg border border-sc-border bg-sc-surface/50">
      <div className="flex items-center justify-between mb-1">
        <span className="text-sm font-mono text-sc-text-secondary">{subtask.key}</span>
        <StatusBadge status={subtask.status} />
      </div>
      <div className="text-xs text-sc-dim mb-1">
        {subtask.assistant_slug}
        {subtask.latency_ms ? ` · ${(subtask.latency_ms / 1000).toFixed(1)}s` : ""}
      </div>
      {subtask.depends_on.length > 0 && (
        <div className="text-xs text-sc-meta">depends: {subtask.depends_on.join(", ")}</div>
      )}
    </div>
  )
}
