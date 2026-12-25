import { useState, useRef, useEffect, lazy, Suspense } from "react"
import { createPortal } from "react-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { useIsMobile } from "../hooks/useIsMobile"
import ConfirmDialog from "../components/ConfirmDialog"
import {
  Plus, ArrowLeft, Save, Trash2, Loader2, Check,
  PencilRuler, Search, Sparkles, Send, X, Archive, ArchiveRestore,
} from "../components/lucide"
import { generateDiagramFromPrompt, EXAMPLE_PROMPTS, MAX_PROMPT_LENGTH } from "../lib/ai-diagram"
import { getSelectableModels } from "../lib/model-selection"

// Lazy-loaded Excalidraw editor - Excalidraw is ~1.8MB; only load when opened.
// We render a stripped-down MainMenu (no Help/GitHub/Discord/Follow) and an
// empty Footer to remove the floating help button.
const ExcalidrawEditor = lazy(async () => {
  const mod = await import("@excalidraw/excalidraw")
  const { Excalidraw, MainMenu, Footer } = mod
  type EditorProps = {
    initialData: Parameters<typeof Excalidraw>[0]["initialData"]
    excalidrawAPI: NonNullable<Parameters<typeof Excalidraw>[0]["excalidrawAPI"]>
  }
  const Editor: React.FC<EditorProps> = ({ initialData, excalidrawAPI }) => (
    <Excalidraw theme="dark" initialData={initialData} excalidrawAPI={excalidrawAPI}>
      <MainMenu>
        <MainMenu.DefaultItems.LoadScene />
        <MainMenu.DefaultItems.SaveAsImage />
        <MainMenu.DefaultItems.ClearCanvas />
        <MainMenu.Separator />
        <MainMenu.DefaultItems.ToggleTheme />
        <MainMenu.DefaultItems.ChangeCanvasBackground />
      </MainMenu>
      <Footer><span /></Footer>
    </Excalidraw>
  )
  return { default: Editor }
})
import "@excalidraw/excalidraw/index.css"

interface DrawingListItem {
  id: string
  name: string
  slug: string
  description: string | null
  thumbnail: string | null
  element_count: number
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface DrawingDetail extends DrawingListItem {
  elements: unknown[]
  app_state: Record<string, unknown>
  files: Record<string, unknown>
}

// ===== Create Dialog =====

function CreateDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, slug: string) => void }) {
  const [name, setName] = useState("")
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-4">New Drawing</h2>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="System architecture"
          className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright mb-2"
          autoFocus
        />
        <div className="text-xs text-sc-dim mb-4">
          Slug: <span className="font-mono text-sc-muted">{slug || "..."}</span>
        </div>
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">
            Cancel
          </button>
          <button
            onClick={() => name.trim() && slug && onCreate(name.trim(), slug)}
            disabled={!name.trim() || !slug}
            className="px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
          >
            Create
          </button>
        </div>
      </div>
    </div>
  )
}

// ===== Shared AI Generate Dialog =====
// Used both from the list view (creates a new drawing pre-populated with the
// generated elements) and from inside the editor (adds to the current canvas).
// The dialog itself is purely presentational - the parent supplies the
// "what to do with the result" callback.

function AIGenerateDialog({
  onClose,
  onGenerated,
}: {
  onClose: () => void
  onGenerated: (result: { elements: unknown[]; files: Record<string, unknown>; mermaid: string; prompt: string }) => Promise<void> | void
}) {
  const [prompt, setPrompt] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // v1.4.3 - per-call model override. Empty string = use the route's
  // default (claude-sonnet-4-6). Mirrors the v1.4.0.1 Issue 4 Run Dialog
  // selector: lazy-load the registry on dialog open, omit the field when
  // the user keeps the default so existing callers stay unchanged.
  const [selectedModel, setSelectedModel] = useState<string>("")

  const { data: modelsData } = useQuery({
    queryKey: ["models-for-draw-generate"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  // Favorites-only execution selector - Models page is the discovery surface.
  const availableModels = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  const submit = async () => {
    const desc = prompt.trim()
    if (!desc || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await generateDiagramFromPrompt(desc, selectedModel || undefined)
      await onGenerated(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={() => !busy && onClose()}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-xl w-full p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Sparkles size={18} className="text-sc-accent" />
            <h2 className="text-base font-semibold text-white">Generate diagram with AI</h2>
          </div>
          <button onClick={() => !busy && onClose()} className="text-sc-dim hover:text-white" disabled={busy}><X size={16} /></button>
        </div>
        <p className="text-xs text-sc-dim mb-3">
          Describe what you want - flowchart, decision tree, system architecture, sequence. Claude generates Mermaid markdown and renders it onto the canvas.
        </p>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value.slice(0, MAX_PROMPT_LENGTH))}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit() }}
          rows={4}
          maxLength={MAX_PROMPT_LENGTH}
          autoFocus
          disabled={busy}
          placeholder="e.g. A flowchart of the SandCastles agent loop: plan → think → act → observe → re-plan"
          className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright mb-1 disabled:opacity-50"
        />
        <div className="text-[10px] text-sc-meta text-right mb-3">{prompt.length}/{MAX_PROMPT_LENGTH}</div>
        <div className="mb-3">
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1.5">Try one of these</div>
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLE_PROMPTS.map((ex) => (
              <button key={ex} type="button" onClick={() => setPrompt(ex)} disabled={busy}
                className="text-[11px] px-2.5 py-1 rounded-full bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong hover:border-sc-meta transition-colors disabled:opacity-50">
                {ex}
              </button>
            ))}
          </div>
        </div>
        {/* v1.4.3 - model selector. Default = backend default
            (claude-sonnet-4-6). User can override per-call. */}
        <div className="mb-3">
          <label className="text-[10px] text-sc-dim uppercase tracking-wide block mb-1.5">Model</label>
          <select
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            disabled={busy}
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50"
          >
            <option value="">Default (claude-sonnet-4-6)</option>
            {availableModels
              .filter((m) => m.name !== "claude-sonnet-4-6")
              .map((m) => (
                <option key={m.name} value={m.name}>
                  {m.favorited ? "★ " : ""}{m.name} - {m.provider} / {m.tier}
                </option>
              ))}
          </select>
        </div>
        {error && (
          <div className="mb-3 p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-300">{error}</div>
        )}
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-sc-meta">⌘/Ctrl + Enter to generate</span>
          <div className="flex gap-2">
            <button onClick={onClose} disabled={busy}
              className="px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-white">Cancel</button>
            <button onClick={submit} disabled={!prompt.trim() || busy}
              className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white hover:brightness-110 disabled:opacity-50">
              {busy ? <><Loader2 size={12} className="animate-spin" /> Generating…</> : <><Send size={12} /> Generate</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== Drawing Editor =====

interface ExcalidrawAPI {
  getSceneElements: () => readonly unknown[]
  getAppState: () => Record<string, unknown>
  getFiles: () => Record<string, unknown>
  updateScene: (data: { elements?: readonly unknown[]; files?: Record<string, unknown>; appState?: Record<string, unknown> }) => void
  scrollToContent: (target?: unknown, opts?: Record<string, unknown>) => void
  addFiles?: (files: unknown[]) => void
}

function DrawingEditor({ drawing, onBack }: { drawing: DrawingDetail; onBack: () => void }) {
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const apiRef = useRef<ExcalidrawAPI | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)

  const save = useMutation({
    mutationFn: () => {
      setSaving(true)
      const elements = apiRef.current?.getSceneElements() ?? []
      const appStateRaw = apiRef.current?.getAppState() ?? {}
      const files = apiRef.current?.getFiles() ?? {}
      // Strip non-serializable + transient fields from appState.
      const appState: Record<string, unknown> = { ...appStateRaw }
      delete appState.collaborators
      return apiFetch(`/v1/drawings/${drawing.id}`, {
        method: "PUT",
        body: JSON.stringify({ elements, app_state: appState, files }),
      })
    },
    onSettled: () => setSaving(false),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["drawings"] })
      qc.invalidateQueries({ queryKey: ["drawing-detail", drawing.id] })
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    },
  })

  // Cmd/Ctrl+S to save
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault()
        if (!saving) save.mutate()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [save, saving])

  // Strip persisted state of properties Excalidraw doesn't accept on init
  const initialAppState: Record<string, unknown> = { ...(drawing.app_state ?? {}) }
  delete initialAppState.collaborators

  // On mobile the editor escapes the app shell entirely: the shell's
  // padded, overflow-x-hidden <main> clips Excalidraw's right-side
  // panel, and the fixed BottomNav swallows its bottom toolbar. Portal
  // to document.body (the sc-glass-panel backdrop-filter would trap a
  // plain fixed overlay - see the fullscreen-portal house pattern) and
  // take the full screen; the editor's own header keeps Back visible.
  const editorBody = (
    <div className={isMobile
      ? "fixed inset-0 z-[60] bg-sc-bg flex flex-col pt-safe"
      : "flex flex-col h-[calc(100vh-8rem)]"}>
      <div className="flex items-center gap-2 px-2 sm:px-4 py-2 bg-sc-surface border-b border-sc-border">
        <div className="flex items-center gap-1.5 sm:gap-3 flex-1 min-w-0">
          <button onClick={onBack} className="p-1.5 shrink-0 text-sc-dim hover:text-white" aria-label="Back to drawings"><ArrowLeft size={18} /></button>
          <h2 className="text-sm font-semibold text-white truncate">{drawing.name}</h2>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => setAiOpen(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs whitespace-nowrap bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white hover:brightness-110"
            title="Generate a diagram from a description"
          >
            <Sparkles size={12} /> <span className="hidden min-[400px]:inline">AI Generate</span><span className="min-[400px]:hidden">AI</span>
          </button>
          <button
            onClick={() => save.mutate()}
            disabled={saving}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs whitespace-nowrap text-white disabled:opacity-50 transition-colors ${saved ? "bg-green-600" : "bg-sc-accent hover:bg-sc-accent-hover"}`}
          >
            {saving ? <Loader2 size={12} className="animate-spin" /> : saved ? <><Check size={12} /> Saved</> : <><Save size={12} /> Save</>}
          </button>
        </div>
      </div>
      <div
        className="flex-1 bg-white relative min-h-0"
        // Keep Excalidraw's bottom toolbar clear of the iOS home
        // indicator when fullscreen; resolves to 0 elsewhere.
        style={isMobile ? { paddingBottom: "env(safe-area-inset-bottom)" } : undefined}
      >
        <Suspense fallback={<div className="flex items-center justify-center h-full text-sc-dim"><Loader2 size={24} className="animate-spin" /></div>}>
          <ExcalidrawEditor
            initialData={{
              elements: (drawing.elements ?? []) as never,
              appState: initialAppState as never,
              files: (drawing.files ?? {}) as never,
            }}
            excalidrawAPI={(api: unknown) => { apiRef.current = api as ExcalidrawAPI }}
          />
        </Suspense>
      </div>

      {aiOpen && (
        <AIGenerateDialog
          onClose={() => setAiOpen(false)}
          onGenerated={async ({ elements: newElements, files }) => {
            const api = apiRef.current
            if (!api) throw new Error("Editor not ready yet - try again in a moment")
            const existing = api.getSceneElements()
            let dx = 0
            if (existing.length > 0) {
              let maxX = -Infinity
              for (const el of existing as Array<{ x?: number; width?: number }>) {
                const right = (el.x ?? 0) + (el.width ?? 0)
                if (right > maxX) maxX = right
              }
              dx = maxX + 80
            }
            const offsetElements = (newElements as Array<{ x?: number; y?: number }>).map((el) => ({
              ...el,
              x: (el.x ?? 0) + dx,
              y: el.y ?? 0,
            }))
            api.updateScene({ elements: [...existing, ...offsetElements] })
            if (files && Object.keys(files).length > 0 && api.addFiles) {
              api.addFiles(Object.values(files))
            }
            try { api.scrollToContent(offsetElements as never, { fitToContent: true }) } catch { /* ignore */ }
            setAiOpen(false)
          }}
        />
      )}
    </div>
  )

  return isMobile ? createPortal(editorBody, document.body) : editorBody
}

// ===== Main Page =====

export default function Draw() {
  const qc = useQueryClient()
  const [editId, setEditId] = useState<string | null>(null)
  const [confirmDel, setConfirmDel] = useState<{ id: string; name: string } | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [view, setView] = useState<"active" | "archived">("active")

  const { data, isLoading } = useQuery({
    queryKey: ["drawings", view],
    queryFn: () => apiFetch<{ drawings: DrawingListItem[] }>(`/v1/drawings?filter=${view}`),
  })

  const { data: editData } = useQuery({
    queryKey: ["drawing-detail", editId],
    queryFn: () => apiFetch<DrawingDetail>(`/v1/drawings/${editId}`),
    enabled: !!editId,
  })

  const createMutation = useMutation({
    mutationFn: ({ name, slug }: { name: string; slug: string }) =>
      apiFetch<DrawingDetail>("/v1/drawings", { method: "POST", body: JSON.stringify({ name, slug }) }),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ["drawings"] })
      setShowCreate(false)
      setEditId(data.id)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/drawings/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["drawings"] }),
  })

  // Archive = soft-hide from the Active list without deleting. Restore brings
  // it back. Both invalidate every ["drawings", …] view so the two tabs stay
  // in sync after a move.
  const archiveMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/drawings/${id}/archive`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["drawings"] }),
  })
  const unarchiveMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/drawings/${id}/unarchive`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["drawings"] }),
  })

  if (editId && editData) return <DrawingEditor drawing={editData} onBack={() => setEditId(null)} />

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-96 text-sc-dim">
        <Loader2 size={24} className="animate-spin" />
      </div>
    )
  }

  const drawings = data?.drawings ?? []
  const q = search.toLowerCase()
  const filtered = q
    ? drawings.filter((d) => d.name.toLowerCase().includes(q) || (d.description ?? "").toLowerCase().includes(q))
    : drawings
  const archivedView = view === "archived"

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-2xl font-bold text-white">Draw</h1>
          <span className="text-xs text-sc-dim">
            {drawings.length} {archivedView ? "archived" : `drawing${drawings.length === 1 ? "" : "s"}`}
          </span>
        </div>
        {!archivedView && (
          <div className="flex items-center gap-2">
            <button
              onClick={() => setAiOpen(true)}
              className="flex items-center gap-1 whitespace-nowrap px-3 py-1.5 rounded-lg bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white text-sm hover:brightness-110"
              title="Generate a new drawing from a description"
            >
              <Sparkles size={14} /> AI Generate
            </button>
            <button
              onClick={() => setShowCreate(true)}
              className="flex items-center gap-1 whitespace-nowrap px-3 py-1.5 rounded-lg bg-sc-accent text-white text-sm hover:bg-sc-accent-hover"
            >
              <Plus size={14} /> New Drawing
            </button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-3 top-2.5 text-sc-dim" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={archivedView ? "Search archived..." : "Search drawings..."}
            className="w-full bg-sc-surface border border-sc-border rounded-lg px-3 py-2 pl-8 text-sm text-sc-text-bright"
          />
        </div>
        {/* Active / Archived view toggle */}
        <div className="flex items-center rounded-lg border border-sc-border bg-sc-surface p-0.5 shrink-0">
          <button
            onClick={() => setView("active")}
            className={`px-3 py-1.5 rounded-md text-xs transition-colors ${!archivedView ? "bg-sc-elevated text-white" : "text-sc-dim hover:text-sc-text-secondary"}`}
          >
            Active
          </button>
          <button
            onClick={() => setView("archived")}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs transition-colors ${archivedView ? "bg-sc-elevated text-white" : "text-sc-dim hover:text-sc-text-secondary"}`}
          >
            <Archive size={12} /> Archived
          </button>
        </div>
      </div>

      {filtered.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filtered.map((d) => (
            <div
              key={d.id}
              className="p-4 bg-sc-surface border border-sc-border rounded-xl hover:border-sc-meta transition-colors group"
            >
              <div className="flex items-start justify-between mb-2">
                <div className="flex items-center gap-2 min-w-0">
                  <PencilRuler size={16} className="text-sc-accent shrink-0" />
                  <h3 className="text-sm font-semibold text-white truncate">{d.name}</h3>
                </div>
                <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                  {archivedView ? (
                    <button
                      onClick={(e) => { e.stopPropagation(); unarchiveMutation.mutate(d.id) }}
                      className="p-1 text-sc-meta hover:text-sc-accent"
                      title="Restore to Active"
                    >
                      <ArchiveRestore size={12} />
                    </button>
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); archiveMutation.mutate(d.id) }}
                      className="p-1 text-sc-meta hover:text-amber-400"
                      title="Archive"
                    >
                      <Archive size={12} />
                    </button>
                  )}
                  <button
                    onClick={(e) => { e.stopPropagation(); setConfirmDel({ id: d.id, name: d.name }) }}
                    className="p-1 text-sc-meta hover:text-red-400"
                    title="Delete permanently"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              {d.thumbnail && (
                <div className="mb-3 rounded-lg overflow-hidden border border-sc-border bg-sc-bg aspect-video">
                  <img src={d.thumbnail} alt="" className="w-full h-full object-contain" loading="lazy" />
                </div>
              )}
              {d.description && <p className="text-xs text-sc-dim mb-2 line-clamp-1">{d.description}</p>}
              <div className="flex items-center gap-3 text-[10px] text-sc-meta mb-3">
                <span>{d.element_count} element{d.element_count === 1 ? "" : "s"}</span>
                <span>
                  {archivedView && d.archived_at
                    ? `Archived ${new Date(d.archived_at).toLocaleDateString()}`
                    : new Date(d.updated_at).toLocaleDateString()}
                </span>
              </div>
              {archivedView ? (
                <div className="flex gap-2">
                  <button
                    onClick={() => unarchiveMutation.mutate(d.id)}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover transition-colors"
                  >
                    <ArchiveRestore size={12} /> Restore
                  </button>
                  <button
                    onClick={() => setEditId(d.id)}
                    className="px-3 py-1.5 rounded-lg text-xs bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong transition-colors"
                  >
                    Open
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setEditId(d.id)}
                  className="w-full text-center px-3 py-1.5 rounded-lg text-xs bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong transition-colors"
                >
                  Open Canvas
                </button>
              )}
            </div>
          ))}
        </div>
      ) : q ? (
        <div className="p-8 text-center text-sm text-sc-dim">
          No {archivedView ? "archived " : ""}drawings match "{search}"
        </div>
      ) : archivedView ? (
        <div className="p-16 rounded-xl border border-sc-border bg-sc-surface text-center">
          <Archive size={36} className="mx-auto mb-3 text-sc-meta" />
          <h3 className="text-sm font-medium text-white mb-1">No archived drawings</h3>
          <p className="text-xs text-sc-dim">
            Archive a drawing you're done with to tuck it out of the way here. Nothing is deleted - restore it anytime.
          </p>
        </div>
      ) : (
        <div className="p-16 rounded-xl border border-sc-border bg-sc-surface text-center">
          <PencilRuler size={36} className="mx-auto mb-3 text-sc-meta" />
          <h3 className="text-sm font-medium text-white mb-1">No drawings yet</h3>
          <p className="text-xs text-sc-dim mb-4">
            Sketch diagrams, architectures, flowcharts, or any visual idea - saved automatically and recallable later.
          </p>
          <button
            onClick={() => setShowCreate(true)}
            className="px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover"
          >
            Create your first drawing
          </button>
        </div>
      )}

      {showCreate && (
        <CreateDialog
          onClose={() => setShowCreate(false)}
          onCreate={(name, slug) => createMutation.mutate({ name, slug })}
        />
      )}

      {aiOpen && (
        <AIGenerateDialog
          onClose={() => setAiOpen(false)}
          onGenerated={async ({ elements, files, prompt }) => {
            // Build a sensible name + slug from the prompt
            const name = prompt.length > 60 ? prompt.slice(0, 60).trim() + "…" : prompt
            const baseSlug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "ai-diagram"
            const slug = `${baseSlug}-${Date.now().toString(36).slice(-5)}`

            const created = await apiFetch<DrawingDetail>("/v1/drawings", {
              method: "POST",
              body: JSON.stringify({
                name,
                slug,
                description: `Generated from: ${prompt}`,
                elements,
                files,
              }),
            })
            qc.invalidateQueries({ queryKey: ["drawings"] })
            setAiOpen(false)
            setEditId(created.id)
          }}
        />
      )}
      {confirmDel && (
        <ConfirmDialog
          title="Delete drawing?"
          message={`"${confirmDel.name}" will be permanently deleted. This can't be undone.`}
          confirmLabel="Delete"
          pending={deleteMutation.isPending}
          onCancel={() => setConfirmDel(null)}
          onConfirm={() => { deleteMutation.mutate(confirmDel.id); setConfirmDel(null) }}
        />
      )}
    </div>
  )
}
