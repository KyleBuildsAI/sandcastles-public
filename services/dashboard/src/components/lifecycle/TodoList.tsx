/**
 * Todo List view rendered in the left pane during Phase 4 (Execute).
 * Replaces the Plan Card once the user approves. Status indicators
 * follow §A.5: pending (grey hollow), in_progress (blue animated),
 * completed (green check), failed (red X).
 *
 * Only ONE in_progress item is visually emphasized at a time; parallel
 * jobs that share a depends_on signature are grouped under a single
 * expandable node with a sub-counter.
 */
import { useMemo } from "react"
import { CheckCircle2, Circle, Loader2, XCircle } from "../../components/lucide"
import type { TodoItem, TodoStatus } from "./types"

interface Props {
  steps: TodoItem[]
  /** Overall percentage (0-100) - driven by completed/total ratio. */
  progress: number
}

function StatusIcon({ status }: { status: TodoStatus }) {
  if (status === "completed") return <CheckCircle2 size={16} className="text-green-400 shrink-0" />
  if (status === "in_progress") return <Loader2 size={16} className="text-sc-accent animate-spin shrink-0" />
  if (status === "failed") return <XCircle size={16} className="text-red-400 shrink-0" />
  return <Circle size={16} className="text-sc-meta shrink-0" />
}

interface ParallelGroup {
  signature: string
  items: TodoItem[]
}

export default function TodoList({ steps, progress }: Props) {
  // Group steps that share a depends_on signature so parallel work
  // collapses into a single visually-emphasized node.
  const grouped = useMemo<Array<TodoItem | ParallelGroup>>(() => {
    const out: Array<TodoItem | ParallelGroup> = []
    const seen = new Set<string>()
    for (const s of steps) {
      const sig = s.parallel_group ?? `_solo_${s.id}`
      if (seen.has(sig)) continue
      seen.add(sig)
      const peers = steps.filter((p) => (p.parallel_group ?? `_solo_${p.id}`) === sig)
      if (peers.length === 1) {
        out.push(peers[0])
      } else {
        out.push({ signature: sig, items: peers })
      }
    }
    return out
  }, [steps])

  const completedCount = steps.filter((s) => s.status === "completed").length
  const total = steps.length

  return (
    <div className="flex flex-col bg-sc-surface border border-sc-border rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-sc-border">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-sm font-semibold text-white">Todo</h2>
          <span className="text-[10px] text-sc-dim font-mono">{completedCount}/{total} · {Math.round(progress)}%</span>
        </div>
        <div className="w-full h-1 bg-sc-elevated rounded-full overflow-hidden">
          <div
            className="h-full bg-sc-accent transition-all duration-300"
            style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
          />
        </div>
      </header>

      <ol className="p-2 space-y-1">
        {grouped.map((row, idx) => {
          if ("signature" in row) {
            const inProgressCount = row.items.filter((p) => p.status === "in_progress").length
            const completedSubcount = row.items.filter((p) => p.status === "completed").length
            const failedSubcount = row.items.filter((p) => p.status === "failed").length
            const groupStatus: TodoStatus =
              failedSubcount > 0 ? "failed"
              : completedSubcount === row.items.length ? "completed"
              : inProgressCount > 0 ? "in_progress"
              : "pending"
            return (
              <li
                key={`group-${idx}`}
                className={`flex items-start gap-2 px-2 py-1.5 rounded-lg ${
                  groupStatus === "in_progress" ? "bg-sc-accent/10 ring-1 ring-sc-accent/30" :
                  groupStatus === "completed" ? "opacity-60" : ""
                }`}
              >
                <StatusIcon status={groupStatus} />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-sc-text-bright">Parallel ({row.items.length} steps)</div>
                  <div className="text-[10px] text-sc-dim mt-0.5">
                    {completedSubcount}/{row.items.length} completed
                    {inProgressCount > 0 && ` · ${inProgressCount} running`}
                  </div>
                  <details className="mt-1">
                    <summary className="text-[10px] text-sc-dim cursor-pointer hover:text-sc-text-secondary">expand</summary>
                    <ul className="mt-1.5 space-y-1 pl-2 border-l border-sc-border">
                      {row.items.map((p) => (
                        <li key={p.id} className="flex items-start gap-2 text-xs">
                          <StatusIcon status={p.status} />
                          <span className="text-sc-text-secondary">{p.description}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                </div>
              </li>
            )
          }
          // Solo step
          return (
            <li
              key={row.id}
              className={`flex items-start gap-2 px-2 py-1.5 rounded-lg ${
                row.status === "in_progress" ? "bg-sc-accent/10 ring-1 ring-sc-accent/30" :
                row.status === "completed" ? "opacity-60" : ""
              }`}
            >
              <StatusIcon status={row.status} />
              <div className="flex-1 min-w-0">
                <div className="text-sm text-sc-text-bright">{row.description}</div>
                {row.agent_type && (
                  <div className="text-[10px] text-sc-dim mt-0.5">{row.agent_type}</div>
                )}
                {row.error && (
                  <div className="text-[11px] text-red-400 mt-1 font-mono break-all">{row.error}</div>
                )}
              </div>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
