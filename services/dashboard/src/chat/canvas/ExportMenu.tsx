/**
 * ExportMenu - dropdown that lists the formats the server can export
 * for this artifact, plus actions for "Save to Project" persistence.
 *
 * Inline export (no project): downloads the bytes immediately.
 * Persistent export (with project): writes under canvas/exports/ and
 * surfaces a toast.
 */
import { useEffect, useRef, useState } from "react"
import { Download, FileDown, FolderDown, ChevronDown, AlertTriangle } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import type { Artifact } from "../CanvasSidePanel"

const FORMAT_LABELS: Record<string, string> = {
  md: "Markdown (.md)",
  txt: "Plain text (.txt)",
  html: "HTML (.html)",
  csv: "CSV (.csv)",
  json: "JSON (.json)",
  xlsx: "Excel (.xlsx)",
  docx: "Word (.docx)",
  pdf: "PDF (.pdf)",
}

export function ExportMenu({ artifact }: { artifact: Artifact }) {
  const [open, setOpen] = useState(false)
  const [formats, setFormats] = useState<string[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    apiFetch<{ formats: string[]; persisted: Record<string, string> }>(`/v1/artifacts/${artifact.id}/exports`)
      .then((r) => setFormats(r.formats))
      .catch(() => setFormats([]))
  }, [open, artifact.id])

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open])

  const downloadInline = async (format: string) => {
    setBusy(format)
    try {
      const r = await fetch(`/v1/artifacts/${artifact.id}/export`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ format, persist: false }),
      })
      if (!r.ok) {
        const err = await r.json().catch(() => ({ error: "Export failed" }))
        throw new Error(err.error ?? `Export failed: ${r.status}`)
      }
      const blob = await r.blob()
      const filename = (r.headers.get("content-disposition") ?? "")
        .match(/filename="([^"]+)"/)?.[1] ?? `${artifact.title || "artifact"}.${format}`
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url; a.download = filename; document.body.appendChild(a); a.click()
      a.remove(); URL.revokeObjectURL(url)
      setToast({ kind: "ok", text: `Downloaded ${filename}` })
      setOpen(false)
    } catch (err) {
      setToast({ kind: "err", text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
      setTimeout(() => setToast(null), 3000)
    }
  }

  const persistToProject = async (format: string) => {
    setBusy(`persist-${format}`)
    try {
      const r = await apiFetch<{ persisted: boolean; file_path: string }>(`/v1/artifacts/${artifact.id}/export`, {
        method: "POST",
        body: JSON.stringify({ format, persist: true }),
      })
      setToast({ kind: "ok", text: `Saved to ${r.file_path}` })
      setOpen(false)
    } catch (err) {
      setToast({ kind: "err", text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
      setTimeout(() => setToast(null), 4000)
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"
        title="Export"
      ><Download size={11} /> Export <ChevronDown size={9} /></button>

      {open && (
        <div className="absolute right-0 top-full mt-1 z-30 w-60 rounded-lg border border-sc-border bg-sc-surface shadow-xl p-1">
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-sc-dim">Download</div>
          {formats.length === 0 ? (
            <div className="px-2 py-2 text-[11px] text-sc-dim">No formats available for this artifact type.</div>
          ) : formats.map((f) => (
            <button
              key={`dl-${f}`}
              onClick={() => downloadInline(f)}
              disabled={busy === f}
              className="w-full flex items-center justify-between px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated disabled:opacity-50"
            >
              <span className="inline-flex items-center gap-1.5"><FileDown size={11} className="text-sc-muted" /> {FORMAT_LABELS[f] ?? f.toUpperCase()}</span>
              {busy === f && <span className="text-[10px] text-sc-dim">…</span>}
            </button>
          ))}
          {artifact.project_id && formats.length > 0 && (
            <>
              <div className="px-2 py-1 mt-1 text-[10px] uppercase tracking-wide text-sc-dim border-t border-sc-border">Save to project</div>
              {formats.map((f) => (
                <button
                  key={`p-${f}`}
                  onClick={() => persistToProject(f)}
                  disabled={busy === `persist-${f}`}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated disabled:opacity-50"
                >
                  <span className="inline-flex items-center gap-1.5"><FolderDown size={11} className="text-emerald-400" /> {FORMAT_LABELS[f] ?? f.toUpperCase()}</span>
                  {busy === `persist-${f}` && <span className="text-[10px] text-sc-dim">…</span>}
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {toast && (
        <div className={`absolute right-0 top-full mt-1 z-40 max-w-[18rem] px-2.5 py-1.5 rounded text-[11px] shadow-lg ${
          toast.kind === "ok" ? "bg-emerald-500/15 text-emerald-200 border border-emerald-500/40"
                              : "bg-red-500/15 text-red-200 border border-red-500/40"}`}>
          {toast.kind === "err" && <AlertTriangle size={10} className="inline mr-1" />}
          {toast.text}
        </div>
      )}
    </div>
  )
}
