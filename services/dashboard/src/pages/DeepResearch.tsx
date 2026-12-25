import { useState, useRef } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import ReportMarkdown, { type Citation } from "../components/ReportMarkdown"
import { Search, Loader2, Send, Trash2, Check, Paperclip } from "../components/lucide"
import { useFileUploads } from "../chat/files/useFileUploads"
import { AttachmentTray } from "../chat/files/AttachmentTray"
import { MicButton } from "../chat/voice/MicButton"
import type { FileValidationError } from "../chat/files/types"

// Research-oriented slash commands: insert a scaffold to shape the question,
// mirroring the chat composer's slash affordance.
const RESEARCH_TEMPLATES: Array<{ cmd: string; desc: string; insert: string }> = [
  { cmd: "/compare", desc: "Compare options across clear criteria", insert: "Compare [A] and [B] across cost, performance, reliability, and ecosystem. Give a recommendation with tradeoffs." },
  { cmd: "/timeline", desc: "Trace how something developed over time", insert: "Trace the development of [topic] over time: key milestones, turning points, and where it stands now." },
  { cmd: "/landscape", desc: "Map the players and state of a field", insert: "Map the current landscape of [field]: the main players, their approaches, strengths and weaknesses, and open problems." },
  { cmd: "/evidence", desc: "Weigh the evidence for a claim", insert: "Assess the evidence for and against [claim]. Summarize the strongest arguments on each side and what the data actually shows." },
  { cmd: "/deep", desc: "Exhaustive deep dive on one topic", insert: "Do an exhaustive deep dive on [topic]: history, how it works, current state of the art, controversies, and future directions." },
]

interface RunListItem {
  id: string; question: string; title: string | null; status: string
  sources_count: number; sub_question_count: number; error: string | null
  created_at: string; completed_at: string | null
}
interface ProgressStep { at: string; msg: string }
interface PlanItem { sub_question: string; queries: string[] }
interface Section { subQuestion: string; findings: string; sourceCount: number }
interface RunDetail {
  id: string; question: string; title: string | null; status: string
  plan: PlanItem[]; sections: Section[]; report: string | null
  progress: ProgressStep[]; sources_count: number; citations: Citation[]; error: string | null
  created_at: string; completed_at: string | null
}

const STATUS_LABEL: Record<string, string> = {
  planning: "Planning", researching: "Researching", synthesizing: "Synthesizing", done: "Done", error: "Error",
}
const isActive = (s: string) => s === "planning" || s === "researching" || s === "synthesizing"

export default function DeepResearch() {
  const qc = useQueryClient()
  const [question, setQuestion] = useState("")
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [fileErrors, setFileErrors] = useState<FileValidationError[]>([])
  const [showSlash, setShowSlash] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const uploads = useFileUploads({
    conversationId: null,
    projectId: null,
    onError: (errs) => setFileErrors(errs),
  })

  const slashMatches = showSlash
    ? RESEARCH_TEMPLATES.filter((t) => t.cmd.startsWith(question.trim().toLowerCase()))
    : []

  const { data: listData } = useQuery({
    queryKey: ["deep-research-runs"],
    queryFn: () => apiFetch<{ runs: RunListItem[] }>("/v1/deep-research"),
    refetchInterval: 5000,
  })
  const runs = listData?.runs ?? []

  const { data: detail } = useQuery({
    queryKey: ["deep-research", selectedId],
    queryFn: () => apiFetch<{ run: RunDetail }>(`/v1/deep-research/${selectedId}`),
    enabled: !!selectedId,
    refetchInterval: (q) => {
      const s = (q.state.data as { run?: RunDetail } | undefined)?.run?.status
      return s && isActive(s) ? 2500 : false
    },
  })
  const run = detail?.run

  const start = useMutation({
    mutationFn: (q: string) => apiFetch<{ id: string }>("/v1/deep-research", { method: "POST", body: JSON.stringify({ question: q, attachment_ids: uploads.readyIds }) }),
    onSuccess: (r) => { setQuestion(""); uploads.clear(); setSelectedId(r.id); qc.invalidateQueries({ queryKey: ["deep-research-runs"] }) },
  })
  const del = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/deep-research/${id}`, { method: "DELETE" }),
    onSuccess: (_r, id) => { if (selectedId === id) setSelectedId(null); qc.invalidateQueries({ queryKey: ["deep-research-runs"] }) },
  })

  const canStart = question.trim().length >= 8 && !start.isPending

  return (
    <div className="max-w-6xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2"><Search size={22} className="text-sc-accent" /> Deep Research</h1>
        <p className="text-sm text-sc-muted mt-1.5 leading-relaxed max-w-3xl">
          Ask a hard question. A lead agent breaks it into focused sub-questions, dispatches parallel research
          agents that search and read hundreds of sources, then synthesizes everything into one comprehensive,
          cited report. Runs take a few minutes.
        </p>
      </div>

      {/* Ask - a full composer: files, voice, and slash templates like chat */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 relative"
        onDragOver={(e) => { e.preventDefault() }}
        onDrop={(e) => { e.preventDefault(); const f = Array.from(e.dataTransfer.files); if (f.length) uploads.addFiles(f) }}>
        {slashMatches.length > 0 && (
          <div className="absolute bottom-full left-4 mb-2 w-96 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-1">
            <div className="px-3 py-1.5 border-b border-sc-border text-[10px] text-sc-dim uppercase tracking-wide">Research templates</div>
            {slashMatches.map((t) => (
              <button key={t.cmd} onClick={() => { setQuestion(t.insert); setShowSlash(false); textareaRef.current?.focus() }}
                className="w-full text-left px-3 py-1.5 hover:bg-sc-surface flex items-center justify-between gap-2">
                <span className="text-sm font-mono text-sc-accent shrink-0">{t.cmd}</span>
                <span className="text-xs text-sc-dim truncate">{t.desc}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          value={question}
          onChange={(e) => { setQuestion(e.target.value); setShowSlash(e.target.value.startsWith("/") && !e.target.value.includes(" ")) }}
          onPaste={(e) => { const f = Array.from(e.clipboardData.files); if (f.length) { e.preventDefault(); uploads.addFiles(f) } }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowSlash(false)
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canStart) start.mutate(question.trim())
          }}
          rows={3}
          placeholder="What do you want researched in depth? Attach docs, dictate, or type / for a template."
          className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2.5 text-sm text-sc-text-bright focus:outline-none focus:ring-1 focus:ring-sc-accent resize-y"
        />
        <AttachmentTray items={uploads.items} errors={fileErrors} onRemove={uploads.remove} onRetry={uploads.retry} onDismissError={() => setFileErrors([])} projectId={null} />
        <div className="flex items-center gap-2 mt-2.5">
          <input ref={fileInputRef} type="file" multiple hidden onChange={(e) => { const f = Array.from(e.target.files ?? []); if (f.length) uploads.addFiles(f); if (fileInputRef.current) fileInputRef.current.value = "" }} />
          <button onClick={() => fileInputRef.current?.click()} title="Attach documents for context"
            className="p-2 rounded-lg border border-sc-border text-sc-muted hover:text-white hover:border-sc-border-strong shrink-0"><Paperclip size={16} /></button>
          <MicButton language="en-US" onTranscript={(text, isFinal) => { if (isFinal) setQuestion((q) => (q ? `${q} ${text}` : text)) }} />
          <button onClick={() => start.mutate(question.trim())} disabled={!canStart}
            title={canStart ? undefined : "Ask a question of at least 8 characters"}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0 whitespace-nowrap">
            {start.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
            {start.isPending ? "Starting…" : "Start deep research"}
          </button>
          <span className="text-xs text-sc-dim hidden sm:block">Searches 300-600 sources. Attached docs become extra context.</span>
        </div>
        {start.isError && <p className="text-xs text-sc-error mt-2">{(start.error as Error).message}</p>}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[280px_1fr] gap-5">
        {/* Runs list */}
        <div className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim">Research runs</h2>
          {runs.length === 0 && <p className="text-xs text-sc-dim">No research yet.</p>}
          {runs.map((r) => (
            <div key={r.id}
              className={`group rounded-lg border p-2.5 cursor-pointer transition ${selectedId === r.id ? "border-sc-accent bg-sc-surface" : "border-sc-border bg-sc-bg-raised hover:border-sc-border-strong"}`}
              onClick={() => setSelectedId(r.id)}>
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-white line-clamp-2">{r.title || r.question}</div>
                  <div className="flex items-center gap-2 mt-1">
                    <StatusPill status={r.status} />
                    {r.sources_count > 0 && <span className="text-[10px] text-sc-dim">{r.sources_count} sources</span>}
                  </div>
                </div>
                <button onClick={(e) => { e.stopPropagation(); del.mutate(r.id) }} title="Delete"
                  className="opacity-0 group-hover:opacity-100 p-1 rounded text-sc-dim hover:text-sc-error"><Trash2 size={12} /></button>
              </div>
            </div>
          ))}
        </div>

        {/* Detail */}
        <div className="min-w-0">
          {!run && <div className="text-sm text-sc-dim rounded-lg border border-dashed border-sc-border p-8 text-center">Select a run, or start a new one above.</div>}
          {run && (
            <div className="space-y-4">
              <div>
                <h2 className="text-lg font-semibold text-white">{run.title || run.question}</h2>
                <div className="flex items-center gap-2 mt-1">
                  <StatusPill status={run.status} />
                  {run.sources_count > 0 && <span className="text-xs text-sc-muted">{run.sources_count} sources · {run.sections?.length || run.plan?.length || 0} agents</span>}
                </div>
              </div>

              {run.error && <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300">{run.error}</div>}

              {/* Live progress while running */}
              {isActive(run.status) && (
                <div className="rounded-lg border border-sc-border bg-sc-bg-raised p-4 space-y-3">
                  <div className="flex items-center gap-2 text-sm text-sc-text">
                    <Loader2 size={15} className="animate-spin text-sc-accent" /> {STATUS_LABEL[run.status]}…
                  </div>
                  {run.plan?.length > 0 && (
                    <ol className="space-y-1.5">
                      {run.plan.map((p, i) => {
                        const done = (run.sections ?? []).some((s) => s.subQuestion === p.sub_question)
                        return (
                          <li key={i} className="flex items-start gap-2 text-xs">
                            {done ? <Check size={13} className="text-emerald-400 shrink-0 mt-0.5" /> : <Loader2 size={13} className="text-sc-dim animate-spin shrink-0 mt-0.5" />}
                            <span className={done ? "text-sc-muted" : "text-sc-text"}>{p.sub_question}</span>
                          </li>
                        )
                      })}
                    </ol>
                  )}
                  {run.progress?.length > 0 && (
                    <div className="text-[11px] text-sc-dim font-mono max-h-32 overflow-y-auto space-y-0.5 border-t border-sc-border pt-2">
                      {run.progress.slice(-8).map((s, i) => <div key={i}>{s.msg}</div>)}
                    </div>
                  )}
                </div>
              )}

              {/* Report */}
              {run.report && (
                <div className="rounded-xl border border-sc-border bg-sc-surface px-6 py-5">
                  <ReportMarkdown content={run.report} citations={run.citations ?? []} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function StatusPill({ status }: { status: string }) {
  const map: Record<string, string> = {
    planning: "bg-sc-accent/15 text-sc-accent border-sc-accent/30",
    researching: "bg-sc-accent/15 text-sc-accent border-sc-accent/30",
    synthesizing: "bg-amber-500/15 text-amber-300 border-amber-500/30",
    done: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    error: "bg-red-500/15 text-red-300 border-red-500/30",
  }
  return (
    <span className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border ${map[status] ?? "border-sc-border text-sc-muted"}`}>
      {isActive(status) && <Loader2 size={9} className="animate-spin" />}
      {status === "done" && <Check size={9} />}
      {STATUS_LABEL[status] ?? status}
    </span>
  )
}
