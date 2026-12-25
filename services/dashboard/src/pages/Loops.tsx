/**
 * Loops — SandCastles' home for "loop engineering" (the 2026 pattern where,
 * instead of prompting an agent turn-by-turn, you set a goal + a heartbeat
 * and it runs itself until the goal is met or a stop rule fires).
 *
 * A "loop" here is a goal-oriented recurring agent run. Under the hood it's
 * backed by the real scheduling engine (/v1/schedules): the schedule is the
 * heartbeat, the prompt is the action, and the assistant/agent is the worker.
 * This page is the friendly, goal-first front end over that engine.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Repeat, Target, Clock, CalendarClock, Webhook, CheckCircle2, Ban,
  Sparkles, Loader2, Play, Pause, Trash2, Plus, ArrowRight, Zap, Bot, Plug,
  ShieldCheck, Bell,
} from "../components/lucide"

// The row shape comes from the shared schedules contract (type-only import,
// erased at build) - previously a hand-rolled subset that could drift.
import type { ScheduleRowT as LoopRow } from "@contracts/schedules"

// ── tiny cron → plain English for the common presets (falls back to raw) ──
function cadenceEnglish(cron: string): string {
  const map: Record<string, string> = {
    "* * * * *": "every minute",
    "*/5 * * * *": "every 5 minutes",
    "*/10 * * * *": "every 10 minutes",
    "*/15 * * * *": "every 15 minutes",
    "*/30 * * * *": "every 30 minutes",
    "0 * * * *": "every hour",
    "0 8 * * *": "every day at 8 AM",
    "0 9 * * *": "every day at 9 AM",
    "0 7 * * *": "every day at 7 AM",
    "0 12 * * *": "every day at noon",
    "0 17 * * 5": "Fridays at 5 PM",
    "0 9 * * 1": "Mondays at 9 AM",
    "0 8 * * 1-5": "weekdays at 8 AM",
    "0 0 1 * *": "the 1st of each month",
  }
  return map[cron.trim()] ?? `on schedule (${cron})`
}

function fmtNext(iso: string | null): string {
  if (!iso) return "—"
  const d = new Date(iso)
  const ms = d.getTime() - Date.now()
  if (ms < 0) return "due now"
  const mins = Math.round(ms / 60000)
  if (mins < 60) return `in ${mins}m`
  const hrs = Math.round(mins / 60)
  if (hrs < 24) return `in ${hrs}h`
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) + ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
}

const LOOP_KINDS = [
  { icon: Clock, tone: "text-emerald-400", bg: "bg-emerald-500/10", name: "Heartbeat", blurb: "Wakes on a short interval to keep an eye on something — a queue, a feed, a signal. Best for monitoring." },
  { icon: CalendarClock, tone: "text-sky-400", bg: "bg-sky-500/10", name: "Cron", blurb: "Runs at set times for routine work — a morning digest, a nightly review, a weekly report." },
  { icon: Webhook, tone: "text-amber-400", bg: "bg-amber-500/10", name: "Hook", blurb: "Fires once when something happens — a new file lands, a run fails, a message arrives." },
  { icon: Target, tone: "text-fuchsia-400", bg: "bg-fuchsia-500/10", name: "Goal", blurb: "Keeps iterating until a success check passes — research a topic, refine a draft, clear a backlog." },
]

const ANATOMY = [
  { icon: Target, name: "Goal", text: "What “done” looks like — the outcome you actually want." },
  { icon: Clock, name: "Heartbeat", text: "How often it wakes up and does the work (or which event triggers it)." },
  { icon: Bot, name: "Action", text: "What it does each beat — an assistant, an agent, a workflow, tools." },
  { icon: CheckCircle2, name: "Success check", text: "How it knows it's finished, or that it found something worth surfacing." },
  { icon: Ban, name: "Stop rules", text: "Guardrails so it never runs away — iteration caps, budget limits, your say-so." },
]

const INGREDIENTS = [
  { icon: CalendarClock, name: "Scheduled Tasks", text: "the heartbeat — recurring triggers that surface work" },
  { icon: Bot, name: "Agents & Multi-Agents", text: "the workers with fresh context each run" },
  { icon: Repeat, name: "Workflows", text: "the multi-step actions a loop can drive" },
  { icon: Bell, name: "KAIROS", text: "the watcher that spots problems and reacts" },
  { icon: Plug, name: "MCP & Connections", text: "the tools that let a loop reach the outside world" },
  { icon: ShieldCheck, name: "Wallet Guard", text: "the budget cap that keeps a runaway loop cheap" },
]

// Curated, SandCastles-specific starter loops. Each prefills the composer.
const TEMPLATES: Array<{ title: string; kind: string; desc: string; prompt: string }> = [
  { title: "Job hunt on autopilot", kind: "Cron", desc: "Scan feeds, score new roles, surface the best.",
    prompt: "Every weekday at 8am, scan my job feeds with Headhunter, score any new roles against my profile, and give me the top 3 matches with why they fit." },
  { title: "Inbox triage", kind: "Cron", desc: "A morning brief of what needs you.",
    prompt: "Every morning at 7am, summarize my unread emails, flag anything urgent or time-sensitive, and draft quick replies I can approve." },
  { title: "Cost guardrail", kind: "Heartbeat", desc: "Catch overspend before it happens.",
    prompt: "Every day at 9am, check my AI spend for the month and warn me if I'm on pace to exceed my budget, with the biggest cost drivers." },
  { title: "Workflow health watch", kind: "Heartbeat", desc: "Know the moment something breaks.",
    prompt: "Every hour, check my workflows for failed runs in the last hour and give me a short summary of anything that broke and why." },
  { title: "Portfolio momentum", kind: "Cron", desc: "Keep your projects moving.",
    prompt: "Every Monday at 9am, review my GitHub projects, note what changed last week, and suggest the single highest-leverage thing to do next." },
  { title: "Morning research digest", kind: "Cron", desc: "Stay current, hands-free.",
    prompt: "Every morning at 7:30am, research the latest developments in AI agents and give me a 3-bullet digest with links." },
]

export default function Loops() {
  const qc = useQueryClient()
  const [desc, setDesc] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<string | null>(null)
  // Recurring (time-based schedule) vs Goal (run-until-done agent) loop.
  const [mode, setMode] = useState<"recurring" | "goal">("recurring")
  const [goalText, setGoalText] = useState("")
  const [agentSlug, setAgentSlug] = useState("")
  const [maxTurns, setMaxTurns] = useState(10)
  const [budget, setBudget] = useState(2)

  const { data, isLoading } = useQuery({
    queryKey: ["loops"],
    queryFn: () => apiFetch<{ schedules: LoopRow[] }>("/v1/schedules"),
  })
  const loops = data?.schedules ?? []

  // Agents are the goal-loop engine: each run enforces a turn cap +
  // dollar budget and stops when the goal is met.
  const { data: agentsData } = useQuery({
    queryKey: ["loops-agents"],
    queryFn: () => apiFetch<{ agents: Array<{ slug: string; name: string; is_template: boolean; enabled: boolean }> }>("/v1/agents"),
  })
  const agents = (agentsData?.agents ?? []).filter((a) => a.enabled)
  const effectiveAgent = agentSlug || agents[0]?.slug || ""

  const refetch = () => qc.invalidateQueries({ queryKey: ["loops"] })

  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiFetch(`/v1/schedules/${id}/${enabled ? "disable" : "enable"}`, { method: "POST" }),
    onSuccess: refetch,
  })
  const [ranId, setRanId] = useState<string | null>(null)
  const runNow = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/schedules/${id}/run-now`, { method: "POST" }),
    onSuccess: (_d, id) => { setRanId(id); setTimeout(() => setRanId((c) => (c === id ? null : c)), 2500) },
  })
  const del = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/schedules/${id}`, { method: "DELETE" }),
    onSuccess: refetch,
  })

  const startLoop = async (text: string) => {
    const trimmed = text.trim()
    if (!trimmed || busy) return
    setBusy(true); setError(null); setCreated(null)
    try {
      const gen = await apiFetch<{ draft: { name: string; description: string; cron: string; timezone: string; prompt: string }; cron_valid: boolean; cron_error: string | null }>(
        "/v1/schedules/generate-from-prompt",
        { method: "POST", body: JSON.stringify({ description: trimmed }) },
      )
      if (!gen.cron_valid) {
        setError(`Couldn't work out when this should run (${gen.cron_error ?? "invalid timing"}). Add a clearer cadence like "every weekday at 8am".`)
        return
      }
      await apiFetch("/v1/schedules", {
        method: "POST",
        body: JSON.stringify({
          name: gen.draft.name,
          description: gen.draft.description || undefined,
          cron: gen.draft.cron,
          timezone: gen.draft.timezone,
          prompt: gen.draft.prompt,
          enabled: true,
        }),
      })
      setCreated(`${gen.draft.name} — runs ${cadenceEnglish(gen.draft.cron)}.`)
      setDesc("")
      refetch()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  // Goal loop → launch a real agent run with hard-enforced turn + cost
  // caps (POST /v1/agents/:slug/runs). It stops itself at the goal or a
  // cap, whichever comes first.
  const startGoalLoop = async () => {
    const g = goalText.trim()
    if (!g || !effectiveAgent || busy) return
    setBusy(true); setError(null); setCreated(null)
    try {
      await apiFetch(`/v1/agents/${effectiveAgent}/runs`, {
        method: "POST",
        body: JSON.stringify({ goal: g, max_iterations: maxTurns, max_cost_usd: budget }),
      })
      setCreated(`Goal loop running — up to ${maxTurns} turns, capped at $${budget.toFixed(2)}. Watch it live in Agents.`)
      setGoalText("")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="max-w-5xl space-y-10 pb-16">
      {/* ── Hero — plain English, no jargon ───────────────────────────── */}
      <section className="relative overflow-hidden rounded-2xl border border-sc-border bg-gradient-to-br from-sc-accent-strong/15 via-sc-surface to-sc-surface p-6 sm:p-8">
        <div className="flex items-center gap-2 mb-3">
          <span className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-sc-accent/15 text-sc-accent"><Repeat size={20} /></span>
          <span className="text-[11px] uppercase tracking-widest text-sc-accent font-semibold">New</span>
        </div>
        <h1 className="text-3xl sm:text-4xl font-bold text-white mb-3">Loops</h1>
        <p className="text-base sm:text-lg text-sc-text leading-relaxed max-w-3xl">
          <span className="text-white font-semibold">Put SandCastles on autopilot.</span> Normally you ask it
          to do something and wait for the answer. A <span className="text-sc-accent font-medium">loop</span> flips
          that around: you set a goal and how often it should check in, and SandCastles keeps working on it by
          itself — quietly, in the background — and only comes back to you when there's something worth your
          attention.
        </p>
        <p className="text-sm text-sc-muted leading-relaxed max-w-3xl mt-3">
          Think of it as a tireless assistant that scans your job feeds every morning, watches your spending,
          keeps your projects moving, and taps you on the shoulder only when it matters — no babysitting, no
          re-typing the same request every day.
        </p>
        <div className="flex flex-wrap gap-2 mt-5">
          <a href="#start" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover">
            <Plus size={15} /> Start a loop
          </a>
          <a href="#your-loops" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm bg-sc-elevated text-sc-text-bright hover:bg-sc-border-strong">
            See your loops <ArrowRight size={14} />
          </a>
        </div>
      </section>

      {/* ── What is a loop ────────────────────────────────────────────── */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">What's a loop, really?</h2>
        <p className="text-sm text-sc-muted leading-relaxed max-w-3xl">
          In 2026 the biggest shift in working with AI is <span className="text-sc-text font-medium">loop engineering</span>:
          instead of prompting an agent turn-by-turn, you design a loop that prompts it for you. Each beat, the
          agent reasons, takes an action, checks the result, and decides what to do next — over and over — until
          the goal is met or a stop rule fires. The recurring trigger is the heartbeat that surfaces work without
          you asking; everything else reacts to what it finds.
        </p>
      </section>

      {/* ── The four kinds of loops ───────────────────────────────────── */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Four kinds of loops</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {LOOP_KINDS.map((k) => (
            <div key={k.name} className="p-4 rounded-xl border border-sc-border bg-sc-surface">
              <span className={`inline-flex items-center justify-center w-9 h-9 rounded-lg mb-3 ${k.bg} ${k.tone}`}><k.icon size={18} /></span>
              <div className="text-sm font-semibold text-white mb-1">{k.name}</div>
              <p className="text-xs text-sc-dim leading-relaxed">{k.blurb}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ── Anatomy ───────────────────────────────────────────────────── */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Anatomy of a good loop</h2>
        <p className="text-sm text-sc-muted max-w-3xl">Every loop worth running has five parts. Get these right and it runs itself safely.</p>
        <div className="rounded-xl border border-sc-border bg-sc-surface divide-y divide-sc-border/70">
          {ANATOMY.map((a, i) => (
            <div key={a.name} className="flex items-start gap-3 p-4">
              <span className="shrink-0 w-6 h-6 rounded-full bg-sc-elevated text-sc-accent text-xs font-bold flex items-center justify-center">{i + 1}</span>
              <a.icon size={16} className="shrink-0 mt-0.5 text-sc-muted" />
              <div>
                <div className="text-sm font-medium text-sc-text-bright">{a.name}</div>
                <p className="text-xs text-sc-dim leading-relaxed">{a.text}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* ── Why it fits SandCastles ───────────────────────────────────── */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">Why loops fit SandCastles</h2>
        <p className="text-sm text-sc-muted max-w-3xl">You already have every ingredient — loops just tie them into one goal you set once and forget.</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {INGREDIENTS.map((g) => (
            <div key={g.name} className="flex items-start gap-3 p-3 rounded-lg border border-sc-border bg-sc-surface">
              <g.icon size={16} className="shrink-0 mt-0.5 text-sc-accent" />
              <div>
                <div className="text-sm font-medium text-sc-text-bright">{g.name}</div>
                <p className="text-xs text-sc-dim">{g.text}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* ── Start a loop (functional) ─────────────────────────────────── */}
      <section id="start" className="space-y-3 scroll-mt-6">
        <h2 className="text-lg font-semibold text-white">Start a loop</h2>

        {/* Recurring (heartbeat/cron schedule) vs Goal (run-until-done agent) */}
        <div className="inline-flex rounded-lg border border-sc-border bg-sc-surface p-0.5 text-xs">
          <button onClick={() => { setMode("recurring"); setError(null); setCreated(null) }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-colors ${mode === "recurring" ? "bg-sc-accent text-white" : "text-sc-muted hover:text-sc-text"}`}>
            <Repeat size={13} /> Recurring
          </button>
          <button onClick={() => { setMode("goal"); setError(null); setCreated(null) }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-colors ${mode === "goal" ? "bg-sc-accent text-white" : "text-sc-muted hover:text-sc-text"}`}>
            <Target size={13} /> Goal
          </button>
        </div>

        {mode === "recurring" ? (
          <>
            <p className="text-sm text-sc-muted max-w-3xl">Describe what you want and how often, in plain English. SandCastles works out the schedule and runs it on a heartbeat until you turn it off.</p>
            <div className="rounded-xl border border-sc-border bg-sc-surface p-4">
              <textarea
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                rows={3}
                disabled={busy}
                onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") startLoop(desc) }}
                placeholder="e.g. Every weekday at 8am, scan my job feeds, score new roles against my profile, and send me the top 3."
                className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright disabled:opacity-50"
              />
              {error && <div className="mt-2 px-2 py-1.5 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded">{error}</div>}
              {created && (
                <div className="mt-2 flex items-center gap-2 px-2 py-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded">
                  <CheckCircle2 size={13} /> Loop started — {created}
                </div>
              )}
              <div className="flex items-center justify-between gap-2 mt-3">
                <span className="text-[11px] text-sc-meta">Runs on the scheduler under your global budget guard. Pause or delete any time.</span>
                <button
                  onClick={() => startLoop(desc)}
                  disabled={!desc.trim() || busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0"
                >
                  {busy ? <><Loader2 size={14} className="animate-spin" /> Starting…</> : <><Sparkles size={14} /> Start loop</>}
                </button>
              </div>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-sc-muted max-w-3xl">Give it a goal and a hard limit. A goal loop runs an agent that reasons, acts, and checks its own work — iterating until the goal is met or it hits your turn cap or dollar budget, then it stops on its own.</p>
            <div className="rounded-xl border border-sc-border bg-sc-surface p-4 space-y-3">
              <textarea
                value={goalText}
                onChange={(e) => setGoalText(e.target.value)}
                rows={2}
                disabled={busy}
                onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") startGoalLoop() }}
                placeholder="e.g. Get the homepage Lighthouse performance score to 90 or above."
                className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright disabled:opacity-50"
              />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="text-[11px] text-sc-dim">
                  Run with
                  <select
                    value={effectiveAgent}
                    onChange={(e) => setAgentSlug(e.target.value)}
                    disabled={busy || agents.length === 0}
                    className="mt-1 w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50"
                  >
                    {agents.length === 0 ? <option value="">No agents yet</option> : agents.map((a) => <option key={a.slug} value={a.slug}>{a.name}</option>)}
                  </select>
                </label>
                <label className="text-[11px] text-sc-dim">
                  Stop after (turns)
                  <input type="number" min={1} max={100} value={maxTurns} disabled={busy}
                    onChange={(e) => setMaxTurns(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
                    className="mt-1 w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50" />
                </label>
                <label className="text-[11px] text-sc-dim">
                  Budget cap ($)
                  <input type="number" min={0.5} step={0.5} value={budget} disabled={busy}
                    onChange={(e) => setBudget(Math.max(0.5, Number(e.target.value) || 0.5))}
                    className="mt-1 w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50" />
                </label>
              </div>
              {error && <div className="px-2 py-1.5 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded">{error}</div>}
              {created && (
                <div className="flex items-center gap-2 px-2 py-1.5 text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded">
                  <CheckCircle2 size={13} /> {created} <a href="/agents" className="underline inline-flex items-center gap-0.5">Open Agents <ArrowRight size={10} /></a>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-sc-meta">Hard-enforced: it stops at the goal, the turn cap, or the dollar cap — whichever comes first.</span>
                <button
                  onClick={startGoalLoop}
                  disabled={!goalText.trim() || !effectiveAgent || busy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0"
                >
                  {busy ? <><Loader2 size={14} className="animate-spin" /> Starting…</> : <><Target size={14} /> Start goal loop</>}
                </button>
              </div>
              {agents.length === 0 && <p className="text-[11px] text-sc-meta">No agents available yet — create one in <a href="/agents" className="text-sc-accent hover:underline">Agents</a> first, then goal loops can run it.</p>}
            </div>
          </>
        )}

        {/* Templates */}
        <div className="text-[11px] uppercase tracking-wide text-sc-dim mt-2">Or start from a template</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {TEMPLATES.map((t) => (
            <button
              key={t.title}
              onClick={() => { setMode("recurring"); setDesc(t.prompt); setCreated(null); setError(null); document.getElementById("start")?.scrollIntoView({ behavior: "smooth", block: "start" }) }}
              className="text-left p-3 rounded-lg border border-sc-border bg-sc-surface hover:border-sc-accent-hover/60 hover:bg-sc-elevated transition-colors group"
            >
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm font-medium text-white">{t.title}</span>
                <span className="text-[9px] uppercase tracking-wide text-sc-meta border border-sc-border rounded px-1.5 py-0.5">{t.kind}</span>
              </div>
              <p className="text-xs text-sc-dim leading-relaxed">{t.desc}</p>
              <span className="mt-2 inline-flex items-center gap-1 text-[11px] text-sc-accent opacity-0 group-hover:opacity-100 transition-opacity">Use this <ArrowRight size={11} /></span>
            </button>
          ))}
        </div>
      </section>

      {/* ── Your loops (functional list) ──────────────────────────────── */}
      <section id="your-loops" className="space-y-3 scroll-mt-6">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white">Your loops</h2>
          <a href="/schedules" className="text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1">Advanced (Scheduled Tasks) <ArrowRight size={12} /></a>
        </div>
        {isLoading ? (
          <div className="flex items-center justify-center h-24 text-sc-dim"><Loader2 size={20} className="animate-spin" /></div>
        ) : loops.length === 0 ? (
          <div className="p-10 rounded-xl border border-dashed border-sc-border bg-sc-surface text-center">
            <Repeat size={28} className="mx-auto mb-3 text-sc-meta" />
            <div className="text-sm font-medium text-white mb-1">No loops running yet</div>
            <p className="text-xs text-sc-dim">Start one above and SandCastles will take it from here.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {loops.map((l) => (
              <div key={l.id} className={`p-4 rounded-xl border bg-sc-surface ${l.enabled ? "border-sc-border" : "border-sc-border/50 opacity-70"}`}>
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${l.enabled ? "bg-emerald-400" : "bg-sc-meta"}`} />
                      <h3 className="text-sm font-semibold text-white truncate">{l.name}</h3>
                    </div>
                    <div className="text-xs text-sc-dim mt-0.5 flex items-center gap-1.5 flex-wrap">
                      <Clock size={11} /> {cadenceEnglish(l.cron)}
                      <span className="text-sc-meta">·</span>
                      <span>next {fmtNext(l.next_run_at)}</span>
                      {l.run_count > 0 && <><span className="text-sc-meta">·</span><span>{l.run_count} run{l.run_count === 1 ? "" : "s"}</span></>}
                    </div>
                  </div>
                </div>
                {l.prompt && <p className="text-xs text-sc-muted line-clamp-2 mb-3">{l.prompt}</p>}
                <div className="flex items-center gap-1.5">
                  <button onClick={() => toggle.mutate({ id: l.id, enabled: l.enabled })}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">
                    {l.enabled ? <><Pause size={12} /> Pause</> : <><Play size={12} /> Resume</>}
                  </button>
                  <button onClick={() => runNow.mutate(l.id)} disabled={runNow.isPending && runNow.variables === l.id}
                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs ${ranId === l.id ? "bg-emerald-500/20 text-emerald-400" : "bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright"}`} title="Run once now">
                    {ranId === l.id ? <><CheckCircle2 size={12} /> Triggered</> : runNow.isPending && runNow.variables === l.id ? <><Zap size={12} /> Starting…</> : <><Zap size={12} /> Run now</>}
                  </button>
                  <button onClick={() => { if (confirm(`Delete loop "${l.name}"?`)) del.mutate(l.id) }}
                    className="ml-auto p-1.5 rounded-lg text-sc-meta hover:text-red-400 hover:bg-sc-elevated" title="Delete loop">
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── Guardrails footnote ───────────────────────────────────────── */}
      <section className="rounded-xl border border-sc-border bg-sc-surface p-4 flex items-start gap-3">
        <ShieldCheck size={18} className="shrink-0 text-emerald-400 mt-0.5" />
        <p className="text-xs text-sc-dim leading-relaxed">
          <span className="text-sc-text font-medium">Loops are kept on a leash.</span> Recurring loops run on the
          scheduler under your global Wallet Guard budget. Goal loops go further — each one enforces a hard turn
          cap and a dollar budget and stops the moment the goal is met or a limit is hit. Any loop can be paused,
          stopped, or deleted instantly. The whole point is that they help without ever running away.
        </p>
      </section>
    </div>
  )
}
