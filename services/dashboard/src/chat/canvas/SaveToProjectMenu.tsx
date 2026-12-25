/**
 * SaveToProjectMenu - pick a project to save the artifact to. Calls
 * /v1/artifacts/:id/save-to-project which writes the canonical form
 * (md for documents, csv for spreadsheets, md for meetings) under
 * canvas/<sub>/.
 */
import { useEffect, useRef, useState } from "react"
import { FolderPlus, Check, ChevronDown, AlertTriangle } from "../../components/lucide"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../../lib/api"
import type { Artifact } from "../CanvasSidePanel"

interface ProjectRow { id: string; name: string; slug: string; folder_path: string | null }

export function SaveToProjectMenu({ artifact, onSaved }: {
  artifact: Artifact
  onSaved?: (filePath: string, projectId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  const { data } = useQuery({
    queryKey: ["projects-list-for-canvas"],
    queryFn: () => apiFetch<{ projects: ProjectRow[] } | ProjectRow[]>("/v1/projects"),
  })
  const projects = Array.isArray(data) ? data : data?.projects ?? []

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open])

  const save = async (project_id: string) => {
    setBusy(project_id)
    try {
      const r = await apiFetch<{ file_path: string; absolute_path: string }>(`/v1/artifacts/${artifact.id}/save-to-project`, {
        method: "POST",
        body: JSON.stringify({ project_id }),
      })
      setToast({ kind: "ok", text: `Saved to ${r.file_path}` })
      onSaved?.(r.file_path, project_id)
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
        className={`text-[10px] px-2 py-1 rounded inline-flex items-center gap-1 ${
          artifact.is_saved_to_project ? "bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25"
                                       : "bg-sc-elevated text-sc-text hover:bg-sc-surface"
        }`}
        title="Save to project folder"
      >
        {artifact.is_saved_to_project ? <Check size={11} /> : <FolderPlus size={11} />}
        {artifact.is_saved_to_project ? "Saved to project" : "Save to project"}
        <ChevronDown size={9} />
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1 z-30 w-60 rounded-lg border border-sc-border bg-sc-surface shadow-xl p-1 max-h-72 overflow-y-auto">
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-sc-dim">Pick a project</div>
          {projects.length === 0 ? (
            <div className="px-2 py-2 text-[11px] text-sc-dim">No projects yet. Create one from the Projects page.</div>
          ) : projects.map((p) => (
            <button
              key={p.id}
              onClick={() => save(p.id)}
              disabled={busy === p.id || !p.folder_path}
              className="w-full flex items-center justify-between px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated disabled:opacity-50"
              title={p.folder_path ?? "Project has no folder"}
            >
              <span className="truncate">{p.name}</span>
              <span className="text-[10px] text-sc-dim font-mono ml-2">{p.slug}</span>
            </button>
          ))}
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
