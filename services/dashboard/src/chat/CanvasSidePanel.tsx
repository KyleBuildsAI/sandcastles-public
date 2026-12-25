/**
 * CanvasSidePanel - chat-attached artifact viewer.
 *
 * Mounts to the right of the chat thread. Tied to a single artifact
 * id (the panel re-fetches when the id changes). Renders by
 * renderer_type:
 *   iframe   → sandboxed iframe (allow-scripts allow-same-origin)
 *   markdown → react-markdown
 *   svg      → inline render
 *   mermaid  → <pre> fallback (full lib swap-in later)
 *   image    → <img>
 *   pdf      → <embed>
 *   external → iframe to URL
 *   code     → <pre>
 *   none     → "not previewable" empty state
 *
 * Tabs: Preview / Code / Errors / Versions / Notes.
 *
 * Closing the panel doesn't clear which artifact is "active" - that
 * way reopening from the artifact card lands on the same one. The
 * parent (ChatShell) clears active id on conversation switch.
 */
import { useMemo, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Layers, RefreshCw, ExternalLink, Copy, Check, X, Maximize2, Minimize2,
  Eye, Code as CodeIcon, AlertTriangle, History, ScrollText, FileText, Download,
  Table2, Mic, Image as ImageIcon, GitBranch, FolderClosed, CornerDownLeft, Trash2,
  Video, Music,
} from "../components/lucide"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { DocumentEditor } from "./canvas/DocumentEditor"
import { SpreadsheetEditor } from "./canvas/SpreadsheetEditor"
import { MeetingRecorder } from "./canvas/MeetingRecorder"
import { ExportMenu } from "./canvas/ExportMenu"
import { SaveToProjectMenu } from "./canvas/SaveToProjectMenu"
import { ArtifactSwitcher } from "./canvas/ArtifactSwitcher"

export interface Artifact {
  id: string
  conversation_id: string
  message_id: string | null
  project_id: string | null
  parent_folder_id: string | null
  title: string
  file_path: string | null
  content: string | null
  structured_data: unknown
  source_file_path: string | null
  artifact_type: string
  mime_type: string | null
  renderer_type: "iframe" | "markdown" | "svg" | "mermaid" | "code" | "image" | "video" | "audio" | "pdf" | "external" | "none" | "document" | "spreadsheet" | "meeting"
  file_extension: string | null
  export_paths: Record<string, string>
  is_previewable: boolean
  is_editable: boolean
  auto_open_preference: "auto" | "button" | "none"
  is_saved_to_chat: boolean
  is_saved_to_project: boolean
  autosave_enabled: boolean
  last_saved_at: string | null
  status: "ready" | "error" | "pending" | "superseded" | "deleted"
  error_message: string | null
  version: number
  parent_artifact_id: string | null
  version_note: string | null
  created_by: string
  created_at: string
  updated_at: string
}

interface DetailResponse { artifact: Artifact; history: Artifact[] }

type Tab = "preview" | "code" | "errors" | "versions" | "notes"

function isWorkspaceRenderer(t: string): boolean {
  return t === "document" || t === "spreadsheet" || t === "meeting"
}

export function CanvasSidePanel({ artifactId, expanded, onClose, onToggleExpand, onSelectArtifact }: {
  artifactId: string
  expanded: boolean
  onClose: () => void
  onToggleExpand: () => void
  onSelectArtifact?: (id: string) => void
}) {
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>("preview")
  const [refreshKey, setRefreshKey] = useState(0)
  const [copied, setCopied] = useState(false)
  const [iframeError, setIframeError] = useState<string | null>(null)

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["artifact", artifactId, refreshKey],
    queryFn: () => apiFetch<DetailResponse>(`/v1/artifacts/${artifactId}`),
    enabled: !!artifactId,
  })
  const artifact = data?.artifact
  const history = data?.history ?? []

  const previewSrc = useMemo(() => {
    if (!artifact) return null
    return `/v1/artifacts/${artifact.id}/serve?v=${refreshKey}`
  }, [artifact, refreshKey])

  const onRefresh = () => { setRefreshKey((k) => k + 1); refetch(); qc.invalidateQueries({ queryKey: ["artifact", artifactId] }) }
  const onOpenInBrowser = () => { if (previewSrc) window.open(previewSrc, "_blank", "noopener") }
  const onCopyPath = async () => {
    const text = artifact?.file_path ?? artifact?.id ?? ""
    if (!text) return
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* */ }
  }

  if (!artifactId) return null

  return (
    <div className={`flex flex-col h-full bg-sc-bg border-l border-sc-border ${expanded ? "fixed inset-0 z-50" : ""}`}>
      {/* Header */}
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-sc-border">
        <Layers size={14} className="text-sc-accent shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-sc-text truncate">{artifact?.title ?? "Loading…"}</div>
          {artifact && (
            <div className="text-[10px] text-sc-dim flex items-center gap-1.5 truncate">
              <span className="px-1.5 py-0.5 rounded-full bg-sc-elevated text-sc-muted">{artifact.artifact_type}</span>
              {artifact.file_path && <span className="font-mono truncate">{artifact.file_path}</span>}
              <span>· v{artifact.version}</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {artifact && onSelectArtifact && <ArtifactSwitcher artifact={artifact} onSelect={onSelectArtifact} />}
          {artifact && <SaveToProjectMenu artifact={artifact} />}
          {artifact && <ExportMenu artifact={artifact} />}
          <IconBtn onClick={onRefresh} title="Refresh" icon={<RefreshCw size={12} />} />
          <IconBtn onClick={onOpenInBrowser} title="Open in browser" icon={<ExternalLink size={12} />} disabled={!previewSrc} />
          <IconBtn onClick={onCopyPath} title={artifact?.file_path ? "Copy path" : "Copy artifact id"} icon={copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />} disabled={!artifact} />
          <IconBtn onClick={onToggleExpand} title={expanded ? "Collapse" : "Expand"} icon={expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />} />
          <IconBtn onClick={onClose} title="Close canvas" icon={<X size={14} />} />
        </div>
      </div>

      {/* Workspace renderers (document/spreadsheet/meeting) own their
          full body - no tabs above them. Other artifacts get the
          standard preview/code/errors/versions/notes tab layout. */}
      {artifact && isWorkspaceRenderer(artifact.renderer_type) ? (
        <div className="flex-1 overflow-hidden bg-sc-bg">
          {artifact.renderer_type === "document" ? <DocumentEditor artifact={artifact} />
           : artifact.renderer_type === "spreadsheet" ? <SpreadsheetEditor artifact={artifact} />
           : <MeetingRecorder artifact={artifact} />}
        </div>
      ) : (
        <>
          <div className="shrink-0 flex items-center gap-1 px-2 py-1 border-b border-sc-border bg-sc-surface/40">
            <TabBtn active={tab === "preview"} onClick={() => setTab("preview")} icon={<Eye size={11} />} label="Preview" />
            <TabBtn active={tab === "code"} onClick={() => setTab("code")} icon={<CodeIcon size={11} />} label="Code" />
            <TabBtn active={tab === "errors"} onClick={() => setTab("errors")} icon={<AlertTriangle size={11} />} label="Errors" warn={artifact?.status === "error"} />
            <TabBtn active={tab === "versions"} onClick={() => setTab("versions")} icon={<History size={11} />} label={`Versions${history.length > 1 ? " " + history.length : ""}`} />
            <TabBtn active={tab === "notes"} onClick={() => setTab("notes")} icon={<ScrollText size={11} />} label="Notes" />
          </div>

          <div className="flex-1 overflow-hidden bg-sc-bg">
            {isLoading ? (
              <div className="p-6 text-sm text-sc-dim">Loading artifact…</div>
            ) : error || !artifact ? (
              <ErrorState title="Couldn't load artifact" message={error instanceof Error ? error.message : "Artifact not found"} />
            ) : tab === "preview" ? (
              <PreviewTab artifact={artifact} src={previewSrc} onIframeError={(m) => setIframeError(m)} />
            ) : tab === "code" ? (
              <CodeTab artifact={artifact} src={previewSrc} />
            ) : tab === "errors" ? (
              <ErrorsTab artifact={artifact} iframeError={iframeError} />
            ) : tab === "versions" ? (
              <VersionsTab history={history} />
            ) : (
              <NotesTab artifact={artifact} />
            )}
          </div>
        </>
      )}
    </div>
  )
}

function PreviewTab({ artifact, src, onIframeError }: { artifact: Artifact; src: string | null; onIframeError: (m: string) => void }) {
  // Inline content lives directly on the row. File-backed artifacts
  // (markdown / svg / mermaid) need their text fetched via /serve so
  // we can hand it to react-markdown / inline-svg-render in this
  // parent, not the iframe.
  const content = artifact.content
  const needsText = (artifact.renderer_type === "markdown" || artifact.renderer_type === "svg" || artifact.renderer_type === "mermaid") && content === null && src
  const { data: textData } = useQuery({
    queryKey: ["artifact-serve-text", artifact.id, src],
    queryFn: async () => {
      const r = await fetch(src!, { credentials: "include" })
      if (!r.ok) throw new Error(`Fetch failed: ${r.status}`)
      return r.text()
    },
    enabled: !!needsText,
  })
  const text = content ?? textData ?? null

  if (!artifact.is_previewable) return <NotPreviewable artifact={artifact} />
  if (artifact.renderer_type === "iframe") {
    return (
      <iframe
        src={src ?? undefined}
        title={`Canvas preview: ${artifact.title}`}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
        className="w-full h-full bg-white"
        onError={() => onIframeError("Iframe failed to load")}
      />
    )
  }
  if (artifact.renderer_type === "markdown") {
    return (
      <div className="overflow-y-auto h-full p-6 prose prose-invert max-w-none prose-sm">
        {text == null ? <div className="text-sc-dim text-sm">Loading…</div>
          : <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>}
      </div>
    )
  }
  if (artifact.renderer_type === "svg") {
    return (
      <div className="h-full overflow-auto p-4 bg-sc-row flex items-center justify-center">
        {text == null ? <div className="text-sc-dim text-sm">Loading…</div>
          : <div className="max-w-full max-h-full" dangerouslySetInnerHTML={{ __html: text }} />}
      </div>
    )
  }
  if (artifact.renderer_type === "image") {
    return (
      <div className="h-full overflow-auto p-4 bg-sc-row flex items-center justify-center">
        <img src={src ?? undefined} alt={artifact.title} className="max-w-full max-h-full object-contain" />
      </div>
    )
  }
  if (artifact.renderer_type === "video") {
    return (
      <div className="h-full overflow-auto p-4 bg-sc-bg flex items-center justify-center">
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <video src={src ?? undefined} controls playsInline className="max-w-full max-h-full rounded" />
      </div>
    )
  }
  if (artifact.renderer_type === "audio") {
    return (
      <div className="h-full overflow-auto p-6 bg-sc-row flex flex-col items-center justify-center gap-3">
        <div className="text-sm text-sc-text font-medium text-center max-w-md">{artifact.title}</div>
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio src={src ?? undefined} controls className="w-full max-w-md" />
      </div>
    )
  }
  if (artifact.renderer_type === "pdf") {
    return <embed src={src ?? undefined} type="application/pdf" className="w-full h-full" />
  }
  if (artifact.renderer_type === "mermaid") {
    return (
      <div className="h-full overflow-auto p-4">
        <div className="mb-2 text-xs text-sc-dim">Mermaid source (renderer integration pending - open the source in a Mermaid live editor for now):</div>
        <pre className="text-[12px] font-mono text-sc-text bg-sc-surface rounded p-3 whitespace-pre">{text ?? ""}</pre>
      </div>
    )
  }
  if (artifact.renderer_type === "external") {
    return (
      <iframe
        src={artifact.file_path ?? undefined}
        title={`External preview: ${artifact.title}`}
        sandbox="allow-scripts allow-same-origin"
        className="w-full h-full bg-white"
        onError={() => onIframeError("External page failed to load")}
      />
    )
  }
  return <NotPreviewable artifact={artifact} />
}

function CodeTab({ artifact, src }: { artifact: Artifact; src: string | null }) {
  // For inline content, show the column directly. For file-backed,
  // fetch the bytes as text (binary files render as a download hint).
  const isText = artifact.mime_type?.startsWith("text/") || artifact.mime_type === "application/json" || artifact.mime_type === "image/svg+xml"
  const inline = artifact.content
  const { data: text } = useQuery({
    queryKey: ["artifact-code-text", artifact.id, src],
    queryFn: async () => {
      const r = await fetch(src!, { credentials: "include" })
      if (!r.ok) throw new Error(`Fetch failed: ${r.status}`)
      return r.text()
    },
    enabled: !!src && inline === null && !!isText,
  })
  const body = inline ?? text ?? ""
  if (!isText && inline === null) {
    return (
      <div className="p-6 text-sm text-sc-dim">
        Binary file ({artifact.mime_type ?? "unknown type"}) - open in browser to download or view.
      </div>
    )
  }
  return (
    <pre className="h-full overflow-auto p-4 text-[12px] leading-relaxed font-mono text-sc-text bg-sc-bg whitespace-pre">{body}</pre>
  )
}

function ErrorsTab({ artifact, iframeError }: { artifact: Artifact; iframeError: string | null }) {
  const hasErr = artifact.status === "error" || artifact.error_message || iframeError
  if (!hasErr) {
    return <div className="p-6 text-sm text-sc-dim">No errors recorded for this artifact.</div>
  }
  return (
    <div className="p-4 space-y-3 overflow-y-auto h-full">
      {artifact.error_message && (
        <ErrorBlock title="Recorded error" message={artifact.error_message} />
      )}
      {iframeError && (
        <ErrorBlock title="Preview error" message={iframeError} />
      )}
    </div>
  )
}

function VersionsTab({ history }: { history: Artifact[] }) {
  if (history.length <= 1) {
    return <div className="p-6 text-sm text-sc-dim">No earlier versions yet. Edits the agent makes will land here.</div>
  }
  return (
    <div className="p-3 space-y-2 overflow-y-auto h-full">
      {history.map((h, i) => (
        <div key={h.id} className={`p-3 rounded-lg border ${i === 0 ? "border-sc-accent/50 bg-sc-accent/5" : "border-sc-border bg-sc-surface/40"}`}>
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-sc-text">v{h.version}</span>
            {i === 0 && <span className="text-[10px] uppercase tracking-wide text-sc-accent">current</span>}
            <span className="ml-auto text-[10px] text-sc-dim">{new Date(h.created_at).toLocaleString()}</span>
          </div>
          {h.version_note && <div className="text-xs text-sc-muted mt-1">{h.version_note}</div>}
          <div className="text-[10px] text-sc-dim mt-1">by {h.created_by}</div>
        </div>
      ))}
    </div>
  )
}

function NotesTab({ artifact }: { artifact: Artifact }) {
  return (
    <div className="p-4 text-sm text-sc-muted leading-relaxed space-y-2">
      <div><span className="text-sc-dim">Created by:</span> {artifact.created_by}</div>
      <div><span className="text-sc-dim">Created at:</span> {new Date(artifact.created_at).toLocaleString()}</div>
      <div><span className="text-sc-dim">Last updated:</span> {new Date(artifact.updated_at).toLocaleString()}</div>
      <div><span className="text-sc-dim">Renderer:</span> {artifact.renderer_type}</div>
      <div><span className="text-sc-dim">MIME:</span> {artifact.mime_type ?? "-"}</div>
      <div><span className="text-sc-dim">Conversation:</span> <span className="font-mono text-[11px]">{artifact.conversation_id.slice(0, 8)}…</span></div>
      {artifact.project_id && <div><span className="text-sc-dim">Project:</span> <span className="font-mono text-[11px]">{artifact.project_id.slice(0, 8)}…</span></div>}
      {artifact.message_id && <div><span className="text-sc-dim">Message:</span> <span className="font-mono text-[11px]">{artifact.message_id.slice(0, 8)}…</span></div>}
    </div>
  )
}

// ── shared bits ─────────────────────────────────────────────────────────────

function TabBtn({ active, onClick, icon, label, warn }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; warn?: boolean }) {
  return (
    <button
      onClick={onClick}
      className={`text-[10px] inline-flex items-center gap-1 px-2 py-1 rounded transition-colors ${
        active ? "bg-sc-elevated text-sc-text font-medium" : "text-sc-muted hover:text-sc-text hover:bg-sc-surface"
      } ${warn && !active ? "text-amber-300" : ""}`}
    >{icon} {label}</button>
  )
}
function IconBtn({ onClick, title, icon, disabled }: { onClick: () => void; title: string; icon: React.ReactNode; disabled?: boolean }) {
  return (
    <button onClick={onClick} title={title} disabled={disabled}
      className="p-1.5 rounded text-sc-muted hover:text-sc-text hover:bg-sc-surface disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed">
      {icon}
    </button>
  )
}
function NotPreviewable({ artifact }: { artifact: Artifact }) {
  return (
    <div className="h-full flex items-center justify-center p-8 text-center">
      <div className="max-w-sm">
        <FileText size={28} className="mx-auto text-sc-muted mb-2" />
        <div className="text-sm text-sc-text font-medium">Not previewable</div>
        <p className="text-xs text-sc-dim mt-1">{artifact.mime_type ?? artifact.artifact_type} - switch to the Code tab to view the source.</p>
      </div>
    </div>
  )
}
function ErrorState({ title, message }: { title: string; message: string }) {
  return (
    <div className="p-4">
      <ErrorBlock title={title} message={message} />
    </div>
  )
}
function ErrorBlock({ title, message }: { title: string; message: string }) {
  return (
    <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3">
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="text-red-400 shrink-0 mt-0.5" />
        <div>
          <div className="text-sm font-medium text-red-300">{title}</div>
          <div className="text-xs text-red-200/90 mt-0.5 break-all whitespace-pre-wrap">{message}</div>
        </div>
      </div>
    </div>
  )
}

// Small inline artifact card rendered inside chat messages.
export function ArtifactCard({ artifact, onOpen, onReply, onCopyPath, onRemove }: {
  artifact: Artifact
  onOpen: () => void
  onReply?: () => void
  onCopyPath?: () => void
  onRemove?: () => void
}) {
  const TypeIcon = ARTIFACT_TYPE_ICON[artifact.artifact_type] ?? Layers
  const typeColor = ARTIFACT_TYPE_COLOR[artifact.artifact_type] ?? "text-sc-accent"
  return (
    <div className="my-2 rounded-xl border border-sc-accent/30 bg-sc-accent/5 p-3 max-w-md">
      <div className="flex items-center gap-2">
        <TypeIcon size={14} className={`${typeColor} shrink-0`} />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-sc-text truncate">{artifact.title}</div>
          <div className="text-[10px] text-sc-dim flex items-center gap-1.5 mt-0.5 flex-wrap">
            <span className="px-1.5 py-0.5 rounded-full bg-sc-elevated text-sc-muted capitalize">{artifact.artifact_type.replace(/_/g, " ")}</span>
            {artifact.is_saved_to_project && (
              <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 inline-flex items-center gap-0.5"><FolderClosed size={9} /> project</span>
            )}
            {artifact.file_path && <span className="font-mono truncate">{artifact.file_path}</span>}
            <span>· {new Date(artifact.updated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
          </div>
        </div>
        <span className={`text-[10px] px-1.5 py-0.5 rounded ${
          artifact.status === "error" ? "bg-red-500/15 text-red-300" :
          artifact.status === "ready" ? "bg-emerald-500/15 text-emerald-300" :
          "bg-sc-border-strong/30 text-sc-muted"
        }`}>{artifact.status}</span>
      </div>
      <div className="mt-2 flex items-center gap-1.5 flex-wrap">
        <button onClick={onOpen} className="text-xs px-2.5 py-1 rounded bg-sc-accent text-white font-medium hover:brightness-110">
          Open
        </button>
        {onCopyPath && (
          <button onClick={onCopyPath} className="text-xs px-2 py-1 rounded text-sc-muted hover:text-sc-text inline-flex items-center gap-1" title="Copy path">
            <Copy size={11} /> Copy
          </button>
        )}
        {onReply && (
          <button onClick={onReply} className="text-xs px-2 py-1 rounded text-sc-muted hover:text-sc-text inline-flex items-center gap-1" title="Reply about this artifact">
            <CornerDownLeft size={11} /> Reply
          </button>
        )}
        <ArtifactCardExportInline artifact={artifact} />
        {onRemove && (
          <button onClick={onRemove} className="text-xs px-2 py-1 rounded text-sc-muted hover:text-red-400 inline-flex items-center gap-1" title="Remove from chat">
            <Trash2 size={11} /> Remove
          </button>
        )}
        <a href={`/v1/artifacts/${artifact.id}/serve`} target="_blank" rel="noopener noreferrer"
           className="text-xs px-2 py-1 rounded text-sc-muted hover:text-sc-text inline-flex items-center gap-1 ml-auto" title="Open raw in browser">
          <ExternalLink size={11} />
        </a>
      </div>
    </div>
  )
}

const ARTIFACT_TYPE_ICON: Record<string, typeof Layers> = {
  document: FileText, spreadsheet: Table2, meeting_recording: Mic,
  transcript: Mic, notes: FileText, html: CodeIcon, react: CodeIcon,
  markdown: FileText, svg: ImageIcon, mermaid: GitBranch, image: ImageIcon,
  video: Video, audio: Music,
  pdf: FileText, code: CodeIcon,
}
const ARTIFACT_TYPE_COLOR: Record<string, string> = {
  document: "text-sky-400", spreadsheet: "text-emerald-400",
  meeting_recording: "text-rose-400", transcript: "text-rose-400",
  notes: "text-amber-400", html: "text-orange-400", react: "text-cyan-400",
  markdown: "text-sc-muted", svg: "text-pink-400", mermaid: "text-purple-400",
  image: "text-pink-400", video: "text-fuchsia-400", audio: "text-teal-400",
  pdf: "text-red-400", code: "text-sc-muted",
}

function ArtifactCardExportInline({ artifact }: { artifact: Artifact }) {
  // Inline export button. Reuses ExportMenu from canvas/ but with
  // smaller affordance suitable for the chat card. Lazy-loaded.
  return <ExportMenu artifact={artifact} />
}

// Suppress unused-import lint when these icons are used inside JSX
// only via conditional branches.
void Download
