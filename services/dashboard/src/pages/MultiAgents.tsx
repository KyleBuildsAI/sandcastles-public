/**
 * Multi-Agents - fixed-topology multi-role agent runs.
 *
 *   2-Agent: Orchestrator <-> Builder
 *   3-Agent: Orchestrator <-> Planner <-> Builder
 *
 * Sits next to Workflows / Schedules / Draw. Mirrors their layout,
 * model-selector pattern, and TanStack Query usage. Three views:
 *   - Run list (default) - tier, status, models, cost + turn rollups
 *   - New-run modal (overlay) - tier, per-role models, time budget, topology
 *     preview; also the target of Re-run (prefilled from an existing run)
 *   - Run detail - live phase strip + topology, then the role-tagged timeline
 */
import { useState, useMemo, useEffect, Fragment } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { getSelectableModels } from "../lib/model-selection"
import {
  ArrowLeft, ArrowRight, Plus, Network, GitBranch, Wrench, Loader2, Play,
  AlertCircle, Check, X, RefreshCw, RotateCcw, Clock, Coins,
  ChevronDown, ChevronRight, Users, ShieldCheck, Search, FileText, Sparkles, Lightbulb,
} from "../components/lucide"

type Tier = "two_agent" | "three_agent"
type RunStatus = "running" | "verifying" | "revising" | "complete" | "blocked" | "failed"
type Role = "orchestrator" | "planner" | "builder"

interface RunRow {
  id: string
  conversation_id: string | null
  tier: Tier
  orchestrator_model: string
  planner_model: string | null
  builder_model: string
  status: RunStatus
  revision_count: number
  max_duration_seconds: number
  started_at: string
  completed_at: string | null
  error: string | null
  // Rollups added by the list endpoint (absent on older payloads).
  total_cost_usd?: number
  message_count?: number
}

interface RunMessage {
  id: string
  role: Role
  direction: "inbound" | "outbound"
  content: string
  model_used: string
  cost_usd: number | string
  tokens_in: number
  tokens_out: number
  created_at: string
}

interface RunDetail {
  run: RunRow & { user_prompt: string; final_output: string | null }
  messages: RunMessage[]
  totals: { cost_usd: number; tokens_in: number; tokens_out: number }
}

/** Params carried from an existing run into a prefilled Launcher (Re-run). */
interface LaunchInitial {
  tier: Tier
  prompt: string
  orchestrator_model: string
  planner_model: string
  builder_model: string
  max_duration_seconds: number
}

const DEFAULT_DURATION_SEC = 1800

// Time-budget presets. Values match the API's [300, 14400] second bounds.
const DURATION_OPTIONS: Array<{ label: string; seconds: number }> = [
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
  { label: "30m", seconds: 1800 },
  { label: "1h", seconds: 3600 },
  { label: "2h", seconds: 7200 },
  { label: "4h", seconds: 14400 },
]

const ROLE_ACCENT: Record<Role, { ring: string; text: string; bg: string; label: string; Icon: typeof Network }> = {
  orchestrator: { ring: "ring-cyan-500/60",   text: "text-cyan-300",   bg: "bg-cyan-500/10",   label: "Orchestrator", Icon: Network },
  planner:      { ring: "ring-yellow-500/60", text: "text-yellow-300", bg: "bg-yellow-500/10", label: "Planner",      Icon: GitBranch },
  builder:      { ring: "ring-amber-500/60",  text: "text-amber-300",  bg: "bg-amber-500/10",  label: "Builder",      Icon: Wrench },
}

// A LaunchInitial with empty model fields, so the launcher fills its own sensible
// per-role defaults. Used by the example starters below.
function starter(tier: Tier, prompt: string, seconds = DEFAULT_DURATION_SEC): LaunchInitial {
  return { tier, prompt, orchestrator_model: "", planner_model: "", builder_model: "", max_duration_seconds: seconds }
}

// Concrete, ready-to-run examples that show what a multi-agent team is good for.
// Each maps to a real capability pattern (research/synthesis, tool-first build,
// multi-step decomposition, analyze-and-improve).
const EXAMPLE_STARTERS: Array<{ title: string; desc: string; prompt: string; tier: Tier }> = [
  {
    title: "Research and summarize",
    desc: "Gather from the web, compare, and write it up.",
    tier: "two_agent",
    prompt: "Research the top 5 open-source self-hosted vector databases. Compare them on features, license, and ease of setup, then write a concise summary with a recommendation.",
  },
  {
    title: "Build a script",
    desc: "Write working code and save it as a file.",
    tier: "two_agent",
    prompt: "Write a Python script that backs up a given folder into a timestamped .tar.gz archive, with a --dry-run flag and clear logging. Save it as backup.py.",
  },
  {
    title: "Multi-step report",
    desc: "Break a bigger goal into steps, then execute.",
    tier: "three_agent",
    prompt: "Find 3 recent papers on memory for AI agents, summarize each in plain language, and compile them into one markdown report with a short intro and key takeaways.",
  },
  {
    title: "Review and improve",
    desc: "Analyze something and return concrete fixes.",
    tier: "two_agent",
    prompt: "Review this project's README for clarity and completeness, then list 5 concrete improvements with example wording for each.",
  },
]

function statusBadge(status: RunStatus) {
  const map: Record<RunStatus, string> = {
    running:   "bg-sc-accent/15 text-sc-accent border-sc-accent/30",
    verifying: "bg-purple-500/15 text-purple-300 border-purple-500/30",
    revising:  "bg-orange-500/15 text-orange-300 border-orange-500/30",
    complete:  "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
    blocked:   "bg-sc-dim/15 text-sc-text-secondary border-sc-dim/30",
    failed:    "bg-red-500/15 text-red-300 border-red-500/30",
  }
  return <span className={`text-[11px] px-1.5 py-0.5 rounded border ${map[status]}`}>{status}</span>
}

function formatDuration(start: string, end: string | null): string {
  const ms = (end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime()
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  if (m < 60) return `${m}m ${rem}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

function rolesFor(tier: Tier): Role[] {
  return tier === "two_agent" ? ["orchestrator", "builder"] : ["orchestrator", "planner", "builder"]
}

// ───────────────────── Topology graph ─────────────────────

/**
 * Fixed-topology diagram. 2-agent renders Orchestrator → Builder; 3-agent
 * renders Orchestrator → Planner → Builder. `activeRole` pulses the node the
 * run is currently working in. Nodes show role labels only (never model
 * names) so the run-detail KV grid stays the single source for models.
 */
function TopologyGraph({ tier, activeRole = null, compact = false }: {
  tier: Tier
  activeRole?: Role | null
  compact?: boolean
}) {
  const roles = rolesFor(tier)
  return (
    <div className={`flex items-center justify-center ${compact ? "gap-1.5 py-1" : "gap-2 py-2"}`}>
      {roles.map((role, i) => (
        <Fragment key={role}>
          <TopoNode role={role} active={activeRole === role} compact={compact} />
          {i < roles.length - 1 && (
            <ArrowRight size={compact ? 14 : 18} className="text-sc-dim shrink-0" />
          )}
        </Fragment>
      ))}
    </div>
  )
}

function TopoNode({ role, active, compact }: { role: Role; active: boolean; compact: boolean }) {
  const a = ROLE_ACCENT[role]
  return (
    <div
      className={`flex flex-col items-center gap-1 rounded-lg border ${compact ? "px-2.5 py-1.5 min-w-[76px]" : "px-4 py-2.5 min-w-[104px]"} transition-colors ${
        active ? `${a.bg} ${a.ring} ring-2 border-transparent` : "border-sc-border bg-sc-surface/40"
      }`}
    >
      <a.Icon size={compact ? 14 : 18} className={active ? a.text : "text-sc-dim"} />
      <span className={`${compact ? "text-[10px]" : "text-xs"} font-medium ${active ? a.text : "text-sc-muted"}`}>{a.label}</span>
      {active && !compact && <span className="text-[9px] text-sc-dim animate-pulse">working…</span>}
    </div>
  )
}

// ───────────────────── Phase derivation + strip ─────────────────────

interface Phase { label: string; activeRole: Role | null; tone: string }

/** Map a run's status (+ its latest turn) to a human phase and the active role. */
function derivePhase(run: Pick<RunRow, "status" | "revision_count" | "error">, messages: RunMessage[]): Phase {
  const ACTIVE = "border-sc-accent/30 bg-sc-accent/10 text-sc-accent"
  const OK = "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
  const BAD = "border-red-500/30 bg-red-500/10 text-red-300"
  const IDLE = "border-sc-dim/30 bg-sc-dim/10 text-sc-text-secondary"
  switch (run.status) {
    case "verifying":
      return { label: "Orchestrator verifying the result", activeRole: "orchestrator", tone: ACTIVE }
    case "revising":
      return { label: `Revising - round ${run.revision_count}`, activeRole: "orchestrator", tone: ACTIVE }
    case "complete":
      return { label: "Complete", activeRole: null, tone: OK }
    case "blocked":
      return { label: "Blocked - time budget reached", activeRole: null, tone: IDLE }
    case "failed":
      return {
        label: /cancel/i.test(run.error ?? "") ? "Cancelled" : "Failed",
        activeRole: null,
        tone: BAD,
      }
    case "running":
    default: {
      const role = messages[messages.length - 1]?.role ?? "orchestrator"
      const label =
        role === "builder" ? "Builder executing the instruction"
        : role === "planner" ? "Planner decomposing the goal"
        : "Orchestrator planning"
      return { label, activeRole: role, tone: ACTIVE }
    }
  }
}

function PhaseStrip({ phase, status }: { phase: Phase; status: RunStatus }) {
  const active = status === "running" || status === "verifying" || status === "revising"
  return (
    <div className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${phase.tone}`}>
      {active ? <Loader2 size={14} className="animate-spin shrink-0" />
        : status === "complete" ? <Check size={14} className="shrink-0" />
        : status === "blocked" ? <Clock size={14} className="shrink-0" />
        : <AlertCircle size={14} className="shrink-0" />}
      <span className="font-medium">{phase.label}</span>
    </div>
  )
}

// Plain-language explainer: what a multi-agent run is, the plan-execute-review
// loop, the roles, the two team shapes, what it can do, and ready-to-run
// examples. Collapsible so it gets out of the way once you know the ropes.
function MultiAgentsIntro({ onPick }: { onPick: (initial: LaunchInitial) => void }) {
  // Remember collapse state - the explainer is tall and buries the runs on
  // every visit if it always reopens.
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("ma_explainer") !== "collapsed" } catch { return true } })
  const steps = [
    { Icon: Lightbulb, title: "Plan", body: "The Orchestrator reads your goal and hands the Builder a clear instruction. In 3-agent runs a Planner first breaks the goal into ordered steps." },
    { Icon: Wrench, title: "Build", body: "The Builder does the actual work using real tools: search the web, write files, call your integrations, or run other agents." },
    { Icon: ShieldCheck, title: "Verify", body: "The Orchestrator reviews the result against your goal, like a second set of eyes checking the work." },
    { Icon: RotateCcw, title: "Revise", body: "If it falls short, the Orchestrator sends feedback and the Builder tries again, up to three rounds, until it passes." },
  ]
  const roles = [
    { Icon: Network, color: "text-cyan-300", name: "Orchestrator", body: "The manager. Plans the work and verifies the result. It does not touch tools itself." },
    { Icon: GitBranch, color: "text-yellow-300", name: "Planner", body: "3-agent only. Decomposes a big goal into an ordered set of steps before building starts." },
    { Icon: Wrench, color: "text-amber-300", name: "Builder", body: "The worker. Executes the instruction with the full tool kit and returns the deliverable." },
  ]
  const caps = [
    { Icon: Search, text: "Research and synthesize: gather from the web, filter, and write it up." },
    { Icon: FileText, text: "Build and edit files: scripts, documents, data, and reports." },
    { Icon: RefreshCw, text: "Multi-step automation: chain tool calls, your integrations, and other agents." },
    { Icon: ShieldCheck, text: "Higher-quality results: the verify-and-revise loop catches mistakes a one-shot answer would miss." },
  ]
  return (
    <div className="border border-sc-border rounded-lg bg-sc-surface/40">
      <button onClick={() => setOpen((v) => { const nv = !v; try { localStorage.setItem("ma_explainer", nv ? "open" : "collapsed") } catch { /* ignore */ } return nv })} className="w-full flex items-center gap-2 px-5 py-3 text-left">
        <Users size={16} className="text-sc-accent" />
        <span className="text-sm font-medium text-white">How Multi-Agents works, and what it can do</span>
        <span className="ml-auto text-sc-dim">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open && (
        <div className="px-5 pb-5 space-y-5 text-sm">
          <p className="text-sc-text-secondary leading-relaxed max-w-3xl">
            Instead of one AI answering in a single shot, Multi-Agents puts a small team of AI agents on your task.
            One does the work using real tools; another reviews that work and sends it back for another pass if it is
            not good enough. You give them a goal and a time budget, and they collaborate until it is done. This is the
            "plan, execute, review" approach used across modern agent systems, and that review step is what makes the
            result more reliable than a single reply.
          </p>

          <div>
            <div className="text-xs font-medium text-sc-dim mb-2">The loop</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {steps.map((s, i) => (
                <div key={s.title} className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
                  <div className="flex items-center gap-2 mb-1"><s.Icon size={15} className="text-sc-accent" /><span className="text-sm font-medium text-white">{i + 1}. {s.title}</span></div>
                  <p className="text-xs text-sc-muted leading-snug">{s.body}</p>
                </div>
              ))}
            </div>
            <p className="text-xs text-sc-dim mt-2">
              When the result passes, you get the final output. If the time budget runs out first, the run pauses as
              "blocked" so nothing runs away with your budget.
            </p>
          </div>

          <div>
            <div className="text-xs font-medium text-sc-dim mb-2">The team</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {roles.map((r) => (
                <div key={r.name} className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
                  <div className="flex items-center gap-2 mb-1"><r.Icon size={15} className={r.color} /><span className="text-sm font-medium text-white">{r.name}</span></div>
                  <p className="text-xs text-sc-muted leading-snug">{r.body}</p>
                </div>
              ))}
            </div>
            <p className="text-xs text-sc-dim mt-2">
              <span className="text-sc-text-secondary">2-Agent</span> (Orchestrator + Builder) is fast and best for a
              single clear task. <span className="text-sc-text-secondary">3-Agent</span> adds the Planner for bigger,
              multi-part goals.
            </p>
          </div>

          <div>
            <div className="text-xs font-medium text-sc-dim mb-2">What it can do</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {caps.map((c, i) => (
                <div key={i} className="flex items-start gap-2 text-xs text-sc-text-secondary">
                  <c.Icon size={14} className="text-sc-accent mt-0.5 shrink-0" /><span>{c.text}</span>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="text-xs font-medium text-sc-dim mb-2 flex items-center gap-1"><Sparkles size={13} className="text-sc-accent" /> Try one of these</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {EXAMPLE_STARTERS.map((s) => (
                <button
                  key={s.title}
                  onClick={() => onPick(starter(s.tier, s.prompt))}
                  className="text-left rounded-lg border border-sc-border bg-sc-bg-raised p-3 hover:border-sc-accent/40 transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-sc-text-bright">{s.title}</span>
                    <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-dim shrink-0">{s.tier === "two_agent" ? "2-Agent" : "3-Agent"}</span>
                  </div>
                  <p className="text-xs text-sc-muted mt-0.5">{s.desc}</p>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function MultiAgents() {
  const [view, setView] = useState<"list" | "detail">("list")
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [showLauncher, setShowLauncher] = useState(false)
  const [prefill, setPrefill] = useState<LaunchInitial | null>(null)

  const openLauncher = (initial: LaunchInitial | null) => { setPrefill(initial); setShowLauncher(true) }

  if (view === "detail" && selectedRunId) {
    return (
      <RunDetailView
        runId={selectedRunId}
        onBack={() => { setView("list"); setSelectedRunId(null) }}
        onRerun={(initial) => { setSelectedRunId(null); setView("list"); openLauncher(initial) }}
      />
    )
  }

  return (
    <div className="p-6 space-y-4 max-w-6xl mx-auto">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold text-white flex items-center gap-2">
            <Network size={22} className="text-sc-accent" /> Multi-Agents
          </h1>
          <p className="text-sm text-sc-dim mt-1">
            Put a small team of AI agents on one task. One does the work with real tools, another checks it and sends it back until it is right. You give the goal and a time budget; they collaborate until it is done.
          </p>
        </div>
        <button
          onClick={() => openLauncher(null)}
          className="bg-sc-accent hover:bg-sc-accent-hover text-white text-sm font-medium px-4 py-2 rounded inline-flex items-center gap-2"
        >
          <Plus size={16} /> New Run
        </button>
      </div>

      <MultiAgentsIntro onPick={openLauncher} />

      <RunList onOpen={(id) => { setSelectedRunId(id); setView("detail") }} />

      {showLauncher && (
        <Launcher
          initial={prefill}
          onClose={() => setShowLauncher(false)}
          onLaunched={(id) => { setShowLauncher(false); setSelectedRunId(id); setView("detail") }}
        />
      )}
    </div>
  )
}

// ───────────────────── Run list ─────────────────────

function RunList({ onOpen }: { onOpen: (id: string) => void }) {
  const { data, isLoading, refetch } = useQuery({
    queryKey: ["multi-agent-runs"],
    queryFn: () => apiFetch<{ runs: RunRow[] }>("/v1/multi-agents/runs"),
    refetchInterval: 5000,
  })

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-sc-dim">
        <Loader2 className="animate-spin" /> <span className="ml-2 text-sm">Loading runs…</span>
      </div>
    )
  }

  const runs = data?.runs ?? []
  if (runs.length === 0) {
    return (
      <div className="border border-sc-border rounded-lg p-12 text-center text-sc-dim text-sm">
        No runs yet. Pick one of the examples above, or click "New Run" to start your own.
      </div>
    )
  }

  return (
    <div className="border border-sc-border rounded-lg overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2 border-b border-sc-border bg-sc-surface/50">
        <span className="text-xs text-sc-dim">{runs.length} run{runs.length === 1 ? "" : "s"}</span>
        <button onClick={() => refetch()} className="text-xs text-sc-dim hover:text-sc-text-secondary inline-flex items-center gap-1">
          <RefreshCw size={12} /> Refresh
        </button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-sc-dim border-b border-sc-border">
              <th className="px-4 py-2 font-normal">Tier</th>
              <th className="px-4 py-2 font-normal">Status</th>
              <th className="px-4 py-2 font-normal">Models</th>
              <th className="px-4 py-2 font-normal">Started</th>
              <th className="px-4 py-2 font-normal">Duration</th>
              <th className="px-4 py-2 font-normal">Turns</th>
              <th className="px-4 py-2 font-normal">Cost</th>
              <th className="px-4 py-2 font-normal">Revisions</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr
                key={r.id}
                onClick={() => onOpen(r.id)}
                className="border-b border-sc-border/60 hover:bg-sc-surface/40 cursor-pointer"
              >
                <td className="px-4 py-2 text-sc-text-secondary whitespace-nowrap">{r.tier === "two_agent" ? "2-Agent" : "3-Agent"}</td>
                <td className="px-4 py-2">{statusBadge(r.status)}</td>
                <td className="px-4 py-2 text-xs text-sc-muted font-mono">
                  <div>O: {r.orchestrator_model}</div>
                  {r.planner_model && <div>P: {r.planner_model}</div>}
                  <div>B: {r.builder_model}</div>
                </td>
                <td className="px-4 py-2 text-xs text-sc-muted whitespace-nowrap">{new Date(r.started_at).toLocaleString()}</td>
                <td className="px-4 py-2 text-xs text-sc-muted whitespace-nowrap">{formatDuration(r.started_at, r.completed_at)}</td>
                <td className="px-4 py-2 text-xs text-sc-muted">{r.message_count != null ? r.message_count : "-"}</td>
                <td className="px-4 py-2 text-xs text-sc-muted whitespace-nowrap">{r.total_cost_usd != null ? `$${Number(r.total_cost_usd).toFixed(4)}` : "-"}</td>
                <td className="px-4 py-2 text-xs text-sc-muted">{r.revision_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ───────────────────── Launcher modal ─────────────────────

function Launcher({ initial, onClose, onLaunched }: {
  initial?: LaunchInitial | null
  onClose: () => void
  onLaunched: (runId: string) => void
}) {
  const [tier, setTier] = useState<Tier>(initial?.tier ?? "two_agent")
  const [prompt, setPrompt] = useState(initial?.prompt ?? "")
  const [orchestratorModel, setOrchestratorModel] = useState(initial?.orchestrator_model ?? "")
  const [plannerModel, setPlannerModel] = useState(initial?.planner_model ?? "")
  const [builderModel, setBuilderModel] = useState(initial?.builder_model ?? "")
  const [maxDurationSeconds, setMaxDurationSeconds] = useState(initial?.max_duration_seconds ?? DEFAULT_DURATION_SEC)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const { data: modelsData } = useQuery({
    queryKey: ["models-multi-agents"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  const availableModels = useMemo(
    () => getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true }),
    [modelsData],
  )

  // Sensible defaults: Orchestrator → first Opus/high-tier model, the others →
  // first Sonnet/mid-tier. Functional updates fill only empty roles, so a
  // Re-run's prefilled models (and any user edits) are never clobbered.
  useEffect(() => {
    if (availableModels.length === 0) return
    const opus = availableModels.find((m) => /opus/i.test(m.name) || m.tier === "high") ?? availableModels[0]
    const sonnet = availableModels.find((m) => /sonnet/i.test(m.name) || m.tier === "mid") ?? availableModels[0]
    setOrchestratorModel((cur) => cur || opus.name)
    setBuilderModel((cur) => cur || sonnet.name)
    setPlannerModel((cur) => cur || sonnet.name)
  }, [availableModels])

  const submit = async () => {
    setError(null)
    if (!prompt.trim()) {
      setError("Prompt is required.")
      return
    }
    if (!orchestratorModel || !builderModel || (tier === "three_agent" && !plannerModel)) {
      setError("Select a model for every role.")
      return
    }
    setSubmitting(true)
    try {
      const body: Record<string, unknown> = {
        prompt,
        tier,
        orchestrator_model: orchestratorModel,
        builder_model: builderModel,
        max_duration_seconds: maxDurationSeconds,
      }
      if (tier === "three_agent") body.planner_model = plannerModel
      const result = await apiFetch<{ run_id: string }>("/v1/multi-agents/run", {
        method: "POST",
        body: JSON.stringify(body),
      })
      onLaunched(result.run_id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 z-40 bg-black/60 flex items-start justify-center pt-16 overflow-y-auto">
      <div className="bg-sc-bg border border-sc-border rounded-lg w-[640px] max-w-[95vw] shadow-2xl mb-16">
        <div className="flex items-center justify-between px-5 py-3 border-b border-sc-border">
          <h2 className="text-base font-medium text-white">New Multi-Agent Run</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-sc-text-secondary"><X size={18} /></button>
        </div>

        <div className="p-5 space-y-4">
          <div>
            <label className="text-xs text-sc-dim block mb-2">Tier</label>
            <div className="inline-flex border border-sc-border-strong rounded overflow-hidden">
              <button
                onClick={() => setTier("two_agent")}
                className={`px-3 py-1.5 text-sm ${tier === "two_agent" ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-text-secondary hover:bg-sc-elevated"}`}
              >
                2-Agent
              </button>
              <button
                onClick={() => setTier("three_agent")}
                className={`px-3 py-1.5 text-sm ${tier === "three_agent" ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-text-secondary hover:bg-sc-elevated"}`}
              >
                3-Agent
              </button>
            </div>
            <p className="text-[11px] text-sc-dim mt-2">
              {tier === "two_agent"
                ? "Orchestrator ↔ Builder. Orchestrator plans, Builder executes, Orchestrator verifies."
                : "Orchestrator ↔ Planner ↔ Builder. Planner decomposes the goal into steps; Builder executes each."}
            </p>
            <div className="mt-2 rounded border border-sc-border bg-sc-surface/30">
              <TopologyGraph tier={tier} compact />
            </div>
          </div>

          <ModelRow label="Orchestrator" value={orchestratorModel} onChange={setOrchestratorModel} models={availableModels} />
          {tier === "three_agent" && (
            <ModelRow label="Planner" value={plannerModel} onChange={setPlannerModel} models={availableModels} />
          )}
          <ModelRow label="Builder" value={builderModel} onChange={setBuilderModel} models={availableModels} />

          <div>
            <label className="text-xs text-sc-dim mb-1 flex items-center gap-1"><Clock size={12} /> Time budget</label>
            <div className="inline-flex flex-wrap border border-sc-border-strong rounded overflow-hidden">
              {DURATION_OPTIONS.map((opt) => (
                <button
                  key={opt.seconds}
                  type="button"
                  onClick={() => setMaxDurationSeconds(opt.seconds)}
                  className={`px-3 py-1.5 text-sm border-r border-sc-border-strong last:border-r-0 ${
                    maxDurationSeconds === opt.seconds ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-text-secondary hover:bg-sc-elevated"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-sc-dim mt-1">Wallclock cap. The run is marked blocked if it can't finish in time.</p>
          </div>

          <div>
            <label className="text-xs text-sc-dim block mb-1">Prompt</label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={5}
              maxLength={10000}
              placeholder="Describe what you want the multi-agent run to accomplish."
              className="w-full bg-sc-surface border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright font-mono"
            />
            <div className="text-[11px] text-sc-meta mt-1">{prompt.length}/10000</div>
          </div>

          {error && (
            <div className="bg-red-500/10 border border-red-500/30 rounded px-3 py-2 text-sm text-red-300 flex items-start gap-2">
              <AlertCircle size={14} className="mt-0.5 shrink-0" /> {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-sc-border">
          <button onClick={onClose} className="px-3 py-1.5 text-sm text-sc-muted hover:text-sc-text-bright">Cancel</button>
          <button
            onClick={submit}
            disabled={submitting}
            className="bg-sc-accent hover:bg-sc-accent-hover disabled:opacity-50 text-white text-sm font-medium px-4 py-1.5 rounded inline-flex items-center gap-2"
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            Start Run
          </button>
        </div>
      </div>
    </div>
  )
}

function ModelRow({ label, value, onChange, models }: {
  label: string
  value: string
  onChange: (v: string) => void
  models: Array<{ name: string; tier: string; provider: string }>
}) {
  return (
    <div>
      <label className="text-xs text-sc-dim block mb-1">{label} model</label>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full bg-sc-surface border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
      >
        {models.length === 0 && <option value="">No models available - enable some in Models</option>}
        {models.map((m) => (
          <option key={m.name} value={m.name}>{m.name} ({m.tier} · {m.provider})</option>
        ))}
      </select>
    </div>
  )
}

// ───────────────────── Run detail view ─────────────────────

function RunDetailView({ runId, onBack, onRerun }: {
  runId: string
  onBack: () => void
  onRerun: (initial: LaunchInitial) => void
}) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ["multi-agent-run", runId],
    queryFn: () => apiFetch<RunDetail>(`/v1/multi-agents/runs/${runId}`),
    refetchInterval: (q) => {
      const status = (q.state.data as RunDetail | undefined)?.run.status
      if (!status) return 2000
      if (status === "complete" || status === "failed") return false
      return 2000
    },
  })

  const cancelMutation = useMutation({
    mutationFn: () => apiFetch<{ run_id: string }>(`/v1/multi-agents/runs/${runId}/cancel`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["multi-agent-run", runId] })
      qc.invalidateQueries({ queryKey: ["multi-agent-runs"] })
    },
  })

  if (isLoading || !data) {
    return (
      <div className="p-6 flex items-center justify-center text-sc-dim">
        <Loader2 className="animate-spin" /> <span className="ml-2 text-sm">Loading run…</span>
      </div>
    )
  }

  const { run, messages, totals } = data
  const cancellable = run.status === "running" || run.status === "verifying" || run.status === "revising" || run.status === "blocked"
  const phase = derivePhase(run, messages)

  return (
    <div className="p-6 space-y-4 max-w-5xl mx-auto">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="text-sc-muted hover:text-sc-text-bright inline-flex items-center gap-1 text-sm">
          <ArrowLeft size={14} /> Back
        </button>
      </div>

      <div className="border border-sc-border rounded-lg p-4 bg-sc-surface/30">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-medium text-white">{run.tier === "two_agent" ? "2-Agent Run" : "3-Agent Run"}</h2>
            {statusBadge(run.status)}
            {run.revision_count > 0 && (
              <span className="text-[11px] text-orange-300 border border-orange-500/30 bg-orange-500/10 px-1.5 py-0.5 rounded">
                {run.revision_count} revision{run.revision_count === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => onRerun({
                tier: run.tier,
                prompt: run.user_prompt,
                orchestrator_model: run.orchestrator_model,
                planner_model: run.planner_model ?? "",
                builder_model: run.builder_model,
                max_duration_seconds: run.max_duration_seconds,
              })}
              className="text-xs text-sc-muted hover:text-sc-text-bright border border-sc-border hover:bg-sc-elevated rounded px-2 py-1 inline-flex items-center gap-1"
            >
              <RotateCcw size={12} /> Re-run
            </button>
            {cancellable && (
              <button
                onClick={() => cancelMutation.mutate()}
                disabled={cancelMutation.isPending}
                className="text-xs text-red-300 hover:text-red-200 border border-red-500/30 hover:bg-red-500/10 rounded px-2 py-1 inline-flex items-center gap-1"
              >
                <X size={12} /> Cancel
              </button>
            )}
          </div>
        </div>

        {/* Live phase + topology: what the run is doing right now. */}
        <div className="mb-4 space-y-2">
          <PhaseStrip phase={phase} status={run.status} />
          <div className="rounded-lg border border-sc-border bg-sc-bg/40">
            <TopologyGraph tier={run.tier} activeRole={phase.activeRole} />
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <KV k="Started" v={new Date(run.started_at).toLocaleString()} />
          <KV k="Duration" v={formatDuration(run.started_at, run.completed_at)} />
          <KV k="Cost" v={`$${Number(totals.cost_usd).toFixed(4)}`} />
          <KV k="Tokens" v={`${totals.tokens_in.toLocaleString()} in / ${totals.tokens_out.toLocaleString()} out`} />
          <KV k="Orchestrator" v={run.orchestrator_model} mono />
          {run.planner_model && <KV k="Planner" v={run.planner_model} mono />}
          <KV k="Builder" v={run.builder_model} mono />
          <KV k="Cap" v={`${Math.round(run.max_duration_seconds / 60)} min`} />
        </div>

        <div className="mt-4">
          <div className="text-xs text-sc-dim mb-1">User prompt</div>
          <div className="bg-sc-bg border border-sc-border rounded px-3 py-2 text-sm text-sc-text-bright whitespace-pre-wrap">{run.user_prompt}</div>
        </div>

        {run.error && (
          <div className="mt-3 bg-red-500/10 border border-red-500/30 rounded px-3 py-2 text-sm text-red-300 flex items-start gap-2">
            <AlertCircle size={14} className="mt-0.5 shrink-0" /> {run.error}
          </div>
        )}

        {run.final_output && (
          <div className="mt-3">
            <div className="text-xs text-emerald-400 mb-1 flex items-center gap-1"><Check size={12} /> Final output</div>
            <div className="bg-emerald-500/5 border border-emerald-500/30 rounded px-3 py-2 text-sm text-sc-text-strong whitespace-pre-wrap">{run.final_output}</div>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <div className="text-xs text-sc-dim">Timeline ({messages.length} message{messages.length === 1 ? "" : "s"})</div>
          {messages.length > 0 && (
            <div className="text-xs text-sc-dim inline-flex items-center gap-1">
              <Coins size={11} /> ${Number(totals.cost_usd).toFixed(4)}
            </div>
          )}
        </div>
        {messages.length === 0 && (
          <div className="border border-sc-border rounded-lg p-6 text-center text-sc-dim text-sm">
            Waiting for the first turn…
          </div>
        )}
        {messages.map((m) => (
          <MessageRow key={m.id} message={m} />
        ))}
      </div>
    </div>
  )
}

function KV({ k, v, mono = false }: { k: string; v: string; mono?: boolean }) {
  return (
    <div>
      <div className="text-sc-dim">{k}</div>
      <div className={`text-sc-text-bright ${mono ? "font-mono text-[11px]" : ""}`}>{v}</div>
    </div>
  )
}

function MessageRow({ message }: { message: RunMessage }) {
  const accent = ROLE_ACCENT[message.role]
  const isInbound = message.direction === "inbound"
  return (
    <div className={`border border-sc-border rounded-lg p-3 ${accent.bg} ring-1 ${accent.ring}`}>
      <div className="flex items-center justify-between mb-2 text-xs">
        <div className="flex items-center gap-2">
          <span className={`font-medium ${accent.text}`}>{accent.label}</span>
          <span className="text-sc-dim">·</span>
          <span className="text-sc-muted">{isInbound ? "← inbound" : "→ outbound"}</span>
          <span className="text-sc-dim">·</span>
          <span className="text-sc-dim font-mono text-[10px]">{message.model_used}</span>
        </div>
        <div className="text-sc-dim text-[11px]">
          {message.tokens_in > 0 || message.tokens_out > 0
            ? `${message.tokens_in}/${message.tokens_out} tok · $${Number(message.cost_usd).toFixed(4)}`
            : new Date(message.created_at).toLocaleTimeString()}
        </div>
      </div>
      <div className="text-sm text-sc-text-bright whitespace-pre-wrap font-mono text-[12px]">{message.content}</div>
    </div>
  )
}
