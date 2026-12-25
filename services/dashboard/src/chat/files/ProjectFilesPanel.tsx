/**
 * ProjectFilesPanel - compact list of files attached to a project.
 *
 * Renders inline (e.g. inside the chat sidebar or a project tab) and
 * polls /v1/projects/:id/files. Each row has open / remove from
 * project (demote to chat scope) / delete actions.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ExternalLink, FolderMinus, Trash2, Loader2 } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import { iconForMime, formatBytes } from "./fileIcon"
import type { UploadedFile } from "./types"

export function ProjectFilesPanel({ projectId }: { projectId: string }) {
  const qc = useQueryClient()
  const { data, isLoading, error } = useQuery({
    queryKey: ["project-files", projectId],
    queryFn: () => apiFetch<{ files: UploadedFile[] }>(`/v1/projects/${projectId}/files`),
    enabled: !!projectId,
    refetchInterval: 10_000,
  })
  const files = data?.files ?? []

  const removeFromProject = async (fileId: string) => {
    await apiFetch(`/v1/projects/${projectId}/files/${fileId}`, { method: "DELETE" })
    qc.invalidateQueries({ queryKey: ["project-files", projectId] })
  }
  const hardDelete = async (fileId: string) => {
    if (!confirm("Permanently delete this file? This cannot be undone.")) return
    await apiFetch(`/v1/files/${fileId}`, { method: "DELETE" })
    qc.invalidateQueries({ queryKey: ["project-files", projectId] })
  }

  if (isLoading) return <div className="px-3 py-4 text-xs text-sc-dim flex items-center gap-1.5"><Loader2 size={12} className="animate-spin" /> Loading project files…</div>
  if (error) return <div className="px-3 py-4 text-xs text-red-300">Failed to load: {String((error as Error).message)}</div>
  if (files.length === 0) {
    return <div className="px-3 py-4 text-xs text-sc-dim">No files in this project yet. Drop files into chat and click <span className="text-sc-text">Save to project</span> on the bubble.</div>
  }

  return (
    <ul className="px-2 py-1 space-y-1">
      {files.map((f) => {
        const { Icon, color } = iconForMime(f.mime_type)
        return (
          <li key={f.id} className="group flex items-center gap-2 px-2 py-1.5 rounded-lg border border-sc-border bg-sc-surface/60">
            <Icon size={14} className={`${color} shrink-0`} />
            <div className="flex-1 min-w-0">
              <div className="text-xs text-sc-text truncate" title={f.original_filename}>{f.original_filename}</div>
              <div className="text-[10px] text-sc-dim truncate">{f.mime_type} · {formatBytes(typeof f.size_bytes === "number" ? f.size_bytes : parseInt(String(f.size_bytes), 10))} · {f.status}</div>
            </div>
            <a href={`/v1/files/${f.id}/serve`} target="_blank" rel="noopener noreferrer"
               className="p-1.5 rounded text-sc-muted hover:text-sc-text opacity-0 group-hover:opacity-100" title="Open">
              <ExternalLink size={11} />
            </a>
            <button onClick={() => removeFromProject(f.id)}
              className="p-1.5 rounded text-sc-muted hover:text-amber-400 opacity-0 group-hover:opacity-100" title="Remove from project (keeps file)">
              <FolderMinus size={11} />
            </button>
            <button onClick={() => hardDelete(f.id)}
              className="p-1.5 rounded text-sc-muted hover:text-red-400 opacity-0 group-hover:opacity-100" title="Delete file permanently">
              <Trash2 size={11} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
