/**
 * SAND - fully autonomous coding agents.
 *
 * Hand off a whole task; an agent plans, writes, self-verifies, and opens a
 * PR on its own, in its own throwaway sandbox. There are NO approval gates -
 * the safety model is isolation (a verifiable sandbox) plus test-verified
 * completion, not human sign-off. This page is the live control center:
 * dispatch, watch runs stream, inspect the sandbox, tune the policy.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Rocket, ShieldCheck, Cpu, GitPullRequest, CheckCircle2, XCircle, Clock, Loader2, Send,
  RefreshCw, X, ClipboardList, Code2, FlaskConical, Eye, Boxes, Brain, Trash2, Settings2,
  Server, Lock, GitBranch, DollarSign, FileCode2, Activity, Sparkles, WifiOff, HardDrive, Terminal,
} from "../components/lucide"

// ── Types ─────────────────────────────────────────────────────────────────────
interface Config {
  default_model: string; max_parallel: number; max_iterations: number; test_command: string
  require_green_tests: boolean; auto_open_pr: boolean; network_egress: boolean; memory_enabled: boolean
  allowed_commands: string[]
}
interface Run {
  id: string; title: string; task: string; model: string | null; target_repo: string | null; target_branch: string
  status: string; phase: string | null; progress: number
  files_changed: number; lines_added: number; lines_removed: number
  tests_total: number; tests_passed: number; tests_failed: number; iterations: number
  branch_name: string | null; pr_url: string | null; cost_usd: string; duration_ms: number | null
  created_at: string; started_at: string | null; finished_at: string | null
}
interface RunEvent { ts: string; level: string; phase: string | null; message: string }
interface PlanStep { title: string; detail: string; status?: string }
interface RunDetail { run: Run & { plan: PlanStep[] | null; diff_summary: string | null; error: string | null; sandbox_path: string | null; sandbox_id: string | null }; events: RunEvent[] }
interface SandboxFacts {
  containerized: boolean; container_signal: string; hostname: string; os: string; cpus: number; node: string
  user: string; workspace_root: string; workspace_writable: boolean; isolated_filesystem: boolean
  network_egress: boolean; git_available: string | null; verified_at: string; summary: string
}
interface Metrics { total: string; succeeded: string; failed: string; active: string; avg_ms: string; total_cost: string; files_changed: string }
interface MemoryItem { id: string; title: string; content: string; kind: string; created_at: string }

const RUNNING = new Set(["queued", "provisioning", "planning", "coding", "testing", "reviewing"])

// ── Formatting ────────────────────────────────────────────────────────────────
function fmtDur(ms: number | null): string {
  if (!ms || ms < 0) return "-"
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m ${s % 60}s`
}
function fmtUsd(n: number): string { return `$${(isFinite(n) ? n : 0).toFixed(n >= 1 ? 2 : 4)}` }
function relTime(iso: string): string {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60); if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function statusTone(s: string): { text: string; bg: string; dot: string; label: string } {
  if (s === "succeeded") return { text: "text-emerald-300", bg: "bg-emerald-500/10 border-emerald-500/30", dot: "bg-emerald-400", label: "Succeeded" }
  if (s === "failed") return { text: "text-red-300", bg: "bg-red-500/10 border-red-500/30", dot: "bg-red-400", label: "Failed" }
  if (s === "cancelled") return { text: "text-sc-dim", bg: "bg-sc-elevated border-sc-border", dot: "bg-sc-dim", label: "Cancelled" }
  return { text: "text-sc-accent", bg: "bg-sc-accent/10 border-sc-accent/30", dot: "bg-sc-accent animate-pulse", label: "Running" }
}

const LEVEL_COLOR: Record<string, string> = {
  success: "text-emerald-300", warn: "text-amber-300", error: "text-red-300",
  command: "text-sc-accent", info: "text-sc-muted",
}

// ── The autonomous loop (feature: no approvals) ─────────────────────────────────
const LOOP = [
  { icon: ClipboardList, title: "Plan", desc: "Breaks the task into concrete steps + its own acceptance checks." },
  { icon: Code2, title: "Write", desc: "Implements across files in an isolated sandbox workspace." },
  { icon: FlaskConical, title: "Verify", desc: "Runs the checks; if any fail it revises and tries again." },
  { icon: Eye, title: "Review", desc: "Self-reviews the diff against the task before finishing." },
  { icon: GitPullRequest, title: "Ship", desc: "Pushes a branch and opens a pull request, no sign-off needed." },
]

export default function Sand() {
  const qc = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [showConfig, setShowConfig] = useState(false)

  const { data: metrics } = useQuery({ queryKey: ["sand-metrics"], queryFn: () => apiFetch<Metrics>("/v1/sand/metrics"), refetchInterval: 5000 })
  const { data: runsData } = useQuery({ queryKey: ["sand-runs"], queryFn: () => apiFetch<{ runs: Run[] }>("/v1/sand/runs"), refetchInterval: 2500 })
  const runs = runsData?.runs ?? []
  const activeCount = runs.filter((r) => RUNNING.has(r.status)).length

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* Hero - no roadmap badge; this is live. */}
      <div className="relative overflow-hidden rounded-2xl border border-sc-border bg-sc-bg-raised p-7">
        <div aria-hidden className="absolute inset-0 pointer-events-none opacity-[0.14]"
          style={{ background: "radial-gradient(130% 130% at 0% 0%, var(--color-sc-accent), transparent 60%)" }} />
        <div className="relative flex items-start justify-between gap-4 flex-wrap">
          <div className="flex items-start gap-4 min-w-0">
            <div className="w-14 h-14 rounded-xl flex items-center justify-center bg-sc-accent/15 text-sc-accent shrink-0"><Rocket size={28} /></div>
            <div className="min-w-0">
              <h1 className="text-3xl font-bold text-sc-text-bright tracking-tight">SAND</h1>
              <p className="text-lg font-medium text-sc-text mt-0.5">Fully autonomous coding agents</p>
              <p className="text-sm text-sc-muted mt-2 max-w-2xl leading-relaxed">
                Hand off a whole task. An agent plans it, writes the code, verifies its own work, and opens a
                pull request, start to finish, with no approvals. Every run happens in its own disposable sandbox,
                so nothing it does can touch your machine or any other system.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs text-sc-muted border border-sc-border rounded-lg px-2.5 py-1.5">
              <Activity size={13} className={activeCount > 0 ? "text-sc-accent" : "text-sc-dim"} /> {activeCount} running
            </span>
            <button onClick={() => setShowConfig((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs text-sc-muted border border-sc-border rounded-lg px-2.5 py-1.5 hover:text-sc-text hover:border-sc-border-strong transition-colors">
              <Settings2 size={13} /> Policy
            </button>
          </div>
        </div>
      </div>

      {/* Sandbox transparency - the plain-English "you're safe" panel, machine-verified. */}
      <SandboxPanel />

      {showConfig && <ConfigPanel onClose={() => setShowConfig(false)} />}

      {/* Dispatch */}
      <DispatchForm onDispatched={(id) => { qc.invalidateQueries({ queryKey: ["sand-runs"] }); setSelected(id) }} />

      {/* Metrics strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Metric icon={Boxes} label="Total runs" value={metrics?.total ?? "0"} />
        <Metric icon={CheckCircle2} label="Success rate" value={successRate(metrics)} tone="good" />
        <Metric icon={Clock} label="Avg run" value={fmtDur(Number(metrics?.avg_ms ?? 0))} />
        <Metric icon={FileCode2} label="Files changed" value={metrics?.files_changed ?? "0"} />
        <Metric icon={DollarSign} label="Total spend" value={fmtUsd(Number(metrics?.total_cost ?? 0))} />
      </div>

      {/* The loop */}
      <div>
        <h2 className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-3">The autonomous loop</h2>
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
          {LOOP.map((s) => (
            <div key={s.title} className="rounded-xl border border-sc-border bg-sc-surface p-4">
              <s.icon size={20} className="text-sc-accent mb-2" />
              <div className="text-sm font-semibold text-sc-text-bright">{s.title}</div>
              <div className="text-xs text-sc-muted mt-1 leading-relaxed">{s.desc}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Runs */}
      <div>
        <h2 className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-3">Runs</h2>
        {runs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-sc-border bg-sc-surface p-8 text-center text-sm text-sc-dim">
            No runs yet. Hand off a task above and watch an agent take it end to end.
          </div>
        ) : (
          <div className="space-y-2">
            {runs.map((r) => <RunRow key={r.id} run={r} onOpen={() => setSelected(r.id)} />)}
          </div>
        )}
      </div>

      {/* Cross-run memory */}
      <MemoryPanel />

      {selected && <RunDrawer id={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

function successRate(m?: Metrics): string {
  // Over completed runs - in-flight runs shouldn't drag the rate down.
  const ok = Number(m?.succeeded ?? 0), done = ok + Number(m?.failed ?? 0)
  if (done === 0) return "-"
  return `${Math.round((ok / done) * 100)}%`
}

// ── Sandbox transparency panel ──────────────────────────────────────────────────
function SandboxPanel() {
  const { data: sb, isFetching, refetch } = useQuery({ queryKey: ["sand-sandbox"], queryFn: () => apiFetch<SandboxFacts>("/v1/sand/sandbox") })
  const ok = sb?.containerized && sb?.workspace_writable
  return (
    <div className={`rounded-xl border p-5 ${ok ? "border-emerald-500/30 bg-emerald-500/[0.04]" : "border-amber-500/30 bg-amber-500/[0.05]"}`}>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="flex items-start gap-3 min-w-0">
          <ShieldCheck size={22} className={ok ? "text-emerald-400 shrink-0 mt-0.5" : "text-amber-400 shrink-0 mt-0.5"} />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-sc-text-bright">Every run is fully sandboxed</div>
            <p className="text-sm text-sc-muted mt-1 leading-relaxed max-w-3xl">
              {sb?.summary ?? "Checking the sandbox…"}
            </p>
          </div>
        </div>
        <button onClick={() => refetch()} disabled={isFetching}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-sc-text border border-sc-border rounded-lg px-3 py-1.5 hover:border-sc-border-strong transition-colors disabled:opacity-50 shrink-0">
          {isFetching ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Verify sandbox
        </button>
      </div>
      {sb && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 mt-4">
          <Fact ok={sb.containerized} icon={Boxes} label="Isolated container" value={sb.containerized ? sb.container_signal.replace(/ present$/, "") : "not confirmed"} />
          <Fact ok={sb.isolated_filesystem} icon={HardDrive} label="Own filesystem" value={sb.isolated_filesystem ? "overlay" : "host-shared"} />
          <Fact ok={!sb.network_egress} icon={WifiOff} label="Network" value={sb.network_egress ? "limited egress" : "no egress"} />
          <Fact ok={sb.workspace_writable} icon={Server} label="Workspace" value={sb.workspace_writable ? "writable + confined" : "unavailable"} />
          <Fact ok={!!sb.git_available} icon={GitBranch} label="Git" value={sb.git_available ? sb.git_available.replace(/^git version /, "") : "absent"} />
          <Fact ok icon={Lock} label="Runs as" value={sb.user} />
        </div>
      )}
    </div>
  )
}
function Fact({ ok, icon: Icon, label, value }: { ok: boolean; icon: React.ComponentType<{ size?: number; className?: string }>; label: string; value: string }) {
  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface px-3 py-2">
      <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-sc-dim"><Icon size={11} /> {label}</div>
      <div className={`text-xs font-medium mt-0.5 truncate ${ok ? "text-sc-text" : "text-amber-300"}`} title={value}>{value}</div>
    </div>
  )
}

// ── Dispatch form ───────────────────────────────────────────────────────────────
function DispatchForm({ onDispatched }: { onDispatched: (id: string) => void }) {
  const [task, setTask] = useState("")
  const [repo, setRepo] = useState("")
  const [model, setModel] = useState("auto")
  const [advanced, setAdvanced] = useState(false)
  const dispatch = useMutation({
    mutationFn: () => apiFetch<{ id: string }>("/v1/sand/runs", {
      method: "POST",
      body: JSON.stringify({ task, target_repo: repo || undefined, model: model === "auto" ? undefined : model }),
    }),
    onSuccess: (r) => { onDispatched(r.id); setTask(""); setRepo("") },
  })
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface p-4">
      <div className="flex items-center gap-2 mb-2">
        <Sparkles size={15} className="text-sc-accent" />
        <span className="text-sm font-semibold text-sc-text-bright">Hand off a task</span>
      </div>
      <textarea value={task} onChange={(e) => setTask(e.target.value)} rows={2}
        placeholder='e.g. "Add rate limiting to the /v1/chat endpoint and cover it with tests"'
        className="w-full rounded-lg border border-sc-border bg-sc-bg px-3 py-2 text-sm text-sc-text placeholder:text-sc-dim resize-y focus:outline-none focus:ring-1 focus:ring-sc-accent" />
      {advanced && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-2">
          <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="Target repo (github.com/you/repo), optional"
            className="rounded-lg border border-sc-border bg-sc-bg px-3 py-2 text-sm text-sc-text placeholder:text-sc-dim focus:outline-none focus:ring-1 focus:ring-sc-accent" />
          <select value={model} onChange={(e) => setModel(e.target.value)}
            className="rounded-lg border border-sc-border bg-sc-bg px-3 py-2 text-sm text-sc-text focus:outline-none focus:ring-1 focus:ring-sc-accent">
            <option value="auto">Model: auto-route (recommended)</option>
            <option value="claude-sonnet">Claude Sonnet</option>
            <option value="claude-opus">Claude Opus</option>
            <option value="gpt-5">GPT-5</option>
            <option value="gemini-3.5-flash">Gemini 3.5 Flash</option>
          </select>
        </div>
      )}
      <div className="flex items-center justify-between mt-2">
        <button onClick={() => setAdvanced((v) => !v)} className="text-xs text-sc-dim hover:text-sc-muted transition-colors">
          {advanced ? "Hide options" : "Repo + model options"}
        </button>
        <button onClick={() => dispatch.mutate()} disabled={task.trim().length < 3 || dispatch.isPending}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sc-accent text-white px-4 py-2 text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-40">
          {dispatch.isPending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Dispatch agent
        </button>
      </div>
      {dispatch.isError && <div className="text-xs text-red-300 mt-2">Couldn't dispatch - {(dispatch.error as Error).message}</div>}
    </div>
  )
}

function Metric({ icon: Icon, label, value, tone }: { icon: React.ComponentType<{ size?: number; className?: string }>; label: string; value: string; tone?: "good" }) {
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface p-3">
      <div className="flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-wide text-sc-dim">{label}</span>
        <Icon size={14} className={tone === "good" ? "text-emerald-300" : "text-sc-muted"} />
      </div>
      <div className="text-xl font-bold text-sc-text-bright tabular-nums mt-1 leading-none">{value}</div>
    </div>
  )
}

// ── Run row ─────────────────────────────────────────────────────────────────────
function RunRow({ run, onOpen }: { run: Run; onOpen: () => void }) {
  const t = statusTone(run.status)
  const running = RUNNING.has(run.status)
  return (
    <button onClick={onOpen} className="w-full text-left rounded-xl border border-sc-border bg-sc-surface p-3 hover:border-sc-border-strong transition-colors">
      <div className="flex items-center gap-3">
        <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full border shrink-0 ${t.bg} ${t.text}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${t.dot}`} /> {t.label}
        </span>
        <span className="text-sm font-medium text-sc-text truncate flex-1">{run.title}</span>
        <span className="text-[11px] text-sc-dim tabular-nums shrink-0 hidden sm:block">{relTime(run.created_at)}</span>
      </div>
      <div className="flex items-center gap-4 mt-2 text-[11px] text-sc-dim tabular-nums flex-wrap">
        {running ? (
          <span className="text-sc-accent flex items-center gap-1.5"><Loader2 size={11} className="animate-spin" /> {run.phase ?? "Working"}</span>
        ) : (
          <span className="flex items-center gap-1"><Cpu size={11} /> {run.iterations} pass{run.iterations === 1 ? "" : "es"}</span>
        )}
        {run.tests_total > 0 && <span className={run.tests_failed > 0 ? "text-amber-300" : "text-emerald-300"}>{run.tests_passed}/{run.tests_total} checks</span>}
        {run.files_changed > 0 && <span className="flex items-center gap-1"><FileCode2 size={11} /> {run.files_changed} files</span>}
        {run.duration_ms != null && <span>{fmtDur(run.duration_ms)}</span>}
        <span>{fmtUsd(Number(run.cost_usd))}</span>
        {run.pr_url && <span className="text-sc-accent flex items-center gap-1"><GitPullRequest size={11} /> PR</span>}
      </div>
      {running && (
        <div className="w-full h-1 rounded-full bg-sc-elevated mt-2 overflow-hidden">
          <div className="h-1 rounded-full bg-sc-accent transition-all" style={{ width: `${run.progress}%` }} />
        </div>
      )}
    </button>
  )
}

// ── Run detail drawer ───────────────────────────────────────────────────────────
function RunDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const qc = useQueryClient()
  const { data } = useQuery({
    queryKey: ["sand-run", id],
    queryFn: () => apiFetch<RunDetail>(`/v1/sand/runs/${id}`),
    refetchInterval: (q) => (RUNNING.has((q.state.data as RunDetail | undefined)?.run.status ?? "") ? 1500 : false),
  })
  const cancel = useMutation({ mutationFn: () => apiFetch(`/v1/sand/runs/${id}/cancel`, { method: "POST" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["sand-run", id] }) })
  const retry = useMutation({ mutationFn: () => apiFetch<{ id: string }>(`/v1/sand/runs/${id}/retry`, { method: "POST" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["sand-runs"] }) })
  const run = data?.run
  const t = run ? statusTone(run.status) : null
  const running = run ? RUNNING.has(run.status) : false

  return (
    <div className="fixed inset-0 z-50 flex justify-end" onClick={onClose}>
      <div className="absolute inset-0 bg-black/50" />
      <div className="relative w-full max-w-2xl h-full bg-sc-bg-raised border-l border-sc-border overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        {!run ? (
          <div className="p-6 text-sm text-sc-dim flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Loading run…</div>
        ) : (
          <div className="p-5 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full border ${t!.bg} ${t!.text}`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${t!.dot}`} /> {run.phase ?? t!.label}
                  </span>
                  {run.model && <span className="text-[11px] text-sc-dim">{run.model}</span>}
                </div>
                <h2 className="text-lg font-semibold text-sc-text-bright mt-1.5 leading-tight">{run.title}</h2>
              </div>
              <button onClick={onClose} className="text-sc-dim hover:text-sc-text shrink-0"><X size={18} /></button>
            </div>

            <p className="text-sm text-sc-muted leading-relaxed">{run.task}</p>

            {/* Stat chips */}
            <div className="flex flex-wrap gap-2 text-[11px]">
              <Chip icon={Cpu} label={`${run.iterations} pass${run.iterations === 1 ? "" : "es"}`} />
              {run.tests_total > 0 && <Chip icon={FlaskConical} label={`${run.tests_passed}/${run.tests_total} checks`} tone={run.tests_failed > 0 ? "warn" : "good"} />}
              {run.files_changed > 0 && <Chip icon={FileCode2} label={`${run.files_changed} files · +${run.lines_added}/-${run.lines_removed}`} />}
              <Chip icon={Clock} label={fmtDur(run.duration_ms)} />
              <Chip icon={DollarSign} label={fmtUsd(Number(run.cost_usd))} />
            </div>

            {/* Actions */}
            <div className="flex gap-2">
              {running ? (
                <button onClick={() => cancel.mutate()} disabled={cancel.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 text-red-300 px-3 py-1.5 text-xs font-medium hover:bg-red-500/10 transition-colors disabled:opacity-50">
                  <XCircle size={13} /> Stop run
                </button>
              ) : (
                <button onClick={() => retry.mutate()} disabled={retry.isPending}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sc-border text-sc-text px-3 py-1.5 text-xs font-medium hover:border-sc-border-strong transition-colors disabled:opacity-50">
                  <RefreshCw size={13} /> Retry as new run
                </button>
              )}
              {run.pr_url && (
                <a href={run.pr_url} target="_blank" rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-sc-accent text-white px-3 py-1.5 text-xs font-medium hover:opacity-90 transition-opacity">
                  <GitPullRequest size={13} /> Open PR
                </a>
              )}
            </div>

            {/* Sandbox line */}
            {run.sandbox_path && (
              <div className="rounded-lg border border-sc-border bg-sc-surface px-3 py-2 text-[11px] text-sc-dim flex items-center gap-2">
                <Boxes size={12} className="text-sc-accent shrink-0" />
                <span className="truncate">Sandbox <span className="text-sc-muted">{run.sandbox_id}</span> · {run.sandbox_path}</span>
              </div>
            )}

            {run.error && <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{run.error}</div>}

            {/* Plan */}
            {run.plan && run.plan.length > 0 && (
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-2">Plan</div>
                <ol className="space-y-1.5">
                  {run.plan.map((s, i) => (
                    <li key={i} className="flex gap-2.5 rounded-lg border border-sc-border bg-sc-surface px-3 py-2">
                      <span className="text-[11px] text-sc-dim tabular-nums mt-0.5">{i + 1}</span>
                      <div className="min-w-0">
                        <div className="text-sm text-sc-text">{s.title}</div>
                        <div className="text-[11px] text-sc-dim mt-0.5 leading-snug">{s.detail}</div>
                      </div>
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {run.diff_summary && (
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-2">Change summary</div>
                <div className="rounded-lg border border-sc-border bg-sc-surface px-3 py-2 text-sm text-sc-text">{run.diff_summary}</div>
              </div>
            )}

            {/* Live log */}
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-2 flex items-center gap-1.5">
                <Terminal size={12} /> Activity {running && <Loader2 size={11} className="animate-spin text-sc-accent" />}
              </div>
              <div className="rounded-lg border border-sc-border bg-sc-bg p-3 font-mono text-[11px] leading-relaxed max-h-80 overflow-y-auto space-y-0.5">
                {data.events.length === 0 ? <div className="text-sc-dim">Waiting for the agent…</div> :
                  data.events.map((e, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="text-sc-dim shrink-0">{new Date(e.ts).toLocaleTimeString()}</span>
                      <span className={LEVEL_COLOR[e.level] ?? "text-sc-muted"}>{e.message}</span>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
function Chip({ icon: Icon, label, tone }: { icon: React.ComponentType<{ size?: number; className?: string }>; label: string; tone?: "good" | "warn" }) {
  const c = tone === "good" ? "text-emerald-300" : tone === "warn" ? "text-amber-300" : "text-sc-muted"
  return <span className={`inline-flex items-center gap-1.5 rounded-md border border-sc-border bg-sc-surface px-2 py-1 tabular-nums ${c}`}><Icon size={11} /> {label}</span>
}

// ── Cross-run memory ────────────────────────────────────────────────────────────
function MemoryPanel() {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ["sand-memory"], queryFn: () => apiFetch<{ memory: MemoryItem[] }>("/v1/sand/memory"), refetchInterval: 15000 })
  const del = useMutation({ mutationFn: (id: string) => apiFetch(`/v1/sand/memory/${id}`, { method: "DELETE" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["sand-memory"] }) })
  const items = data?.memory ?? []
  return (
    <div>
      <h2 className="text-xs font-semibold uppercase tracking-wide text-sc-meta mb-3 flex items-center gap-1.5"><Brain size={13} /> Shared memory</h2>
      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-sc-border bg-sc-surface p-5 text-center text-xs text-sc-dim">
          Agents record what they learn here (conventions, gotchas, decisions) and reuse it on future runs.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {items.map((m) => (
            <div key={m.id} className="group rounded-xl border border-sc-border bg-sc-surface p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="text-sm font-medium text-sc-text truncate">{m.title}</div>
                <button onClick={() => del.mutate(m.id)} className="text-sc-dim hover:text-red-300 opacity-0 group-hover:opacity-100 transition-opacity shrink-0"><Trash2 size={13} /></button>
              </div>
              <div className="text-[11px] text-sc-dim mt-1 line-clamp-2 leading-snug">{m.content}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Autonomous policy ───────────────────────────────────────────────────────────
function ConfigPanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const { data: cfg } = useQuery({ queryKey: ["sand-config"], queryFn: () => apiFetch<Config>("/v1/sand/config") })
  const save = useMutation({
    mutationFn: (patch: Partial<Config>) => apiFetch<Config>("/v1/sand/config", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["sand-config"] }),
  })
  if (!cfg) return null
  return (
    <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-5">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2"><Settings2 size={15} className="text-sc-accent" /><span className="text-sm font-semibold text-sc-text-bright">Autonomous policy</span></div>
        <button onClick={onClose} className="text-sc-dim hover:text-sc-text"><X size={16} /></button>
      </div>
      <p className="text-xs text-sc-dim mb-4">There are no human approval gates. Safety comes from the sandbox and from test-verified completion. These knobs tune how the agents run.</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
        <Toggle label="Require green checks to finish" hint="A run only succeeds when its acceptance checks pass." value={cfg.require_green_tests} onChange={(v) => save.mutate({ require_green_tests: v })} />
        <Toggle label="Auto-open pull requests" hint="Push a branch and open a PR when done." value={cfg.auto_open_pr} onChange={(v) => save.mutate({ auto_open_pr: v })} />
        <Toggle label="Shared memory" hint="Let agents record and reuse learnings across runs." value={cfg.memory_enabled} onChange={(v) => save.mutate({ memory_enabled: v })} />
        <Toggle label="Sandbox network egress" hint="Off = agents have no internet from inside the sandbox." value={cfg.network_egress} onChange={(v) => save.mutate({ network_egress: v })} danger />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-4 pt-4 border-t border-sc-border/70">
        <NumField label="Max parallel agents" value={cfg.max_parallel} min={1} max={20} onSave={(v) => save.mutate({ max_parallel: v })} />
        <NumField label="Max self-fix passes" value={cfg.max_iterations} min={1} max={20} onSave={(v) => save.mutate({ max_iterations: v })} />
        <div>
          <div className="text-[11px] uppercase tracking-wide text-sc-dim mb-1">Test command</div>
          <input defaultValue={cfg.test_command} onBlur={(e) => e.target.value !== cfg.test_command && save.mutate({ test_command: e.target.value })}
            className="w-full rounded-lg border border-sc-border bg-sc-bg px-2.5 py-1.5 text-sm text-sc-text font-mono focus:outline-none focus:ring-1 focus:ring-sc-accent" />
        </div>
      </div>
    </div>
  )
}
function Toggle({ label, hint, value, onChange, danger }: { label: string; hint: string; value: boolean; onChange: (v: boolean) => void; danger?: boolean }) {
  return (
    <button onClick={() => onChange(!value)} className="flex items-start justify-between gap-3 py-2.5 text-left border-b border-sc-border/50">
      <div><div className="text-sm text-sc-text">{label}</div><div className="text-[11px] text-sc-dim mt-0.5 leading-snug">{hint}</div></div>
      <span className={`relative inline-block w-9 h-5 rounded-full shrink-0 mt-0.5 transition-colors ${value ? (danger ? "bg-amber-500" : "bg-sc-accent") : "bg-sc-elevated"}`}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-all ${value ? "left-4" : "left-0.5"}`} />
      </span>
    </button>
  )
}
function NumField({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (v: number) => void }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-sc-dim mb-1">{label}</div>
      <input type="number" min={min} max={max} defaultValue={value}
        onBlur={(e) => { const v = Number(e.target.value); if (v >= min && v <= max && v !== value) onSave(v) }}
        className="w-full rounded-lg border border-sc-border bg-sc-bg px-2.5 py-1.5 text-sm text-sc-text tabular-nums focus:outline-none focus:ring-1 focus:ring-sc-accent" />
    </div>
  )
}
