/**
 * Headhunter - a dedicated in-app job hunter. Scrapes public job boards, scores
 * every posting against your resume with an LLM, ranks them, and exports to CSV
 * right here (no Google OAuth). Runs on demand or on a schedule.
 *
 * The scrape -> score -> store pipeline lives in the API (lib/headhunter/*);
 * this page is its control surface.
 */
import { useState, memo, useCallback, useEffect, useRef } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Target, Play, Download, Loader2, Settings2, ExternalLink, ChevronDown, ChevronRight,
  Search, Filter, Clock, CheckCircle2, RefreshCw, Sparkles, Copy, FileText, Check, Mail,
  Eye, X, Table2, Cpu, PenLine, Trash2, Plus, Save, HelpCircle, BadgeCheck, FileEdit, Star,
} from "../components/lucide"
import { apiFetch } from "../lib/api"
import { adaptivePageSize } from "../lib/perf"
import ApplyTailor from "./ApplyTailor"
import InterviewPractice from "./InterviewPractice"

interface Job {
  id: string; source: string; url: string; title: string; company: string
  location: string; remote: boolean; salary: string | null; score: number | null
  explanation: string | null; matching_skills: string[]; missing_skills: string[]
  status: string; posted_at: string | null; has_tailored?: boolean
  cover_letter?: string | null; tailored_resume?: string | null; tailored_full_resume?: string | null
  favorite: boolean; notes: string; created_at?: string
  salary_min?: number | null; salary_max?: number | null
}
type HasExp = "yes" | "some" | "no" | "unknown"
interface ExperienceFact {
  id: string; topic: string; label: string; has_experience: HasExp
  years: number | null; detail: string | null; source: string
}
interface GapQuestion { topic: string; label: string; question: string }
interface ExpSuggestion { topic: string; count: number; example: string }
interface Stats {
  total: number; scored: number; new_count: number; applied: number
  interview: number; offer: number; rejected: number; skipped: number
  favorites: number; applied_7d: number
}
interface Source { id: string; name: string; description: string; kind: "json" | "rss" | "ats" | "gov"; category: string; requiresKey: boolean; active: boolean }

/** Human labels for each scraping tool/method, shown so it's visible how each
 *  source is fetched. */
const KIND_LABEL: Record<Source["kind"], string> = {
  json: "JSON API",
  rss: "RSS feed",
  ats: "ATS boards",
  gov: "Gov API",
}
interface Config {
  resume_text: string; resume_name: string; target_role: string; search_queries: string[]; locations: string[]
  sources: string[]; min_score: number; us_only: boolean; remote_only: boolean; min_salary: number | null
  notify_enabled: boolean; notify_min_score: number
  auto_prepare_enabled: boolean; auto_prepare_min_score: number; auto_prepare_daily_cap: number
  schedule_cron: string; schedule_enabled: boolean; last_run_at: string | null
  has_resume_file: boolean; resume_mime: string | null; resume_uploaded_at: string | null
  score_model: string | null; tailor_model: string | null
}
interface ModelUse { task: string; model: string; provider: string | null; why: string }
interface Run {
  id: string; started_at: string; finished_at: string | null; status: string; trigger: string
  scraped: number; new_jobs: number; scored: number; filtered: number; error: string | null
  per_source: Record<string, number>
}

const STATUSES = ["new", "applied", "interview", "offer", "rejected", "skipped"]
const TOKEN_KEY = "sandcastles_token"

// Friendly schedule choices → cron (America/Los_Angeles). A "Custom…" option
// in the dropdown reveals a raw cron field for anyone who wants it.
const SCHEDULE_PRESETS: { label: string; cron: string }[] = [
  { label: "Every day at 7 AM", cron: "0 7 * * *" },
  { label: "Every day at 9 AM", cron: "0 9 * * *" },
  { label: "Every day at 6 PM", cron: "0 18 * * *" },
  { label: "Twice a day (7 AM & 6 PM)", cron: "0 7,18 * * *" },
  { label: "Every 6 hours", cron: "0 */6 * * *" },
  { label: "Every 12 hours", cron: "0 */12 * * *" },
  { label: "Weekdays at 7 AM", cron: "0 7 * * 1-5" },
  { label: "Weekly (Monday 7 AM)", cron: "0 7 * * 1" },
]

/** Circular match-score ring (Teal/Otta-style) - reads at a glance. */
function ScoreRing({ score, size = 40 }: { score: number | null; size?: number }) {
  const stroke = 3.5
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const pct = score == null ? 0 : Math.max(0, Math.min(100, score))
  const color = score == null ? "var(--color-sc-border-strong)" : pct >= 75 ? "#34d399" : pct >= 55 ? "#fbbf24" : "#94a3b8"
  return (
    <div className="relative shrink-0" style={{ width: size, height: size }} title={score == null ? "Not scored yet" : `Match score ${score}/100`}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--color-sc-border)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke}
          strokeDasharray={c} strokeDashoffset={c - (pct / 100) * c} strokeLinecap="round" />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[11px] font-bold tabular-nums" style={{ color }}>
        {score ?? "–"}
      </span>
    </div>
  )
}

/** Company favicon with a letter-avatar fallback. */
function CompanyIcon({ job }: { job: Job }) {
  const [failed, setFailed] = useState(false)
  let host = ""
  try { host = new URL(job.url).hostname.replace(/^www\./, "") } catch { /* keep fallback */ }
  // Board hosts (greenhouse/lever/etc.) say nothing about the company; the
  // letter avatar is more honest there.
  const boardHost = /greenhouse|lever\.co|ashbyhq|workable|myworkday|bamboohr|smartrecruiters|remotive|weworkremotely|remoteok|hnhiring|usajobs/i.test(host)
  if (failed || !host || boardHost) {
    return (
      <div className="w-8 h-8 rounded-lg bg-sc-elevated border border-sc-border flex items-center justify-center text-xs font-bold text-sc-muted shrink-0">
        {(job.company || "?").slice(0, 1).toUpperCase()}
      </div>
    )
  }
  return (
    <img src={`https://icons.duckduckgo.com/ip3/${host}.ico`} alt="" loading="lazy"
      onError={() => setFailed(true)}
      className="w-8 h-8 rounded-lg bg-sc-elevated border border-sc-border object-contain p-1 shrink-0" />
  )
}

function daysAgo(iso: string | null | undefined): string | null {
  if (!iso) return null
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  const d = Math.floor(ms / 86_400_000)
  if (d === 0) return "today"
  if (d === 1) return "1d ago"
  if (d < 30) return `${d}d ago`
  const m = Math.floor(d / 30)
  return `${m}mo ago`
}

/** Pipeline stage metadata: label + accent for tiles, board columns, badges. */
const STATUS_META: Record<string, { label: string; dot: string; tile: string }> = {
  new: { label: "New", dot: "bg-sky-400", tile: "border-sky-500/40" },
  applied: { label: "Applied", dot: "bg-indigo-400", tile: "border-indigo-500/40" },
  interview: { label: "Interview", dot: "bg-amber-400", tile: "border-amber-500/40" },
  offer: { label: "Offer", dot: "bg-emerald-400", tile: "border-emerald-500/40" },
  rejected: { label: "Rejected", dot: "bg-red-400", tile: "border-red-500/40" },
  skipped: { label: "Skipped", dot: "bg-slate-500", tile: "border-sc-border" },
}

async function downloadCsv(minScore: number) {
  const token = localStorage.getItem(TOKEN_KEY)
  const res = await fetch(`/v1/headhunter/export.csv?min_score=${minScore}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `headhunter-jobs-${new Date().toISOString().slice(0, 10)}.csv`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export default function Headhunter() {
  const qc = useQueryClient()
  const [showConfig, setShowConfig] = useState(false)
  const [showRuns, setShowRuns] = useState(false)
  const [minScore, setMinScore] = useState(0)
  const [statusFilter, setStatusFilter] = useState("")
  const [visible, setVisible] = useState(() => adaptivePageSize(48))
  const [csvOpen, setCsvOpen] = useState(false)
  const [resumeOpen, setResumeOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<"jobs" | "tailor" | "interview">("jobs")
  // Tracker view state (Huntr/Teal-style): text search, sort, favorites, list|board.
  const [search, setSearch] = useState("")
  const [sortBy, setSortBy] = useState<"match" | "newest" | "salary" | "company">("match")
  const [favOnly, setFavOnly] = useState(false)
  const [view, setView] = useState<"list" | "board">(() => {
    try { return localStorage.getItem("hh_view") === "board" ? "board" : "list" } catch { return "list" }
  })
  const setViewPersist = (v: "list" | "board") => { setView(v); try { localStorage.setItem("hh_view", v) } catch { /* ignore */ } }

  const runsQ = useQuery({
    queryKey: ["hh-runs"],
    queryFn: () => apiFetch<{ runs: Run[]; running: boolean }>("/v1/headhunter/runs"),
    refetchInterval: (q) => (q.state.data?.running ? 4000 : false),
  })
  const running = runsQ.data?.running ?? false

  const jobsQ = useQuery({
    queryKey: ["hh-jobs", minScore, statusFilter],
    queryFn: () => apiFetch<{ jobs: Job[]; stats: Stats }>(
      `/v1/headhunter/jobs?min_score=${minScore}${statusFilter ? `&status=${statusFilter}` : ""}&limit=300`),
    refetchInterval: running ? 5000 : false,
  })
  const sourcesQ = useQuery({ queryKey: ["hh-sources"], queryFn: () => apiFetch<{ sources: Source[] }>("/v1/headhunter/sources") })
  const configQ = useQuery({ queryKey: ["hh-config"], queryFn: () => apiFetch<Config>("/v1/headhunter/config") })

  const runMut = useMutation({
    mutationFn: () => apiFetch("/v1/headhunter/run", { method: "POST", body: JSON.stringify({}) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["hh-runs"] }); qc.invalidateQueries({ queryKey: ["hh-jobs"] }) },
  })
  const statusMut = useMutation({
    mutationFn: (v: { id: string; status: string }) =>
      apiFetch(`/v1/headhunter/jobs/${v.id}`, { method: "PATCH", body: JSON.stringify({ status: v.status }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["hh-jobs"] }),
  })
  // Tracker metadata (favorite star, notes) - same PATCH endpoint.
  const patchMut = useMutation({
    mutationFn: (v: { id: string; favorite?: boolean; notes?: string }) =>
      apiFetch(`/v1/headhunter/jobs/${v.id}`, { method: "PATCH", body: JSON.stringify({ favorite: v.favorite, notes: v.notes }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["hh-jobs"] }),
  })

  const rawJobs = jobsQ.data?.jobs ?? []
  const stats = jobsQ.data?.stats
  const sources = sourcesQ.data?.sources ?? []
  // Per-source scrape counts from the most recent run, so the user can judge
  // (and toggle) each board by how it actually performed.
  const lastCounts: Record<string, number> = runsQ.data?.runs?.[0]?.per_source ?? {}

  // Client-side search / favorites / sort on top of the server filters.
  const q = search.trim().toLowerCase()
  const jobs = rawJobs
    .filter((j) => !favOnly || j.favorite)
    .filter((j) => !q || j.title.toLowerCase().includes(q) || j.company.toLowerCase().includes(q) || j.location.toLowerCase().includes(q))
    .sort((a, b) => {
      if (sortBy === "newest") return (b.created_at ?? "").localeCompare(a.created_at ?? "")
      if (sortBy === "salary") return (b.salary_max ?? b.salary_min ?? -1) - (a.salary_max ?? a.salary_min ?? -1)
      if (sortBy === "company") return a.company.localeCompare(b.company)
      return (b.score ?? -1) - (a.score ?? -1)
    })

  // Stable callbacks so memo(JobCard) rows don't re-render when the parent does
  // (e.g. on every 5s poll while a run is active).
  const onStatus = useCallback((id: string, status: string) => statusMut.mutate({ id, status }), [statusMut.mutate])
  const onPatch = useCallback((id: string, patch: { favorite?: boolean; notes?: string }) => patchMut.mutate({ id, ...patch }), [patchMut.mutate])
  // Reset the render window when the filter changes so we don't keep a huge
  // window from a previous, broader filter.
  useEffect(() => { setVisible(adaptivePageSize(48)) }, [minScore, statusFilter, search, favOnly, sortBy])

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 space-y-5">
      {/* Header */}
      <div className="flex items-start gap-3 flex-wrap">
        <div className="w-11 h-11 rounded-xl bg-sc-accent/15 border border-sc-accent/30 flex items-center justify-center shrink-0">
          <Target className="text-sc-accent" size={22} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-bold text-sc-text">Headhunter</h1>
          <p className="text-sm text-sc-muted">Scrapes job boards, scores every posting against your resume, ranks them, and exports to CSV.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => runMut.mutate()}
            disabled={running || runMut.isPending}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 transition-all"
          >
            {running ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
            <span className="whitespace-nowrap">{running ? "Running…" : "Run now"}</span>
          </button>
          <button
            onClick={() => setCsvOpen(true)}
            className="flex items-center gap-2 px-3 py-2 rounded-xl border border-sc-border text-sc-text text-sm hover:bg-sc-hover transition-colors"
            title="View the current list as a table"
          >
            <Table2 size={16} /> <span className="whitespace-nowrap">View CSV</span>
          </button>
          <button
            onClick={() => downloadCsv(minScore)}
            className="flex items-center gap-2 px-3 py-2 rounded-xl border border-sc-border text-sc-text text-sm hover:bg-sc-hover transition-colors"
            title="Download the current list as a CSV file"
          >
            <Download size={16} /> Export
          </button>
        </div>
      </div>

      {csvOpen && <CsvViewerModal minScore={minScore} onClose={() => setCsvOpen(false)} />}
      {resumeOpen && <ResumeViewerModal onClose={() => setResumeOpen(false)} />}

      {/* Tabs - the job list and on-command Apply & Tailor both live here. */}
      <div className="flex gap-1 border-b border-sc-border">
        {([["jobs", "Jobs"], ["tailor", "Apply & Tailor"], ["interview", "Interview Practice"]] as const).map(([id, label]) => (
          <button key={id} onClick={() => setActiveTab(id)}
            className={`px-3 py-2 text-sm border-b-2 -mb-px transition-colors ${activeTab === id ? "border-sc-accent text-sc-text" : "border-transparent text-sc-muted hover:text-sc-text"}`}>{label}</button>
        ))}
      </div>

      {activeTab === "tailor" ? <ApplyTailor embedded /> : activeTab === "interview" ? <InterviewPractice /> : <>
      {/* Pipeline funnel - your search at a glance. Tiles filter the list. */}
      {stats && (() => {
        // `?? 0` everywhere: if the API is mid-deploy and still serving the old
        // stats shape, tiles must show 0 rather than silently render blank.
        const everApplied = (stats.applied ?? 0) + (stats.interview ?? 0) + (stats.offer ?? 0)
        const interviewRate = everApplied > 0 ? Math.round((((stats.interview ?? 0) + (stats.offer ?? 0)) / everApplied) * 100) : null
        const tiles: Array<{ status: string; value: number }> = [
          { status: "new", value: stats.new_count ?? 0 },
          { status: "applied", value: stats.applied ?? 0 },
          { status: "interview", value: stats.interview ?? 0 },
          { status: "offer", value: stats.offer ?? 0 },
          { status: "rejected", value: stats.rejected ?? 0 },
        ]
        return (
          <div className="rounded-xl border border-sc-border bg-sc-surface p-3">
            <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
              {tiles.map((t, i) => {
                const meta = STATUS_META[t.status]
                const active = statusFilter === t.status
                return (
                  <button key={t.status} onClick={() => setStatusFilter(active ? "" : t.status)}
                    className={`relative rounded-lg border px-3 py-2.5 text-left transition-colors ${active ? `${meta.tile} bg-sc-elevated` : "border-sc-border hover:bg-sc-hover"}`}
                    title={active ? "Clear filter" : `Show ${meta.label.toLowerCase()} jobs`}>
                    <div className="flex items-center gap-1.5 text-[11px] text-sc-muted">
                      <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} /> {meta.label}
                      {i < 3 && <ChevronRight size={10} className="ml-auto text-sc-border-strong hidden sm:block" />}
                    </div>
                    <div className="text-xl font-bold text-sc-text tabular-nums mt-0.5">{t.value}</div>
                  </button>
                )
              })}
            </div>
            <div className="flex items-center gap-3 flex-wrap mt-2 text-[11px] text-sc-dim">
              <span>{stats.total.toLocaleString()} found · {stats.scored.toLocaleString()} scored</span>
              {stats.applied_7d > 0 && <span className="text-sc-muted">{stats.applied_7d} applied this week</span>}
              {interviewRate != null && <span className="text-sc-muted">{interviewRate}% of applications reached interviews</span>}
              {stats.favorites > 0 && <span className="text-amber-300/90 inline-flex items-center gap-1"><Star size={10} fill="currentColor" /> {stats.favorites} favorited</span>}
            </div>
          </div>
        )
      })()}

      {/* Sources strip (transparency) - grouped summary of what's scraped, how,
          and how each group did on the last run. Individual toggles live in
          Configuration below. */}
      <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
        {(() => {
          const enabledIds = new Set(configQ.data?.sources ?? [])
          const activeCount = sources.filter((s) => enabledIds.has(s.id) && s.active).length
          const tools = [...new Set(sources.map((s) => KIND_LABEL[s.kind]))]
          const companyCount = sources.filter((s) => s.kind === "ats").length
          // Preserve first-seen category order.
          const cats = [...new Set(sources.map((s) => s.category))]
          const lastTotal = Object.entries(lastCounts).reduce((n, [, v]) => n + (v > 0 ? v : 0), 0)
          return (
            <>
              <div className="text-xs text-sc-dim uppercase tracking-wide mb-2 flex items-center gap-1.5 flex-wrap">
                <Search size={12} /> Scraping {activeCount} of {sources.length} sources
                <span className="text-sc-border-strong">·</span>
                <span className="text-sc-muted normal-case tracking-normal">{companyCount} company boards</span>
                <span className="text-sc-border-strong">·</span>
                <span className="text-sc-muted normal-case tracking-normal">{tools.length} tools: {tools.join(" · ")}</span>
                {lastTotal > 0 && <><span className="text-sc-border-strong">·</span><span className="text-sc-accent normal-case tracking-normal">{lastTotal.toLocaleString()} scraped last run</span></>}
              </div>
              <button onClick={() => setShowConfig(true)} className="w-full text-left flex flex-wrap gap-1.5" title="Toggle individual boards in Configuration">
                {cats.map((cat) => {
                  const group = sources.filter((s) => s.category === cat)
                  const on = group.filter((s) => enabledIds.has(s.id) && s.active).length
                  const needsKey = group.some((s) => s.requiresKey && !s.active)
                  const found = group.reduce((n, s) => n + Math.max(0, lastCounts[s.id] ?? 0), 0)
                  return (
                    <span key={cat}
                      className={`text-[11px] px-2.5 py-1 rounded-full border inline-flex items-center gap-1.5 ${on > 0 ? "border-sc-accent/40 bg-sc-accent/10 text-sc-accent" : "border-sc-border text-sc-dim"}`}>
                      {cat} <span className="tabular-nums font-medium">{on}/{group.length}</span>
                      {found > 0 && <span className="text-[9px] text-sc-muted">· {found.toLocaleString()} found</span>}
                      {needsKey && <span className="text-[9px] px-1 rounded bg-amber-500/20 text-amber-300">needs key</span>}
                    </span>
                  )
                })}
              </button>
              <div className="text-[11px] text-sc-dim mt-2">Toggle any individual board in <button onClick={() => setShowConfig(true)} className="text-sc-accent hover:underline">Configuration</button>.</div>
            </>
          )
        })()}
      </div>

      {/* Experience memory - what the tailorer knows about you */}
      <ExperiencePanel />

      {/* AI models transparency */}
      <ModelsPanel />

      {/* Config */}
      <div className="rounded-xl border border-sc-border bg-sc-surface">
        <button onClick={() => setShowConfig((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
          <Settings2 size={16} className="text-sc-muted" /> Configuration
          {configQ.data && !configQ.data.resume_text.trim() && (
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300">Add your resume</span>
          )}
          <span className="ml-auto">{showConfig ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
        </button>
        {showConfig && configQ.data && <ConfigPanel config={configQ.data} sources={sources} lastCounts={lastCounts} onViewResume={() => setResumeOpen(true)} />}
      </div>

      {/* Filter bar */}
      <div className="flex items-center gap-2.5 flex-wrap">
        <div className="relative flex-1 min-w-[160px] max-w-xs">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search title, company…"
            className="w-full pl-8 pr-2 py-1.5 text-sm bg-sc-surface border border-sc-border rounded-lg text-sc-text placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/50" />
        </div>
        <div className="flex items-center gap-2 text-sm text-sc-muted">
          <Filter size={14} /> Min score
          <input type="range" min={0} max={100} step={5} value={minScore} onChange={(e) => setMinScore(+e.target.value)} className="accent-sc-accent w-24" />
          <span className="tabular-nums w-8 text-sc-text">{minScore}</span>
        </div>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}
          className="text-sm bg-sc-surface border border-sc-border rounded-lg px-2 py-1.5 text-sc-text">
          <option value="">All statuses</option>
          {STATUSES.map((s) => <option key={s} value={s}>{STATUS_META[s]?.label ?? s}</option>)}
        </select>
        <select value={sortBy} onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
          className="text-sm bg-sc-surface border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" title="Sort">
          <option value="match">Best match</option>
          <option value="newest">Newest</option>
          <option value="salary">Salary</option>
          <option value="company">Company A-Z</option>
        </select>
        <button onClick={() => setFavOnly((v) => !v)}
          className={`px-2 py-1.5 rounded-lg border text-sm ${favOnly ? "border-amber-500/50 bg-amber-500/15 text-amber-300" : "border-sc-border text-sc-muted hover:text-sc-text"}`}
          title={favOnly ? "Show all jobs" : "Only favorites"}><Star size={14} fill={favOnly ? "currentColor" : "none"} /></button>
        <div className="flex rounded-lg border border-sc-border overflow-hidden text-xs">
          {(["list", "board"] as const).map((v) => (
            <button key={v} onClick={() => setViewPersist(v)}
              className={`px-2.5 py-1.5 capitalize ${view === v ? "bg-sc-accent text-white" : "text-sc-muted hover:bg-sc-hover"}`}>{v}</button>
          ))}
        </div>
        <button onClick={() => jobsQ.refetch()} className="text-sc-muted hover:text-sc-text p-1.5" title="Refresh"><RefreshCw size={14} /></button>
        <span className="text-xs text-sc-dim">{jobs.length} shown</span>
      </div>

      {/* Jobs - list or pipeline board */}
      {jobsQ.isLoading && <div className="text-center text-sc-muted text-sm py-8"><Loader2 className="animate-spin inline mr-2" size={16} />Loading…</div>}
      {!jobsQ.isLoading && jobs.length === 0 && (
        <div className="text-center text-sc-muted text-sm py-10 rounded-xl border border-dashed border-sc-border">
          {rawJobs.length === 0
            ? <>No jobs yet. Add your resume in Configuration, then hit <span className="text-sc-text font-medium">Run now</span>.</>
            : <>Nothing matches the current filters.</>}
        </div>
      )}
      {!jobsQ.isLoading && jobs.length > 0 && view === "board" && (
        <PipelineBoard jobs={jobs} onStatus={onStatus} />
      )}
      {!jobsQ.isLoading && jobs.length > 0 && view === "list" && (
        <div className="space-y-2">
          {jobs.slice(0, visible).map((j) => (
            <JobCard key={j.id} job={j} onStatus={onStatus} onPatch={onPatch} />
          ))}
          {jobs.length > visible && (
            <button
              onClick={() => setVisible((v) => v + adaptivePageSize(48))}
              className="w-full py-2.5 rounded-xl border border-sc-border text-sm text-sc-muted hover:text-sc-text hover:bg-sc-hover transition-colors"
            >
              Load more ({jobs.length - visible} more)
            </button>
          )}
        </div>
      )}

      {/* Runs history */}
      <div className="rounded-xl border border-sc-border bg-sc-surface">
        <button onClick={() => setShowRuns((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
          <Clock size={16} className="text-sc-muted" /> Run history
          {configQ.data?.last_run_at && <span className="text-xs text-sc-dim">last {new Date(configQ.data.last_run_at).toLocaleString()}</span>}
          <span className="ml-auto">{showRuns ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
        </button>
        {showRuns && (
          <div className="px-4 pb-3 space-y-1.5">
            {(runsQ.data?.runs ?? []).map((r) => (
              <div key={r.id} className="flex items-center gap-3 text-xs text-sc-muted border-t border-sc-border/50 pt-1.5">
                {r.status === "done" ? <CheckCircle2 size={13} className="text-emerald-400 shrink-0" />
                  : r.status === "error" ? <X size={13} className="text-sc-error shrink-0" />
                  : <Loader2 size={13} className="animate-spin shrink-0" />}
                <span className="text-sc-dim">{new Date(r.started_at).toLocaleString()}</span>
                <span>{r.trigger}</span>
                <span className="ml-auto tabular-nums">scraped {r.scraped} · new {r.new_jobs} · scored {r.scored}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      </>}
    </div>
  )
}

// Memoized so the list stays cheap: rows only re-render when their own job
// object or the (stable) onStatus callback changes - not on every parent poll.
// Each card owns its expand state so opening one never touches the others.
const JobCard = memo(function JobCard({ job: j, onStatus, onPatch }: { job: Job; onStatus: (id: string, status: string) => void; onPatch: (id: string, patch: { favorite?: boolean; notes?: string }) => void }) {
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [resumeBusy, setResumeBusy] = useState(false)
  const [coverBusy, setCoverBusy] = useState(false)
  const [coverLetter, setCoverLetter] = useState<string | null>(null)
  const [tailoredResume, setTailoredResume] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [notesDraft, setNotesDraft] = useState<string | null>(null)

  // Pull any already-saved docs the first time the card is opened.
  async function ensureLoaded() {
    if (loaded || !j.has_tailored) { setLoaded(true); return }
    try {
      const r = await apiFetch<{ job: Job }>(`/v1/headhunter/jobs/${j.id}`)
      setCoverLetter(r.job.cover_letter ?? null)
      setTailoredResume(r.job.tailored_resume ?? null)
    } catch { /* non-fatal */ } finally { setLoaded(true) }
  }
  function onExpand() {
    setExpanded((v) => { const nv = !v; if (nv) void ensureLoaded(); return nv })
  }

  async function tailorResume() {
    setResumeBusy(true); setErr(null)
    try {
      const r = await apiFetch<{ tailored_resume: string }>(`/v1/headhunter/jobs/${j.id}/tailor`, { method: "POST" })
      setTailoredResume(r.tailored_resume)
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setResumeBusy(false) }
  }
  async function generateCover() {
    setCoverBusy(true); setErr(null)
    try {
      const r = await apiFetch<{ cover_letter: string }>(`/v1/headhunter/jobs/${j.id}/cover-letter`, { method: "POST" })
      setCoverLetter(r.cover_letter)
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setCoverBusy(false) }
  }
  function copyDoc(label: string, text: string) {
    navigator.clipboard.writeText(`${label}\n\n${text}`)
    setCopied(true); setTimeout(() => setCopied(false), 1500)
  }
  const age = daysAgo(j.posted_at ?? j.created_at)
  const statusMeta = STATUS_META[j.status]
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface overflow-hidden hover:border-sc-border-strong transition-colors">
      <div className="flex items-center gap-2.5 px-3 py-2.5">
        <ScoreRing score={j.score} />
        <CompanyIcon job={j} />
        <div className="min-w-0 flex-1">
          <a href={j.url} target="_blank" rel="noreferrer" className="text-sm font-medium text-sc-text hover:text-sc-accent flex items-center gap-1 min-w-0">
            <span className="truncate">{j.title}</span> <ExternalLink size={11} className="shrink-0 opacity-60" />
          </a>
          <div className="text-xs text-sc-muted truncate flex items-center gap-1.5 flex-wrap">
            <span className="font-medium text-sc-text/80">{j.company}</span>
            {j.location && <span>· {j.location}</span>}
            {j.remote && <span className="text-[10px] px-1 py-px rounded bg-sky-500/15 text-sky-300">remote</span>}
            {j.salary && <span className="text-[10px] px-1 py-px rounded bg-emerald-500/10 text-emerald-300/90">{j.salary}</span>}
            {age && <span className="text-sc-dim">· {age}</span>}
            <span className="text-sc-dim">· {j.source}</span>
            {j.notes && <PenLine size={10} className="text-sc-dim shrink-0" aria-label="Has notes" />}
          </div>
        </div>
        {j.status !== "new" && statusMeta && (
          <span className={`hidden sm:inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full bg-sc-elevated text-sc-muted shrink-0`}>
            <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dot}`} /> {statusMeta.label}
          </span>
        )}
        <button onClick={() => onPatch(j.id, { favorite: !j.favorite })}
          className={`shrink-0 p-1 ${j.favorite ? "text-amber-300" : "text-sc-dim hover:text-amber-300"}`}
          title={j.favorite ? "Unfavorite" : "Favorite"}>
          <Star size={14} fill={j.favorite ? "currentColor" : "none"} />
        </button>
        <select value={j.status} onChange={(e) => onStatus(j.id, e.target.value)}
          className="text-xs bg-sc-bg border border-sc-border rounded-lg px-1.5 py-1 text-sc-muted shrink-0">
          {STATUSES.map((s) => <option key={s} value={s}>{STATUS_META[s]?.label ?? s}</option>)}
        </select>
        <button onClick={onExpand} className="text-sc-muted hover:text-sc-text shrink-0">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
      </div>
      {j.matching_skills.length > 0 && (
        <div className="px-3 pb-2 flex flex-wrap gap-1">
          {j.matching_skills.slice(0, 6).map((sk, i) => (
            <span key={i} className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300/90">{sk}</span>
          ))}
        </div>
      )}
      {expanded && (
        <div className="px-3 pb-3 pt-1 border-t border-sc-border/60 space-y-2 text-xs">
          {j.explanation && <p className="text-sc-muted">{j.explanation}</p>}
          {j.missing_skills.length > 0 && (
            <div className="flex flex-wrap gap-1">
              <span className="text-sc-dim">Missing:</span>
              {j.missing_skills.slice(0, 8).map((sk, i) => (
                <span key={i} className="text-[10px] px-1.5 py-0.5 rounded bg-sc-hover text-sc-muted">{sk}</span>
              ))}
            </div>
          )}
          {/* Application docs - resume highlights and cover letter are
              generated independently. Cover letters cost the most tokens, so
              they're only ever written when you click the button. */}
          <div className="pt-1 space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              <button onClick={tailorResume} disabled={resumeBusy}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sc-accent/15 text-sc-accent border border-sc-accent/30 hover:bg-sc-accent/25 disabled:opacity-50 transition-colors">
                {resumeBusy ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                {resumeBusy ? "Tailoring…" : tailoredResume ? "Re-tailor resume" : "Tailor resume"}
              </button>
              <button onClick={generateCover} disabled={coverBusy}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-sc-border text-sc-text hover:bg-sc-hover disabled:opacity-50 transition-colors"
                title="Writes a full cover letter for this job. Only runs when you click it.">
                {coverBusy ? <Loader2 size={12} className="animate-spin" /> : <PenLine size={12} />}
                {coverBusy ? "Writing…" : coverLetter ? "Rewrite cover letter" : "Generate cover letter"}
              </button>
            </div>

            {tailoredResume && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1 mb-0.5">
                  Tailored resume highlights
                  <button onClick={() => copyDoc("TAILORED RESUME HIGHLIGHTS", tailoredResume)} className="ml-1 text-sc-muted hover:text-sc-text">
                    {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                  </button>
                </div>
                <pre className="whitespace-pre-wrap font-sans text-sc-muted bg-sc-bg rounded-lg p-2 max-h-48 overflow-y-auto">{tailoredResume}</pre>
              </div>
            )}
            {coverLetter && (
              <div>
                <div className="text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1 mb-0.5">
                  <FileText size={10} /> Cover letter
                  <button onClick={() => copyDoc("COVER LETTER", coverLetter)} className="ml-1 text-sc-muted hover:text-sc-text">
                    {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
                  </button>
                </div>
                <pre className="whitespace-pre-wrap font-sans text-sc-text bg-sc-bg rounded-lg p-2 max-h-56 overflow-y-auto">{coverLetter}</pre>
              </div>
            )}
            {err && <div className="text-sc-error mt-1">{err}</div>}
          </div>

          {/* Per-job notes (Teal-style): recruiter names, follow-up dates, next steps. */}
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Notes</div>
            <textarea
              value={notesDraft ?? j.notes}
              onChange={(e) => setNotesDraft(e.target.value)}
              onBlur={() => { if (notesDraft != null && notesDraft !== j.notes) onPatch(j.id, { notes: notesDraft }) }}
              placeholder="Recruiter contact, follow-up date, next steps…"
              rows={2}
              className="w-full text-xs bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text resize-y placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/50"
            />
          </div>

          {/* Full resume tailoring - asks about experience gaps, then rewrites
              the whole resume grounded in what you actually have. */}
          <FullResumeTailor job={j} />
        </div>
      )}
    </div>
  )
})

/** Kanban pipeline (Huntr-style): drag a job between stages, or use the
 *  status select on the compact card. Columns are the application lifecycle. */
function PipelineBoard({ jobs, onStatus }: { jobs: Job[]; onStatus: (id: string, status: string) => void }) {
  const [dragOver, setDragOver] = useState<string | null>(null)
  const COLS = ["new", "applied", "interview", "offer", "rejected"]
  return (
    <div className="flex gap-2.5 overflow-x-auto pb-3">
      {COLS.map((col) => {
        const meta = STATUS_META[col]
        const colJobs = jobs.filter((j) => j.status === col)
        return (
          <div key={col}
            onDragOver={(e) => { e.preventDefault(); setDragOver(col) }}
            onDragLeave={() => setDragOver((c) => (c === col ? null : c))}
            onDrop={(e) => {
              e.preventDefault(); setDragOver(null)
              const id = e.dataTransfer.getData("text/job-id")
              if (id) onStatus(id, col)
            }}
            className={`flex flex-col min-w-[220px] flex-1 rounded-xl border bg-sc-surface/60 transition-colors ${dragOver === col ? "border-sc-accent/60 bg-sc-elevated/70" : "border-sc-border"}`}>
            <div className="flex items-center gap-1.5 px-3 py-2 border-b border-sc-border/60 text-xs font-medium text-sc-text">
              <span className={`w-2 h-2 rounded-full ${meta.dot}`} /> {meta.label}
              <span className="ml-auto text-sc-dim tabular-nums">{colJobs.length}</span>
            </div>
            <div className="p-2 space-y-2 overflow-y-auto max-h-[60vh] min-h-[80px]">
              {colJobs.length === 0 && <div className="text-[11px] text-sc-dim text-center py-4">Drop a job here</div>}
              {colJobs.slice(0, 50).map((j) => (
                <div key={j.id} draggable
                  onDragStart={(e) => e.dataTransfer.setData("text/job-id", j.id)}
                  className="rounded-lg border border-sc-border bg-sc-surface p-2 cursor-grab active:cursor-grabbing hover:border-sc-border-strong">
                  <div className="flex items-start gap-2">
                    <ScoreRing score={j.score} size={30} />
                    <div className="min-w-0 flex-1">
                      <a href={j.url} target="_blank" rel="noreferrer" className="text-xs font-medium text-sc-text hover:text-sc-accent block truncate">{j.title}</a>
                      <div className="text-[10px] text-sc-muted truncate flex items-center gap-1">{j.company}{j.favorite && <Star size={9} className="text-amber-300 shrink-0" fill="currentColor" />}</div>
                    </div>
                  </div>
                </div>
              ))}
              {colJobs.length > 50 && <div className="text-[10px] text-sc-dim text-center">+{colJobs.length - 50} more (use List view)</div>}
            </div>
          </div>
        )
      })}
    </div>
  )
}

const TOKEN_KEY_UP = "sandcastles_token"
/** Upload a resume file (PDF/DOCX/TXT) as raw bytes; the API extracts the text. */
async function uploadResumeFile(file: File): Promise<{ resume_text: string; resume_name: string; chars: number }> {
  const token = localStorage.getItem(TOKEN_KEY_UP)
  const res = await fetch("/v1/headhunter/resume", {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": file.type || "application/octet-stream",
      "X-Filename": file.name,
    },
    body: file,
  })
  if (!res.ok) {
    const e = await res.json().catch(() => ({ error: `Upload failed (${res.status})` }))
    throw new Error(e.error || "Upload failed")
  }
  return res.json()
}

function ConfigPanel({ config, sources, lastCounts, onViewResume }: { config: Config; sources: Source[]; lastCounts: Record<string, number>; onViewResume: () => void }) {
  const qc = useQueryClient()
  const [resume, setResume] = useState(config.resume_text)
  const [resumeName, setResumeName] = useState(config.resume_name)
  const [dragOver, setDragOver] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadErr, setUploadErr] = useState<string | null>(null)
  const [targetRole, setTargetRole] = useState(config.target_role)
  const [remoteOnly, setRemoteOnly] = useState(config.remote_only)
  const [minSalary, setMinSalary] = useState(config.min_salary?.toString() ?? "")
  const [notifyEnabled, setNotifyEnabled] = useState(config.notify_enabled)
  const [notifyMinScore, setNotifyMinScore] = useState(config.notify_min_score)
  const [autoPrep, setAutoPrep] = useState(config.auto_prepare_enabled)
  const [autoPrepMin, setAutoPrepMin] = useState(config.auto_prepare_min_score)
  const [autoPrepCap, setAutoPrepCap] = useState(config.auto_prepare_daily_cap)

  async function handleFile(file: File | undefined | null) {
    if (!file) return
    setUploading(true); setUploadErr(null)
    try {
      const r = await uploadResumeFile(file)
      setResume(r.resume_text)
      setResumeName(r.resume_name)
      qc.invalidateQueries({ queryKey: ["hh-config"] })
    } catch (e) {
      setUploadErr(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
    }
  }
  const [queries, setQueries] = useState(config.search_queries.join("\n"))
  const [locations, setLocations] = useState(config.locations.join("\n"))
  const [enabled, setEnabled] = useState<string[]>(config.sources)
  // Collapse the big company groups by default so the list stays scannable.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set([...new Set(sources.map((s) => s.category))].filter((cat) => sources.filter((s) => s.category === cat).length > 12)),
  )
  const [minScore, setMinScore] = useState(config.min_score)
  const [usOnly, setUsOnly] = useState(config.us_only)
  const [cron, setCron] = useState(config.schedule_cron)
  const [schedOn, setSchedOn] = useState(config.schedule_enabled)
  const save = useMutation({
    mutationFn: () => apiFetch("/v1/headhunter/config", {
      method: "PUT",
      body: JSON.stringify({
        resume_text: resume, resume_name: resumeName,
        search_queries: queries.split("\n").map((s) => s.trim()).filter(Boolean),
        locations: locations.split("\n").map((s) => s.trim()).filter(Boolean),
        sources: enabled, min_score: minScore, us_only: usOnly,
        target_role: targetRole, remote_only: remoteOnly,
        min_salary: minSalary.trim() ? parseInt(minSalary.replace(/[^0-9]/g, ""), 10) : null,
        notify_enabled: notifyEnabled, notify_min_score: notifyMinScore,
        auto_prepare_enabled: autoPrep, auto_prepare_min_score: autoPrepMin, auto_prepare_daily_cap: autoPrepCap,
        schedule_cron: cron, schedule_enabled: schedOn,
      }),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["hh-config"] }); qc.invalidateQueries({ queryKey: ["hh-jobs"] }) },
  })

  const toggle = (id: string) => setEnabled((e) => (e.includes(id) ? e.filter((x) => x !== id) : [...e, id]))

  return (
    <div className="px-4 pb-4 space-y-4 border-t border-sc-border/60 pt-3">
      <div>
        <label className="text-xs text-sc-dim uppercase tracking-wide">Your resume</label>
        {/* Drop-in upload - extracts text from a PDF/DOCX/TXT. For open-source
            users with no resume yet, this is the fastest way to get started. */}
        <label
          onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => { e.preventDefault(); setDragOver(false); handleFile(e.dataTransfer.files?.[0]) }}
          className={`mt-1 flex items-center justify-center gap-2 cursor-pointer rounded-lg border border-dashed px-3 py-4 text-sm transition-colors ${dragOver ? "border-sc-accent bg-sc-accent/10 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}
        >
          <input type="file" accept=".pdf,.docx,.txt,.md,application/pdf" className="hidden"
            onChange={(e) => handleFile(e.target.files?.[0])} />
          {uploading ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} className="rotate-180" />}
          {uploading ? "Reading resume…" : (
            <span>Drop your resume here or <span className="text-sc-accent">browse</span> · PDF, DOCX, TXT</span>
          )}
        </label>
        {resumeName && !uploadErr && (
          <div className="mt-1 flex items-center gap-2 flex-wrap">
            <span className="text-[11px] text-emerald-400 flex items-center gap-1"><CheckCircle2 size={12} /> {resumeName} · {resume.length.toLocaleString()} chars</span>
            {(config.has_resume_file || resume.trim()) && (
              <button type="button" onClick={onViewResume}
                className="text-[11px] flex items-center gap-1 px-2 py-0.5 rounded-lg border border-sc-border text-sc-text hover:bg-sc-hover transition-colors">
                <Eye size={11} /> View resume
              </button>
            )}
          </div>
        )}
        {uploadErr && <div className="mt-1 text-[11px] text-sc-error">{uploadErr}</div>}
        <textarea value={resume} onChange={(e) => setResume(e.target.value)} rows={7}
          placeholder="…or paste your resume here. Every job is scored against this text."
          className="mt-2 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text font-mono resize-y" />
      </div>
      <div>
        <label className="text-xs text-sc-dim uppercase tracking-wide">Target role</label>
        <input value={targetRole} onChange={(e) => setTargetRole(e.target.value)}
          placeholder="AI Engineer"
          className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text" />
        <p className="mt-1 text-[11px] text-sc-dim">The role you're targeting. Used when tailoring cover letters. List equivalent titles below as search queries.</p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="text-xs text-sc-dim uppercase tracking-wide">Search queries / keywords (one per line)</label>
          <textarea value={queries} onChange={(e) => setQueries(e.target.value)} rows={4}
            className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text resize-y" />
        </div>
        <div>
          <label className="text-xs text-sc-dim uppercase tracking-wide">Locations (one per line)</label>
          <textarea value={locations} onChange={(e) => setLocations(e.target.value)} rows={4}
            className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text resize-y" />
        </div>
      </div>
      <div>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs text-sc-dim uppercase tracking-wide">Sources</label>
          <span className="text-[11px] text-sc-muted tabular-nums">{enabled.filter((id) => sources.some((s) => s.id === id)).length} of {sources.length} on</span>
          <div className="ml-auto flex gap-1">
            <button type="button" onClick={() => setEnabled(sources.filter((s) => !s.requiresKey || s.active).map((s) => s.id))}
              className="text-[11px] px-2 py-0.5 rounded-lg border border-sc-border text-sc-muted hover:bg-sc-hover">Enable all</button>
            <button type="button" onClick={() => setEnabled([])}
              className="text-[11px] px-2 py-0.5 rounded-lg border border-sc-border text-sc-muted hover:bg-sc-hover">Disable all</button>
          </div>
        </div>
        <p className="text-[11px] text-sc-dim mt-0.5">Numbers show jobs scraped from each board on the last run - toggle off the ones that don't earn their keep.</p>
        <div className="mt-2 space-y-2">
          {[...new Set(sources.map((s) => s.category))].map((cat) => {
            const group = sources.filter((s) => s.category === cat)
            const ids = group.map((s) => s.id)
            const onCount = group.filter((s) => enabled.includes(s.id)).length
            const isCollapsed = collapsed.has(cat)
            const found = group.reduce((n, s) => n + Math.max(0, lastCounts[s.id] ?? 0), 0)
            return (
              <div key={cat} className="rounded-lg border border-sc-border/60">
                <div className="flex items-center gap-2 px-2.5 py-1.5">
                  <button type="button" onClick={() => setCollapsed((c) => { const n = new Set(c); n.has(cat) ? n.delete(cat) : n.add(cat); return n })}
                    className="flex items-center gap-1 text-xs font-medium text-sc-text">
                    {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />} {cat}
                  </button>
                  <span className="text-[11px] text-sc-dim tabular-nums">{onCount}/{group.length}{found > 0 ? ` · ${found.toLocaleString()} found` : ""}</span>
                  <div className="ml-auto flex gap-1">
                    <button type="button" onClick={() => setEnabled((e) => [...new Set([...e, ...group.filter((s) => !s.requiresKey || s.active).map((s) => s.id)])])}
                      className="text-[11px] px-2 py-0.5 rounded border border-sc-border text-sc-muted hover:bg-sc-hover">All</button>
                    <button type="button" onClick={() => setEnabled((e) => e.filter((x) => !ids.includes(x)))}
                      className="text-[11px] px-2 py-0.5 rounded border border-sc-border text-sc-muted hover:bg-sc-hover">None</button>
                  </div>
                </div>
                {!isCollapsed && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-0.5 px-2.5 pb-2">
                    {group.map((s) => {
                      const c = lastCounts[s.id]
                      const needsKey = s.requiresKey && !s.active
                      return (
                        <label key={s.id} title={s.description}
                          className="flex items-center gap-2 text-sm text-sc-text cursor-pointer px-1.5 py-1 rounded hover:bg-sc-hover">
                          <input type="checkbox" checked={enabled.includes(s.id)} onChange={() => toggle(s.id)} className="accent-sc-accent shrink-0" />
                          <span className="truncate">{s.name}</span>
                          <span className="text-[9px] uppercase tracking-wide px-1 rounded bg-sc-elevated text-sc-dim shrink-0">{KIND_LABEL[s.kind]}</span>
                          {needsKey && <span className="text-[9px] px-1 rounded bg-amber-500/20 text-amber-300 shrink-0">needs key</span>}
                          {c !== undefined && (
                            <span className={`ml-auto text-[10px] tabular-nums shrink-0 ${c < 0 ? "text-sc-error" : c > 0 ? "text-sc-muted" : "text-sc-dim"}`}>
                              {c < 0 ? "err" : c.toLocaleString()}
                            </span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <div className="flex items-center gap-4 flex-wrap">
        <label className="flex items-center gap-2 text-sm text-sc-text">
          Min score to notify
          <input type="number" min={0} max={100} value={minScore} onChange={(e) => setMinScore(+e.target.value)}
            className="w-16 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text" />
        </label>
        <label className="flex items-center gap-2 text-sm text-sc-text cursor-pointer">
          <input type="checkbox" checked={usOnly} onChange={(e) => setUsOnly(e.target.checked)} className="accent-sc-accent" /> US-only (unless remote)
        </label>
        <label className="flex items-center gap-2 text-sm text-sc-text cursor-pointer">
          <input type="checkbox" checked={remoteOnly} onChange={(e) => setRemoteOnly(e.target.checked)} className="accent-sc-accent" /> Remote only
        </label>
        <label className="flex items-center gap-2 text-sm text-sc-text">
          Min salary
          <input type="text" inputMode="numeric" value={minSalary} onChange={(e) => setMinSalary(e.target.value)}
            placeholder="none" className="w-24 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text" />
        </label>
      </div>
      <div className="border-t border-sc-border/60 pt-3 space-y-3">
        <div className="text-xs text-sc-dim uppercase tracking-wide">Alerts &amp; automation</div>
        <label className="flex items-center gap-2 text-sm text-sc-text cursor-pointer flex-wrap">
          <input type="checkbox" checked={notifyEnabled} onChange={(e) => setNotifyEnabled(e.target.checked)} className="accent-sc-accent" />
          <Mail size={14} className="text-sc-muted" /> Email me new matches scoring
          <input type="number" min={0} max={100} value={notifyMinScore} onChange={(e) => setNotifyMinScore(+e.target.value)} disabled={!notifyEnabled}
            className="w-14 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text disabled:opacity-50" /> %+
        </label>
        <div className="space-y-1">
          <label className="flex items-center gap-2 text-sm text-sc-text cursor-pointer flex-wrap">
            <input type="checkbox" checked={autoPrep} onChange={(e) => setAutoPrep(e.target.checked)} className="accent-sc-accent" />
            <Sparkles size={14} className="text-sc-muted" /> Auto-tailor resumes for jobs scoring
            <input type="number" min={0} max={100} value={autoPrepMin} onChange={(e) => setAutoPrepMin(+e.target.value)} disabled={!autoPrep}
              className="w-14 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text disabled:opacity-50" /> %+, up to
            <input type="number" min={0} max={50} value={autoPrepCap} onChange={(e) => setAutoPrepCap(+e.target.value)} disabled={!autoPrep}
              className="w-14 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text disabled:opacity-50" /> /day
          </label>
          <p className="text-[11px] text-sc-dim">On each run, auto-writes tailored resume highlights for the top matches. Cover letters are never written automatically (they cost the most tokens) - generate one per job with the button on that job. Nothing is ever submitted on your behalf.</p>
        </div>
      </div>
      <div className="flex items-center gap-3 flex-wrap border-t border-sc-border/60 pt-3">
        <label className="flex items-center gap-2 text-sm text-sc-text cursor-pointer">
          <input type="checkbox" checked={schedOn} onChange={(e) => setSchedOn(e.target.checked)} className="accent-sc-accent" />
          <Clock size={14} className="text-sc-muted" /> Run on a schedule
        </label>
        <select
          value={SCHEDULE_PRESETS.some((p) => p.cron === cron) ? cron : "custom"}
          onChange={(e) => { if (e.target.value !== "custom") setCron(e.target.value) }}
          disabled={!schedOn}
          className="text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text disabled:opacity-50">
          {SCHEDULE_PRESETS.map((p) => <option key={p.cron} value={p.cron}>{p.label}</option>)}
          <option value="custom">Custom…</option>
        </select>
        {!SCHEDULE_PRESETS.some((p) => p.cron === cron) && (
          <input value={cron} onChange={(e) => setCron(e.target.value)} disabled={!schedOn}
            placeholder="0 7 * * *"
            className="text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1 text-sc-text font-mono w-32 disabled:opacity-50" />
        )}
        <span className="text-xs text-sc-dim">Times are America/Los_Angeles.</span>
      </div>

      <p className="text-[11px] text-sc-dim border-t border-sc-border/60 pt-3">Pick which AI model scores and tailors in the <span className="text-sc-text">AI models</span> panel above.</p>

      <div className="flex items-center gap-2">
        <button onClick={() => save.mutate()} disabled={save.isPending}
          className="px-4 py-2 rounded-xl bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50">
          {save.isPending ? "Saving…" : "Save configuration"}
        </button>
        {save.isSuccess && <span className="text-xs text-emerald-400 flex items-center gap-1"><CheckCircle2 size={13} /> Saved</span>}
      </div>
    </div>
  )
}

// ─── AI model transparency: which default model does what ───────────────────
function ModelsPanel() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(true)
  const infoQ = useQuery({
    queryKey: ["hh-models"],
    queryFn: () => apiFetch<{ models: ModelUse[] }>("/v1/headhunter/models"),
    enabled: open,
  })
  const cfgQ = useQuery({ queryKey: ["hh-config"], queryFn: () => apiFetch<Config>("/v1/headhunter/config") })
  const modelsQ = useQuery({
    queryKey: ["hh-all-models"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; display_name?: string; enabled?: boolean }> }>("/v1/models"),
    enabled: open,
  })
  const options = (modelsQ.data?.models ?? []).filter((m) => m.enabled !== false)
  const setModel = useMutation({
    mutationFn: (patch: { score_model?: string; tailor_model?: string }) =>
      apiFetch("/v1/headhunter/config", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["hh-config"] }); qc.invalidateQueries({ queryKey: ["hh-models"] }) },
  })
  const picker = (label: string, value: string, field: "score_model" | "tailor_model", hint: string) => (
    <label className="text-sm text-sc-text">
      <span className="text-xs text-sc-muted">{label}</span>
      <select value={value} disabled={setModel.isPending || options.length === 0}
        onChange={(e) => setModel.mutate({ [field]: e.target.value })}
        className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text">
        <option value="auto">Auto - SandCastles default</option>
        {options.map((m) => <option key={m.name} value={m.name}>{m.display_name || m.name}</option>)}
      </select>
      <span className="text-[11px] text-sc-dim">{hint}</span>
    </label>
  )
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
        <Cpu size={16} className="text-sc-muted" /> AI models
        <span className="text-xs text-sc-dim">pick which model scores &amp; tailors</span>
        <span className="ml-auto">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {picker("Scoring model", cfgQ.data?.score_model ?? "auto", "score_model", "Scores every job against your resume. Fast + cheap is fine (default claude-haiku).")}
            {picker("Tailoring & cover letters", cfgQ.data?.tailor_model ?? "auto", "tailor_model", "Rewrites resumes & cover letters. Use a strong model (default claude-sonnet).")}
          </div>
          {setModel.isPending && <div className="text-[11px] text-sc-muted flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> Saving…</div>}
          {setModel.isSuccess && !setModel.isPending && <div className="text-[11px] text-emerald-400 flex items-center gap-1"><CheckCircle2 size={12} /> Model updated</div>}
          {options.length === 0 && <div className="text-[11px] text-sc-dim">Loading models… manage the catalog on the Models page.</div>}
          {infoQ.data && (
            <div className="border-t border-sc-border/50 pt-2 space-y-1">
              {infoQ.data.models.map((m) => (
                <div key={m.task} className="flex items-start gap-3 text-[11px]">
                  <span className="min-w-0 flex-1 text-sc-dim">{m.task} - {m.why}</span>
                  <span className="shrink-0 font-mono text-sc-muted">{m.model}</span>
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-sc-dim">Changes save instantly. Global model routing lives on the Models page.</p>
        </div>
      )}
    </div>
  )
}

// ─── Resume viewer: Word doc rendered inline, PDF in the built-in viewer ─────
// Renders a .docx with full fidelity (fonts, sizes, spacing, colors, tables,
// page layout) via docx-preview, which reproduces the Word styling far better
// than a semantic-HTML conversion. Dynamic-imported so the lib only loads when
// a docx is actually viewed; the dashboard CSP permits the inline styles it
// injects (style-src 'unsafe-inline').
function DocxRender({ url }: { url: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading")
  useEffect(() => {
    let alive = true
    setState("loading")
    ;(async () => {
      try {
        const res = await fetch(url, { credentials: "same-origin" })
        if (!res.ok) throw new Error(String(res.status))
        const blob = await res.blob()
        const { renderAsync } = await import("docx-preview")
        if (!alive || !ref.current) return
        ref.current.innerHTML = ""
        await renderAsync(blob, ref.current, undefined, { className: "docx", inWrapper: true, breakPages: true, ignoreLastRenderedPageBreak: true })
        if (alive) setState("ready")
      } catch {
        if (alive) setState("failed")
      }
    })()
    return () => { alive = false }
  }, [url])

  if (state === "failed") {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-2 text-sm text-sc-muted p-6">
        Couldn't render this document inline.
        <a href={url} target="_blank" rel="noreferrer" className="underline text-sc-accent">Open the original</a>
      </div>
    )
  }
  return (
    <div className="relative w-full h-full overflow-auto bg-[#525659]">
      {state === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center text-sc-muted text-sm">
          <Loader2 className="animate-spin mr-2" size={16} /> Rendering document…
        </div>
      )}
      <div ref={ref} className="py-6" />
    </div>
  )
}

function ResumeViewerModal({ onClose }: { onClose: () => void }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["hh-resume-view"],
    queryFn: () => apiFetch<{ kind: "pdf" | "docx" | "text" | "none"; name: string; mime: string; html?: string; text?: string }>("/v1/headhunter/resume/view"),
  })
  // The docx is rendered client-side by docx-preview (see DocxRender) for full
  // Word fidelity: fonts, sizes, spacing, colors, tables, and page layout are
  // preserved, unlike the old semantic-HTML pass which dropped all styling.
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border rounded-2xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3 border-b border-sc-border">
          <FileText size={16} className="text-sc-accent" />
          <span className="text-sm font-medium text-sc-text truncate">{data?.name ?? "Resume"}</span>
          <a href="/v1/headhunter/resume/file" target="_blank" rel="noreferrer"
            className="ml-auto text-xs flex items-center gap-1 px-2 py-1 rounded-lg border border-sc-border text-sc-muted hover:text-sc-text hover:bg-sc-hover"
            title="Open the original file in a new tab">
            <ExternalLink size={12} /> Original
          </a>
          <button onClick={onClose} aria-label="Close" className="text-sc-muted hover:text-sc-text p-1"><X size={18} /></button>
        </div>
        <div className="flex-1 min-h-0 bg-sc-bg">
          {isLoading && <div className="h-full flex items-center justify-center text-sc-muted text-sm"><Loader2 className="animate-spin mr-2" size={16} /> Loading resume…</div>}
          {error && <div className="p-6 text-sc-error text-sm">Couldn't load the resume.</div>}
          {data?.kind === "pdf" && (
            <PdfCanvas url="/v1/headhunter/resume/file" />
          )}
          {data?.kind === "docx" && (
            <DocxRender url="/v1/headhunter/resume/file" />
          )}
          {data?.kind === "text" && (
            <pre className="w-full h-full overflow-auto p-6 whitespace-pre-wrap font-sans text-sm text-sc-text">{data.text}</pre>
          )}
          {data?.kind === "none" && (
            <div className="h-full flex items-center justify-center text-sc-muted text-sm">No resume uploaded yet.</div>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── CSV viewer: the export list rendered as a table on the site ────────────
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = "", inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else inQuotes = false }
      else field += c
    } else if (c === '"') inQuotes = true
    else if (c === ",") { row.push(field); field = "" }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = "" }
    else if (c === "\r") { /* ignore */ }
    else field += c
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.length > 1 || (r[0] ?? "").trim() !== "")
}

function CsvViewerModal({ minScore, onClose }: { minScore: number; onClose: () => void }) {
  const [rows, setRows] = useState<string[][] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const token = localStorage.getItem(TOKEN_KEY)
    fetch(`/v1/headhunter/export.csv?min_score=${minScore}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => r.ok ? r.text() : Promise.reject(new Error(`Failed (${r.status})`)))
      .then((t) => setRows(parseCsv(t)))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [minScore])
  const header = rows?.[0] ?? []
  const body = rows?.slice(1) ?? []
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border rounded-2xl w-full max-w-6xl h-[85vh] flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3 border-b border-sc-border">
          <Table2 size={16} className="text-sc-accent" />
          <span className="text-sm font-medium text-sc-text">Jobs table{rows ? ` · ${body.length} rows` : ""}</span>
          <button onClick={() => downloadCsv(minScore)} className="ml-auto text-xs flex items-center gap-1 px-2 py-1 rounded-lg border border-sc-border text-sc-muted hover:text-sc-text hover:bg-sc-hover">
            <Download size={12} /> Download
          </button>
          <button onClick={onClose} aria-label="Close" className="text-sc-muted hover:text-sc-text p-1"><X size={18} /></button>
        </div>
        <div className="flex-1 min-h-0 overflow-auto">
          {error && <div className="p-6 text-sc-error text-sm">{error}</div>}
          {!rows && !error && <div className="h-full flex items-center justify-center text-sc-muted text-sm"><Loader2 className="animate-spin mr-2" size={16} /> Loading…</div>}
          {rows && (
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 bg-sc-surface">
                <tr>{header.map((h, i) => <th key={i} className="text-left font-medium text-sc-text px-3 py-2 border-b border-sc-border whitespace-nowrap">{h}</th>)}</tr>
              </thead>
              <tbody>
                {body.map((r, ri) => (
                  <tr key={ri} className="hover:bg-sc-hover/50">
                    {header.map((_, ci) => <td key={ci} className="px-3 py-1.5 border-b border-sc-border/40 text-sc-muted align-top max-w-xs truncate" title={r[ci] ?? ""}>{r[ci] ?? ""}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Experience memory panel: what the tailorer knows about you ─────────────
const HAS_LABELS: Record<HasExp, string> = { yes: "Yes", some: "Some", no: "No", unknown: "?" }
const HAS_STYLES: Record<HasExp, string> = {
  yes: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  some: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  no: "bg-sc-error/15 text-sc-error border-sc-error/30",
  unknown: "bg-sc-hover text-sc-muted border-sc-border",
}

function ExperiencePanel() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [topic, setTopic] = useState("")
  const [has, setHas] = useState<HasExp | null>(null)
  const [years, setYears] = useState("")
  // Always fetch suggestions so the header can nudge even while collapsed.
  const suggestionsQ = useQuery({
    queryKey: ["hh-exp-suggestions"],
    queryFn: () => apiFetch<{ suggestions: ExpSuggestion[] }>("/v1/headhunter/experience/suggestions"),
  })
  const suggestions = suggestionsQ.data?.suggestions ?? []
  const { data } = useQuery({
    queryKey: ["hh-experience"],
    queryFn: () => apiFetch<{ experience: ExperienceFact[] }>("/v1/headhunter/experience"),
    enabled: open,
  })
  // One tap on a discovered skill saves the answer to memory and drops it from
  // the queue. Optimistically remove it so the list feels instant.
  const answer = useMutation({
    mutationFn: (v: { topic: string; has: HasExp }) => apiFetch("/v1/headhunter/experience", {
      method: "POST", body: JSON.stringify({ topic: v.topic, label: v.topic, has_experience: v.has, source: "asked" }),
    }),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: ["hh-exp-suggestions"] })
      const prev = qc.getQueryData<{ suggestions: ExpSuggestion[] }>(["hh-exp-suggestions"])
      qc.setQueryData<{ suggestions: ExpSuggestion[] }>(["hh-exp-suggestions"], (o) =>
        o ? { suggestions: o.suggestions.filter((s) => s.topic.toLowerCase() !== v.topic.toLowerCase()) } : o)
      return { prev }
    },
    onError: (_e, _v, ctx) => { if (ctx?.prev) qc.setQueryData(["hh-exp-suggestions"], ctx.prev) },
    onSettled: () => { qc.invalidateQueries({ queryKey: ["hh-exp-suggestions"] }); qc.invalidateQueries({ queryKey: ["hh-experience"] }) },
  })
  const add = useMutation({
    mutationFn: () => apiFetch("/v1/headhunter/experience", { method: "POST", body: JSON.stringify({
      topic, label: topic, has_experience: has ?? "unknown", years: years.trim() ? Number(years) : null, detail: null, source: "manual",
    }) }),
    onSuccess: () => { setTopic(""); setYears(""); setHas(null); qc.invalidateQueries({ queryKey: ["hh-experience"] }); qc.invalidateQueries({ queryKey: ["hh-exp-suggestions"] }) },
  })
  const remove = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/headhunter/experience/${id}`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["hh-experience"] }); qc.invalidateQueries({ queryKey: ["hh-exp-suggestions"] }) },
  })
  const facts = data?.experience ?? []
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
        <BadgeCheck size={16} className="text-sc-muted" /> Experience profile
        <span className="text-xs text-sc-dim">what tailoring is allowed to claim{facts.length ? ` · ${facts.length} noted` : ""}</span>
        {suggestions.length > 0 && (
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 font-medium">{suggestions.length} to review</span>
        )}
        <span className="ml-auto">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3">
          {/* Auto-discovered: skills your job matches keep asking for. One tap
              records the answer to memory; No is never added to a tailored resume. */}
          {suggestions.length > 0 && (
            <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.04] p-3">
              <div className="text-xs font-medium text-sc-text flex items-center gap-1.5 mb-0.5">
                <Sparkles size={13} className="text-amber-300" /> Found in your job matches
              </div>
              <p className="text-[11px] text-sc-dim mb-2">These skills show up in listings you matched. Do you have them? One tap saves it - no typing.</p>
              <div className="space-y-1">
                {suggestions.map((s) => (
                  <div key={s.topic} className="flex items-center gap-2 text-xs py-1 border-t border-sc-border/40 first:border-t-0">
                    <span className="min-w-0 flex-1">
                      <span className="text-sc-text font-medium">{s.topic}</span>
                      <span className="text-sc-dim"> · in {s.count} listing{s.count === 1 ? "" : "s"}{s.example ? ` · e.g. ${s.example}` : ""}</span>
                    </span>
                    <div className="flex gap-1 shrink-0">
                      {(["yes", "some", "no"] as HasExp[]).map((h) => (
                        <button key={h} onClick={() => answer.mutate({ topic: s.topic, has: h })} disabled={answer.isPending}
                          className={`text-[11px] px-2 py-1 rounded-lg border transition-colors ${h === "yes" ? "border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/15" : h === "some" ? "border-amber-500/40 text-amber-300 hover:bg-amber-500/15" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
                          {HAS_LABELS[h]}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <p className="text-[11px] text-sc-dim">Anything marked <span className="text-sc-error">No</span> is never added to a tailored resume. Add or edit skills manually below too.</p>
          <div className="space-y-1.5">
            {facts.length === 0 && <div className="text-xs text-sc-muted">Nothing recorded yet - answer a few above, or add a skill below.</div>}
            {facts.map((f) => (
              <div key={f.id} className="flex items-center gap-2 text-xs border-t border-sc-border/50 pt-1.5 first:border-t-0 first:pt-0">
                <span className={`shrink-0 px-1.5 py-0.5 rounded border text-[10px] ${HAS_STYLES[f.has_experience]}`}>{HAS_LABELS[f.has_experience]}</span>
                <span className="text-sc-text font-medium">{f.label}</span>
                {f.years != null && <span className="text-sc-dim">· {f.years} yr{f.years === 1 ? "" : "s"}</span>}
                {f.detail && <span className="text-sc-muted truncate">· {f.detail}</span>}
                <button onClick={() => remove.mutate(f.id)} className="ml-auto text-sc-dim hover:text-sc-error shrink-0" title="Remove"><Trash2 size={12} /></button>
              </div>
            ))}
          </div>
          <div className="flex items-end gap-2 flex-wrap border-t border-sc-border/60 pt-3">
            <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="Skill / tool (e.g. Kubernetes)"
              className="text-xs bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text flex-1 min-w-[8rem]" />
            <div className="flex gap-1">
              {(["yes", "some", "no"] as HasExp[]).map((h) => (
                <button key={h} onClick={() => { setHas(h); if (h === "no") setYears("") }}
                  className={`text-[11px] px-2 py-1.5 rounded-lg border ${has === h ? HAS_STYLES[h] : "border-sc-border text-sc-muted"}`}>{HAS_LABELS[h]}</button>
              ))}
            </div>
            {/* Years is only asked once they say Yes or Some, per the owner's request. */}
            {(has === "yes" || has === "some") && (
              <input value={years} onChange={(e) => setYears(e.target.value)} inputMode="numeric" autoFocus placeholder="How many years?"
                aria-label="Years of experience"
                className="w-32 text-xs bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" />
            )}
            <button onClick={() => { if (topic.trim() && has) add.mutate() }} disabled={!topic.trim() || !has || add.isPending}
              className="flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg bg-sc-accent text-white hover:brightness-110 disabled:opacity-50">
              <Plus size={12} /> Add
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── Full resume tailoring flow: ask gaps → save answers → rewrite → edit ───
interface Answer { has: HasExp | null; years: string; detail: string; label: string }

function FullResumeTailor({ job }: { job: Job }) {
  const qc = useQueryClient()
  const [phase, setPhase] = useState<"idle" | "questions" | "generating" | "ready">(job.tailored_full_resume ? "ready" : "idle")
  const [questions, setQuestions] = useState<GapQuestion[]>([])
  const [answers, setAnswers] = useState<Record<string, Answer>>({})
  const [text, setText] = useState(job.tailored_full_resume ?? "")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)

  async function start() {
    setBusy(true); setErr(null)
    try {
      const r = await apiFetch<{ questions: GapQuestion[] }>(`/v1/headhunter/jobs/${job.id}/questions`, { method: "POST" })
      if (r.questions.length > 0) {
        setQuestions(r.questions)
        setAnswers(Object.fromEntries(r.questions.map((q) => [q.topic, { has: null, years: "", detail: "", label: q.label }])))
        setPhase("questions")
      } else {
        await generate()
      }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }

  async function saveAnswersThenGenerate() {
    setBusy(true); setErr(null)
    try {
      const facts = Object.entries(answers)
        .filter(([, a]) => a.has !== null || a.detail.trim() || a.years.trim())
        .map(([topic, a]) => ({
          topic, label: a.label,
          has_experience: (a.has ?? (a.detail.trim() || a.years.trim() ? "yes" : "unknown")) as HasExp,
          years: a.years.trim() ? Number(a.years) : null,
          detail: a.detail.trim() || null, source: "asked",
        }))
      if (facts.length > 0) {
        await apiFetch("/v1/headhunter/experience", { method: "POST", body: JSON.stringify({ facts }) })
        qc.invalidateQueries({ queryKey: ["hh-experience"] })
      }
      await generate()
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false) }
  }

  async function generate() {
    setPhase("generating"); setBusy(true); setErr(null)
    try {
      const r = await apiFetch<{ tailored_full_resume: string }>(`/v1/headhunter/jobs/${job.id}/tailor-full`, { method: "POST" })
      setText(r.tailored_full_resume); setPhase("ready")
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); setPhase(questions.length ? "questions" : "idle") }
    finally { setBusy(false) }
  }

  const saveEdits = useMutation({
    mutationFn: () => apiFetch(`/v1/headhunter/jobs/${job.id}/tailored-resume`, { method: "PUT", body: JSON.stringify({ text }) }),
    onSuccess: () => { setSaved(true); setTimeout(() => setSaved(false), 1500) },
  })
  function download() {
    const blob = new Blob([text], { type: "text/markdown" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url; a.download = `resume-${job.company || "job"}.md`.replace(/[^\w.-]/g, "_")
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
  }
  function setAns(topic: string, patch: Partial<Answer>) {
    setAnswers((a) => ({ ...a, [topic]: { ...a[topic], ...patch } }))
  }

  return (
    <div className="mt-3 pt-3 border-t border-sc-border/60 space-y-2">
      <div className="text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1"><FileEdit size={11} /> Tailor my full resume for this job</div>

      {phase === "idle" && (
        <button onClick={start} disabled={busy}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sc-accent/15 text-sc-accent border border-sc-accent/30 hover:bg-sc-accent/25 disabled:opacity-50">
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
          {busy ? "Checking what to ask…" : "Tailor my resume"}
        </button>
      )}

      {phase === "questions" && (
        <div className="space-y-2 rounded-lg border border-sc-border bg-sc-bg p-2.5">
          <div className="text-xs text-sc-text flex items-center gap-1.5"><HelpCircle size={13} className="text-sc-accent" /> A few questions so I only claim what's real:</div>
          {questions.map((q) => {
            const a = answers[q.topic]
            return (
              <div key={q.topic} className="space-y-1">
                <div className="text-xs text-sc-muted">{q.question}</div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(["yes", "some", "no"] as HasExp[]).map((h) => (
                    <button key={h} onClick={() => setAns(q.topic, { has: h })}
                      className={`text-[11px] px-2 py-1 rounded-lg border ${a?.has === h ? HAS_STYLES[h] : "border-sc-border text-sc-muted"}`}>{HAS_LABELS[h]}</button>
                  ))}
                  <input value={a?.years ?? ""} onChange={(e) => setAns(q.topic, { years: e.target.value })} inputMode="numeric" placeholder="yrs"
                    className="w-12 text-[11px] bg-sc-surface border border-sc-border rounded-lg px-1.5 py-1 text-sc-text" />
                  <input value={a?.detail ?? ""} onChange={(e) => setAns(q.topic, { detail: e.target.value })} placeholder="details (optional)"
                    className="flex-1 min-w-[7rem] text-[11px] bg-sc-surface border border-sc-border rounded-lg px-2 py-1 text-sc-text" />
                </div>
              </div>
            )
          })}
          <div className="flex items-center gap-2 pt-1">
            <button onClick={saveAnswersThenGenerate} disabled={busy}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sc-accent text-white hover:brightness-110 disabled:opacity-50 text-xs">
              {busy ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} Save answers & tailor
            </button>
            <button onClick={generate} disabled={busy} className="text-xs text-sc-muted hover:text-sc-text disabled:opacity-50">Skip &amp; tailor anyway</button>
          </div>
        </div>
      )}

      {phase === "generating" && (
        <div className="text-xs text-sc-muted flex items-center gap-2"><Loader2 size={13} className="animate-spin" /> Rewriting your resume for this job…</div>
      )}

      {phase === "ready" && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <button onClick={() => saveEdits.mutate()} disabled={saveEdits.isPending} className="flex items-center gap-1 text-xs px-2 py-1 rounded-lg bg-sc-accent text-white hover:brightness-110 disabled:opacity-50">
              {saved ? <Check size={12} /> : <Save size={12} />} {saved ? "Saved" : "Save edits"}
            </button>
            <button onClick={() => { navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500) }} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text">
              {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
            </button>
            <button onClick={download} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text"><Download size={12} /> .md</button>
            <button onClick={start} disabled={busy} className="flex items-center gap-1 text-xs text-sc-muted hover:text-sc-text ml-auto disabled:opacity-50">
              <RefreshCw size={12} /> Redo
            </button>
          </div>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={16}
            className="w-full text-xs bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text font-mono resize-y leading-relaxed" />
          <p className="text-[10px] text-sc-dim">Edit freely - this is your working copy. It only used skills from your resume and your confirmed experience.</p>
        </div>
      )}

      {err && <div className="text-sc-error text-xs">{err}</div>}
    </div>
  )
}

// ─── PDF renderer: draws every page to a canvas via pdf.js ──────────────────
// Renders in ANY browser (doesn't depend on a built-in PDF plugin) and is
// CSP-safe (canvas + same-origin module worker). Falls back to opening the
// original file if pdf.js can't load it.
function PdfCanvas({ url }: { url: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [pages, setPages] = useState(0)
  useEffect(() => {
    let cancelled = false
    interface PdfPage { getViewport: (o: { scale: number }) => { width: number; height: number }; render: (c: unknown) => { promise: Promise<void> } }
    interface PdfDoc { numPages: number; getPage: (n: number) => Promise<PdfPage>; destroy?: () => void }
    let doc: PdfDoc | null = null
    ;(async () => {
      try {
        const pdfjs = await import("pdfjs-dist")
        const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
        const token = localStorage.getItem(TOKEN_KEY)
        const resp = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
        if (!resp.ok) throw new Error(`Failed to load PDF (${resp.status})`)
        const data = await resp.arrayBuffer()
        if (cancelled) return
        doc = (await pdfjs.getDocument({ data }).promise) as unknown as PdfDoc
        const container = containerRef.current
        if (!container || !doc) return
        container.innerHTML = ""
        for (let i = 1; i <= doc.numPages; i++) {
          const pageObj = await doc.getPage(i)
          if (cancelled) return
          const viewport = pageObj.getViewport({ scale: 1.5 })
          const canvas = document.createElement("canvas")
          canvas.width = viewport.width
          canvas.height = viewport.height
          canvas.style.maxWidth = "100%"
          canvas.style.height = "auto"
          canvas.className = "mx-auto mb-4 rounded shadow-lg bg-white"
          const ctx = canvas.getContext("2d")
          container.appendChild(canvas)
          await pageObj.render({ canvasContext: ctx, viewport, canvas }).promise
          if (cancelled) return
        }
        setPages(doc.numPages)
        setStatus("ready")
      } catch {
        if (!cancelled) setStatus("error")
      }
    })()
    return () => { cancelled = true; try { doc?.destroy?.() } catch { /* ignore */ } }
  }, [url])

  return (
    <div className="w-full h-full overflow-auto p-4" style={{ background: "#525659" }}>
      {status === "loading" && (
        <div className="h-full flex items-center justify-center text-white/80 text-sm"><Loader2 className="animate-spin mr-2" size={16} /> Rendering PDF…</div>
      )}
      {status === "error" && (
        <div className="h-full flex flex-col items-center justify-center gap-2 text-white/80 text-sm">
          <div>Couldn't render the PDF inline.</div>
          <a href={url} target="_blank" rel="noreferrer" className="flex items-center gap-1 px-2 py-1 rounded-lg border border-white/30 hover:bg-white/10">
            <ExternalLink size={12} /> Open the original PDF
          </a>
        </div>
      )}
      <div ref={containerRef} aria-label={pages ? `PDF, ${pages} page(s)` : "PDF"} />
    </div>
  )
}
