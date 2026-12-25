/**
 * Work - hand off everyday tasks, get finished results.
 *
 * SandCastles' take on Claude Cowork / ChatGPT agent mode, for non-developers:
 * pick a folder (or start fresh), say what you want done, watch the Coworker
 * agent plan and work, and collect the finished files. Sessions are ordinary
 * agent runs under the hood, so pause/resume/stop, budgets, and the full
 * step trail all work.
 */
import { useEffect, useMemo, useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Briefcase, Play, Loader2, Folder, FolderPlus, FileText, Pause, Square, RotateCcw,
  CheckCircle2, ChevronRight, ArrowLeft, Sparkles, Clock, Download,
} from "../components/lucide"

interface WorkSession {
  id: string; goal: string; status: string; current_step: number | null
  cost_usd: string | number | null; result: string | null; error: string | null
  project_name: string | null; created_at: string; completed_at: string | null
}
interface RunStep { step_number: number; phase: string; thought: string | null; action: unknown; observation: string | null; status: string }
interface OutputFile { path: string; size: number; modified_at: string; fresh: boolean }
interface Project { id: string; slug: string; name: string; archived: boolean }

const TEMPLATES: Array<{ label: string; task: string }> = [
  { label: "Summarize everything in this folder", task: "Read every document in this folder and write summary.md: a plain-language summary of each file plus an overall 'what this folder contains' section." },
  { label: "Organize these files", task: "Look at every file in this folder, propose a clean folder structure, move the files into it, and write a short organization-notes.md explaining what went where and why." },
  { label: "Draft a report from my notes", task: "Read the notes in this folder and draft a well-structured report (report-draft.md) with an executive summary, key points, and recommended next steps." },
  { label: "Build a spreadsheet from this data", task: "Find the data in this folder (any CSVs, lists, or tables in documents) and build one clean spreadsheet that consolidates it, with sensible column names and a totals row where it makes sense." },
  { label: "Research a topic and write a brief", task: "Research the topic I describe below on the web and write brief.md: a one-page briefing with key facts, recent developments, and sources." },
]

function friendlyStatus(s: string): { label: string; tone: string } {
  switch (s) {
    case "pending": return { label: "Getting ready", tone: "text-sky-400" }
    case "running": return { label: "Working", tone: "text-amber-400" }
    case "awaiting_input": return { label: "Has a question for you", tone: "text-sky-400" }
    case "paused": return { label: "Paused", tone: "text-sc-muted" }
    case "completed": return { label: "Done", tone: "text-emerald-400" }
    case "failed": return { label: "Hit a problem", tone: "text-red-400" }
    case "cancelled": return { label: "Stopped", tone: "text-sc-muted" }
    default: return { label: s, tone: "text-sc-muted" }
  }
}

/** agent_steps.thought can be a JSON envelope {summary, thought}; show the
 *  short summary when present, else the raw text. */
function stepSummary(thought: string | null): string {
  if (!thought) return ""
  try {
    const j = JSON.parse(thought) as { summary?: string }
    if (j && typeof j.summary === "string") return j.summary
  } catch { /* plain text */ }
  return thought
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export default function Work() {
  const qc = useQueryClient()
  const [task, setTask] = useState("")
  const [projectSlug, setProjectSlug] = useState<string>("")
  const [activeId, setActiveId] = useState<string | null>(null)

  const projectsQ = useQuery({ queryKey: ["projects"], queryFn: () => apiFetch<{ projects: Project[] }>("/v1/projects") })
  const sessionsQ = useQuery({
    queryKey: ["work-sessions"],
    queryFn: () => apiFetch<{ sessions: WorkSession[] }>("/v1/work/sessions"),
    refetchInterval: 5000,
  })

  const start = useMutation({
    mutationFn: () => apiFetch<{ session_id: string }>("/v1/work/sessions", {
      method: "POST",
      body: JSON.stringify({ task: task.trim(), project_slug: projectSlug || undefined }),
    }),
    onSuccess: (d) => { setActiveId(d.session_id); setTask(""); qc.invalidateQueries({ queryKey: ["work-sessions"] }) },
  })

  const projects = (projectsQ.data?.projects ?? []).filter((p) => !p.archived)
  const sessions = sessionsQ.data?.sessions ?? []
  const canStart = task.trim().length >= 8

  if (activeId) return <SessionView id={activeId} onBack={() => { setActiveId(null); qc.invalidateQueries({ queryKey: ["work-sessions"] }) }} />

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      {/* Hero */}
      <div className="flex items-start gap-3">
        <div className="w-11 h-11 rounded-xl bg-sc-accent/15 border border-sc-accent/30 flex items-center justify-center shrink-0">
          <Briefcase className="text-sc-accent" size={22} />
        </div>
        <div>
          <h1 className="text-xl font-bold text-sc-text">Work</h1>
          <p className="text-sm text-sc-muted">Hand off a task, get finished files back. Your coworker reads the folder you point it at, does the work, and saves the results - you can watch, pause, or stop it any time.</p>
        </div>
      </div>

      {/* Composer */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
        <textarea
          value={task}
          onChange={(e) => setTask(e.target.value)}
          rows={3}
          placeholder="What should I get done? e.g. 'Read the meeting notes in this folder and draft a follow-up email with action items.'"
          className="w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2.5 text-sc-text resize-y placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/50"
        />
        <div className="flex flex-wrap gap-1.5">
          {TEMPLATES.map((t) => (
            <button key={t.label} onClick={() => setTask(t.task)}
              className="text-[11px] px-2.5 py-1 rounded-full border border-sc-border text-sc-muted hover:text-sc-text hover:border-sc-border-strong">
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-sm text-sc-muted">
            {projectSlug ? <Folder size={14} className="text-sc-accent" /> : <FolderPlus size={14} />}
            <select value={projectSlug} onChange={(e) => setProjectSlug(e.target.value)}
              className="text-sm bg-sc-surface border border-sc-border rounded-lg px-2 py-1.5 text-sc-text max-w-[220px]">
              <option value="">Fresh workspace (new empty folder)</option>
              {projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
            </select>
          </div>
          <span className="text-[11px] text-sc-dim">Pick one of your project folders to work on its files, or start fresh.</span>
          <button onClick={() => canStart && start.mutate()} disabled={!canStart || start.isPending}
            className="ml-auto flex items-center gap-2 px-4 py-2 rounded-xl bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 whitespace-nowrap">
            {start.isPending ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />} Start working
          </button>
        </div>
        {start.isError && <div className="text-xs text-sc-error">{(start.error as Error)?.message ?? "Couldn't start."}</div>}
      </div>

      {/* Recent sessions */}
      <div className="space-y-2">
        <div className="text-[11px] uppercase tracking-wide text-sc-dim">Recent work</div>
        {sessionsQ.isLoading && <div className="text-sm text-sc-muted py-4 text-center"><Loader2 size={14} className="animate-spin inline mr-2" />Loading…</div>}
        {!sessionsQ.isLoading && sessions.length === 0 && (
          <div className="text-center text-sc-muted text-sm py-8 rounded-xl border border-dashed border-sc-border">
            Nothing yet. Describe a task above and hit <span className="text-sc-text font-medium">Start working</span>.
          </div>
        )}
        {sessions.map((s) => {
          const st = friendlyStatus(s.status)
          return (
            <button key={s.id} onClick={() => setActiveId(s.id)}
              className="w-full text-left rounded-xl border border-sc-border bg-sc-surface hover:border-sc-border-strong transition-colors px-4 py-3 flex items-center gap-3">
              {s.status === "running" || s.status === "pending"
                ? <Loader2 size={16} className="animate-spin text-amber-400 shrink-0" />
                : s.status === "completed"
                  ? <CheckCircle2 size={16} className="text-emerald-400 shrink-0" />
                  : <Clock size={16} className="text-sc-dim shrink-0" />}
              <div className="min-w-0 flex-1">
                <div className="text-sm text-sc-text truncate">{s.goal}</div>
                <div className="text-[11px] text-sc-muted">
                  <span className={st.tone}>{st.label}</span>
                  {s.project_name && !s.project_name.startsWith("coworker-") && <> · in {s.project_name}</>}
                  {" · "}{new Date(s.created_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                  {s.cost_usd != null && Number(s.cost_usd) > 0 && <> · ${Number(s.cost_usd).toFixed(2)}</>}
                </div>
              </div>
              <ChevronRight size={15} className="text-sc-dim shrink-0" />
            </button>
          )
        })}
      </div>
    </div>
  )
}

function SessionView({ id, onBack }: { id: string; onBack: () => void }) {
  const runQ = useQuery({
    queryKey: ["work-run", id],
    queryFn: () => apiFetch<{ run: WorkSession & { status: string } }>(`/v1/agent-runs/${id}`),
    refetchInterval: (q) => {
      const s = (q.state.data?.run as { status?: string } | undefined)?.status
      return s === "completed" || s === "failed" || s === "cancelled" ? false : 2500
    },
  })
  const stepsQ = useQuery({
    queryKey: ["work-steps", id],
    queryFn: () => apiFetch<{ steps: RunStep[] }>(`/v1/agent-runs/${id}/steps`),
    refetchInterval: 3000,
  })
  const outputsQ = useQuery({
    queryKey: ["work-outputs", id],
    queryFn: () => apiFetch<{ files: OutputFile[] }>(`/v1/work/sessions/${id}/outputs`),
    refetchInterval: 6000,
  })
  const run = runQ.data?.run
  const steps = stepsQ.data?.steps ?? []
  const files = outputsQ.data?.files ?? []
  const fresh = files.filter((f) => f.fresh)

  const act = useMutation({
    mutationFn: (verb: "pause" | "resume" | "cancel") => apiFetch(`/v1/agent-runs/${id}/${verb}`, { method: "POST" }),
    onSuccess: () => runQ.refetch(),
  })

  // Friendly narration: the latest think-phase summaries, newest last.
  const feed = useMemo(() => steps
    .filter((s) => (s.phase === "think" && s.thought) || (s.phase === "observe" && s.observation))
    .slice(-14), [steps])
  const [autoScrollEl, setAutoScrollEl] = useState<HTMLDivElement | null>(null)
  useEffect(() => { autoScrollEl?.scrollTo({ top: autoScrollEl.scrollHeight }) }, [feed.length, autoScrollEl])

  const st = run ? friendlyStatus(run.status) : null
  const running = run?.status === "running" || run?.status === "pending"

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={onBack} className="text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1"><ArrowLeft size={13} /> All work</button>
        {st && <span className={`text-xs font-medium ${st.tone} inline-flex items-center gap-1.5`}>
          {running && <Loader2 size={12} className="animate-spin" />}{st.label}
        </span>}
        {run?.project_name && !run.project_name.startsWith("coworker-") && <span className="text-xs text-sc-dim">in {run.project_name}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {run?.status === "running" && (
            <button onClick={() => act.mutate("pause")} className="text-xs px-2.5 py-1.5 rounded-lg border border-sc-border text-sc-muted hover:text-sc-text inline-flex items-center gap-1"><Pause size={12} /> Pause</button>
          )}
          {run?.status === "paused" && (
            <button onClick={() => act.mutate("resume")} className="text-xs px-2.5 py-1.5 rounded-lg border border-sc-border text-sc-text inline-flex items-center gap-1"><Play size={12} /> Resume</button>
          )}
          {running || run?.status === "paused" || run?.status === "awaiting_input" ? (
            <button onClick={() => act.mutate("cancel")} className="text-xs px-2.5 py-1.5 rounded-lg border border-red-500/40 text-red-400 hover:bg-red-500/10 inline-flex items-center gap-1"><Square size={12} /> Stop</button>
          ) : null}
          <a href={`/agents/${id}`} className="text-xs px-2.5 py-1.5 rounded-lg border border-sc-border text-sc-muted hover:text-sc-text" title="The full step-by-step run view (answer questions, inspect every action)">Details</a>
        </div>
      </div>
      {run?.status === "awaiting_input" && (
        <div className="rounded-xl border border-sky-500/30 bg-sky-500/5 px-4 py-3 text-sm text-sc-text">
          It has a question before it continues - open <a href={`/agents/${id}`} className="text-sc-accent underline">Details</a> to answer it.
        </div>
      )}

      {run && <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
        <div className="text-sm text-sc-text font-medium">{run.goal}</div>
        <div className="text-[11px] text-sc-muted mt-0.5">
          Started {new Date(run.created_at).toLocaleString()}
          {run.cost_usd != null && Number(run.cost_usd) > 0 && <> · ${Number(run.cost_usd).toFixed(2)} spent</>}
          {run.current_step != null && <> · step {run.current_step}</>}
        </div>
      </div>}

      {/* Live narration */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised">
        <div className="px-4 py-2.5 border-b border-sc-border text-xs font-medium text-sc-text flex items-center gap-1.5">
          <Sparkles size={13} className="text-sc-accent" /> What it's doing
        </div>
        <div ref={setAutoScrollEl} className="p-3 space-y-2 max-h-72 overflow-y-auto">
          {feed.length === 0 && <div className="text-xs text-sc-dim py-4 text-center">{running ? "Planning the approach…" : "No activity recorded."}</div>}
          {feed.map((s, i) => (
            <div key={i} className="flex items-start gap-2 text-xs">
              <span className={`mt-1 w-1.5 h-1.5 rounded-full shrink-0 ${s.phase === "think" ? "bg-sc-accent" : "bg-emerald-400"}`} />
              <p className="text-sc-muted leading-relaxed line-clamp-3">
                {s.phase === "think" ? stepSummary(s.thought) : (s.observation ?? "").slice(0, 260)}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* Result */}
      {run?.status === "completed" && run.result && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4">
          <div className="text-xs font-medium text-emerald-400 mb-1.5 flex items-center gap-1.5"><CheckCircle2 size={13} /> Finished</div>
          <p className="text-sm text-sc-text whitespace-pre-wrap leading-relaxed max-h-64 overflow-y-auto">{run.result}</p>
        </div>
      )}
      {run?.status === "failed" && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/5 p-4">
          <div className="text-xs font-medium text-red-400 mb-1">Hit a problem</div>
          <p className="text-sm text-sc-muted">{run.error ?? "Something went wrong."}</p>
          <button onClick={onBack} className="mt-2 text-xs text-sc-accent inline-flex items-center gap-1"><RotateCcw size={12} /> Start it again with clearer instructions</button>
        </div>
      )}

      {/* Outputs */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised">
        <div className="px-4 py-2.5 border-b border-sc-border text-xs font-medium text-sc-text flex items-center gap-1.5">
          <FileText size={13} className="text-sc-accent" /> Files {fresh.length > 0 && <span className="text-emerald-400">· {fresh.length} new from this session</span>}
        </div>
        <div className="p-2">
          {files.length === 0 && <div className="text-xs text-sc-dim py-4 text-center">No files yet{running ? " - they'll appear here as it works." : "."}</div>}
          {files.slice(0, 30).map((f) => (
            <div key={f.path} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-sc-hover text-xs">
              <FileText size={13} className={f.fresh ? "text-emerald-400 shrink-0" : "text-sc-dim shrink-0"} />
              <span className="text-sc-text truncate flex-1">{f.path}</span>
              {f.fresh && <span className="text-[10px] px-1 py-px rounded bg-emerald-500/15 text-emerald-400 shrink-0">new</span>}
              <span className="text-sc-dim shrink-0">{humanSize(f.size)}</span>
            </div>
          ))}
        </div>
        {run?.project_name && <div className="px-4 pb-3 text-[11px] text-sc-dim flex items-center gap-1"><Download size={11} /> Open these in Projects → {run.project_name}, or in Canvas.</div>}
      </div>
    </div>
  )
}
