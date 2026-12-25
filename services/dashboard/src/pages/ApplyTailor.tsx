/**
 * Apply & Tailor - a dedicated, ON-COMMAND surface for tailoring your resume to
 * a specific job and preparing to apply. Nothing here runs automatically: you
 * pick a job, hit Tailor, and review. The key feature is a word-level DIFF so
 * you can see exactly what changed vs. your base resume (additions highlighted,
 * removals struck through). Reuses the Headhunter tailoring endpoints; the diff
 * is computed client-side.
 */
import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import {
  Wand2, Loader2, Copy, Check, Download, FileText, Send, ExternalLink, HelpCircle,
  Search, SplitSquareHorizontal,
} from "../components/lucide"
import { apiFetch } from "../lib/api"
import AutofillMemory from "../components/AutofillMemory"

interface Job {
  id: string; title: string; company: string; location: string; url: string
  score: number | null; status: string
}
interface Config { resume_text: string; target_role: string }
interface JobFull {
  id: string; tailored_full_resume: string | null; cover_letter: string | null
}

// ─── Word-level diff (LCS) ───────────────────────────────────────────────────
type Chunk = { type: "same" | "add" | "del"; text: string }
function diffWords(a: string, b: string): Chunk[] {
  const aw = a.split(/(\s+)/), bw = b.split(/(\s+)/)
  const n = aw.length, m = bw.length
  // LCS length table (guard against pathological sizes).
  if (n * m > 4_000_000) return [{ type: "add", text: b }]
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i][j] = aw[i] === bw[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const raw: Chunk[] = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (aw[i] === bw[j]) { raw.push({ type: "same", text: aw[i] }); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { raw.push({ type: "del", text: aw[i] }); i++ }
    else { raw.push({ type: "add", text: bw[j] }); j++ }
  }
  while (i < n) raw.push({ type: "del", text: aw[i++] })
  while (j < m) raw.push({ type: "add", text: bw[j++] })
  // Merge adjacent chunks of the same type for cleaner rendering.
  const out: Chunk[] = []
  for (const c of raw) {
    const last = out[out.length - 1]
    if (last && last.type === c.type) last.text += c.text
    else out.push({ ...c })
  }
  return out
}

function copyText(t: string, done: () => void) { navigator.clipboard.writeText(t).then(done) }
function downloadText(t: string, name: string) {
  const url = URL.createObjectURL(new Blob([t], { type: "text/plain" }))
  const a = document.createElement("a"); a.href = url; a.download = name
  document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
}

export default function ApplyTailor({ embedded = false }: { embedded?: boolean } = {}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState("")
  const [view, setView] = useState<"diff" | "tailored" | "original">("diff")
  const [tailored, setTailored] = useState<string | null>(null)
  const [cover, setCover] = useState<string | null>(null)
  const [tailoring, setTailoring] = useState(false)
  const [coverBusy, setCoverBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [showDocs, setShowDocs] = useState(false)

  const configQ = useQuery({ queryKey: ["hh-config"], queryFn: () => apiFetch<Config>("/v1/headhunter/config") })
  const jobsQ = useQuery({ queryKey: ["hh-jobs", 0, ""], queryFn: () => apiFetch<{ jobs: Job[] }>("/v1/headhunter/jobs?min_score=0&limit=300") })

  const baseResume = configQ.data?.resume_text ?? ""
  const jobs = jobsQ.data?.jobs ?? []
  const filtered = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return jobs.filter((j) => !f || `${j.title} ${j.company}`.toLowerCase().includes(f)).slice(0, 120)
  }, [jobs, filter])
  const selected = jobs.find((j) => j.id === selectedId) ?? null

  async function selectJob(id: string) {
    setSelectedId(id); setTailored(null); setCover(null); setErr(null)
    try {
      const { job } = await apiFetch<{ job: JobFull }>(`/v1/headhunter/jobs/${id}`)
      if (job.tailored_full_resume) setTailored(job.tailored_full_resume)
      if (job.cover_letter) setCover(job.cover_letter)
    } catch { /* fresh job, nothing tailored yet */ }
  }
  async function tailor() {
    if (!selectedId) return
    setTailoring(true); setErr(null)
    try {
      const r = await apiFetch<{ tailored_full_resume: string }>(`/v1/headhunter/jobs/${selectedId}/tailor-full`, { method: "POST" })
      setTailored(r.tailored_full_resume); setView("diff")
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setTailoring(false) }
  }
  async function writeCover() {
    if (!selectedId) return
    setCoverBusy(true); setErr(null)
    try {
      const r = await apiFetch<{ cover_letter: string }>(`/v1/headhunter/jobs/${selectedId}/cover-letter`, { method: "POST" })
      setCover(r.cover_letter)
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setCoverBusy(false) }
  }

  const chunks = useMemo(() => (tailored ? diffWords(baseResume, tailored) : []), [baseResume, tailored])
  const changeCount = useMemo(() => chunks.filter((c) => c.type !== "same").length, [chunks])

  return (
    <div className={embedded ? "space-y-5" : "p-6 max-w-6xl mx-auto space-y-5"}>
      {/* Header - hidden when embedded (the Headhunter tab already labels it). */}
      {embedded ? (
        <div className="flex items-center gap-2">
          <p className="text-sm text-sc-muted flex-1">On command, tailor your resume to a specific job and see exactly what changed before you apply.</p>
          <button onClick={() => setShowDocs((v) => !v)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-sc-border text-sc-text text-sm hover:bg-sc-hover shrink-0">
            <HelpCircle size={15} /> How it works
          </button>
        </div>
      ) : (
        <div className="flex items-start gap-3 flex-wrap">
          <div className="w-11 h-11 rounded-xl bg-sc-accent/15 border border-sc-accent/30 flex items-center justify-center shrink-0">
            <Wand2 className="text-sc-accent" size={22} />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-bold text-sc-text">Apply &amp; Tailor</h1>
            <p className="text-sm text-sc-muted">On command, tailor your resume to a specific job and see exactly what changed before you apply. Nothing runs automatically.</p>
          </div>
          <button onClick={() => setShowDocs((v) => !v)} className="flex items-center gap-1.5 px-3 py-2 rounded-xl border border-sc-border text-sc-text text-sm hover:bg-sc-hover">
            <HelpCircle size={15} /> How it works
          </button>
        </div>
      )}

      {showDocs && <Docs />}

      {/* Autofill memory - the smart, self-learning store the form filler uses */}
      <AutofillMemory />

      {/* Job picker */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-2">
        <div className="text-xs text-sc-dim uppercase tracking-wide flex items-center gap-1.5"><Search size={12} /> Pick a job to tailor for</div>
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by title or company…"
          className="w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/50" />
        <div className="max-h-52 overflow-y-auto rounded-lg border border-sc-border divide-y divide-sc-border/50">
          {filtered.length === 0 && <div className="text-xs text-sc-dim p-3">No jobs. Run the Headhunter first, then come back.</div>}
          {filtered.map((j) => (
            <button key={j.id} onClick={() => selectJob(j.id)}
              className={`w-full text-left px-3 py-2 flex items-center gap-2 hover:bg-sc-hover ${selectedId === j.id ? "bg-sc-accent/10" : ""}`}>
              <span className={`text-xs font-bold tabular-nums w-9 h-6 rounded flex items-center justify-center shrink-0 ${j.score != null && j.score >= 75 ? "bg-emerald-500/20 text-emerald-300" : j.score != null && j.score >= 55 ? "bg-amber-500/20 text-amber-300" : "bg-sc-hover text-sc-muted"}`}>{j.score ?? "-"}</span>
              <span className="min-w-0 flex-1"><span className="text-sm text-sc-text truncate block">{j.title}</span><span className="text-xs text-sc-muted">{j.company}</span></span>
            </button>
          ))}
        </div>
      </div>

      {selected && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-4 space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <a href={selected.url} target="_blank" rel="noreferrer" className="text-sm font-medium text-sc-text hover:text-sc-accent flex items-center gap-1">
              {selected.title} <ExternalLink size={12} className="opacity-60" />
            </a>
            <span className="text-xs text-sc-muted">· {selected.company}</span>
            <div className="ml-auto flex items-center gap-2">
              <button onClick={tailor} disabled={tailoring || !baseResume.trim()}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50">
                {tailoring ? <Loader2 size={15} className="animate-spin" /> : <Wand2 size={15} />}
                {tailoring ? "Tailoring…" : tailored ? "Re-tailor resume" : "Tailor resume to this job"}
              </button>
            </div>
          </div>
          {!baseResume.trim() && <div className="text-xs text-sc-error">Set your resume in the Headhunter config first.</div>}
          {err && <div className="text-xs text-sc-error">{err}</div>}

          {tailored && (
            <div className="space-y-2">
              {/* View toggle + change count + actions */}
              <div className="flex items-center gap-2 flex-wrap border-t border-sc-border/60 pt-3">
                <div className="flex rounded-lg border border-sc-border overflow-hidden text-xs">
                  {(["diff", "tailored", "original"] as const).map((v) => (
                    <button key={v} onClick={() => setView(v)}
                      className={`px-3 py-1.5 flex items-center gap-1 ${view === v ? "bg-sc-accent text-white" : "text-sc-muted hover:bg-sc-hover"}`}>
                      {v === "diff" && <SplitSquareHorizontal size={12} />} {v === "diff" ? "Changes" : v === "tailored" ? "Tailored" : "Original"}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-sc-dim">{changeCount} edits · <span className="text-emerald-400">green = added</span>, <span className="text-red-400 line-through">red = removed</span></span>
                <div className="ml-auto flex items-center gap-2">
                  <button onClick={() => copyText(tailored, () => { setCopied("resume"); setTimeout(() => setCopied(null), 1500) })} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text">
                    {copied === "resume" ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />} Copy
                  </button>
                  <button onClick={() => downloadText(tailored, `resume-${selected.company.replace(/\W+/g, "-")}.txt`)} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text">
                    <Download size={12} /> Download
                  </button>
                </div>
              </div>
              {/* The document */}
              <div className="bg-sc-bg rounded-lg p-3 max-h-[60vh] overflow-y-auto text-sm text-sc-text whitespace-pre-wrap leading-relaxed font-mono">
                {view === "original" ? baseResume
                  : view === "tailored" ? tailored
                  : chunks.map((c, i) => (
                    <span key={i} className={c.type === "add" ? "bg-emerald-500/25 text-emerald-200 rounded-sm" : c.type === "del" ? "bg-red-500/20 text-red-300/80 line-through" : ""}>{c.text}</span>
                  ))}
              </div>
            </div>
          )}

          {/* Cover letter + apply */}
          {tailored && (
            <div className="border-t border-sc-border/60 pt-3 space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <button onClick={writeCover} disabled={coverBusy}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sc-accent/15 text-sc-accent border border-sc-accent/30 text-sm hover:bg-sc-accent/25 disabled:opacity-50">
                  {coverBusy ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />} {cover ? "Rewrite cover letter" : "Write cover letter"}
                </button>
                <a href={selected.url} target="_blank" rel="noreferrer"
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 ml-auto">
                  <Send size={14} /> Apply on company site
                </a>
              </div>
              {cover && (
                <div>
                  <div className="text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1 mb-0.5">
                    <FileText size={10} /> Cover letter
                    <button onClick={() => copyText(cover, () => { setCopied("cover"); setTimeout(() => setCopied(null), 1500) })} className="ml-auto flex items-center gap-1 text-sc-muted hover:text-sc-text normal-case">
                      {copied === "cover" ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />} Copy
                    </button>
                  </div>
                  <pre className="whitespace-pre-wrap font-sans text-sc-text bg-sc-bg rounded-lg p-2 max-h-56 overflow-y-auto text-sm">{cover}</pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function Docs() {
  const items = [
    ["Pick a job", "Choose one of your scraped jobs. Tailoring is grounded in that job's real description."],
    ["Tailor on command", "Hit Tailor. It rewrites your base resume toward this role - reordering and rephrasing your REAL experience to foreground what the job asks for. It never invents experience."],
    ["Review the changes", "The Changes view diffs your base resume against the tailored one: additions are highlighted green, removals are struck in red. Toggle to see the clean Tailored or the Original."],
    ["Cover letter + apply", "Optionally generate a matching cover letter, then copy/download the resume and open the company's application page. Submission is manual - you stay in control."],
  ]
  return (
    <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-5 space-y-3">
      <h2 className="text-sm font-semibold text-sc-text-bright">How Apply &amp; Tailor works</h2>
      <ol className="space-y-2">
        {items.map(([t, d], i) => (
          <li key={t} className="flex gap-3">
            <span className="w-6 h-6 rounded-full bg-sc-accent/15 text-sc-accent text-xs font-bold flex items-center justify-center shrink-0">{i + 1}</span>
            <div><span className="text-sm font-medium text-sc-text">{t}</span><p className="text-xs text-sc-muted leading-relaxed">{d}</p></div>
          </li>
        ))}
      </ol>
      <p className="text-[11px] text-sc-dim leading-relaxed border-t border-sc-border/60 pt-2">
        On models: tailoring uses the model you picked in the Headhunter config (default a strong model for quality). Fully automatic submission to job sites needs a browser runtime the server doesn't have yet, so applying stays one deliberate click for now.
      </p>
    </div>
  )
}
