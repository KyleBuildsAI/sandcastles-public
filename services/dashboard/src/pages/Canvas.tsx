/**
 * Canvas - visual workspace for previewing agent-generated artifacts.
 *
 * Layout:
 *   ┌────────────────┬─────────────────────────────────────────┐
 *   │ Project picker │  [Preview] [Code] [Notes]   ↻ ⤴ ⧉      │
 *   │ File tree      ├─────────────────────────────────────────┤
 *   │                │                                         │
 *   │                │   Sandboxed iframe / code / notes       │
 *   │                │                                         │
 *   └────────────────┴─────────────────────────────────────────┘
 *
 * URL params: ?project=slug&path=relative/path.html (deep-link from
 * agent run pages). The iframe loads /v1/projects/:slug/serve?path=...
 * with sandbox="allow-scripts allow-forms" so cookies from the parent
 * origin can't be read by the embedded code even though it's served
 * same-origin.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useSearchParams, Link } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Layers, Folder, FileCode, FileText, FileImage, RefreshCw, ExternalLink, Copy, Check,
  AlertTriangle, Eye, Code as CodeIcon, ScrollText, ChevronRight, ChevronDown,
} from "../components/lucide"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

interface ProjectRow { id: string; name: string; slug: string; description: string | null; folder_path: string | null }
interface DirEntry { name: string; type: "dir" | "file"; size?: number; children?: Array<{ name: string; type: "file"; size: number }> }
interface FileTreeResponse { folder_path: string | null; entries: DirEntry[] }
interface FileResponse {
  path: string; mime: string; size: number
  text: string | null; content_b64: string | null
  is_previewable: boolean; truncated: boolean
}

type Tab = "preview" | "code" | "notes"

const PREVIEWABLE_EXTS = [".html", ".htm", ".md", ".svg"]
function isPreviewable(name: string): boolean {
  const lc = name.toLowerCase()
  return PREVIEWABLE_EXTS.some((e) => lc.endsWith(e))
}
function fileIcon(name: string) {
  const lc = name.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lc)) return FileImage
  if (/\.(html?|css|js|mjs|tsx?|jsx?|json|xml|yaml|yml)$/.test(lc)) return FileCode
  return FileText
}

export default function Canvas() {
  const [params, setParams] = useSearchParams()
  const initialSlug = params.get("project") ?? ""
  const initialPath = params.get("path") ?? ""
  const [slug, setSlug] = useState<string>(initialSlug)
  const [activePath, setActivePath] = useState<string>(initialPath)
  const [tab, setTab] = useState<Tab>("preview")
  const [refreshKey, setRefreshKey] = useState(0)
  const [copied, setCopied] = useState(false)
  const [iframeError, setIframeError] = useState<string | null>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  // Sync deep-link params back to URL when user picks a file
  useEffect(() => {
    const next = new URLSearchParams(params)
    if (slug) next.set("project", slug); else next.delete("project")
    if (activePath) next.set("path", activePath); else next.delete("path")
    setParams(next, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, activePath])

  const { data: projData } = useQuery({
    queryKey: ["projects-canvas"],
    queryFn: () => apiFetch<{ projects: ProjectRow[] }>("/v1/projects"),
  })
  const projects = projData?.projects ?? []
  const activeProject = projects.find((p) => p.slug === slug) ?? null

  const { data: tree, isLoading: treeLoading, refetch: refetchTree } = useQuery({
    queryKey: ["project-files", slug],
    queryFn: () => apiFetch<FileTreeResponse>(`/v1/projects/${encodeURIComponent(slug)}/files`),
    enabled: !!slug,
  })

  const { data: file, isLoading: fileLoading, error: fileError, refetch: refetchFile } = useQuery({
    queryKey: ["project-file", slug, activePath, refreshKey],
    queryFn: () => apiFetch<FileResponse>(`/v1/projects/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(activePath)}`),
    enabled: !!slug && !!activePath,
    retry: false,
  })

  // Reset iframe error when target changes
  useEffect(() => { setIframeError(null) }, [slug, activePath, refreshKey])

  const previewSrc = useMemo(() => {
    if (!slug || !activePath) return null
    return `/v1/projects/${encodeURIComponent(slug)}/serve?path=${encodeURIComponent(activePath)}&v=${refreshKey}`
  }, [slug, activePath, refreshKey])

  const onRefresh = () => { setRefreshKey((k) => k + 1); refetchTree(); refetchFile() }
  const onOpenInBrowser = () => { if (previewSrc) window.open(previewSrc, "_blank", "noopener") }
  const onCopyPath = async () => {
    if (!activeProject?.folder_path || !activePath) return
    try {
      await navigator.clipboard.writeText(`${activeProject.folder_path}/${activePath}`)
      setCopied(true); setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard unavailable */ }
  }

  const isHtml = activePath.toLowerCase().endsWith(".html") || activePath.toLowerCase().endsWith(".htm")
  const isMd = activePath.toLowerCase().endsWith(".md")
  const isSvg = activePath.toLowerCase().endsWith(".svg")
  const canPreview = isHtml || isMd || isSvg

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2">
          <Layers size={22} /> Canvas
        </h1>
        <p className="text-sm text-sc-dim mt-0.5">
          Preview generated apps, HTML files, dashboards, and visual artifacts. Files render in a sandboxed iframe - agent-generated code can't reach the rest of SandCastles.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[260px_1fr] gap-3 min-h-[600px]">
        {/* Left rail */}
        <div className="rounded-xl border border-sc-border bg-sc-surface/40 flex flex-col min-h-0">
          <div className="p-3 border-b border-sc-border">
            <label className="text-[10px] uppercase tracking-wide text-sc-dim mb-1 block">Project</label>
            <select
              value={slug}
              onChange={(e) => { setSlug(e.target.value); setActivePath("") }}
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright"
            >
              <option value="">Select project…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.slug}>{p.name}</option>
              ))}
            </select>
            {activeProject?.folder_path && (
              <div className="text-[10px] text-sc-meta mt-1.5 font-mono truncate" title={activeProject.folder_path}>
                {activeProject.folder_path}
              </div>
            )}
          </div>
          <div className="flex-1 overflow-y-auto p-2">
            {!slug ? (
              <div className="p-3 text-xs text-sc-dim leading-relaxed">Pick a project to browse its file tree. Agent runs save generated files into the project's folder; previewable artifacts (.html / .md / .svg) show up here.</div>
            ) : treeLoading ? (
              <div className="p-3 text-xs text-sc-dim">Loading files…</div>
            ) : !tree || tree.entries.length === 0 ? (
              <div className="p-3 text-xs text-sc-dim">No files yet. Generated files will appear here.</div>
            ) : (
              <FileTree entries={tree.entries} activePath={activePath} onSelect={setActivePath} />
            )}
          </div>
        </div>

        {/* Right canvas */}
        <div className="rounded-xl border border-sc-border bg-sc-surface/40 flex flex-col min-h-0">
          {/* Header bar - file path + tabs + actions */}
          <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border">
            <div className="flex-1 min-w-0">
              <div className="text-xs text-sc-dim truncate">
                {activePath ? <span className="font-mono text-sc-text-secondary">{activePath}</span> : "no file selected"}
              </div>
              {activePath && file && (
                <div className="text-[10px] text-sc-meta mt-0.5">
                  {file.mime} · {fmtBytes(file.size)}
                  {file.is_previewable && <span className="ml-2 text-emerald-400">previewable</span>}
                  {file.truncated && <span className="ml-2 text-amber-400">truncated</span>}
                </div>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <TabBtn active={tab === "preview"} onClick={() => setTab("preview")} icon={<Eye size={11} />} label="Preview" />
              <TabBtn active={tab === "code"} onClick={() => setTab("code")} icon={<CodeIcon size={11} />} label="Code" />
              <TabBtn active={tab === "notes"} onClick={() => setTab("notes")} icon={<ScrollText size={11} />} label="Notes" />
              <span className="w-px h-4 bg-sc-border-strong mx-1" />
              <IconBtn onClick={onRefresh} title="Refresh preview" icon={<RefreshCw size={12} />} />
              <IconBtn onClick={onOpenInBrowser} title="Open in browser" icon={<ExternalLink size={12} />} disabled={!previewSrc} />
              <IconBtn onClick={onCopyPath} title="Copy path" icon={copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />} disabled={!activePath} />
            </div>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-hidden bg-sc-bg relative">
            {!activePath ? (
              <EmptyState />
            ) : fileLoading ? (
              <div className="p-6 text-sm text-sc-dim">Loading…</div>
            ) : fileError ? (
              <ErrorPanel title="Couldn't load file" message={fileError instanceof Error ? fileError.message : String(fileError)} />
            ) : tab === "preview" ? (
              !canPreview ? (
                <UnpreviewableState file={file} onSwitchToCode={() => setTab("code")} />
              ) : isMd && file?.text != null ? (
                <div className="overflow-y-auto h-full p-6 prose prose-invert max-w-none prose-sm">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{file.text}</ReactMarkdown>
                </div>
              ) : isSvg && file?.text != null ? (
                <div className="h-full flex items-center justify-center p-4 bg-[#1a1a1f]">
                  <div className="max-w-full max-h-full overflow-auto" dangerouslySetInnerHTML={{ __html: file.text }} />
                </div>
              ) : (
                <iframe
                  ref={iframeRef}
                  src={previewSrc ?? undefined}
                  title={`Canvas preview: ${activePath}`}
                  sandbox="allow-scripts allow-forms allow-popups allow-modals"
                  className="w-full h-full bg-white"
                  onError={() => setIframeError("Iframe failed to load - check that the file exists and is valid HTML.")}
                />
              )
            ) : tab === "code" ? (
              <CodeView file={file} />
            ) : (
              <NotesPlaceholder slug={slug} />
            )}

            {iframeError && (
              <div className="absolute bottom-3 left-3 right-3">
                <ErrorPanel title="Preview error" message={iframeError} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Components ──────────────────────────────────────────────────────────────

function FileTree({ entries, activePath, onSelect }: {
  entries: DirEntry[]
  activePath: string
  onSelect: (path: string) => void
}) {
  const [openDirs, setOpenDirs] = useState<Set<string>>(new Set())
  const toggle = (name: string) => setOpenDirs((p) => {
    const n = new Set(p); if (n.has(name)) n.delete(name); else n.add(name); return n
  })
  return (
    <div className="text-sm">
      {entries.map((e) => {
        if (e.type === "file") {
          const Icon = fileIcon(e.name)
          const isActive = activePath === e.name
          const previewable = isPreviewable(e.name)
          return (
            <button
              key={e.name}
              onClick={() => onSelect(e.name)}
              className={`w-full flex items-center gap-1.5 px-2 py-1 rounded hover:bg-sc-elevated/50 ${isActive ? "bg-sc-elevated text-white" : "text-sc-text-secondary"}`}
            >
              <Icon size={12} className={previewable ? "text-emerald-400" : "text-sc-dim"} />
              <span className="truncate text-xs">{e.name}</span>
              {e.size != null && <span className="ml-auto text-[10px] text-sc-meta tabular-nums">{fmtBytes(e.size)}</span>}
            </button>
          )
        }
        const open = openDirs.has(e.name)
        return (
          <div key={e.name}>
            <button
              onClick={() => toggle(e.name)}
              className="w-full flex items-center gap-1.5 px-2 py-1 rounded hover:bg-sc-elevated/50 text-sc-text-secondary"
            >
              {open ? <ChevronDown size={11} className="text-sc-dim" /> : <ChevronRight size={11} className="text-sc-dim" />}
              <Folder size={12} className="text-sc-dim" />
              <span className="truncate text-xs">{e.name}</span>
              {e.children && <span className="ml-auto text-[10px] text-sc-meta tabular-nums">{e.children.length}</span>}
            </button>
            {open && e.children && (
              <div className="ml-4 border-l border-sc-border pl-1">
                {e.children.map((c) => {
                  const fullPath = `${e.name}/${c.name}`
                  const Icon = fileIcon(c.name)
                  const isActive = activePath === fullPath
                  const previewable = isPreviewable(c.name)
                  return (
                    <button
                      key={fullPath}
                      onClick={() => onSelect(fullPath)}
                      className={`w-full flex items-center gap-1.5 px-2 py-1 rounded hover:bg-sc-elevated/50 ${isActive ? "bg-sc-elevated text-white" : "text-sc-text-secondary"}`}
                    >
                      <Icon size={12} className={previewable ? "text-emerald-400" : "text-sc-dim"} />
                      <span className="truncate text-xs">{c.name}</span>
                      <span className="ml-auto text-[10px] text-sc-meta tabular-nums">{fmtBytes(c.size)}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function TabBtn({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      className={`text-[10px] inline-flex items-center gap-1 px-2 py-1 rounded transition-colors ${
        active ? "bg-sc-border-strong text-white font-medium" : "text-sc-muted hover:text-sc-text-bright hover:bg-sc-elevated"
      }`}
    >
      {icon} {label}
    </button>
  )
}
function IconBtn({ onClick, title, icon, disabled }: { onClick: () => void; title: string; icon: React.ReactNode; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      title={title}
      disabled={disabled}
      className="p-1.5 rounded text-sc-muted hover:text-sc-text-bright hover:bg-sc-elevated disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed"
    >{icon}</button>
  )
}
function CodeView({ file }: { file: FileResponse | undefined }) {
  if (!file) return <div className="p-6 text-sm text-sc-dim">No file selected.</div>
  if (file.text === null) return <div className="p-6 text-sm text-sc-dim">Binary file ({fmtBytes(file.size)}). Open in a download client to inspect.</div>
  return (
    <pre className="h-full overflow-auto p-4 text-[12px] leading-relaxed font-mono text-sc-text-bright bg-sc-bg whitespace-pre">{file.text}</pre>
  )
}
function NotesPlaceholder({ slug }: { slug: string }) {
  return (
    <div className="p-6 text-sm text-sc-muted">
      <div className="mb-2 font-medium text-sc-text-bright">Build log + agent notes</div>
      <p className="text-xs text-sc-dim leading-relaxed">
        Step-by-step build log for this project will land here in a future update - sourcing from the agent run that wrote these files.
        For now, open the project on the Agents page to see the run's full think/act/observe trace.
      </p>
      <Link to={`/projects/${slug}`} className="inline-block mt-3 text-xs text-sc-sand hover:underline">View project detail →</Link>
    </div>
  )
}
function EmptyState() {
  return (
    <div className="h-full flex items-center justify-center p-8 text-center">
      <div className="max-w-sm">
        <Layers size={32} className="mx-auto text-sc-meta mb-2" />
        <div className="text-sm text-sc-text-secondary font-medium">Pick a file to preview</div>
        <p className="text-xs text-sc-dim mt-1 leading-relaxed">
          HTML opens in a sandboxed iframe. Markdown renders to formatted text. SVG renders inline. Other files show as code.
        </p>
      </div>
    </div>
  )
}
function UnpreviewableState({ file, onSwitchToCode }: { file: FileResponse | undefined; onSwitchToCode: () => void }) {
  return (
    <div className="h-full flex items-center justify-center p-8 text-center">
      <div className="max-w-sm">
        <FileText size={32} className="mx-auto text-sc-meta mb-2" />
        <div className="text-sm text-sc-text-secondary font-medium">Not a previewable file</div>
        <p className="text-xs text-sc-dim mt-1 leading-relaxed">
          Only HTML, Markdown, and SVG render in the preview tab. {file ? `This is ${file.mime}.` : ""}
        </p>
        <button onClick={onSwitchToCode} className="mt-3 inline-flex items-center gap-1 px-3 py-1.5 rounded bg-sc-elevated hover:bg-sc-border-strong text-xs text-sc-text-bright">
          <CodeIcon size={11} /> View as code
        </button>
      </div>
    </div>
  )
}
function ErrorPanel({ title, message }: { title: string; message: string }) {
  return (
    <div className="m-3 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm">
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} className="text-red-400 shrink-0 mt-0.5" />
        <div>
          <div className="font-medium text-red-300">{title}</div>
          <div className="text-xs text-red-200/90 mt-0.5 break-all">{message}</div>
        </div>
      </div>
    </div>
  )
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`
  return `${(n / 1024 / 1024).toFixed(1)}M`
}
