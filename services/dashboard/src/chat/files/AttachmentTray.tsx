/**
 * AttachmentTray - horizontally-scrolling row of pending attachment
 * bubbles, plus an inline error banner for validation failures.
 *
 * Renders nothing when empty so the composer doesn't grow.
 */
import { useState } from "react"
import { FolderPlus, Check } from "../../components/lucide"
import { PendingBubble } from "./AttachmentBubble"
import type { PendingAttachment, FileValidationError } from "./types"
import { apiFetch } from "../../lib/api"

export function AttachmentTray({ items, errors, onRemove, onRetry, onDismissError, projectId }: {
  items: PendingAttachment[]
  errors: FileValidationError[]
  onRemove: (local_id: string) => void
  onRetry: (local_id: string) => void
  onDismissError: () => void
  /** When the chat is inside a project, expose a "Save all to project"
   *  button so files reused across chats stick. */
  projectId?: string | null
}) {
  const [savedAll, setSavedAll] = useState(false)
  const readyFileIds = items.filter((x) => x.status === "ready" && x.file).map((x) => x.file!.id)
  const saveAllToProject = async () => {
    if (!projectId || readyFileIds.length === 0) return
    await Promise.all(readyFileIds.map((fid) =>
      apiFetch(`/v1/projects/${projectId}/files/${fid}`, { method: "POST" }).catch(() => null)
    ))
    setSavedAll(true)
    setTimeout(() => setSavedAll(false), 2500)
  }
  if (items.length === 0 && errors.length === 0) return null
  return (
    <div className="px-4 pb-2">
      <div className="max-w-3xl mx-auto">
        {items.length > 0 && (
          <div className="flex items-center gap-2">
            <div className="flex-1 flex gap-2 overflow-x-auto pb-1 -mx-1 px-1 scrollbar-thin">
              {items.map((it) => (
                <PendingBubble
                  key={it.local_id}
                  item={it}
                  onRemove={() => onRemove(it.local_id)}
                  onRetry={() => onRetry(it.local_id)}
                />
              ))}
            </div>
            {projectId && readyFileIds.length > 0 && (
              <button
                onClick={saveAllToProject}
                title="Save all attached files to the active project"
                className={`shrink-0 text-[10px] px-2 py-1 rounded inline-flex items-center gap-1 ${
                  savedAll ? "bg-emerald-500/15 text-emerald-300" : "bg-sc-elevated text-sc-text hover:bg-sc-surface"
                }`}
              >
                {savedAll ? <Check size={11} /> : <FolderPlus size={11} />}
                {savedAll ? "Saved" : "Save to project"}
              </button>
            )}
          </div>
        )}
        {errors.length > 0 && (
          <div className="mt-2 px-3 py-2 rounded-lg border border-red-500/40 bg-red-950/40 text-[11px] text-red-200 flex items-start gap-2">
            <div className="flex-1">
              {errors.map((e, i) => (
                <div key={i}><span className="font-mono">{e.filename}</span> - {e.reason}</div>
              ))}
            </div>
            <button onClick={onDismissError} className="text-red-300 hover:text-red-100 text-[10px] uppercase tracking-wide">Dismiss</button>
          </div>
        )}
      </div>
    </div>
  )
}
