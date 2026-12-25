/**
 * SandBar Design - SandCastles' own build surface. Describe a website or app,
 * pick a model, and it generates a complete, self-contained HTML build rendered
 * live in a preview you can refine, open, or download.
 *
 * Generation is async: POST creates a design row and returns its id, then we
 * poll it to completion (a full build can take minutes, which used to blow past
 * the browser fetch timeout as "Failed to fetch"). Every build is saved to a
 * browsable history, tagged by category.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  LayoutTemplate, Globe, AppWindow, Presentation, Wand2, Loader2, Download, ExternalLink,
  RefreshCw, Sparkles, History, Trash2, Component, Mail, Gamepad2, Shapes, Clock,
  Maximize2, Minimize2, Mic, MicOff,
} from "../components/lucide"
import { apiFetch } from "../lib/api"
import { useSpeechRecognition } from "../chat/voice/useSpeechRecognition"

interface ModelInfo { name: string; display_name?: string; enabled?: boolean; provider?: string }
interface DesignRow {
  id: string; prompt: string; category: string; model: string | null
  status: "pending" | "done" | "error"; error: string | null; created_at: string; has_html?: boolean
}
interface DesignFull extends DesignRow { html: string | null }

// Categories double as the build "mode" that steers the output.
const CATEGORIES: { id: string; label: string; icon: typeof Globe; hint: string }[] = [
  { id: "website", label: "Website", icon: Globe, hint: "A responsive marketing site or landing page" },
  { id: "app", label: "App", icon: AppWindow, hint: "An interactive app UI with screens and flows" },
  { id: "deck", label: "Deck", icon: Presentation, hint: "A slide deck / pitch layout" },
  { id: "component", label: "Component", icon: Component, hint: "A single reusable UI component" },
  { id: "email", label: "Email", icon: Mail, hint: "An HTML email layout" },
  { id: "game", label: "Game", icon: Gamepad2, hint: "A small self-contained browser game" },
  { id: "other", label: "Other", icon: Shapes, hint: "Anything else" },
]
const CAT_LABEL: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.label]))
const CAT_ICON: Record<string, typeof Globe> = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.icon]))

function downloadHtml(html: string) {
  const blob = new Blob([html], { type: "text/html" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url; a.download = `sandbar-${new Date().toISOString().slice(0, 10)}.html`
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
}

export default function SandBarDesign() {
  const qc = useQueryClient()
  const [prompt, setPrompt] = useState("")
  const [model, setModel] = useState("auto")
  const [category, setCategory] = useState("website")
  const [html, setHtml] = useState<string | null>(null)
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [refine, setRefine] = useState("")

  // Voice dictation for the prompt: native Web Speech API where available, with
  // a MediaRecorder + /v1/voice/transcribe fallback. Live text streams into the
  // prompt as you speak. promptBaseRef holds whatever was typed before the mic
  // started so dictation appends rather than clobbers.
  const promptBaseRef = useRef("")
  const dictationFinalRef = useRef("")
  const speech = useSpeechRecognition({
    language: "en-US",
    onResult: (r) => {
      if (r.isFinal) dictationFinalRef.current = r.text
      const interim = r.isFinal ? "" : r.text
      setPrompt([promptBaseRef.current, dictationFinalRef.current, interim].filter(Boolean).join(" "))
    },
  })
  const toggleMic = () => {
    if (speech.listening) { speech.stop(); return }
    promptBaseRef.current = prompt.trim()
    dictationFinalRef.current = ""
    speech.reset()
    speech.start()
  }
  // Refine can use a different model than the initial build ("auto" = let the
  // router pick). Threaded into generate() only on the refine path.
  const [refineModel, setRefineModel] = useState("auto")
  const [fullscreen, setFullscreen] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [histCat, setHistCat] = useState<string>("")
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const modelsQ = useQuery({
    queryKey: ["sandbar-models"],
    queryFn: () => apiFetch<{ models: ModelInfo[] }>("/v1/models"),
  })
  const models = useMemo(
    () => (modelsQ.data?.models ?? []).filter((m) => m.enabled !== false)
      .sort((a, b) => (a.provider ?? "").localeCompare(b.provider ?? "") || a.name.localeCompare(b.name)),
    [modelsQ.data],
  )

  const historyQ = useQuery({
    queryKey: ["sandbar-history", histCat],
    queryFn: () => apiFetch<{ designs: DesignRow[]; categories: string[]; by_category: Record<string, number> }>(
      `/v1/sandbar/designs${histCat ? `?category=${histCat}` : ""}`),
    enabled: showHistory,
    refetchInterval: busy ? 4000 : false, // keep history fresh while a build runs
  })

  useEffect(() => () => { if (pollRef.current) clearInterval(pollRef.current) }, [])

  // Esc leaves fullscreen preview.
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFullscreen(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [fullscreen])

  function stopPolling() { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null } }

  async function generate(basePrompt: string, isRefine: boolean, useModel: string = model) {
    const text = basePrompt.trim()
    if (!text) return
    setBusy(true); setError(null)
    stopPolling()
    try {
      const started = await apiFetch<{ id: string; status: string }>("/v1/sandbar/generate", {
        method: "POST",
        body: JSON.stringify({
          prompt: text,
          model: useModel,
          category,
          refine: isRefine,
          current_html: isRefine ? html : undefined,
          parent_id: isRefine ? currentId : undefined,
        }),
      })
      if (isRefine) setRefine("")
      // Poll the design row until it finishes. A full build can take minutes;
      // the request above returns immediately so nothing times out.
      const id = started.id
      let ticks = 0
      pollRef.current = setInterval(async () => {
        ticks++
        try {
          const { design } = await apiFetch<{ design: DesignFull }>(`/v1/sandbar/designs/${id}`)
          if (design.status === "done" && design.html) {
            stopPolling(); setHtml(design.html); setCurrentId(id); setBusy(false)
            qc.invalidateQueries({ queryKey: ["sandbar-history"] })
          } else if (design.status === "error") {
            stopPolling(); setError(design.error || "Build failed."); setBusy(false)
          } else if (ticks > 150) { // ~5 min safety cap
            stopPolling(); setError("Build is taking unusually long. Check History in a moment."); setBusy(false)
          }
        } catch (e) {
          stopPolling(); setError(e instanceof Error ? e.message : String(e)); setBusy(false)
        }
      }, 2000)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e)); setBusy(false)
    }
  }

  async function loadDesign(id: string) {
    setError(null)
    try {
      const { design } = await apiFetch<{ design: DesignFull }>(`/v1/sandbar/designs/${id}`)
      if (design.status === "done" && design.html) {
        setHtml(design.html); setCurrentId(id); setPrompt(design.prompt); setCategory(design.category)
        setShowHistory(false)
      } else if (design.status === "error") {
        setError(design.error || "That build failed.")
      } else {
        setError("That build is still in progress.")
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }

  async function deleteDesign(id: string) {
    try {
      await apiFetch(`/v1/sandbar/designs/${id}`, { method: "DELETE" })
      qc.invalidateQueries({ queryKey: ["sandbar-history"] })
      if (id === currentId) { setCurrentId(null) }
    } catch { /* ignore */ }
  }

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* Hero */}
      <div className="relative overflow-hidden rounded-2xl border border-sc-border bg-sc-bg-raised p-7">
        <div aria-hidden className="absolute inset-0 pointer-events-none opacity-[0.14]"
          style={{ background: "radial-gradient(130% 130% at 100% 0%, var(--color-sc-accent), transparent 60%)" }} />
        <div className="relative flex items-start gap-4">
          <div className="w-14 h-14 rounded-xl flex items-center justify-center bg-sc-accent/15 text-sc-accent shrink-0">
            <LayoutTemplate size={28} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-3xl font-bold text-sc-text-bright tracking-tight">SandBar Design</h1>
            <p className="text-lg font-medium text-sc-text mt-1">Design and build websites and apps</p>
            <p className="text-sm text-sc-muted mt-2 max-w-2xl leading-relaxed">
              Describe what you want. SandBar generates a complete, self-contained build and renders it live below,
              ready to refine, open, or download. Every build is saved to your history.
            </p>
          </div>
          <button type="button" onClick={() => setShowHistory((v) => !v)}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm border transition-colors shrink-0 ${showHistory ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
            <History size={15} /> History
          </button>
        </div>
      </div>

      {showHistory && (
        <HistoryPanel
          data={historyQ.data}
          isLoading={historyQ.isLoading}
          activeCat={histCat}
          onCat={setHistCat}
          onOpen={loadDesign}
          onDelete={deleteDesign}
        />
      )}

      {/* Prompt + category + model + build */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {CATEGORIES.map((c) => (
            <button key={c.id} type="button" onClick={() => setCategory(c.id)} title={c.hint}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border transition-colors ${category === c.id ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
              <c.icon size={13} /> {c.label}
            </button>
          ))}
        </div>
        <div className="relative">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") generate(prompt, false) }}
            rows={3}
            placeholder="e.g. A landing page for a coffee subscription - warm, minimal, with a hero, pricing tiers, and a signup form."
            className="w-full bg-sc-bg border border-sc-border rounded-lg px-3 py-2 pr-11 text-sm text-sc-text-bright placeholder:text-sc-dim resize-y focus:outline-none focus:border-sc-accent/50"
          />
          {speech.capability !== "unsupported" && (
            <button
              type="button"
              onClick={toggleMic}
              title={speech.listening ? "Stop dictation" : "Dictate your prompt with your voice"}
              aria-label={speech.listening ? "Stop dictation" : "Dictate your prompt with your voice"}
              className={`absolute top-2 right-2 p-1.5 rounded-lg border transition-colors ${speech.listening ? "border-sc-accent bg-sc-accent/15 text-sc-accent animate-pulse" : "border-sc-border text-sc-muted hover:bg-sc-hover hover:text-sc-text"}`}
            >
              {speech.listening ? <MicOff size={15} /> : <Mic size={15} />}
            </button>
          )}
        </div>
        {speech.listening && (
          <div className="text-[11px] text-sc-accent flex items-center gap-1.5"><Mic size={11} /> Listening… speak your idea, tap the mic again to stop.</div>
        )}
        {speech.transcribing && <div className="text-[11px] text-sc-muted flex items-center gap-1.5"><Loader2 size={11} className="animate-spin" /> Transcribing…</div>}
        {speech.error && <div className="text-[11px] text-sc-error">{speech.error}</div>}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <label className="flex items-center gap-2 text-xs text-sc-muted">
            <Sparkles size={13} /> Model
            <select value={model} onChange={(e) => setModel(e.target.value)}
              className="text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text max-w-[240px]">
              <option value="auto">Auto (recommended)</option>
              {models.map((m) => (
                <option key={m.name} value={m.name}>{m.display_name || m.name}</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => generate(prompt, false)} disabled={busy || !prompt.trim()}
            className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed transition-all">
            {busy ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
            {busy ? "Building…" : html ? "Rebuild" : "Build it"}
          </button>
        </div>
        {error && <div className="text-xs text-sc-error">{error}</div>}
        {!html && !busy && (
          <p className="text-[11px] text-sc-dim">Tip: press Cmd/Ctrl+Enter to build. Pick a category above to steer the output.</p>
        )}
      </div>

      {/* Preview */}
      {busy && !html && (
        <div className="rounded-xl border border-sc-border bg-sc-surface h-[60vh] flex flex-col items-center justify-center gap-3 text-sc-muted">
          <Loader2 size={28} className="animate-spin text-sc-accent" />
          <span className="text-sm">Designing and building your {CAT_LABEL[category]?.toLowerCase() || "build"}…</span>
          <span className="text-xs text-sc-dim">A full build can take a minute or two - it keeps going even if you look away.</span>
        </div>
      )}
      {html && (() => {
        // Fullscreen portals to document.body so `fixed inset-0` covers the true
        // viewport - otherwise the app's backdrop-filtered panel is the fixed
        // containing block and the overlay stops at the sidebar edge.
        const block = (
        <div className={fullscreen
          ? "fixed inset-0 z-[70] bg-sc-bg flex flex-col"
          : "rounded-xl border border-sc-border bg-sc-surface overflow-hidden flex flex-col"}>
          <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border bg-sc-bg-raised shrink-0">
            <span className="text-xs text-sc-muted flex-1">Live preview</span>
            <button onClick={() => generate(prompt, false)} disabled={busy} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text disabled:opacity-50" title="Rebuild from the prompt">
              {busy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Rebuild
            </button>
            <button onClick={() => { const w = window.open(); if (w) { w.document.write(html); w.document.close() } }}
              className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text" title="Open in a new tab">
              <ExternalLink size={12} /> Open
            </button>
            <button onClick={() => downloadHtml(html)} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text" title="Download the HTML">
              <Download size={12} /> Download
            </button>
            <button onClick={() => setFullscreen((v) => !v)}
              className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text" title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen preview"}>
              {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />} {fullscreen ? "Exit" : "Fullscreen"}
            </button>
          </div>
          <iframe title="SandBar preview" srcDoc={html} sandbox="allow-scripts allow-forms allow-popups"
            className={fullscreen ? "flex-1 w-full bg-white" : "w-full h-[80vh] bg-white"} />
          {/* Refine */}
          <div className="flex items-center gap-2 px-3 py-2.5 border-t border-sc-border bg-sc-bg-raised shrink-0">
            <label className="flex items-center gap-1 text-xs text-sc-muted shrink-0" title="Model to use for this refinement">
              <Sparkles size={12} />
              <select value={refineModel} onChange={(e) => setRefineModel(e.target.value)} disabled={busy}
                className="text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text max-w-[160px] disabled:opacity-50">
                <option value="auto">Auto</option>
                {models.map((m) => (
                  <option key={m.name} value={m.name}>{m.display_name || m.name}</option>
                ))}
              </select>
            </label>
            <input value={refine} onChange={(e) => setRefine(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") generate(refine, true, refineModel) }}
              placeholder="Refine it - e.g. make the hero full-bleed, add a dark mode toggle, use a green palette…"
              disabled={busy}
              className="flex-1 min-w-0 bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sm text-sc-text placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/50 disabled:opacity-50" />
            <button onClick={() => generate(refine, true, refineModel)} disabled={busy || !refine.trim()}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sc-accent/15 text-sc-accent border border-sc-accent/30 text-sm hover:bg-sc-accent/25 disabled:opacity-50 shrink-0">
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Wand2 size={14} />} Refine
            </button>
          </div>
        </div>
        )
        return fullscreen ? createPortal(block, document.body) : block
      })()}
    </div>
  )
}

function HistoryPanel({
  data, isLoading, activeCat, onCat, onOpen, onDelete,
}: {
  data: { designs: DesignRow[]; categories: string[]; by_category: Record<string, number> } | undefined
  isLoading: boolean
  activeCat: string
  onCat: (c: string) => void
  onOpen: (id: string) => void
  onDelete: (id: string) => void
}) {
  const designs = data?.designs ?? []
  const total = Object.values(data?.by_category ?? {}).reduce((a, b) => a + b, 0)
  const fmt = (s: string) => new Date(s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
  return (
    <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
      {/* Category chips */}
      <div className="flex flex-wrap gap-1.5">
        <button onClick={() => onCat("")} className={`px-2.5 py-1 rounded-lg text-xs border ${activeCat === "" ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
          All{total ? ` · ${total}` : ""}
        </button>
        {(data?.categories ?? []).map((c) => {
          const n = data?.by_category?.[c] ?? 0
          if (n === 0 && activeCat !== c) return null
          const Icon = CAT_ICON[c] ?? Shapes
          return (
            <button key={c} onClick={() => onCat(c)}
              className={`flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs border ${activeCat === c ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
              <Icon size={12} /> {CAT_LABEL[c] ?? c}{n ? ` · ${n}` : ""}
            </button>
          )
        })}
      </div>
      {/* List */}
      {isLoading ? (
        <div className="text-xs text-sc-muted flex items-center gap-2 py-4"><Loader2 size={13} className="animate-spin" /> Loading history…</div>
      ) : designs.length === 0 ? (
        <div className="text-xs text-sc-muted py-4">No builds yet{activeCat ? ` in ${CAT_LABEL[activeCat] ?? activeCat}` : ""}. Build something below and it shows up here.</div>
      ) : (
        <div className="space-y-1.5 max-h-80 overflow-y-auto">
          {designs.map((d) => {
            const Icon = CAT_ICON[d.category] ?? Shapes
            return (
              <div key={d.id} className="flex items-center gap-2 text-xs border-t border-sc-border/50 pt-1.5 first:border-t-0 first:pt-0">
                <span className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded bg-sc-hover text-sc-muted"><Icon size={11} /> {CAT_LABEL[d.category] ?? d.category}</span>
                {d.status === "pending" && <Loader2 size={12} className="animate-spin text-sc-accent shrink-0" />}
                {d.status === "error" && <span className="shrink-0 text-sc-error" title={d.error ?? "failed"}>✕</span>}
                <button
                  onClick={() => d.status === "done" && onOpen(d.id)}
                  disabled={d.status !== "done"}
                  className={`min-w-0 flex-1 text-left truncate ${d.status === "done" ? "text-sc-text hover:text-sc-accent" : "text-sc-dim cursor-default"}`}
                  title={d.prompt}>
                  {d.prompt}
                </button>
                <span className="shrink-0 text-sc-dim flex items-center gap-1"><Clock size={10} /> {fmt(d.created_at)}</span>
                <button onClick={() => onDelete(d.id)} className="shrink-0 text-sc-dim hover:text-sc-error" title="Delete"><Trash2 size={12} /></button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
