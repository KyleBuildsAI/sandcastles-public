/**
 * ArtifactSwitcher - when a conversation has more than one open
 * artifact, surface a dropdown in the Canvas header that lets the
 * user jump between them. Single-artifact conversations skip the
 * dropdown entirely (returns null).
 */
import { useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ChevronDown, FileText, Table2, Mic, Layers, Code as CodeIcon } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import type { Artifact } from "../CanvasSidePanel"

const TYPE_ICONS: Record<string, React.ReactNode> = {
  document:           <FileText size={11} className="text-sky-400" />,
  spreadsheet:        <Table2 size={11} className="text-emerald-400" />,
  meeting_recording:  <Mic size={11} className="text-rose-400" />,
  transcript:         <Mic size={11} className="text-rose-400" />,
  notes:              <FileText size={11} className="text-amber-400" />,
  html:               <CodeIcon size={11} className="text-orange-400" />,
  react:              <CodeIcon size={11} className="text-cyan-400" />,
  markdown:           <FileText size={11} className="text-sc-muted" />,
}

export function ArtifactSwitcher({ artifact, onSelect }: {
  artifact: Artifact
  onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const { data } = useQuery({
    queryKey: ["conv-artifacts", artifact.conversation_id],
    queryFn: () => apiFetch<{ artifacts: Artifact[] }>(`/v1/conversations/${artifact.conversation_id}/artifacts`),
    refetchInterval: 5000,
  })
  const list = data?.artifacts ?? []

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener("mousedown", onClick)
    return () => document.removeEventListener("mousedown", onClick)
  }, [open])

  if (list.length <= 1) return null

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"
        title="Switch artifact"
      >
        <Layers size={10} /> {list.length} <ChevronDown size={9} />
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-1 z-30 w-72 max-h-80 overflow-y-auto rounded-lg border border-sc-border bg-sc-surface shadow-xl p-1">
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-sc-dim">Open in Canvas</div>
          {list.map((a) => (
            <button
              key={a.id}
              onClick={() => { onSelect(a.id); setOpen(false) }}
              className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-sc-elevated ${a.id === artifact.id ? "bg-sc-elevated text-sc-text" : "text-sc-muted"}`}
            >
              <span className="shrink-0">{TYPE_ICONS[a.artifact_type] ?? <FileText size={11} />}</span>
              <span className="flex-1 truncate text-left">{a.title}</span>
              <span className="text-[9px] uppercase text-sc-dim shrink-0">{a.artifact_type}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
