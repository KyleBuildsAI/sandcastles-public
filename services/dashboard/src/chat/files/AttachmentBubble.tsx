/**
 * AttachmentBubble - single file card.
 *
 * Two flavors:
 *   - "tray"    : pre-send pending state with remove, status spinner,
 *                 retry-on-failure.
 *   - "message" : post-send permanent state with a click-to-open
 *                 link (image preview inline, others open in new tab).
 *
 * Image attachments render a thumbnail; everything else renders an
 * icon + filename + size. Long names truncate with title= for hover.
 */
import { useEffect, useState } from "react"
import { Loader2, X, AlertCircle, RefreshCcw, ExternalLink, FolderPlus, Check } from "../../components/lucide"
import { iconForMime, formatBytes } from "./fileIcon"
import type { PendingAttachment } from "./types"

export function PendingBubble({ item, onRemove, onRetry }: {
  item: PendingAttachment
  onRemove: () => void
  onRetry: () => void
}) {
  const f = item.file
  const isImage = f?.mime_type.startsWith("image/") ?? item.raw?.type.startsWith("image/") ?? false
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

  useEffect(() => {
    if (!isImage) return
    if (item.raw) {
      const url = URL.createObjectURL(item.raw)
      setPreviewUrl(url)
      return () => URL.revokeObjectURL(url)
    }
    if (f?.id) setPreviewUrl(`/v1/files/${f.id}/serve`)
  }, [isImage, item.raw, f?.id])

  const name = f?.original_filename ?? item.raw?.name ?? "file"
  const size = f?.size_bytes ?? item.raw?.size ?? 0
  const mime = f?.mime_type ?? item.raw?.type ?? "application/octet-stream"
  const { Icon, color } = iconForMime(mime)
  const failed = item.status === "failed"
  const uploading = item.status === "uploading" || item.status === "pending"
  const ready = item.status === "ready"

  if (isImage && previewUrl) {
    return (
      <div className="relative group shrink-0">
        <img
          src={previewUrl} alt={name}
          className={`h-16 w-16 object-cover rounded-lg border ${failed ? "border-red-500/60 opacity-60" : "border-sc-border"}`}
        />
        {uploading && <div className="absolute inset-0 bg-black/40 rounded-lg flex items-center justify-center"><Loader2 size={14} className="animate-spin text-white" /></div>}
        {ready && <div className="absolute -top-1 -right-1 w-4 h-4 bg-emerald-500 rounded-full flex items-center justify-center"><Check size={9} className="text-white" /></div>}
        {failed && <div className="absolute inset-0 bg-red-950/60 rounded-lg flex items-center justify-center"><AlertCircle size={16} className="text-red-300" /></div>}
        <button
          onClick={onRemove}
          aria-label={`Remove ${name}`}
          className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-sc-elevated border border-sc-border rounded-full flex items-center justify-center text-sc-muted hover:text-sc-error opacity-0 group-hover:opacity-100 transition-opacity"
        ><X size={10} /></button>
        <div className="absolute bottom-0 left-0 right-0 bg-black/60 rounded-b-lg px-1 py-0.5 text-[9px] text-white truncate" title={name}>{name}</div>
      </div>
    )
  }

  return (
    <div
      className={`flex items-center gap-2 pl-2 pr-1 py-1.5 rounded-lg border bg-sc-surface group shrink-0 max-w-[240px] ${
        failed ? "border-red-500/40 bg-red-500/5" : "border-sc-border"
      }`}
      title={item.error ?? name}
    >
      <Icon size={14} className={color} />
      <div className="flex-1 min-w-0">
        <div className="text-xs text-sc-text truncate" title={name}>{name}</div>
        <div className="text-[10px] text-sc-dim flex items-center gap-1">
          {uploading && <Loader2 size={9} className="animate-spin" />}
          {ready && <Check size={9} className="text-emerald-400" />}
          {failed && <AlertCircle size={9} className="text-red-400" />}
          <span>
            {uploading ? "Uploading…"
             : failed ? (item.error ?? "Failed")
             : `${formatBytes(size)}`}
          </span>
        </div>
      </div>
      {failed && (
        <button onClick={onRetry} aria-label={`Retry ${name}`}
          className="p-1 rounded text-sc-muted hover:text-sc-text">
          <RefreshCcw size={11} />
        </button>
      )}
      <button
        onClick={onRemove} aria-label={`Remove ${name}`}
        className="p-1 rounded text-sc-muted hover:text-sc-error"
      ><X size={12} /></button>
    </div>
  )
}

export function MessageAttachmentBubble({ file, onSaveToProject }: {
  file: { id: string; original_filename: string; mime_type: string; size_bytes: number; status?: string }
  onSaveToProject?: () => void
}) {
  const isImage = file.mime_type.startsWith("image/")
  const { Icon, color } = iconForMime(file.mime_type)
  if (isImage) {
    return (
      <a href={`/v1/files/${file.id}/serve`} target="_blank" rel="noopener noreferrer" className="block shrink-0">
        <img
          src={`/v1/files/${file.id}/serve`} alt={file.original_filename}
          className="h-32 max-w-xs object-cover rounded-lg border border-sc-border hover:border-sc-border-strong transition-colors"
          title={file.original_filename}
        />
      </a>
    )
  }
  return (
    <div className="inline-flex items-center gap-2 pl-2 pr-1 py-1.5 rounded-lg border border-sc-border bg-sc-surface max-w-[280px]">
      <Icon size={14} className={`${color} shrink-0`} />
      <div className="flex-1 min-w-0">
        <a href={`/v1/files/${file.id}/serve`} target="_blank" rel="noopener noreferrer"
           className="text-xs text-sc-text truncate hover:underline block" title={file.original_filename}>
          {file.original_filename}
        </a>
        <div className="text-[10px] text-sc-dim">{file.mime_type} · {formatBytes(file.size_bytes)}</div>
      </div>
      <a href={`/v1/files/${file.id}/serve`} target="_blank" rel="noopener noreferrer"
         className="p-1 text-sc-muted hover:text-sc-text" title="Open in browser">
        <ExternalLink size={11} />
      </a>
      {onSaveToProject && (
        <button onClick={onSaveToProject} className="p-1 text-sc-muted hover:text-sc-text" title="Save to project">
          <FolderPlus size={11} />
        </button>
      )}
    </div>
  )
}
