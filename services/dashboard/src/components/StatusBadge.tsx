// H9: Shared StatusBadge component. Previously duplicated in Home, Tasks,
// TaskDetail, and SubtaskGraph.
const colors: Record<string, string> = {
  completed: "bg-green-500/20 text-green-400",
  executing: "bg-yellow-500/20 text-yellow-400",
  planning: "bg-sc-accent/20 text-sc-accent",
  failed: "bg-red-500/20 text-red-400",
  awaiting_input: "bg-purple-500/20 text-purple-400",
}

export default function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium ${colors[status] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>
      {status}
    </span>
  )
}
