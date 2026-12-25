import { useState, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../../lib/api"
import { Sparkles, Save, Check, Loader2, RotateCcw } from "../lucide"

/**
 * SAND.md editor - the system's soul (OpenClaw SOUL.md, SandCastles-style).
 * One markdown file that gives every assistant, in every surface, the same
 * personality. Saving applies to all new conversations immediately.
 */
export default function SandMdSection() {
  const qc = useQueryClient()
  const [text, setText] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const { data } = useQuery({
    queryKey: ["sand-md"],
    queryFn: () => apiFetch<{ content: string; default_content: string }>("/v1/sand-md"),
  })

  useEffect(() => { if (data && text === null) setText(data.content) }, [data, text])

  const save = useMutation({
    mutationFn: (content: string) => apiFetch<{ content: string }>("/v1/sand-md", { method: "PUT", body: JSON.stringify({ content }) }),
    onSuccess: (r) => { setText(r.content); setSavedAt(Date.now()); qc.invalidateQueries({ queryKey: ["sand-md"] }) },
  })

  const dirty = data != null && text !== null && text !== data.content

  return (
    <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
      <h2 className="text-sm font-semibold text-white mb-1 flex items-center gap-2"><Sparkles size={16} className="text-sc-accent" /> SAND.md - the system's soul</h2>
      <p className="text-xs text-sc-dim mb-3 leading-relaxed">
        One file that gives all of SandCastles its personality, in the spirit of OpenClaw's SOUL.md. Every
        assistant reads it at the start of every conversation, and the Code agent also honors a per-project
        SAND.md in its workspace. Edit it here; saving applies to new conversations right away.
      </p>
      {text === null ? (
        <div className="flex items-center gap-2 text-xs text-sc-muted"><Loader2 size={13} className="animate-spin" /> Loading…</div>
      ) : (
        <>
          <textarea value={text} onChange={(e) => { setText(e.target.value); setSavedAt(null) }} rows={16}
            className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2.5 text-[13px] leading-relaxed text-sc-text-bright font-mono focus:outline-none focus:ring-1 focus:ring-sc-accent" />
          <div className="flex items-center gap-2.5 mt-2.5">
            <button onClick={() => text !== null && save.mutate(text)} disabled={save.isPending || !dirty}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
              {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save soul
            </button>
            <button onClick={() => { if (data) { setText(data.default_content); setSavedAt(null) } }}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm border border-sc-border text-sc-muted hover:bg-sc-hover">
              <RotateCcw size={13} /> Reset to default
            </button>
            {savedAt && <span className="flex items-center gap-1 text-xs text-emerald-400"><Check size={13} /> Saved, live for new conversations</span>}
          </div>
          {save.isError && <p className="text-xs text-sc-error mt-2">{(save.error as Error).message}</p>}
        </>
      )}
    </section>
  )
}
