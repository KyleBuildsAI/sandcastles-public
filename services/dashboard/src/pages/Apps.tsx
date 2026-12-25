import { useState, useMemo, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { useNavigate, useSearchParams } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Search, Plus, Star, X, Trash2, Pencil, Loader2, Globe, LayoutGrid,
  Blocks, Rocket, ExternalLink, Sparkles, Clock, RotateCw, Download, Command, GripVertical,
} from "../components/lucide"
import WidgetFrame from "../components/WidgetFrame"
import ConfirmDialog from "../components/ConfirmDialog"

// ===== Types =====

type Kind = "external" | "internal" | "widget" | "build"

interface AppTile {
  id: string
  name: string
  description: string | null
  category: string
  kind: Kind
  url: string | null
  route: string | null
  ref_id: string | null
  icon: string | null
  color: string | null
  favorite: boolean
  sort_order: number
  open_count: number
  last_opened_at: string | null
}

interface Sources {
  widgets: Array<{ id: string; name: string; slug: string }>
  builds: Array<{ id: string; prompt: string; category: string }>
}

interface WidgetRender { tier: "A" | "B" | "C"; slug: string; name: string; ui_html: string }

// ===== Helpers =====

// Subtle deterministic tint per category so the grid has life without leaving
// the sc-* token system for the chrome.
const TILE_TINTS = [
  "bg-sky-500/15 text-sky-300", "bg-violet-500/15 text-violet-300",
  "bg-emerald-500/15 text-emerald-300", "bg-amber-500/15 text-amber-300",
  "bg-rose-500/15 text-rose-300", "bg-cyan-500/15 text-cyan-300",
  "bg-fuchsia-500/15 text-fuchsia-300", "bg-indigo-500/15 text-indigo-300",
]
function tintFor(s: string): string {
  let h = 0
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return TILE_TINTS[h % TILE_TINTS.length]
}

const KIND_META: Record<Kind, { label: string; icon: typeof Globe }> = {
  external: { label: "External", icon: Globe },
  internal: { label: "Internal", icon: LayoutGrid },
  widget: { label: "Widget", icon: Blocks },
  build: { label: "Build", icon: Rocket },
}

// Dashboard pages that make sense as internal app tiles.
const INTERNAL_ROUTES = [
  "/terminal", "/chat", "/draw", "/sandbar-design", "/widgets", "/canvas",
  "/kanban", "/schedules", "/workflows", "/models", "/cost", "/headhunter",
  "/memory", "/agents", "/multi-agents", "/projects",
]

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)

function openHtmlInNewTab(html: string) {
  const blob = new Blob([html], { type: "text/html" })
  const url = URL.createObjectURL(blob)
  window.open(url, "_blank", "noopener")
  setTimeout(() => URL.revokeObjectURL(url), 15000)
}
function downloadHtml(html: string, name: string) {
  const blob = new Blob([html], { type: "text/html" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `${name.replace(/[^\w.-]+/g, "-") || "app"}.html`
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
}

// ===== Runtime overlay (widget / build apps) =====

// Launches a widget or build in a fullscreen overlay. Portaled to document.body
// so the fixed overlay covers the true viewport (the app shell's backdrop-filter
// panel would otherwise clip it at the sidebar).
function AppRuntime({ app, onClose }: { app: AppTile; onClose: () => void }) {
  const [widget, setWidget] = useState<WidgetRender | null>(null)
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true); setError(null); setWidget(null); setHtml(null)
    ;(async () => {
      try {
        if (app.kind === "widget" && app.ref_id) {
          const w = await apiFetch<WidgetRender>(`/v1/widgets/${app.ref_id}/render`)
          if (!cancelled) setWidget(w)
        } else if (app.kind === "build" && app.ref_id) {
          const d = await apiFetch<{ design: { html: string | null } }>(`/v1/sandbar/designs/${app.ref_id}`)
          if (!cancelled) setHtml(d.design.html ?? "<p style='opacity:.6'>This build has no HTML.</p>")
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => { cancelled = true }
  }, [app])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const content = widget ? widget.ui_html : html
  function openNewTab() {
    if (widget?.tier === "C") window.open(`/v1/widgets/c/${widget.slug}`, "_blank", "noopener")
    else if (content) openHtmlInNewTab(content)
  }

  const btn = "flex items-center gap-1 text-xs text-sc-muted hover:text-white px-2 py-1 rounded hover:bg-sc-hover"

  return createPortal(
    <div className="fixed inset-0 z-[70] bg-sc-bg flex flex-col">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border bg-sc-bg-raised shrink-0">
        <span className="text-lg leading-none">{app.icon || "▶"}</span>
        <span className="text-sm font-medium text-white truncate">{app.name}</span>
        <span className="text-[10px] text-sc-dim px-1.5 py-0.5 rounded bg-sc-hover">{KIND_META[app.kind].label}</span>
        <div className="ml-auto flex items-center gap-1">
          <button onClick={() => setReloadKey((k) => k + 1)} className={btn} title="Reload"><RotateCw size={13} /> Reload</button>
          {content && <button onClick={openNewTab} className={btn} title="Open in a new tab"><ExternalLink size={13} /> New tab</button>}
          {content && <button onClick={() => downloadHtml(content, app.name)} className={btn} title="Download HTML"><Download size={13} /> Download</button>}
          <button onClick={onClose} className={btn} title="Close (Esc)"><X size={14} /> Close</button>
        </div>
      </div>
      <div className="flex-1 min-h-0">
        {loading ? (
          <div className="h-full flex items-center justify-center text-sc-muted gap-2"><Loader2 size={18} className="animate-spin" /> Loading…</div>
        ) : error ? (
          <div className="h-full flex items-center justify-center text-sc-error text-sm px-6 text-center">{error}</div>
        ) : widget ? (
          widget.tier === "C" ? (
            <iframe key={`${widget.slug}-${reloadKey}`} title={app.name} src={`/v1/widgets/c/${widget.slug}`} sandbox="allow-scripts" referrerPolicy="no-referrer" className="w-full h-full bg-sc-bg-raised" />
          ) : (
            <WidgetFrame key={reloadKey} uiHtml={widget.ui_html} title={app.name} className="w-full h-full bg-sc-bg-raised" />
          )
        ) : html !== null ? (
          <iframe key={reloadKey} title={app.name} srcDoc={html} sandbox="allow-scripts allow-forms allow-popups" className="w-full h-full bg-white" />
        ) : null}
      </div>
    </div>,
    document.body,
  )
}

// ===== Add / Edit modal =====

function AppFormModal({ editApp, sources, onClose, onSaved }: {
  editApp: AppTile | null
  sources: Sources | undefined
  onClose: () => void
  onSaved: () => void
}) {
  const isEdit = !!editApp
  const [kind, setKind] = useState<Kind>(editApp?.kind ?? "external")
  const [name, setName] = useState(editApp?.name ?? "")
  const [description, setDescription] = useState(editApp?.description ?? "")
  const [category, setCategory] = useState(editApp?.category ?? "Other")
  const [icon, setIcon] = useState(editApp?.icon ?? "")
  const [url, setUrl] = useState(editApp?.url ?? "")
  const [route, setRoute] = useState(editApp?.route ?? INTERNAL_ROUTES[0])
  const [refId, setRefId] = useState(editApp?.ref_id ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Adding a widget/build defaults the name + icon from the picked source.
  function pickWidget(id: string) {
    setRefId(id)
    const w = sources?.widgets.find((x) => x.id === id)
    if (w && !name) setName(w.name)
    if (!icon) setIcon("🧩")
    if (category === "Other") setCategory("Widget")
  }
  function pickBuild(id: string) {
    setRefId(id)
    const b = sources?.builds.find((x) => x.id === id)
    if (b && !name) setName(b.prompt.slice(0, 48))
    if (!icon) setIcon("🏖️")
    if (category === "Other") setCategory("Build")
  }

  async function save() {
    setBusy(true); setError(null)
    try {
      const body: Record<string, unknown> = isEdit
        ? { name, description, category, icon }
        : { name, description, category, icon, kind, url, route, ref_id: refId }
      if (isEdit) {
        await apiFetch(`/v1/apps/${editApp!.id}`, { method: "PUT", body: JSON.stringify(body) })
      } else {
        await apiFetch("/v1/apps", { method: "POST", body: JSON.stringify(body) })
      }
      onSaved()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const canSave = name.trim() &&
    (isEdit ||
      (kind === "external" && /^https?:\/\//i.test(url)) ||
      (kind === "internal" && route.startsWith("/")) ||
      ((kind === "widget" || kind === "build") && refId))

  return createPortal(
    <div className="fixed inset-0 z-[80] bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-white">{isEdit ? "Edit app" : "Add app"}</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={20} /></button>
        </div>

        <div className="space-y-3">
          {!isEdit && (
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(KIND_META) as Kind[]).map((k) => {
                const Icon = KIND_META[k].icon
                return (
                  <button key={k} onClick={() => setKind(k)}
                    className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${kind === k ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
                    <Icon size={13} /> {KIND_META[k].label}
                  </button>
                )
              })}
            </div>
          )}

          {/* Target field per kind (add mode only) */}
          {!isEdit && kind === "external" && (
            <div>
              <label className="text-xs text-sc-muted mb-1 block">URL</label>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
            </div>
          )}
          {!isEdit && kind === "internal" && (
            <div>
              <label className="text-xs text-sc-muted mb-1 block">Dashboard page</label>
              <select value={route} onChange={(e) => setRoute(e.target.value)} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm">
                {INTERNAL_ROUTES.map((r) => <option key={r} value={r}>{r}</option>)}
              </select>
            </div>
          )}
          {!isEdit && kind === "widget" && (
            <div>
              <label className="text-xs text-sc-muted mb-1 block">Widget</label>
              <select value={refId} onChange={(e) => pickWidget(e.target.value)} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm">
                <option value="">Select a widget…</option>
                {(sources?.widgets ?? []).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </div>
          )}
          {!isEdit && kind === "build" && (
            <div>
              <label className="text-xs text-sc-muted mb-1 block">Build</label>
              <select value={refId} onChange={(e) => pickBuild(e.target.value)} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm">
                <option value="">Select a build…</option>
                {(sources?.builds ?? []).map((b) => <option key={b.id} value={b.id}>{b.prompt.slice(0, 60)}</option>)}
              </select>
            </div>
          )}

          <div className="flex gap-2">
            <div className="w-16">
              <label className="text-xs text-sc-muted mb-1 block">Icon</label>
              <input value={icon} onChange={(e) => setIcon(e.target.value)} placeholder="🚀" maxLength={4} className="w-full px-2 py-2 rounded bg-sc-bg border border-sc-border text-white text-lg text-center" />
            </div>
            <div className="flex-1">
              <label className="text-xs text-sc-muted mb-1 block">Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="My app" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
            </div>
          </div>
          <div>
            <label className="text-xs text-sc-muted mb-1 block">Category</label>
            <input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="Productivity" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
          </div>
          <div>
            <label className="text-xs text-sc-muted mb-1 block">Description <span className="text-sc-dim">(optional)</span></label>
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is it?" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
          </div>

          {error && <p className="text-xs text-sc-error">{error}</p>}
          <button onClick={save} disabled={!canSave || busy}
            className="w-full py-2 rounded bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 text-white text-sm font-medium flex items-center justify-center gap-2">
            {busy ? <Loader2 size={14} className="animate-spin" /> : null}
            {isEdit ? "Save changes" : "Add app"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ===== App tile =====

// Tile icon: real favicon for external apps (privacy-respecting DDG service),
// falling back to the app's emoji / a generic glyph if it fails to load.
function AppIcon({ app }: { app: AppTile }) {
  const [failed, setFailed] = useState(false)
  const host = useMemo(() => {
    if (app.kind !== "external" || !app.url) return null
    try { return new URL(app.url).host } catch { return null }
  }, [app.kind, app.url])
  if (host && !failed) {
    return (
      <img src={`https://icons.duckduckgo.com/ip3/${host}.ico`} alt="" loading="lazy"
        onError={() => setFailed(true)} className="w-6 h-6 rounded" />
    )
  }
  return <>{app.icon || <LayoutGrid size={18} />}</>
}

interface DnD {
  isOver: boolean
  onStart: () => void
  onOver: (e: React.DragEvent) => void
  onDrop: (e: React.DragEvent) => void
  onEnd: () => void
}

function AppTileCard({ app, onLaunch, onToggleFav, onEdit, onDelete, dnd }: {
  app: AppTile
  onLaunch: (a: AppTile) => void
  onToggleFav: (a: AppTile) => void
  onEdit: (a: AppTile) => void
  onDelete: (a: AppTile) => void
  dnd?: DnD
}) {
  const KindIcon = KIND_META[app.kind].icon
  return (
    <div
      className={`group relative rounded-xl transition-shadow ${dnd?.isOver ? "ring-2 ring-sc-accent" : ""}`}
      onDragOver={dnd?.onOver}
      onDrop={dnd?.onDrop}
      onDragEnd={dnd?.onEnd}
    >
      <button onClick={() => onLaunch(app)}
        className="w-full text-left p-4 rounded-xl border border-sc-border bg-sc-surface hover:border-sc-accent/50 hover:bg-sc-elevated/40 transition-colors flex items-start gap-3">
        <div className={`shrink-0 w-11 h-11 rounded-xl flex items-center justify-center text-xl ${tintFor(app.category)}`}
          style={app.color ? { background: `${app.color}22`, color: app.color } : undefined}>
          <AppIcon app={app} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-white truncate pr-6">{app.name}</div>
          <div className="text-xs text-sc-dim line-clamp-1 mt-0.5">{app.description || app.category}</div>
          <div className="flex items-center gap-1 mt-1.5 text-[10px] text-sc-meta">
            <KindIcon size={10} /> {KIND_META[app.kind].label}
            {app.open_count > 0 && <span className="ml-1">· {app.open_count} opens</span>}
          </div>
        </div>
      </button>

      {/* Drag handle - reorderable grids only */}
      {dnd && (
        <div draggable onDragStart={dnd.onStart}
          className="absolute top-1.5 left-1.5 p-0.5 rounded cursor-grab active:cursor-grabbing text-sc-border-strong hover:text-sc-muted opacity-0 group-hover:opacity-100"
          title="Drag to reorder">
          <GripVertical size={13} />
        </div>
      )}

      {/* Favorite star - always visible */}
      <button onClick={() => onToggleFav(app)} title={app.favorite ? "Unfavorite" : "Favorite"}
        className={`absolute top-2 right-2 p-1 rounded ${app.favorite ? "text-amber-400" : "text-sc-border-strong hover:text-sc-muted opacity-0 group-hover:opacity-100"}`}>
        <Star size={14} fill={app.favorite ? "currentColor" : "none"} />
      </button>

      {/* Edit + remove - on hover */}
      <div className="absolute bottom-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <button onClick={() => onEdit(app)} title="Edit" className="p-1 rounded text-sc-muted hover:text-white hover:bg-sc-hover"><Pencil size={12} /></button>
        <button onClick={() => onDelete(app)} title="Remove" className="p-1 rounded text-sc-muted hover:text-sc-error hover:bg-sc-hover"><Trash2 size={12} /></button>
      </div>
    </div>
  )
}

// ===== Page =====

export default function Apps() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<string>("all") // "all" | "favorites" | <category>
  const [runtimeApp, setRuntimeApp] = useState<AppTile | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [editApp, setEditApp] = useState<AppTile | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<AppTile | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()

  const { data, isLoading } = useQuery({ queryKey: ["apps"], queryFn: () => apiFetch<{ apps: AppTile[] }>("/v1/apps") })
  const { data: sources } = useQuery({ queryKey: ["apps-sources"], queryFn: () => apiFetch<Sources>("/v1/apps/sources") })

  const apps = useMemo(() => data?.apps ?? [], [data])

  // The global ⌘K palette navigates here with ?open=<id> to launch a widget/build
  // app in the runtime; honor it once the apps have loaded, then clear the param.
  useEffect(() => {
    const openId = searchParams.get("open")
    if (!openId || apps.length === 0) return
    const a = apps.find((x) => x.id === openId)
    if (a) {
      if (a.kind === "widget" || a.kind === "build") setRuntimeApp(a)
      else if (a.kind === "external" && a.url) window.open(a.url, "_blank", "noopener,noreferrer")
      else if (a.kind === "internal" && a.route) navigate(a.route)
    }
    const next = new URLSearchParams(searchParams); next.delete("open"); setSearchParams(next, { replace: true })
  }, [searchParams, apps, navigate, setSearchParams])

  // Favorite toggles optimistically so the star feels instant even on a slow link.
  const favMut = useMutation({
    mutationFn: (a: AppTile) => apiFetch(`/v1/apps/${a.id}`, { method: "PUT", body: JSON.stringify({ favorite: !a.favorite }) }),
    onMutate: async (a) => {
      await qc.cancelQueries({ queryKey: ["apps"] })
      const prev = qc.getQueryData<{ apps: AppTile[] }>(["apps"])
      qc.setQueryData<{ apps: AppTile[] }>(["apps"], (old) => old ? { apps: old.apps.map((x) => x.id === a.id ? { ...x, favorite: !x.favorite } : x) } : old)
      return { prev }
    },
    onError: (_e, _a, ctx) => { if (ctx?.prev) qc.setQueryData(["apps"], ctx.prev) },
    onSettled: () => qc.invalidateQueries({ queryKey: ["apps"] }),
  })
  const delMut = useMutation({
    mutationFn: (a: AppTile) => apiFetch(`/v1/apps/${a.id}`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["apps"] }); qc.invalidateQueries({ queryKey: ["apps-sources"] }); setConfirmDelete(null) },
  })

  function launch(app: AppTile) {
    apiFetch(`/v1/apps/${app.id}/open`, { method: "POST" }).then(() => qc.invalidateQueries({ queryKey: ["apps"] })).catch(() => {})
    if (app.kind === "external" && app.url) window.open(app.url, "_blank", "noopener,noreferrer")
    else if (app.kind === "internal" && app.route) navigate(app.route)
    else setRuntimeApp(app)
  }

  async function addSource(kind: "widget" | "build", ref: { id: string; name: string; icon: string; category: string }) {
    try {
      await apiFetch("/v1/apps", { method: "POST", body: JSON.stringify({ name: ref.name, kind, ref_id: ref.id, icon: ref.icon, category: ref.category }) })
      qc.invalidateQueries({ queryKey: ["apps"] }); qc.invalidateQueries({ queryKey: ["apps-sources"] })
    } catch { /* surfaced elsewhere; keep the row visible on failure */ }
  }

  const q = search.toLowerCase().trim()
  const categories = useMemo(() => [...new Set(apps.map((a) => a.category))].sort(), [apps])
  const favorites = useMemo(() => apps.filter((a) => a.favorite), [apps])
  const recents = useMemo(
    () => apps.filter((a) => a.last_opened_at).sort((a, b) => (b.last_opened_at! < a.last_opened_at! ? -1 : 1)).slice(0, 6),
    [apps],
  )

  const filtered = useMemo(() => apps.filter((a) => {
    if (filter === "favorites" && !a.favorite) return false
    if (filter !== "favorites" && filter !== "all" && a.category !== filter) return false
    if (q && !(a.name.toLowerCase().includes(q) || (a.description ?? "").toLowerCase().includes(q) || a.category.toLowerCase().includes(q))) return false
    return true
  }), [apps, filter, q])

  const sectioned = filter === "all" && !q

  // Sources you haven't added yet (dedupe by ref_id already in apps).
  const addedRefs = useMemo(() => new Set(apps.filter((a) => a.ref_id).map((a) => a.ref_id)), [apps])
  const suggestable = useMemo(() => {
    const w = (sources?.widgets ?? []).filter((x) => !addedRefs.has(x.id)).map((x) => ({ kind: "widget" as const, id: x.id, name: x.name, icon: "🧩", category: "Widget" }))
    const b = (sources?.builds ?? []).filter((x) => !addedRefs.has(x.id)).map((x) => ({ kind: "build" as const, id: x.id, name: x.prompt.slice(0, 40), icon: "🏖️", category: "Build" }))
    return [...w, ...b]
  }, [sources, addedRefs])

  // Drag-to-reorder (Favorites + All apps grids). Moves a tile before the drop
  // target within the same favorite bucket, updates order optimistically, and
  // persists only the tiles whose sort_order actually changed.
  // draggedId lives in a ref too so the drop handler reads it synchronously
  // (React state may not have flushed between dragstart and drop).
  const draggedIdRef = useRef<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)

  async function reorder(fromId: string, toId: string) {
    const dragged = apps.find((a) => a.id === fromId)
    const target = apps.find((a) => a.id === toId)
    if (!dragged || !target || fromId === toId || dragged.favorite !== target.favorite) return
    const order = apps.map((a) => a.id)
    order.splice(order.indexOf(fromId), 1)
    order.splice(order.indexOf(toId), 0, fromId)
    const newSort = new Map(order.map((id, i) => [id, i]))
    const byId = new Map(apps.map((a) => [a.id, a]))
    qc.setQueryData<{ apps: AppTile[] }>(["apps"], () => ({ apps: order.map((id, i) => ({ ...byId.get(id)!, sort_order: i })) }))
    const changed = apps.filter((a) => newSort.get(a.id) !== a.sort_order)
    await Promise.all(changed.map((a) => apiFetch(`/v1/apps/${a.id}`, { method: "PUT", body: JSON.stringify({ sort_order: newSort.get(a.id) }) }).catch(() => {})))
    qc.invalidateQueries({ queryKey: ["apps"] })
  }

  const dndFor = (app: AppTile): DnD => ({
    isOver: dragOverId === app.id,
    onStart: () => { draggedIdRef.current = app.id },
    onOver: (e) => { const d = draggedIdRef.current; if (d && d !== app.id) { e.preventDefault(); setDragOverId(app.id) } },
    onDrop: (e) => { e.preventDefault(); const d = draggedIdRef.current; if (d) reorder(d, app.id); draggedIdRef.current = null; setDragOverId(null) },
    onEnd: () => { draggedIdRef.current = null; setDragOverId(null) },
  })

  const gridCls = "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3"
  const tileProps = { onLaunch: launch, onToggleFav: favMut.mutate, onEdit: setEditApp, onDelete: setConfirmDelete }

  return (
    <div className="max-w-6xl space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2"><Rocket size={22} className="text-sc-accent" /> Apps</h1>
          <p className="text-sm text-sc-muted mt-0.5">Your launchpad - build tools, external services and pages, all in one place.</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => window.dispatchEvent(new Event("open-command-palette"))} title="Quick launch (⌘K)"
            className="flex items-center gap-1.5 px-2.5 py-2 rounded-lg border border-sc-border text-sc-muted hover:text-white hover:bg-sc-hover text-xs">
            <Command size={13} /> <span className="hidden sm:inline">{isMac ? "⌘K" : "Ctrl K"}</span>
          </button>
          <div className="relative w-48 sm:w-56">
            <Search size={14} className="absolute left-3 top-2.5 text-sc-dim" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search apps…"
              className="w-full bg-sc-surface border border-sc-border rounded-lg px-3 py-2 pl-8 text-sm text-sc-text-bright" />
          </div>
          <button onClick={() => setShowAdd(true)} className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sc-accent hover:bg-sc-accent-strong text-white text-sm font-medium shrink-0">
            <Plus size={15} /> Add app
          </button>
        </div>
      </div>

      {/* Filter chips */}
      <div className="flex flex-wrap gap-1.5">
        <button onClick={() => setFilter("favorites")}
          className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs border ${filter === "favorites" ? "border-amber-400/60 bg-amber-400/10 text-amber-300" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
          <Star size={12} /> Favorites{favorites.length ? ` · ${favorites.length}` : ""}
        </button>
        <button onClick={() => setFilter("all")}
          className={`px-2.5 py-1 rounded-lg text-xs border ${filter === "all" ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
          All · {apps.length}
        </button>
        {categories.map((c) => (
          <button key={c} onClick={() => setFilter(c)}
            className={`px-2.5 py-1 rounded-lg text-xs border ${filter === c ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
            {c}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="text-sc-dim flex items-center gap-2 py-8"><Loader2 size={16} className="animate-spin" /> Loading apps…</div>
      ) : sectioned ? (
        <div className="space-y-8">
          {recents.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim mb-3 flex items-center gap-1.5"><Clock size={12} /> Recently used</h2>
              <div className={gridCls}>
                {recents.map((a) => <AppTileCard key={a.id} app={a} {...tileProps} />)}
              </div>
            </section>
          )}

          {favorites.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim mb-3 flex items-center gap-1.5"><Star size={12} className="text-amber-400" /> Favorites</h2>
              <div className={gridCls}>
                {favorites.map((a) => <AppTileCard key={a.id} app={a} {...tileProps} dnd={dndFor(a)} />)}
              </div>
            </section>
          )}

          {suggestable.length > 0 && (
            <section>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim mb-3 flex items-center gap-1.5"><Sparkles size={12} className="text-sc-accent" /> Add from your Widgets & Builds</h2>
              <div className={gridCls}>
                {suggestable.slice(0, 8).map((s) => (
                  <button key={`${s.kind}-${s.id}`} onClick={() => addSource(s.kind, s)}
                    className="text-left p-4 rounded-xl border border-dashed border-sc-border bg-sc-surface/50 hover:border-sc-accent/50 hover:bg-sc-elevated/40 transition-colors flex items-center gap-3">
                    <div className={`shrink-0 w-10 h-10 rounded-xl flex items-center justify-center text-lg ${tintFor(s.category)}`}>{s.icon}</div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-white truncate">{s.name}</div>
                      <div className="text-[10px] text-sc-meta">{s.category}</div>
                    </div>
                    <Plus size={16} className="text-sc-accent shrink-0" />
                  </button>
                ))}
              </div>
            </section>
          )}

          <section>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim mb-3 flex items-center gap-1.5"><LayoutGrid size={12} /> All apps <span className="normal-case font-normal text-sc-meta tracking-normal">· drag to reorder</span></h2>
            <div className={gridCls}>
              {apps.filter((a) => !a.favorite).map((a) => <AppTileCard key={a.id} app={a} {...tileProps} dnd={dndFor(a)} />)}
            </div>
          </section>
        </div>
      ) : filtered.length > 0 ? (
        <div className={gridCls}>
          {filtered.map((a) => <AppTileCard key={a.id} app={a} {...tileProps} />)}
        </div>
      ) : (
        <div className="p-12 rounded-xl border border-sc-border bg-sc-surface text-center">
          <Rocket size={36} className="mx-auto mb-3 text-sc-meta" />
          <h3 className="text-sm font-medium text-white mb-1">No apps here</h3>
          <p className="text-xs text-sc-dim">{filter === "favorites" ? "Star an app to pin it here." : "Try a different filter, or add an app."}</p>
        </div>
      )}

      {runtimeApp && <AppRuntime app={runtimeApp} onClose={() => setRuntimeApp(null)} />}
      {showAdd && <AppFormModal editApp={null} sources={sources} onClose={() => setShowAdd(false)} onSaved={() => { setShowAdd(false); qc.invalidateQueries({ queryKey: ["apps"] }); qc.invalidateQueries({ queryKey: ["apps-sources"] }) }} />}
      {editApp && <AppFormModal editApp={editApp} sources={sources} onClose={() => setEditApp(null)} onSaved={() => { setEditApp(null); qc.invalidateQueries({ queryKey: ["apps"] }) }} />}
      {confirmDelete && (
        <ConfirmDialog
          title="Remove app"
          message={`Remove “${confirmDelete.name}” from your launchpad? This doesn't delete the underlying widget, build, or site.`}
          confirmLabel="Remove"
          pending={delMut.isPending}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => delMut.mutate(confirmDelete)}
        />
      )}
    </div>
  )
}
