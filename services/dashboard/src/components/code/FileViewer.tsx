/**
 * FileViewer - full file view for the Code workspace: syntax-highlighted
 * read mode, an edit mode that saves through the checkpointed save route,
 * download (cookie-authenticated), and delete. Rendered through a portal to
 * document.body because the glass main panel's backdrop-filter would
 * otherwise trap the fixed overlay (see the overlay-stacking house rule).
 */
import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../../lib/api"
import { useIsMobile } from "../../hooks/useIsMobile"
import { HighlightedCode } from "./highlight"
import { formatBytes } from "./upload"
import { Download, Loader2, Pencil, Save, Trash2, X } from "../lucide"

interface FileView {
  path: string
  size: number
  binary: boolean
  truncated: boolean
  content: string
}

export default function FileViewer({ sessionId, path, onClose }: {
  sessionId: string
  path: string
  onClose: () => void
}) {
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState("")
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const { data, isLoading, error } = useQuery({
    queryKey: ["code-file", sessionId, path],
    queryFn: () => apiFetch<FileView>(`/v1/code/sessions/${sessionId}/file?path=${encodeURIComponent(path)}`),
  })

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const save = useMutation({
    mutationFn: () => apiFetch(`/v1/code/sessions/${sessionId}/file`, {
      method: "POST",
      body: JSON.stringify({ path, content: draft }),
    }),
    onSuccess: () => {
      setEditing(false)
      qc.invalidateQueries({ queryKey: ["code-file", sessionId, path] })
      qc.invalidateQueries({ queryKey: ["code-files", sessionId] })
      qc.invalidateQueries({ queryKey: ["code-checkpoints", sessionId] })
    },
  })

  const remove = useMutation({
    mutationFn: () => apiFetch(`/v1/code/sessions/${sessionId}/file?path=${encodeURIComponent(path)}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["code-files", sessionId] })
      qc.invalidateQueries({ queryKey: ["code-checkpoints", sessionId] })
      onClose()
    },
  })

  const file = data
  const panelClass = isMobile
    ? "fixed inset-0 flex flex-col bg-sc-bg"
    : "w-[min(92vw,64rem)] h-[84vh] flex flex-col rounded-xl border border-sc-border bg-sc-bg shadow-2xl"

  return createPortal(
    <div className={isMobile ? "fixed inset-0 z-50" : "fixed inset-0 z-50 flex items-center justify-center bg-black/60"}
      onClick={isMobile ? undefined : (event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className={panelClass} style={isMobile ? { paddingTop: "env(safe-area-inset-top)" } : undefined}>
        <div className="flex items-center gap-2 px-3.5 py-2.5 border-b border-sc-border shrink-0">
          <span className="font-mono text-[12px] text-sc-text-bright truncate">{path}</span>
          {file && !file.binary && <span className="text-[10px] text-sc-dim shrink-0 tabular-nums">{formatBytes(file.size)}</span>}
          <div className="ml-auto flex items-center gap-1 shrink-0">
            {file && !file.binary && !editing && (
              <button onClick={() => { setDraft(file.content); setEditing(true) }} title="Edit file"
                className="flex items-center gap-1 px-2 py-1.5 rounded-md border border-sc-border text-[11px] text-sc-muted hover:text-white hover:border-sc-accent">
                <Pencil size={12} /> <span className="hidden sm:inline">Edit</span>
              </button>
            )}
            {editing && (
              <>
                <button onClick={() => save.mutate()} disabled={save.isPending} title="Save (checkpointed, rewindable)"
                  className="flex items-center gap-1 px-2 py-1.5 rounded-md bg-sc-accent text-white text-[11px] font-medium hover:bg-sc-accent-hover disabled:opacity-50">
                  {save.isPending ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save
                </button>
                <button onClick={() => setEditing(false)} className="px-2 py-1.5 rounded-md border border-sc-border text-[11px] text-sc-muted hover:text-white">
                  Cancel
                </button>
              </>
            )}
            <a href={`/v1/code/sessions/${sessionId}/download?path=${encodeURIComponent(path)}`} download title="Download"
              className="p-1.5 rounded-md border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent">
              <Download size={13} />
            </a>
            {!confirmingDelete && (
              <button onClick={() => setConfirmingDelete(true)} title="Delete file"
                className="p-1.5 rounded-md border border-sc-border text-sc-muted hover:text-sc-error hover:border-sc-error">
                <Trash2 size={13} />
              </button>
            )}
            {confirmingDelete && (
              <span className="flex items-center gap-1 text-[11px]">
                <button onClick={() => remove.mutate()} disabled={remove.isPending}
                  className="px-2 py-1.5 rounded-md bg-sc-error/20 border border-sc-error text-sc-error font-medium">
                  {remove.isPending ? "Deleting…" : "Delete"}
                </button>
                <button onClick={() => setConfirmingDelete(false)} className="px-2 py-1.5 rounded-md border border-sc-border text-sc-muted">No</button>
              </span>
            )}
            <button onClick={onClose} title="Close" className="p-1.5 rounded-md text-sc-muted hover:text-white hover:bg-sc-hover">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-auto">
          {isLoading && <div className="flex items-center gap-2 text-xs text-sc-muted p-4"><Loader2 size={13} className="animate-spin" /> Loading…</div>}
          {error && <p className="text-xs text-sc-error p-4">{(error as Error).message}</p>}
          {file?.binary && (
            <p className="text-xs text-sc-muted p-4">Binary file ({formatBytes(file.size)}). Use Download to view it.</p>
          )}
          {file && !file.binary && !editing && (
            <div className="p-3">
              {file.truncated && <p className="text-[10px] text-sc-dim mb-2">Large file: showing the first part only. Download for the full file.</p>}
              <HighlightedCode code={file.content} path={path} />
            </div>
          )}
          {editing && (
            <textarea value={draft} onChange={(event) => setDraft(event.target.value)} spellCheck={false}
              className="w-full h-full min-h-[50vh] bg-sc-bg font-mono text-[12px] leading-5 text-sc-text p-3 focus:outline-none resize-none" />
          )}
        </div>
        {save.isError && <p className="text-[11px] text-sc-error px-3.5 py-2 border-t border-sc-border shrink-0">{(save.error as Error).message}</p>}
      </div>
    </div>,
    document.body,
  )
}
