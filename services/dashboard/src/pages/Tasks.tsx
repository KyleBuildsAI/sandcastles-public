import { useState } from "react"
import { useNavigate } from "react-router-dom"
import { useTasks, useSubmitTask } from "../hooks/useTasks"
import type { Task } from "../types/api"
import { useWebSocket } from "../hooks/useWebSocket"
import { useQueryClient } from "@tanstack/react-query"

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    completed: "bg-green-500/20 text-green-400", executing: "bg-yellow-500/20 text-yellow-400",
    planning: "bg-sc-accent/20 text-sc-accent", failed: "bg-red-500/20 text-red-400",
    awaiting_input: "bg-purple-500/20 text-purple-400",
  }
  return <span className={`px-2 py-0.5 rounded text-xs font-medium ${colors[status] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{status}</span>
}

// The Tasks activity view (run + monitor). Extracted so it can live on its own
// page AND embedded in the Observability page (they're the same kind of thing).
export function TasksPanel() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [prompt, setPrompt] = useState("")
  const [statusFilter, setStatusFilter] = useState("")
  const [orchFilter, setOrchFilter] = useState("")
  const [offset, setOffset] = useState(0)
  const limit = 20

  const filters = { status: statusFilter || undefined, orchestrated: orchFilter || undefined, limit, offset }
  const { data, isLoading } = useTasks(filters)
  const submitMut = useSubmitTask()

  useWebSocket((ev) => {
    if (ev.type === "task_update" || ev.type === "task_complete" || ev.type === "task_failed") {
      qc.invalidateQueries({ queryKey: ["tasks"] })
    }
  })

  const handleSubmit = async () => {
    if (!prompt.trim()) return
    const res = await submitMut.mutateAsync({ message: prompt })
    setPrompt("")
    navigate(`/tasks/${res.task_id}`)
  }

  const tasks = (data?.tasks ?? []) as Task[]
  const total = data?.total ?? 0

  return (
    <div className="space-y-4">
      {/* Submit bar */}
      <div className="flex gap-2">
        <input value={prompt} onChange={(e) => setPrompt(e.target.value)} onKeyDown={(e) => e.key === "Enter" && handleSubmit()} placeholder="Describe a task..." className="flex-1 px-3 py-2 rounded-lg bg-sc-surface border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent" />
        <button onClick={handleSubmit} disabled={submitMut.isPending || !prompt.trim()} className="px-4 py-2 rounded-lg bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 text-white text-sm font-medium">Run Task</button>
      </div>

      {/* Filters */}
      <div className="flex gap-2 flex-wrap">
        <select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setOffset(0) }} className="px-3 py-1.5 rounded bg-sc-surface border border-sc-border text-sc-text-secondary text-sm">
          <option value="">All Status</option>
          {["planning", "executing", "awaiting_input", "completed", "failed"].map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={orchFilter} onChange={(e) => { setOrchFilter(e.target.value); setOffset(0) }} className="px-3 py-1.5 rounded bg-sc-surface border border-sc-border text-sc-text-secondary text-sm">
          <option value="">All Types</option>
          <option value="true">Orchestrated</option>
          <option value="false">Direct</option>
        </select>
        <span className="text-xs text-sc-dim self-center">{total} tasks</span>
      </div>

      {/* Table */}
      {isLoading ? <p className="text-sc-dim">Loading...</p> : (
        <div className="border border-sc-border rounded-lg overflow-x-auto">
          <table className="w-full min-w-[600px] text-sm">
            <thead className="bg-sc-surface text-sc-muted text-xs">
              <tr>
                <th className="text-left p-3">ID</th>
                <th className="text-left p-3">Message</th>
                <th className="text-left p-3">Status</th>
                <th className="text-left p-3">Created</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => {
                const message = (t.message as string) ?? ""
                return (
                  <tr key={t.id as string} onClick={() => navigate(`/tasks/${t.id}`)} className="border-t border-sc-border hover:bg-sc-surface/50 cursor-pointer">
                    <td className="p-3 text-sc-dim font-mono">{(t.id as string).slice(0, 8)}</td>
                    <td className="p-3 text-sc-text-secondary max-w-xs">
                      <div className="truncate" title={message}>{message}</div>
                    </td>
                    <td className="p-3"><StatusBadge status={t.status as string} /></td>
                    <td className="p-3 text-sc-dim">{new Date(t.created_at as string).toLocaleString()}</td>
                  </tr>
                )
              })}
              {tasks.length === 0 && <tr><td colSpan={4} className="p-6 text-center text-sc-meta">No tasks found</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      <div className="flex items-center justify-between">
        <button onClick={() => setOffset(Math.max(0, offset - limit))} disabled={offset === 0} className="px-3 py-1.5 rounded bg-sc-surface border border-sc-border text-sc-text-secondary text-sm disabled:opacity-30">Prev</button>
        <span className="text-xs text-sc-dim">{offset + 1}-{Math.min(offset + limit, total)} of {total}</span>
        <button onClick={() => setOffset(offset + limit)} disabled={offset + limit >= total} className="px-3 py-1.5 rounded bg-sc-surface border border-sc-border text-sc-text-secondary text-sm disabled:opacity-30">Next</button>
      </div>
    </div>
  )
}

// Standalone page kept for direct links; the nav entry now lives inside
// Observability (Tasks and Observability are the same kind of activity view).
export default function Tasks() {
  return (
    <div className="space-y-4 max-w-5xl">
      <h1 className="text-2xl font-bold text-white">Tasks</h1>
      <TasksPanel />
    </div>
  )
}
