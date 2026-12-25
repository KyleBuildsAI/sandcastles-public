import { useRef, useState } from "react"
import { useNavigate, Link } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Plus, X, FolderOpen, MessageSquare, ListTodo, ChevronRight, Folder, File, ArrowLeft, Upload, Loader2, Check, Archive, ArchiveRestore, Trash2, AlertTriangle } from "../components/lucide"

interface Project {
  id: string; name: string; slug: string; description: string | null
  color: string | null
  memory_scope: string; folder_path: string | null; archived?: boolean; created_at: string
}

interface FileEntry {
  name: string; type: "dir" | "file"; size?: number
  children?: Array<{ name: string; type: "file"; size: number }>
}

interface Conversation {
  id: string; title: string | null; updated_at: string; message_count: number
}

interface TaskItem {
  id: string; status: string; input_message: string
  model_used: string | null; created_at: string; completed_at: string | null
}

interface ProjectDetail extends Project {
  conversations: Conversation[]
  tasks: TaskItem[]
  files: FileEntry[]
}

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    completed: "bg-green-500/20 text-green-400", executing: "bg-yellow-500/20 text-yellow-400",
    planning: "bg-sc-accent/20 text-sc-accent", failed: "bg-red-500/20 text-red-400",
    awaiting_input: "bg-purple-500/20 text-purple-400",
  }
  return <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${colors[status] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{status}</span>
}

function fmtSize(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`
  return `${n} B`
}

function fmtDate(d: string): string {
  return new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}

function FileTree({ entries }: { entries: FileEntry[] }) {
  if (entries.length === 0) {
    return <p className="text-xs text-sc-meta italic py-4 text-center">Empty - files will appear here when created</p>
  }
  return (
    <div className="space-y-0.5">
      {entries.map((e) => (
        <div key={e.name}>
          <div className="flex items-center gap-2 py-1 px-2 rounded hover:bg-sc-elevated/50 text-xs">
            {e.type === "dir" ? <Folder size={13} className="text-sc-accent shrink-0" /> : <File size={13} className="text-sc-dim shrink-0" />}
            <span className={e.type === "dir" ? "text-sc-accent font-medium" : "text-sc-text-secondary"}>{e.name}</span>
            {e.type === "file" && e.size !== undefined && <span className="text-sc-meta ml-auto">{fmtSize(e.size)}</span>}
          </div>
          {e.type === "dir" && e.children && e.children.length > 0 && (
            <div className="ml-5 border-l border-sc-border pl-2">
              {e.children.map((c) => (
                <div key={c.name} className="flex items-center gap-2 py-0.5 px-2 text-xs">
                  <File size={12} className="text-sc-dim shrink-0" />
                  <span className="text-sc-text-secondary">{c.name}</span>
                  <span className="text-sc-meta ml-auto">{fmtSize(c.size)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

// Project Files panel with drag-and-drop upload. Dropping (or picking) files
// POSTs each one's raw bytes to /v1/projects/:slug/upload, then refreshes the
// tree via onUploaded.
function ProjectFilesPanel({ slug, entries, folderPath, onUploaded }: {
  slug: string; entries: FileEntry[]; folderPath: string | null; onUploaded: () => void
}) {
  const [dragOver, setDragOver] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // dragenter/leave fire for child elements too; a depth counter avoids flicker.
  const dragDepth = useRef(0)

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files)
    if (list.length === 0) return
    setUploading(true); setError(null)
    try {
      for (const f of list) {
        const token = localStorage.getItem("sandcastles_token")
        const headers: Record<string, string> = {
          "Content-Type": f.type || "application/octet-stream",
          "X-Filename": f.name,
        }
        if (token) headers["Authorization"] = `Bearer ${token}`
        const r = await fetch(`/v1/projects/${slug}/upload`, {
          method: "POST", headers, credentials: "include", body: await f.arrayBuffer(),
        })
        if (!r.ok) {
          const d = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
          throw new Error(d.error ?? `Upload failed: ${r.status}`)
        }
      }
      onUploaded()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
    }
  }

  return (
    <div
      className={`relative p-4 rounded-lg border bg-sc-surface md:col-span-2 transition-colors ${dragOver ? "border-sc-accent bg-sc-accent/5" : "border-sc-border"}`}
      onDragEnter={(e) => { e.preventDefault(); dragDepth.current++; setDragOver(true) }}
      onDragOver={(e) => { e.preventDefault() }}
      onDragLeave={(e) => { e.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false) }}
      onDrop={(e) => { e.preventDefault(); dragDepth.current = 0; setDragOver(false); if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files) }}
    >
      <div className="flex items-center gap-2 mb-3">
        <h2 className="text-sm font-medium text-sc-muted flex items-center gap-2">
          <FolderOpen size={14} /> Project Files
        </h2>
        {folderPath && <span className="font-mono text-sc-meta text-[10px] hidden sm:inline truncate">{folderPath}</span>}
        <button onClick={() => inputRef.current?.click()} disabled={uploading}
          className="ml-auto flex items-center gap-1 text-xs px-2 py-1 rounded border border-sc-border text-sc-muted hover:bg-sc-hover disabled:opacity-50 shrink-0">
          {uploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} {uploading ? "Uploading…" : "Upload"}
        </button>
        <input ref={inputRef} type="file" multiple className="hidden"
          onChange={(e) => { if (e.target.files) uploadFiles(e.target.files); e.target.value = "" }} />
      </div>
      <FileTree entries={entries} />
      <p className="text-[10px] text-sc-dim mt-2">Drag files here or use Upload to add them to this project.</p>
      {error && <p className="text-xs text-sc-error mt-1">{error}</p>}
      {dragOver && (
        <div className="absolute inset-0 rounded-lg border-2 border-dashed border-sc-accent bg-sc-bg/70 flex items-center justify-center pointer-events-none z-10">
          <span className="text-sm text-sc-accent font-medium flex items-center gap-2"><Upload size={16} /> Drop to upload</span>
        </div>
      )}
    </div>
  )
}

function ProjectDetailView({ slug, onBack }: { slug: string; onBack: () => void }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ["project-detail", slug],
    queryFn: () => apiFetch<ProjectDetail>(`/v1/projects/${slug}/detail`),
  })

  if (isLoading) return <div className="animate-pulse text-sc-dim p-6">Loading project...</div>
  if (!data) return <div className="text-sc-dim p-6">Project not found</div>

  const totalFiles = data.files.reduce((sum, e) =>
    sum + (e.type === "file" ? 1 : (e.children?.length ?? 0)), 0)

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="text-sc-muted hover:text-white" aria-label="Back to projects">
          <ArrowLeft size={20} />
        </button>
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <FolderOpen size={24} style={data.color ? { color: data.color } : undefined} className={data.color ? "" : "text-sc-accent"} /> {data.name}
          </h1>
          <div className="text-xs text-sc-dim mt-0.5">
            <span className="font-mono">{data.slug}</span> · {data.memory_scope} · created {fmtDate(data.created_at)}
          </div>
        </div>
      </div>
      {data.description && <p className="text-sm text-sc-muted -mt-2">{data.description}</p>}

      {/* Stats bar */}
      <div className="grid grid-cols-3 gap-3">
        <div className="p-3 rounded-lg border border-sc-border bg-sc-surface text-center">
          <div className="text-xl font-bold text-white">{data.conversations.length}</div>
          <div className="text-[10px] text-sc-dim">Conversations</div>
        </div>
        <div className="p-3 rounded-lg border border-sc-border bg-sc-surface text-center">
          <div className="text-xl font-bold text-white">{data.tasks.length}</div>
          <div className="text-[10px] text-sc-dim">Tasks</div>
        </div>
        <div className="p-3 rounded-lg border border-sc-border bg-sc-surface text-center">
          <div className="text-xl font-bold text-white">{totalFiles}</div>
          <div className="text-[10px] text-sc-dim">Files</div>
        </div>
      </div>

      {/* Three panels */}
      <div className="grid md:grid-cols-2 gap-4">
        {/* Files panel - drag-and-drop upload */}
        <ProjectFilesPanel
          slug={slug}
          entries={data.files}
          folderPath={data.folder_path}
          onUploaded={() => qc.invalidateQueries({ queryKey: ["project-detail", slug] })}
        />

        {/* Conversations panel */}
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3 flex items-center gap-2">
            <MessageSquare size={14} /> Conversations
          </h2>
          {data.conversations.length === 0 ? (
            <p className="text-xs text-sc-meta italic">No conversations yet. Start one in Chat with <span className="font-mono">#{data.slug}</span></p>
          ) : (
            <div className="space-y-1">
              {data.conversations.map((c) => (
                <Link
                  key={c.id}
                  to={`/chat?c=${c.id}`}
                  className="flex items-center justify-between p-2 rounded hover:bg-sc-elevated/50 group"
                >
                  <div className="min-w-0">
                    <div className="text-xs text-sc-text-secondary truncate">{c.title || "Untitled"}</div>
                    <div className="text-[10px] text-sc-meta">{c.message_count} messages · {fmtDate(c.updated_at)}</div>
                  </div>
                  <ChevronRight size={14} className="text-sc-meta group-hover:text-sc-muted shrink-0" />
                </Link>
              ))}
            </div>
          )}
        </div>

        {/* Tasks panel */}
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3 flex items-center gap-2">
            <ListTodo size={14} /> Tasks
          </h2>
          {data.tasks.length === 0 ? (
            <p className="text-xs text-sc-meta italic">No tasks yet</p>
          ) : (
            <div className="space-y-1">
              {data.tasks.map((t) => (
                <div
                  key={t.id}
                  onClick={() => navigate(`/tasks/${t.id}`)}
                  className="flex items-center justify-between p-2 rounded hover:bg-sc-elevated/50 cursor-pointer group"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-sc-text-secondary truncate" title={t.input_message}>{t.input_message}</div>
                    <div className="text-[10px] text-sc-meta">{fmtDate(t.created_at)}{t.model_used ? ` · ${t.model_used}` : ""}</div>
                  </div>
                  <StatusBadge status={t.status} />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// Curated folder tints for the Projects grid (stored as #RRGGBB; NULL = the
// default accent). Keep in sync with the API's HEX_COLOR guard.
const FOLDER_COLORS = ["#f59e0b", "#ef4444", "#ec4899", "#a855f7", "#6366f1", "#3b82f6", "#06b6d4", "#22c55e"]

export default function Projects() {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ["projects"], queryFn: () => apiFetch<{ projects: Project[] }>("/v1/projects") })
  const [showCreate, setShowCreate] = useState(false)
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null)
  const [colorFor, setColorFor] = useState<string | null>(null)
  const [name, setName] = useState(""); const [slug, setSlug] = useState(""); const [desc, setDesc] = useState("")

  const createMut = useMutation({
    mutationFn: (d: { name: string; slug: string; description: string }) => apiFetch("/v1/projects", { method: "POST", body: JSON.stringify(d) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["projects"] }); setShowCreate(false); setName(""); setSlug(""); setDesc("") },
  })

  // Persist a folder tint. NULL resets to the default accent.
  const colorMut = useMutation({
    mutationFn: (v: { slug: string; color: string | null }) =>
      apiFetch(`/v1/projects/${v.slug}`, { method: "PUT", body: JSON.stringify({ color: v.color }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
  })

  // Archive / restore (soft - keeps all the data) and permanent delete.
  const archiveMut = useMutation({
    mutationFn: (v: { slug: string; archived: boolean }) =>
      apiFetch(`/v1/projects/${v.slug}`, { method: "PUT", body: JSON.stringify({ archived: v.archived }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
  })
  const deleteMut = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/projects/${slug}`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["projects"] }); setConfirmDelete(null) },
  })
  const [confirmDelete, setConfirmDelete] = useState<Project | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  const allProjects = data?.projects ?? []
  const activeProjects = allProjects.filter((p) => !p.archived)
  const archivedProjects = allProjects.filter((p) => p.archived)

  // Detail view
  if (selectedSlug) {
    return (
      <div className="max-w-4xl">
        <ProjectDetailView slug={selectedSlug} onBack={() => setSelectedSlug(null)} />
      </div>
    )
  }

  const renderCard = (p: Project) => (
    <div
      key={p.id}
      onClick={() => setSelectedSlug(p.slug)}
      className={`relative p-4 rounded-lg border border-sc-border bg-sc-surface hover:border-sc-meta cursor-pointer transition-colors group ${p.archived ? "opacity-60" : ""}`}
    >
      <div className="flex items-center gap-2 mb-2">
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setColorFor(colorFor === p.slug ? null : p.slug) }}
          title="Change folder color"
          aria-label="Change folder color"
          className="-m-1 p-1 rounded shrink-0 hover:bg-sc-hover focus:outline-none focus:ring-1 focus:ring-sc-accent"
        >
          <FolderOpen size={18} style={p.color ? { color: p.color } : undefined} className={p.color ? "" : "text-sc-accent"} />
        </button>
        <span className="text-base font-semibold text-white truncate">{p.name}</span>
        {/* Card actions - stop propagation so they don't open the project. */}
        <div className="ml-auto flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => archiveMut.mutate({ slug: p.slug, archived: !p.archived })}
            disabled={archiveMut.isPending}
            title={p.archived ? "Restore project" : "Archive project"}
            aria-label={p.archived ? "Restore project" : "Archive project"}
            className="p-1 rounded text-sc-meta hover:text-sc-text hover:bg-sc-hover"
          >
            {p.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
          </button>
          <button
            type="button"
            onClick={() => setConfirmDelete(p)}
            title="Delete project"
            aria-label="Delete project"
            className="p-1 rounded text-sc-meta hover:text-red-400 hover:bg-sc-hover"
          >
            <Trash2 size={15} />
          </button>
          <ChevronRight size={16} className="text-sc-meta group-hover:text-sc-muted" />
        </div>
      </div>
      <div className="text-xs text-sc-dim font-mono mb-1">{p.slug} · {p.memory_scope}{p.archived ? " · archived" : ""}</div>
      {p.description && <p className="text-sm text-sc-muted truncate">{p.description}</p>}
      {p.folder_path && <div className="text-[10px] text-sc-meta mt-1 font-mono truncate">{p.folder_path}</div>}

      {colorFor === p.slug && (
        <>
          {/* click-away catcher (also stops the card's navigate onClick) */}
          <div className="fixed inset-0 z-40" onClick={(e) => { e.stopPropagation(); setColorFor(null) }} />
          <div
            className="absolute z-50 left-3 top-12 rounded-lg border border-sc-border-strong bg-sc-surface p-2.5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-[10px] text-sc-muted mb-1.5 px-0.5">Folder color</div>
            <div className="grid grid-cols-4 gap-1.5">
              {FOLDER_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => { colorMut.mutate({ slug: p.slug, color: c }); setColorFor(null) }}
                  title={c}
                  aria-label={`Set folder color ${c}`}
                  className="w-6 h-6 rounded-full border border-black/30 flex items-center justify-center hover:scale-110 transition-transform"
                  style={{ background: c }}
                >
                  {p.color?.toLowerCase() === c.toLowerCase() && <Check size={13} className="text-white drop-shadow" />}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => { colorMut.mutate({ slug: p.slug, color: null }); setColorFor(null) }}
              className="mt-2 w-full flex items-center justify-center gap-1 rounded py-1 text-[11px] text-sc-muted hover:bg-sc-hover hover:text-sc-text"
            >
              {!p.color && <Check size={12} />} Default
            </button>
          </div>
        </>
      )}
    </div>
  )

  // List view
  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">Projects</h1>
        <button onClick={() => setShowCreate(true)} className="flex items-center gap-1 px-3 py-1.5 rounded bg-sc-accent hover:bg-sc-accent-strong text-white text-sm"><Plus size={14} /> New Project</button>
      </div>

      {allProjects.length === 0 && <p className="text-sc-meta">No projects yet</p>}

      <div className="grid md:grid-cols-2 gap-4">
        {activeProjects.map((p) => renderCard(p))}
      </div>

      {archivedProjects.length > 0 && (
        <div className="pt-2">
          <button
            onClick={() => setShowArchived((v) => !v)}
            className="flex items-center gap-1.5 text-sm text-sc-muted hover:text-sc-text"
          >
            <Archive size={14} /> Archived <span className="text-sc-dim">({archivedProjects.length})</span>
            <ChevronRight size={14} className={`transition-transform ${showArchived ? "rotate-90" : ""}`} />
          </button>
          {showArchived && (
            <div className="grid md:grid-cols-2 gap-4 mt-3">
              {archivedProjects.map((p) => renderCard(p))}
            </div>
          )}
        </div>
      )}

      {showCreate && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => setShowCreate(false)}>
          <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-white">New Project</h2>
              <button onClick={() => setShowCreate(false)} className="text-sc-dim hover:text-white"><X size={20} /></button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs text-sc-muted mb-1 block">Name</label>
                <input value={name} onChange={(e) => { setName(e.target.value); if (!slug || slug === name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")) setSlug(e.target.value.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")) }} placeholder="My Project" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
              </div>
              <div>
                <label className="text-xs text-sc-muted mb-1 block">Slug</label>
                <input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="my-project" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm font-mono" />
              </div>
              <div>
                <label className="text-xs text-sc-muted mb-1 block">Description</label>
                <textarea value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="What is this project about?" rows={2} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
              </div>
              <p className="text-[10px] text-sc-dim">A folder will be created at <span className="font-mono">projects/{slug || "..."}/</span> with docs, src, data, and output sub-directories.</p>
              <button onClick={() => createMut.mutate({ name, slug, description: desc })} disabled={!name || !slug || createMut.isPending} className="w-full py-2 rounded bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 text-white text-sm font-medium">
                {createMut.isPending ? "Creating..." : "Create Project"}
              </button>
              {createMut.isError && <p className="text-xs text-red-400">{(createMut.error as Error).message}</p>}
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onClick={() => !deleteMut.isPending && setConfirmDelete(null)}>
          <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className="mt-0.5 text-red-400 shrink-0"><AlertTriangle size={20} /></div>
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-white">Delete project</h2>
                <p className="text-sm text-sc-muted mt-1">
                  Permanently delete <span className="font-semibold text-white">{confirmDelete.name}</span> and everything in its folder
                  {confirmDelete.folder_path ? <> (<span className="font-mono text-xs break-all">{confirmDelete.folder_path}</span>)</> : null}.
                  This can&rsquo;t be undone. To keep the files, archive it instead.
                </p>
              </div>
            </div>
            {deleteMut.isError && <p className="text-xs text-red-400 mt-3">{(deleteMut.error as Error).message}</p>}
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setConfirmDelete(null)} disabled={deleteMut.isPending} className="px-3 py-1.5 rounded border border-sc-border text-sc-text text-sm hover:bg-sc-hover disabled:opacity-50">Cancel</button>
              <button onClick={() => deleteMut.mutate(confirmDelete.slug)} disabled={deleteMut.isPending} className="px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 text-white text-sm font-medium disabled:opacity-50 inline-flex items-center gap-1.5">
                {deleteMut.isPending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Delete project
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
