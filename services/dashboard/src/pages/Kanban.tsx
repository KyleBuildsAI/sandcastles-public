import { useState, useRef, useCallback } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Search, GripVertical, Clock, Zap, Bot, CheckCircle2, XCircle, Loader2, Inbox, Eye } from "../components/lucide"

interface KanbanTask {
  id: string
  status: string
  is_orchestrated: boolean
  message: string
  created_at: string
  completed_at: string | null
  model_used?: string
  assistant_slug?: string
  cost_usd?: number
  latency_ms?: number
}

interface Column {
  id: string
  title: string
  statuses: string[]
  color: string
  icon: React.ReactNode
}

const COLUMNS: Column[] = [
  { id: "backlog", title: "Backlog", statuses: ["received"], color: "border-sc-dim", icon: <Inbox size={14} /> },
  { id: "planning", title: "Planning", statuses: ["planning", "queued"], color: "border-sc-accent", icon: <Clock size={14} /> },
  { id: "in_progress", title: "In Progress", statuses: ["executing"], color: "border-yellow-500", icon: <Zap size={14} /> },
  { id: "review", title: "Review", statuses: ["awaiting_input", "reviewing"], color: "border-purple-500", icon: <Eye size={14} /> },
  { id: "done", title: "Done", statuses: ["completed"], color: "border-green-500", icon: <CheckCircle2 size={14} /> },
  { id: "cancelled", title: "Cancelled", statuses: ["failed", "cancelled"], color: "border-red-500", icon: <XCircle size={14} /> },
]

const STATUS_FOR_COLUMN: Record<string, string> = {
  backlog: "received",
  planning: "planning",
  in_progress: "executing",
  review: "reviewing",
  done: "completed",
  cancelled: "cancelled",
}

const statusBadge: Record<string, string> = {
  received: "bg-sc-dim/20 text-sc-muted",
  planning: "bg-sc-accent/20 text-sc-accent",
  queued: "bg-sc-accent/20 text-sc-accent",
  executing: "bg-yellow-500/20 text-yellow-400",
  awaiting_input: "bg-purple-500/20 text-purple-400",
  reviewing: "bg-purple-500/20 text-purple-400",
  completed: "bg-green-500/20 text-green-400",
  failed: "bg-red-500/20 text-red-400",
  cancelled: "bg-red-500/20 text-red-400",
}

function relativeTime(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return "just now"
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return `${days}d ago`
}

function TaskCard({ task, onDragStart }: { task: KanbanTask; onDragStart: (e: React.DragEvent, task: KanbanTask) => void }) {
  const isActive = task.status === "executing" || task.status === "planning"
  return (
    <div
      draggable
      onDragStart={(e) => onDragStart(e, task)}
      className="group bg-sc-elevated border border-sc-border-strong rounded-lg p-3 cursor-grab active:cursor-grabbing hover:border-sc-meta hover:bg-sc-border-strong transition-all"
    >
      <div className="flex items-start gap-2 mb-2">
        <GripVertical size={14} className="text-sc-meta mt-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity" />
        <p className="text-sm text-sc-text-bright line-clamp-2 flex-1 leading-snug">{task.message}</p>
        {isActive && <Loader2 size={14} className="text-yellow-400 animate-spin shrink-0 mt-0.5" />}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-[10px] px-1.5 py-0.5 rounded ${statusBadge[task.status] ?? "bg-sc-border-strong text-sc-muted"}`}>{task.status}</span>
        <span className="text-[10px] text-sc-dim">{task.id.slice(0, 8)}</span>
        <span className="text-[10px] text-sc-dim ml-auto">{relativeTime(task.created_at)}</span>
      </div>
      {(task.model_used || task.cost_usd) && (
        <div className="flex items-center gap-2 mt-1.5 text-[10px] text-sc-dim">
          {task.model_used && <span className="flex items-center gap-1"><Bot size={10} />{task.model_used}</span>}
          {task.cost_usd != null && task.cost_usd > 0 && <span>${task.cost_usd.toFixed(4)}</span>}
          {task.latency_ms != null && task.latency_ms > 0 && <span>{(task.latency_ms / 1000).toFixed(1)}s</span>}
        </div>
      )}
    </div>
  )
}

function KanbanColumn({
  column,
  tasks,
  onDragStart,
  onDragOver,
  onDrop,
  isDragOver,
}: {
  column: Column
  tasks: KanbanTask[]
  onDragStart: (e: React.DragEvent, task: KanbanTask) => void
  onDragOver: (e: React.DragEvent) => void
  onDrop: (e: React.DragEvent, columnId: string) => void
  isDragOver: boolean
}) {
  return (
    <div
      className={`flex flex-col min-w-[180px] w-full flex-1 rounded-xl border-t-2 ${column.color} bg-sc-surface/50 transition-colors ${isDragOver ? "bg-sc-elevated/80 ring-1 ring-sc-meta" : ""}`}
      onDragOver={onDragOver}
      onDrop={(e) => onDrop(e, column.id)}
    >
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-sc-border">
        <span className="text-sc-muted">{column.icon}</span>
        <span className="text-sm font-medium text-sc-text-bright">{column.title}</span>
        <span className="ml-auto text-xs text-sc-dim bg-sc-elevated px-1.5 py-0.5 rounded-full">{tasks.length}</span>
      </div>
      <div className="flex-1 overflow-y-auto p-2 space-y-2 min-h-[200px]">
        {tasks.map((t) => (
          <TaskCard key={t.id} task={t} onDragStart={onDragStart} />
        ))}
        {tasks.length === 0 && (
          <div className="flex items-center justify-center h-24 text-xs text-sc-meta">No tasks</div>
        )}
      </div>
    </div>
  )
}

export default function Kanban() {
  const qc = useQueryClient()
  const [search, setSearch] = useState("")
  const [dragOverCol, setDragOverCol] = useState<string | null>(null)
  const draggedTask = useRef<KanbanTask | null>(null)

  // Load all active tasks (higher limit for board view)
  const { data, isLoading } = useQuery({
    queryKey: ["kanban-tasks"],
    queryFn: () => apiFetch<{ tasks: KanbanTask[]; total: number }>("/v1/tasks?limit=100"),
    refetchInterval: 5000,
  })

  const tasks = data?.tasks ?? []

  const updateStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      apiFetch(`/v1/tasks/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["kanban-tasks"] }),
  })

  const filtered = search.trim()
    ? tasks.filter((t) => t.message.toLowerCase().includes(search.toLowerCase()) || t.id.includes(search.toLowerCase()))
    : tasks

  const tasksByColumn = useCallback(
    (col: Column) => filtered.filter((t) => col.statuses.includes(t.status)),
    [filtered]
  )

  const handleDragStart = (e: React.DragEvent, task: KanbanTask) => {
    draggedTask.current = task
    e.dataTransfer.effectAllowed = "move"
    e.dataTransfer.setData("text/plain", task.id)
    // Make the dragged element semi-transparent
    const el = e.currentTarget as HTMLElement
    requestAnimationFrame(() => el.style.opacity = "0.5")
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = "move"
  }

  const handleDragEnter = (colId: string) => setDragOverCol(colId)
  const handleDragLeave = () => setDragOverCol(null)

  const handleDrop = (e: React.DragEvent, columnId: string) => {
    e.preventDefault()
    setDragOverCol(null)
    const task = draggedTask.current
    if (!task) return
    // Restore opacity
    document.querySelectorAll("[draggable]").forEach((el) => (el as HTMLElement).style.opacity = "1")

    const targetStatus = STATUS_FOR_COLUMN[columnId]
    if (!targetStatus || COLUMNS.find((c) => c.id === columnId)?.statuses.includes(task.status)) return

    // Optimistic update
    qc.setQueryData(["kanban-tasks"], (old: { tasks: KanbanTask[]; total: number } | undefined) => {
      if (!old) return old
      return { ...old, tasks: old.tasks.map((t) => t.id === task.id ? { ...t, status: targetStatus } : t) }
    })

    updateStatus.mutate({ id: task.id, status: targetStatus })
    draggedTask.current = null
  }

  // Count active tasks
  const activeCount = tasks.filter((t) => ["executing", "planning", "queued"].includes(t.status)).length

  if (isLoading) return <div className="flex items-center justify-center h-96 text-sc-dim"><Loader2 size={24} className="animate-spin" /></div>

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold text-white">Kanban</h1>
          {activeCount > 0 && (
            <span className="flex items-center gap-1 text-xs bg-yellow-500/20 text-yellow-400 px-2 py-0.5 rounded-full">
              <Loader2 size={10} className="animate-spin" /> {activeCount} active
            </span>
          )}
          <span className="text-xs text-sc-dim">{tasks.length} tasks</span>
        </div>
        <div className="relative w-64">
          <Search size={14} className="absolute left-3 top-2.5 text-sc-dim" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tasks..."
            className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 pl-8 text-sm text-sc-text-bright"
          />
        </div>
      </div>

      {/* Board */}
      {/* snap-x so phone swipes land column-to-column instead of mid-board */}
      <div className="flex-1 flex gap-3 overflow-x-auto pb-4 snap-x snap-mandatory md:snap-none">
        {COLUMNS.map((col) => (
          <div
            key={col.id}
            className="flex-1 flex min-w-[180px] max-w-[320px] snap-start"
            onDragEnter={() => handleDragEnter(col.id)}
            onDragLeave={handleDragLeave}
          >
            <KanbanColumn
              column={col}
              tasks={tasksByColumn(col)}
              onDragStart={handleDragStart}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              isDragOver={dragOverCol === col.id}
            />
          </div>
        ))}
      </div>
    </div>
  )
}
