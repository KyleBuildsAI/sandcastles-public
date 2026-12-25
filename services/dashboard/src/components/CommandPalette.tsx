/**
 * Global ⌘K / Ctrl-K command palette. Mounted once (authed) in App.tsx, it lets
 * you jump to any nav page or launch any app from anywhere. Opens on the
 * keyboard shortcut or a window "open-command-palette" event (so buttons like
 * the Apps header can trigger it too).
 *
 * Empty query → grouped Recent / Pages / Apps (recently-used first). Typing →
 * a flat ranked filter. Launch: external → new tab, internal → navigate,
 * widget/build → /apps?open=<id> so the hub opens its runtime.
 */
import { useState, useMemo, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { useNavigate } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Search } from "../components/lucide"
import type { IconType } from "./icons"
import { topItems, navGroups, bottomItems } from "./Layout"

interface AppTile {
  id: string; name: string; category: string
  kind: "external" | "internal" | "widget" | "build"
  url: string | null; route: string | null; ref_id: string | null; icon: string | null
  open_count: number; last_opened_at: string | null
}

type PaletteItem =
  | { key: string; kind: "page"; label: string; sub: string; to: string; Icon: IconType }
  | { key: string; kind: "app"; label: string; sub: string; app: AppTile }

// Favicon for external app items; emoji fallback otherwise.
function ItemIcon({ item }: { item: PaletteItem }) {
  const [failed, setFailed] = useState(false)
  if (item.kind === "page") return <item.Icon size={15} />
  const a = item.app
  const host = a.kind === "external" && a.url ? (() => { try { return new URL(a.url!).host } catch { return null } })() : null
  if (host && !failed) return <img src={`https://icons.duckduckgo.com/ip3/${host}.ico`} alt="" className="w-4 h-4 rounded" onError={() => setFailed(true)} />
  return <span className="text-sm">{a.icon || "▶"}</span>
}

export default function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState("")
  const [idx, setIdx] = useState(0)
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const { data } = useQuery({ queryKey: ["apps"], queryFn: () => apiFetch<{ apps: AppTile[] }>("/v1/apps"), enabled: open })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen((o) => !o) }
    }
    const onEvt = () => setOpen(true)
    window.addEventListener("keydown", onKey)
    window.addEventListener("open-command-palette", onEvt)
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("open-command-palette", onEvt) }
  }, [])

  useEffect(() => { if (open) { setQ(""); setIdx(0); setTimeout(() => inputRef.current?.focus(), 20) } }, [open])
  useEffect(() => { setIdx(0) }, [q])
  useEffect(() => { listRef.current?.querySelector<HTMLElement>(`[data-i="${idx}"]`)?.scrollIntoView({ block: "nearest" }) }, [idx])

  const pages: PaletteItem[] = useMemo(() => {
    const flat: PaletteItem[] = []
    for (const it of topItems) flat.push({ key: "p" + it.to, kind: "page", label: it.label, sub: "Page", to: it.to, Icon: it.icon })
    for (const g of navGroups) for (const it of g.items) flat.push({ key: "p" + it.to, kind: "page", label: it.label, sub: g.label, to: it.to, Icon: it.icon })
    for (const it of bottomItems) flat.push({ key: "p" + it.to, kind: "page", label: it.label, sub: "Page", to: it.to, Icon: it.icon })
    return flat
  }, [])

  const toAppItem = (a: AppTile): PaletteItem => ({ key: "a" + a.id, kind: "app", label: a.name, sub: `App · ${a.category}`, app: a })
  const appList = useMemo(() => data?.apps ?? [], [data])

  // Grouped when idle; flat ranked filter when searching.
  const groups = useMemo(() => {
    const s = q.toLowerCase().trim()
    if (s) {
      const all = [...pages, ...appList.map(toAppItem)]
      const filtered = all.filter((i) => i.label.toLowerCase().includes(s) || i.sub.toLowerCase().includes(s)).slice(0, 50)
      return [{ label: "", items: filtered }]
    }
    const recent = appList.filter((a) => a.last_opened_at)
      .sort((a, b) => (a.last_opened_at! < b.last_opened_at! ? 1 : -1)).slice(0, 5).map(toAppItem)
    const recentIds = new Set(recent.map((i) => (i.kind === "app" ? i.app.id : "")))
    const others = appList.filter((a) => !recentIds.has(a.id)).map(toAppItem)
    return [
      { label: "Recent", items: recent },
      { label: "Pages", items: pages },
      { label: "Apps", items: others },
    ].filter((g) => g.items.length > 0)
  }, [q, pages, appList])

  // Precompute a global index per item so keyboard nav works across groups.
  const rendered = useMemo(() => {
    let offset = 0
    return groups.map((g) => {
      const items = g.items.map((it, j) => ({ it, i: offset + j }))
      offset += g.items.length
      return { label: g.label, items }
    })
  }, [groups])
  const flatCount = useMemo(() => groups.reduce((n, g) => n + g.items.length, 0), [groups])
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])

  function run(item: PaletteItem) {
    setOpen(false)
    if (item.kind === "page") { navigate(item.to); return }
    const a = item.app
    apiFetch(`/v1/apps/${a.id}/open`, { method: "POST" }).catch(() => {})
    if (a.kind === "external" && a.url) window.open(a.url, "_blank", "noopener,noreferrer")
    else if (a.kind === "internal" && a.route) navigate(a.route)
    else navigate(`/apps?open=${a.id}`)
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(i + 1, flatCount - 1)) }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(i - 1, 0)) }
    else if (e.key === "Enter") { e.preventDefault(); const it = flat[idx]; if (it) run(it) }
    else if (e.key === "Escape") { e.preventDefault(); setOpen(false) }
  }

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-[90] bg-black/60 flex items-start justify-center pt-[14vh] p-4" onClick={() => setOpen(false)}>
      <div role="dialog" aria-modal="true" aria-label="Command palette"
        className="w-full max-w-xl bg-sc-surface border border-sc-border-strong rounded-xl shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-3 border-b border-sc-border">
          <Search size={16} className="text-sc-dim shrink-0" />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKeyDown}
            role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-activedescendant={`cmdk-opt-${idx}`}
            placeholder="Search pages and apps…" className="flex-1 bg-transparent py-3 text-sm text-sc-text-bright focus:outline-none" />
          <kbd className="text-[10px] text-sc-meta border border-sc-border rounded px-1.5 py-0.5">esc</kbd>
        </div>
        <div ref={listRef} id="cmdk-list" role="listbox" className="max-h-[55vh] overflow-y-auto py-1">
          {flatCount === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-sc-dim">Nothing matches “{q}”</div>
          ) : rendered.map((g) => (
            <div key={g.label || "results"}>
              {g.label && <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-sc-meta">{g.label}</div>}
              {g.items.map(({ it, i }) => (
                <button key={it.key} id={`cmdk-opt-${i}`} data-i={i} role="option" aria-selected={i === idx}
                  onMouseEnter={() => setIdx(i)} onClick={() => run(it)}
                  className={`w-full flex items-center gap-3 px-3 py-2 text-left ${i === idx ? "bg-sc-accent/15" : "hover:bg-sc-hover"}`}>
                  <span className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 bg-sc-elevated text-sc-muted">
                    <ItemIcon item={it} />
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm text-white truncate">{it.label}</span>
                    <span className="block text-[10px] text-sc-meta">{it.sub}</span>
                  </span>
                  {i === idx && <kbd className="text-[10px] text-sc-meta border border-sc-border rounded px-1.5 py-0.5">↵</kbd>}
                </button>
              ))}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3 px-3 py-1.5 border-t border-sc-border text-[10px] text-sc-meta">
          <span><kbd className="border border-sc-border rounded px-1">↑</kbd><kbd className="border border-sc-border rounded px-1 ml-0.5">↓</kbd> navigate</span>
          <span><kbd className="border border-sc-border rounded px-1">↵</kbd> open</span>
          <span><kbd className="border border-sc-border rounded px-1">esc</kbd> close</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
