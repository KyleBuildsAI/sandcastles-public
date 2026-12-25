import { useEffect, useMemo, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { X, Play, Save, Download, Upload, FileCode2 } from "../components/lucide"
import { apiFetch } from "../lib/api"

/**
 * Widget Studio - hand-author complete app-class widgets.
 *
 * Gives the user the loop the theme-park widget needed external tooling for:
 * a raw ui_html editor, a live sandboxed preview that mirrors the production
 * Tier C runtime (same CSP, same null-origin sandbox, same body-fragment
 * contract) with console/error capture, file import/export, and save via the
 * widgets API. The preview injects a SandWidget MOCK so save()/load() calls
 * work without touching real state; the deployed page gets the real SDK from
 * renderTierCPage.
 */

export interface StudioSeed {
  slug: string
  name: string
  description: string | null
  tier: "A" | "B" | "C"
  ui_html: string
  manifest: Record<string, unknown>
}

interface Props {
  seed: StudioSeed | null /* null = create new */
  onClose: () => void
}

const INTERP_PATTERN = /\{\{\s*[\w.]+\s*\}\}/

function extractBodyFragment(text: string): string {
  const open = text.indexOf("<body>")
  const close = text.lastIndexOf("</body>")
  if (open >= 0 && close > open) return text.slice(open + "<body>".length, close).trim()
  return text
}

export default function WidgetStudio({ seed, onClose }: Props) {
  const qc = useQueryClient()
  const editing = seed !== null
  const [name, setName] = useState(seed?.name ?? "")
  const [slug, setSlug] = useState(seed?.slug ?? "")
  const [description, setDescription] = useState(seed?.description ?? "")
  const [tier, setTier] = useState<"A" | "C">(seed?.tier === "A" ? "A" : "C")
  const [rawHtml, setRawHtml] = useState(seed ? seed.manifest?.raw_html === true : true)
  const [html, setHtml] = useState(seed?.ui_html ?? "")
  const [previewSrc, setPreviewSrc] = useState<string | null>(null)
  const [consoleLines, setConsoleLines] = useState<Array<{ kind: string; text: string }>>([])
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  /* preview console feed */
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { __sw_studio?: number; kind?: string; text?: string }
      if (!d || d.__sw_studio !== 1) return
      setConsoleLines((prev) => [...prev.slice(-199), { kind: d.kind ?? "log", text: d.text ?? "" }])
    }
    window.addEventListener("message", onMsg)
    return () => window.removeEventListener("message", onMsg)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const interpHit = useMemo(() => (!rawHtml && tier === "C" ? INTERP_PATTERN.test(html) : false), [html, rawHtml, tier])
  const sizeKb = (new Blob([html]).size / 1024).toFixed(1)

  /* Previews are served from the API's short-lived stash so the page runs
   * under the REAL Tier C CSP. An iframe srcdoc would inherit the dashboard's
   * own CSP (script-src 'self') and silently block every inline script. */
  const runPreview = async () => {
    setConsoleLines([])
    setMsg(null)
    try {
      const { id } = await apiFetch<{ id: string }>("/v1/widgets/preview", {
        method: "POST",
        body: JSON.stringify({ ui_html: html, raw_html: rawHtml }),
      })
      setPreviewSrc(`/v1/widgets/c/preview/${id}?t=${Date.now()}`)
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Preview failed" })
    }
  }

  const save = async () => {
    const s = slug.trim()
    if (!name.trim()) { setMsg({ ok: false, text: "Name is required" }); return }
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(s)) {
      setMsg({ ok: false, text: "Slug must match ^[a-z][a-z0-9-]{1,39}$" }); return
    }
    setSaving(true); setMsg(null)
    const manifest = { ...(seed?.manifest ?? {}), raw_html: rawHtml }
    if (!rawHtml) delete (manifest as Record<string, unknown>).raw_html
    try {
      if (editing) {
        await apiFetch(`/v1/widgets/${s}`, {
          method: "PUT",
          body: JSON.stringify({ name, description: description || null, tier, ui_html: html, manifest }),
        })
      } else {
        await apiFetch("/v1/widgets", {
          method: "POST",
          body: JSON.stringify({ name, slug: s, description: description || null, tier, ui_html: html, manifest }),
        })
      }
      qc.invalidateQueries({ queryKey: ["widgets"] })
      qc.invalidateQueries({ queryKey: ["widget", s] })
      setMsg({ ok: true, text: editing ? "Widget updated" : "Widget created" })
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Save failed" })
    } finally {
      setSaving(false)
    }
  }

  const exportFile = () => {
    const blob = new Blob([html], { type: "text/html" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = `${slug.trim() || "widget"}.html`
    a.click()
    URL.revokeObjectURL(a.href)
  }
  const importFile = (file: File) => {
    const reader = new FileReader()
    reader.onload = () => setHtml(extractBodyFragment(String(reader.result ?? "")))
    reader.readAsText(file)
  }

  const inputCls = "w-full bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sm text-sc-text-bright focus:outline-none focus:border-sc-border-strong"

  return (
    <div className="fixed inset-0 z-50 bg-sc-bg flex flex-col p-4 overflow-hidden">
      <div className="flex items-center gap-3 mb-3 shrink-0">
        <FileCode2 className="w-5 h-5 text-[#D4A574]" />
        <h2 className="text-lg font-semibold text-sc-text">
          Widget Studio {editing ? `· editing ${seed?.slug}` : "· new widget"}
        </h2>
        <button onClick={onClose} aria-label="Close studio"
          className="ml-auto p-1.5 rounded border border-sc-border text-sc-muted hover:text-sc-text">
          <X size={16} />
        </button>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* left: form + editor */}
        <div className="flex flex-col min-h-0 gap-2">
          <div className="grid grid-cols-2 gap-2">
            <input className={inputCls} placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
            <input className={inputCls} placeholder="slug (a-z, 0-9, -)" value={slug} disabled={editing}
              onChange={(e) => setSlug(e.target.value)} />
          </div>
          {/* Description doubles as the widget's system prompt and is often
              long - a multi-line textarea (drag the corner to expand) shows
              the whole thing instead of a single truncated line. */}
          <textarea
            className={`${inputCls} min-h-[3rem] max-h-[50vh] resize-y leading-relaxed font-mono whitespace-pre-wrap`}
            placeholder="Description / system prompt (optional) - drag the bottom-right corner to expand"
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <div className="flex items-center gap-4 text-xs text-sc-muted">
            <label className="flex items-center gap-1.5">
              Tier
              <select value={tier} onChange={(e) => setTier(e.target.value as "A" | "C")}
                className="bg-sc-bg border border-sc-border rounded px-1.5 py-1 text-sc-text-bright">
                <option value="C">C - interactive (scripts run)</option>
                <option value="A">A - static (no scripts)</option>
              </select>
            </label>
            {tier === "C" && (
              <label className="flex items-center gap-1.5" title="Serve the HTML verbatim. Off = the server replaces {{state.x}} placeholders, which destroys any double-curly sequence in app code.">
                <input type="checkbox" checked={rawHtml} onChange={(e) => setRawHtml(e.target.checked)} />
                raw HTML (recommended for apps)
              </label>
            )}
            <span className="ml-auto">{sizeKb} KB</span>
          </div>
          {interpHit && (
            <div className="text-xs rounded border border-amber-600/40 bg-amber-500/10 text-amber-300 px-2 py-1.5">
              Source contains a {"{{"}path{"}}"}-shaped sequence and raw HTML is off: the server-side
              interpolator will rewrite it. Enable raw HTML or remove the sequence.
            </div>
          )}
          <textarea
            data-testid="studio-editor"
            value={html}
            onChange={(e) => setHtml(e.target.value)}
            spellCheck={false}
            placeholder={"<style>...</style>\n<div id=\"app\">...</div>\n<script>\n  // window.SandWidget.save(data) / .load() persist this widget's state\n</script>"}
            className="flex-1 min-h-0 w-full bg-sc-code-bg border border-sc-border rounded-lg p-3 font-mono text-xs text-sc-text-bright resize-none focus:outline-none focus:border-sc-border-strong"
          />
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={runPreview}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-sc-accent text-white text-sm font-medium hover:bg-sc-accent-hover">
              <Play size={14} /> Preview
            </button>
            <button onClick={save} disabled={saving}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#7FE3A5] text-sc-bg text-sm font-medium hover:opacity-90 disabled:opacity-50">
              <Save size={14} /> {saving ? "Saving…" : editing ? "Update widget" : "Create widget"}
            </button>
            <button onClick={exportFile} title="Download the fragment"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-sc-border-strong text-sc-muted text-sm hover:text-sc-text">
              <Download size={14} /> Export
            </button>
            <button onClick={() => fileRef.current?.click()} title="Load an .html file (body fragment is extracted from full documents)"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-sc-border-strong text-sc-muted text-sm hover:text-sc-text">
              <Upload size={14} /> Import
            </button>
            <input ref={fileRef} type="file" accept=".html,.htm,.txt" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) importFile(f); e.target.value = "" }} />
            {msg && <span className={`text-xs ${msg.ok ? "text-[#7FE3A5]" : "text-red-400"}`}>{msg.text}</span>}
          </div>
          <details className="shrink-0 text-xs text-sc-dim">
            <summary className="cursor-pointer text-sc-muted">Widget runtime rules + SandWidget SDK</summary>
            <ul className="mt-1.5 space-y-1 list-disc list-inside">
              <li>Tier C runs in a null-origin sandboxed iframe: inline script/style only, no external scripts, no Workers, no &lt;audio src&gt; (use WebAudio synthesis), system fonts only, images via https: or data:.</li>
              <li>localStorage/sessionStorage/indexedDB THROW. Persist via <code className="text-sc-text-secondary">SandWidget.save(data)</code> / <code className="text-sc-text-secondary">SandWidget.load()</code> (this widget's own state, max 64 KB, ~1 write/sec).</li>
              <li><code className="text-sc-text-secondary">window.__widget_state__</code> carries state.data at page load.</li>
              <li>Your HTML is a body fragment; the host frame is ~60vh with a fullscreen toggle, so handle resize.</li>
              <li>Without raw HTML, double-curly placeholder sequences are server-interpolated (Tier A templating).</li>
            </ul>
          </details>
        </div>

        {/* right: preview + console */}
        <div className="flex flex-col min-h-0 gap-2">
          <div className="flex-1 min-h-0 rounded-lg border border-sc-border bg-sc-bg-raised overflow-hidden">
            {previewSrc ? (
              <iframe title="Widget preview" sandbox="allow-scripts" src={previewSrc} className="w-full h-full" />
            ) : (
              <div className="h-full flex items-center justify-center text-sm text-sc-dim">
                Press Preview to run the widget under the production sandbox + CSP
              </div>
            )}
          </div>
          <div className="h-32 shrink-0 rounded-lg border border-sc-border bg-sc-code-bg overflow-y-auto p-2 font-mono text-[11px] leading-snug">
            {consoleLines.length === 0 ? (
              <span className="text-sc-dim">console output appears here (errors, logs, SandWidget calls)</span>
            ) : (
              consoleLines.map((l, i) => (
                <div key={i} className={l.kind === "error" || l.kind === "pageerror" ? "text-red-400" : l.kind === "warn" ? "text-amber-300" : "text-sc-text-secondary"}>
                  [{l.kind}] {l.text}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
