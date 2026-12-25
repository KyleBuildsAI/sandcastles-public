/**
 * Deep Thought - the category for the questions that actually matter.
 *
 * A session takes one personal, high-stakes question and reasons about
 * it for AT LEAST the chosen minimum: the engine (api
 * lib/deep-thought/engine.ts) runs understand -> explore ->
 * critique/deepen rounds - with read-only research tools - and once the
 * minimum is met a referee verdict decides each round whether the
 * thinking has converged or must continue (hard cap 2x the minimum).
 * Every pass is journaled with its model, reasoning effort, duration,
 * tokens, and cost, so the Technical specifications panel can show
 * exactly what the session did. The final answer is deliberately
 * book-like: substantial prose you can read in one sitting.
 *
 * The page has three states: composer (no active session selected),
 * live view (watch it think: phase, rounds, journal), and the reading
 * view (the finished answer, set in serif type, with read-aloud).
 * Sessions are archived, never deleted.
 */
import { useMemo, useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Archive, ArchiveRestore, ArrowLeft, BookOpen, Brain, Check, ChevronDown, ChevronRight,
  Hourglass, Loader2, RotateCcw, SlidersHorizontal, Sparkles, X,
} from "../components/lucide"
import { getSelectableModels } from "../lib/model-selection"
import { MicButton } from "../chat/voice/MicButton"
import { SpeakerButton } from "../chat/voice/SpeakerButton"
import { useVoiceSettings } from "../chat/voice/useVoiceSettings"

interface SessionListItem {
  id: string
  question: string
  status: string
  phase: string
  duration_minutes: number
  rounds_completed: number
  model: string | null
  tokens_used: number
  cost_usd: string | number | null
  stop_reason: string | null
  error: string | null
  created_at: string
  started_at: string | null
  completed_at: string | null
  archived_at: string | null
  journal_entries: number
}

interface JournalEntry {
  at: string
  phase: string
  kind: string
  title: string
  content: string
  duration_ms?: number
  tokens?: number
  model?: string
  effort?: string
  cost_usd?: number
  tool_calls?: number
}

interface SessionDetail extends Omit<SessionListItem, "journal_entries"> {
  journal: JournalEntry[]
  answer: string | null
  use_memory: boolean
  use_tools: boolean
  wrap_requested: boolean
}

const DURATIONS: Array<{ minutes: number; label: string; hint: string }> = [
  { minutes: 15, label: "15 min", hint: "a first pass, still a real one" },
  { minutes: 60, label: "1 hour", hint: "a real think" },
  { minutes: 120, label: "2 hours", hint: "the default" },
  { minutes: 240, label: "4 hours", hint: "a hard question" },
  { minutes: 480, label: "8 hours", hint: "overnight" },
]

const PHASES = ["understanding", "exploration", "deliberation", "composition"] as const
const PHASE_LABEL: Record<string, string> = {
  understanding: "Understanding the question",
  exploration: "Exploring angles",
  deliberation: "Deliberating",
  composition: "Writing the answer",
}

// Journal-entry kind -> chip tone. Research (tool calls), referee
// verdicts, and engine decisions get their own colors so the journal
// reads as a transcript of WHAT KIND of work happened, not a gray wall.
const KIND_TONE: Record<string, string> = {
  research: "text-sky-300",
  verdict: "text-amber-300",
  decision: "text-purple-300",
  critique: "text-red-300",
  deepening: "text-emerald-300",
}

const STOP_REASON_LABEL: Record<string, string> = {
  converged: "the referee judged the thinking converged",
  finish_requested: "you asked it to finish early",
  time_cap_reached: "the 2x hard cap was reached",
  stalled: "deliberation stalled and composed from what existed",
  cancelled: "cancelled before composition",
}

function isActive(status: string): boolean {
  return status === "thinking" || status === "composing"
}

function fmtDur(ms: number): string {
  if (ms <= 0) return "0s"
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function elapsedLabel(started: string | null): string {
  if (!started) return "not started"
  return fmtDur(Date.now() - new Date(started).getTime())
}

function minutesLabel(minutes: number): string {
  return minutes >= 60 ? `${minutes / 60}h` : `${minutes} min`
}

// ===== Process visual =====

/**
 * Inline SVG flow of the deliberation process. currentColor inheritance
 * keeps it theme-safe: muted strokes from the wrapper, accent elements
 * from nested text-sc-accent groups.
 */
function ProcessDiagram() {
  const box = "fill-none stroke-current"
  const label = { fontSize: 11, fontWeight: 600 } as const
  const sub = { fontSize: 9 } as const
  return (
    <div className="overflow-x-auto">
      <svg viewBox="0 0 960 190" width="960" height="190" className="text-sc-muted block">
        {/* Question */}
        <g>
          <rect x="8" y="60" width="110" height="52" rx="10" className={box} strokeWidth="1.2" />
          <text x="63" y="82" textAnchor="middle" fill="currentColor" style={label}>Your question</text>
          <text x="63" y="97" textAnchor="middle" fill="currentColor" style={sub} opacity="0.75">+ memory grounding</text>
        </g>
        <path d="M118 86 h26" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" />

        {/* Understand */}
        <g>
          <rect x="148" y="60" width="120" height="52" rx="10" className={box} strokeWidth="1.2" />
          <text x="208" y="82" textAnchor="middle" fill="currentColor" style={label}>1 · Understand</text>
          <text x="208" y="97" textAnchor="middle" fill="currentColor" style={sub} opacity="0.75">the question beneath</text>
        </g>
        <path d="M268 86 h26" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" />

        {/* Explore */}
        <g>
          <rect x="298" y="60" width="120" height="52" rx="10" className={box} strokeWidth="1.2" />
          <text x="358" y="82" textAnchor="middle" fill="currentColor" style={label}>2 · Explore x3</text>
          <text x="358" y="97" textAnchor="middle" fill="currentColor" style={sub} opacity="0.75">distinct vantage points</text>
        </g>
        <path d="M418 86 h26" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" />

        {/* Deliberation loop */}
        <g className="text-sc-accent">
          <rect x="448" y="46" width="190" height="80" rx="12" className={box} strokeWidth="1.6" />
          <text x="543" y="70" textAnchor="middle" fill="currentColor" style={label}>3 · Critique ⇄ Deepen</text>
          <text x="543" y="86" textAnchor="middle" fill="currentColor" style={sub} opacity="0.85">attack the thinking, rebuild it deeper</text>
          <text x="543" y="100" textAnchor="middle" fill="currentColor" style={sub} opacity="0.85">research tools: web · memory · code</text>
          <text x="543" y="114" textAnchor="middle" fill="currentColor" style={sub} opacity="0.85">round after round, max effort</text>
        </g>
        <path d="M638 86 h26" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" />

        {/* Referee gate */}
        <g className="text-sc-accent">
          <polygon points="724,52 788,86 724,120 660,86" className={box} strokeWidth="1.6" />
          <text x="724" y="80" textAnchor="middle" fill="currentColor" style={sub}>minimum met</text>
          <text x="724" y="92" textAnchor="middle" fill="currentColor" style={sub}>+ converged?</text>
        </g>
        {/* loop back: not yet -> more rounds */}
        <path d="M724 120 v34 H543 v-24" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" strokeDasharray="4 3" />
        <text x="640" y="166" textAnchor="middle" fill="currentColor" style={sub} opacity="0.75">not yet: keep thinking (hard cap 2x minimum)</text>
        <path d="M788 86 h26" className="stroke-current" strokeWidth="1.2" markerEnd="url(#dt-arrow)" fill="none" />

        {/* Compose */}
        <g>
          <rect x="818" y="60" width="134" height="52" rx="10" className={box} strokeWidth="1.2" />
          <text x="885" y="82" textAnchor="middle" fill="currentColor" style={label}>4 · Compose</text>
          <text x="885" y="97" textAnchor="middle" fill="currentColor" style={sub} opacity="0.75">900-1400 words, book prose</text>
        </g>

        <defs>
          <marker id="dt-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L8 4 L0 8 z" fill="currentColor" />
          </marker>
        </defs>
      </svg>
    </div>
  )
}

function HowItWorks() {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface/60">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center gap-2 px-4 py-3 text-left text-sm text-sc-text-bright"
      >
        <Brain size={15} className="text-sc-accent shrink-0" />
        How Deep Thought works
        <span className="ml-auto text-sc-dim">{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3">
          <ProcessDiagram />
          <div className="grid sm:grid-cols-3 gap-2 text-[11px] text-sc-muted">
            <div className="rounded-lg border border-sc-border/60 bg-sc-bg-raised/40 p-2.5">
              <div className="text-sc-text-bright font-medium mb-1">Minimum, not budget</div>
              It never composes before your minimum. Past it, a referee verdict ends each round only when
              more thinking would just restate what exists. Hard cap: twice the minimum.
            </div>
            <div className="rounded-lg border border-sc-border/60 bg-sc-bg-raised/40 p-2.5">
              <div className="text-sc-text-bright font-medium mb-1">Research while it thinks</div>
              The thinking passes can search the web, read pages, search your memory, and run code, so
              conclusions rest on verified specifics. Every lookup lands in the journal.
            </div>
            <div className="rounded-lg border border-sc-border/60 bg-sc-bg-raised/40 p-2.5">
              <div className="text-sc-text-bright font-medium mb-1">Best model, maximum effort</div>
              Auto picks the most capable healthy frontier model; every pass runs at the highest
              reasoning level available. The technical panel on each session shows exactly what ran.
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ===== Composer =====

function Composer({ onStarted }: { onStarted: (id: string) => void }) {
  const [question, setQuestion] = useState("")
  const [minutes, setMinutes] = useState(120)
  const [model, setModel] = useState("")
  const [useMemory, setUseMemory] = useState(true)
  const [useTools, setUseTools] = useState(true)
  const [dictation, setDictation] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { settings: voiceSettings } = useVoiceSettings()

  const { data: modelsData } = useQuery({
    queryKey: ["models-for-deep-thought"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  const models = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  const begin = async () => {
    if (busy || question.trim().length < 12) return
    setBusy(true)
    setError(null)
    try {
      const r = await apiFetch<{ id: string }>("/v1/deep-thought", {
        method: "POST",
        body: JSON.stringify({
          question: question.trim(),
          duration_minutes: minutes,
          use_memory: useMemory,
          use_tools: useTools,
          ...(model ? { model } : {}),
        }),
      })
      setQuestion("")
      onStarted(r.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface p-4 sm:p-6 space-y-4">
      <div>
        <div className="flex items-center gap-2 mb-1">
          <Brain size={18} className="text-sc-accent" />
          <h2 className="text-base font-semibold text-white">Ask a question that matters</h2>
        </div>
        <p className="text-sm sm:text-xs text-sc-muted">
          For the personal, deep questions a quick answer never satisfies. It reasons in rounds - researching
          with tools as it goes - for at least the minimum you choose, keeps thinking until its referee agrees
          the answer is earned, then writes one piece worth reading: substantial, but readable in a sitting.
        </p>
      </div>

      <div>
        <div className="flex items-start gap-2">
          <textarea
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="What is the question you keep circling back to? Type it, or dictate it with the mic."
            rows={4}
            className="w-full rounded-lg bg-sc-bg-raised border border-sc-border px-3 py-2.5 text-base sm:text-sm text-white placeholder:text-sc-dim focus:outline-none focus:border-sc-accent/60 resize-y"
          />
          <div className="pt-1.5 shrink-0">
            <MicButton
              language={voiceSettings.language}
              onTranscript={(text, isFinal) => { if (!isFinal) setDictation(text) }}
              onFinal={(text) => {
                setDictation("")
                const t = text.trim()
                if (t) setQuestion((q) => (q.trim() ? q.trimEnd() + " " : "") + t)
              }}
            />
          </div>
        </div>
        {dictation && <div className="mt-1 text-xs text-sc-dim italic">{dictation}…</div>}
      </div>

      <div>
        <div className="text-xs uppercase tracking-wide text-sc-meta mb-1.5">Minimum thinking time</div>
        <div className="flex flex-wrap gap-2">
          {DURATIONS.map((d) => (
            <button
              key={d.minutes}
              type="button"
              onClick={() => setMinutes(d.minutes)}
              className={`px-3 py-1.5 rounded-lg text-sm sm:text-xs border transition-colors ${
                minutes === d.minutes
                  ? "border-sc-accent bg-sc-accent/15 text-white"
                  : "border-sc-border text-sc-muted hover:text-white hover:border-sc-border-strong"
              }`}
              title={d.hint}
            >
              {d.label}
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-[11px] text-sc-dim">
          A floor, not a ceiling: it will not compose before this, and it keeps deliberating past it until the
          thinking converges (hard cap {minutesLabel(minutes * 2)}).
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <label className="flex items-center gap-2 text-sm sm:text-xs text-sc-muted cursor-pointer select-none">
          <input type="checkbox" checked={useMemory} onChange={(e) => setUseMemory(e.target.checked)} className="accent-[var(--color-sc-accent)]" />
          Ground it in what SandCastles knows about me
        </label>
        <label className="flex items-center gap-2 text-sm sm:text-xs text-sc-muted cursor-pointer select-none">
          <input type="checkbox" checked={useTools} onChange={(e) => setUseTools(e.target.checked)} className="accent-[var(--color-sc-accent)]" />
          Research with tools while it thinks (web, memory, code)
        </label>
        <label className="flex items-center gap-2 text-sm sm:text-xs text-sc-muted">
          Model
          <select
            value={model}
            onChange={(e) => setModel(e.target.value)}
            className="rounded-md bg-sc-bg-raised border border-sc-border px-2 py-1 text-sm sm:text-xs text-white"
          >
            <option value="">Auto (best available frontier)</option>
            {models.map((m) => (
              <option key={m.name} value={m.name}>{m.name}</option>
            ))}
          </select>
        </label>
      </div>

      {error && (
        <div className="text-sm sm:text-xs text-sc-error bg-sc-error/10 border border-sc-error/40 rounded-md px-3 py-2">{error}</div>
      )}

      <button
        onClick={begin}
        disabled={busy || question.trim().length < 12}
        className="flex items-center gap-2 px-4 py-2 rounded-lg bg-gradient-to-r from-sc-accent-strong to-sc-accent-hover text-white text-sm disabled:opacity-50 hover:brightness-110"
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Hourglass size={14} />}
        Begin thinking
      </button>
    </div>
  )
}

// ===== Technical specifications =====

function TechSpecs({ s }: { s: SessionDetail }) {
  const [open, setOpen] = useState(true)

  const stats = useMemo(() => {
    const passes = s.journal.filter((e) => e.model && e.kind !== "decision")
    const research = s.journal.filter((e) => e.kind === "research")
    const verdicts = s.journal.filter((e) => e.kind === "verdict")
    const effortMix: Record<string, number> = {}
    for (const p of passes) if (p.effort) effortMix[p.effort] = (effortMix[p.effort] ?? 0) + 1
    const models = [...new Set(passes.map((p) => p.model as string))]
    const modelTimeMs = s.journal.reduce((sum, e) => sum + (e.duration_ms ?? 0), 0)
    const endMs = s.completed_at ? new Date(s.completed_at).getTime() : Date.now()
    const wallMs = s.started_at ? endMs - new Date(s.started_at).getTime() : 0
    const phaseTime: Record<string, number> = {}
    for (const e of s.journal) phaseTime[e.phase] = (phaseTime[e.phase] ?? 0) + (e.duration_ms ?? 0)
    const researchByTool: Record<string, number> = {}
    for (const r of research) {
      const tool = r.title.replace(/^Research:\s*/, "").split(" ")[0] || "tool"
      researchByTool[tool] = (researchByTool[tool] ?? 0) + 1
    }
    return { passes, research, verdicts, effortMix, models, modelTimeMs, wallMs, phaseTime, researchByTool }
  }, [s])

  const rows: Array<[string, string]> = [
    ["Minimum asked", `${minutesLabel(s.duration_minutes)} (hard cap ${minutesLabel(s.duration_minutes * 2)})`],
    ["Actual thinking (wall clock)", fmtDur(stats.wallMs)],
    ["Model reasoning time", fmtDur(stats.modelTimeMs)],
    ["Model", stats.models.length > 0 ? stats.models.join(", ") : (s.model ?? "auto")],
    ["Reasoning effort", Object.entries(stats.effortMix).map(([k, v]) => `${v} pass${v === 1 ? "" : "es"} at ${k}`).join(", ") || "-"],
    ["Deliberation rounds", String(s.rounds_completed)],
    ["Research calls", stats.research.length > 0
      ? `${stats.research.length} (${Object.entries(stats.researchByTool).map(([k, v]) => `${k} x${v}`).join(", ")})`
      : (s.use_tools ? "0" : "tools disabled")],
    ["Referee verdicts", String(stats.verdicts.length)],
    ["Tokens", Number(s.tokens_used).toLocaleString()],
    ["Cost", s.cost_usd !== null ? `$${Number(s.cost_usd).toFixed(4)}` : "-"],
    ["Phase time", PHASES.filter((p) => stats.phaseTime[p]).map((p) => `${PHASE_LABEL[p].toLowerCase().split(" ")[0]} ${fmtDur(stats.phaseTime[p])}`).join(" · ") || "-"],
    ["Memory grounding", s.use_memory ? "on" : "off"],
  ]
  if (s.stop_reason) rows.push(["Stopped because", STOP_REASON_LABEL[s.stop_reason] ?? s.stop_reason])

  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface p-4 sm:p-5">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 text-left">
        <SlidersHorizontal size={13} className="text-sc-accent shrink-0" />
        <span className="text-xs uppercase tracking-wider text-sc-meta">Technical specifications</span>
        <span className="ml-auto text-sc-dim">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
      </button>
      {open && (
        <div className="mt-3 grid sm:grid-cols-2 gap-x-6 gap-y-1.5">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-3 text-xs border-b border-sc-border/40 py-1">
              <span className="text-sc-dim shrink-0">{k}</span>
              <span className="text-sc-text-secondary text-right break-words min-w-0">{v}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ===== Live view + reading view =====

function SessionView({ id, onBack }: { id: string; onBack: () => void }) {
  const qc = useQueryClient()
  const [openEntry, setOpenEntry] = useState<number | null>(null)
  const { settings: voiceSettings } = useVoiceSettings()

  const { data } = useQuery({
    queryKey: ["deep-thought-detail", id],
    queryFn: () => apiFetch<{ session: SessionDetail }>(`/v1/deep-thought/${id}`),
    refetchInterval: (q) => (q.state.data && isActive(q.state.data.session.status) ? 5000 : false),
  })
  const s = data?.session

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["deep-thought-detail", id] })
    qc.invalidateQueries({ queryKey: ["deep-thought-sessions"] })
  }
  const finishNow = useMutation({
    mutationFn: () => apiFetch(`/v1/deep-thought/${id}/finish`, { method: "POST" }),
    onSuccess: invalidate,
  })
  const cancel = useMutation({
    mutationFn: () => apiFetch(`/v1/deep-thought/${id}/cancel`, { method: "POST" }),
    onSuccess: invalidate,
  })
  const retry = useMutation({
    mutationFn: () => apiFetch(`/v1/deep-thought/${id}/retry`, { method: "POST" }),
    onSuccess: invalidate,
  })
  const archive = useMutation({
    mutationFn: () => apiFetch(`/v1/deep-thought/${id}/archive`, { method: "POST" }),
    onSuccess: invalidate,
  })
  const unarchive = useMutation({
    mutationFn: () => apiFetch(`/v1/deep-thought/${id}/unarchive`, { method: "POST" }),
    onSuccess: invalidate,
  })

  const paragraphs = useMemo(() => (s?.answer ? s.answer.split(/\n\s*\n/).filter((p) => p.trim()) : []), [s?.answer])

  if (!s) {
    return <div className="flex items-center justify-center h-64 text-sc-dim"><Loader2 size={22} className="animate-spin" /></div>
  }

  const active = isActive(s.status)
  const phaseIdx = Math.max(0, PHASES.indexOf(s.phase as typeof PHASES[number]))
  const minimumMs = s.duration_minutes * 60_000
  const elapsedMs = s.started_at ? Date.now() - new Date(s.started_at).getTime() : 0
  const pastMinimum = elapsedMs >= minimumMs
  const progressPct = Math.min(100, Math.round((elapsedMs / minimumMs) * 100))

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={onBack} className="p-1.5 shrink-0 text-sc-dim hover:text-white" aria-label="Back to sessions"><ArrowLeft size={18} /></button>
        <div className="flex-1 min-w-0" />
        {active && (
          <>
            <button
              onClick={() => finishNow.mutate()}
              disabled={finishNow.isPending || s.wrap_requested}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 whitespace-nowrap"
              title="Skip the remaining deliberation and write the answer from the thinking so far"
            >
              <BookOpen size={12} /> {s.wrap_requested ? "Wrapping up…" : "Finish now"}
            </button>
            <button
              onClick={() => cancel.mutate()}
              disabled={cancel.isPending}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-sc-border text-sc-muted hover:text-white whitespace-nowrap"
            >
              <X size={12} /> Cancel
            </button>
          </>
        )}
        {s.status === "error" && (
          <button
            onClick={() => retry.mutate()}
            disabled={retry.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover whitespace-nowrap"
          >
            <RotateCcw size={12} /> Retry
          </button>
        )}
        {/* Sessions are archived, never deleted - hours of deliberation
            are not one accidental tap away from oblivion. */}
        {!active && !s.archived_at && (
          <button
            onClick={() => archive.mutate()}
            disabled={archive.isPending}
            title="Move this session to the archive. Restorable any time; nothing is deleted."
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-sc-border text-sc-muted hover:text-white whitespace-nowrap"
          >
            <Archive size={12} /> Archive
          </button>
        )}
        {s.archived_at && (
          <button
            onClick={() => unarchive.mutate()}
            disabled={unarchive.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-sc-border text-sc-muted hover:text-white whitespace-nowrap"
          >
            <ArchiveRestore size={12} /> Restore from archive
          </button>
        )}
      </div>

      <div className="rounded-xl border border-sc-border bg-sc-surface p-4 sm:p-5">
        <div className="text-base sm:text-sm text-white leading-relaxed">{s.question}</div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-sc-meta">
          <span>{minutesLabel(s.duration_minutes)} minimum</span>
          <span>{s.rounds_completed} deliberation {s.rounds_completed === 1 ? "round" : "rounds"}</span>
          <span>{Number(s.tokens_used).toLocaleString()} tokens</span>
          <span>{s.model ?? "auto model"}</span>
          {s.use_memory && <span>memory-grounded</span>}
          {s.use_tools && <span>tools on</span>}
          {s.archived_at && <span className="text-amber-300">archived</span>}
        </div>
      </div>

      {active && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-4 sm:p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Loader2 size={16} className="animate-spin text-sc-accent" />
            <span className="text-sm text-white">{PHASE_LABEL[s.phase] ?? s.phase}</span>
            <span className="ml-auto text-xs text-sc-meta">{elapsedLabel(s.started_at)} elapsed</span>
          </div>
          <div className="h-1.5 rounded-full bg-sc-bg-raised overflow-hidden">
            <div className={`h-full transition-all ${pastMinimum ? "bg-emerald-500" : "bg-sc-accent"}`} style={{ width: `${progressPct}%` }} />
          </div>
          <div className="text-[11px] text-sc-dim">
            {pastMinimum
              ? `Minimum met - still deepening until the referee says the answer is earned (hard cap ${minutesLabel(s.duration_minutes * 2)}).`
              : `${fmtDur(elapsedMs)} of the ${minutesLabel(s.duration_minutes)} minimum.`}
          </div>
          <div className="flex flex-wrap items-center gap-1 text-[11px] text-sc-dim">
            {PHASES.map((p, i) => (
              <span key={p} className="flex items-center gap-1">
                {i > 0 && <span className="opacity-50">·</span>}
                <span className={i < phaseIdx ? "text-sc-muted line-through decoration-sc-dim/40" : i === phaseIdx ? "text-sc-accent" : ""}>
                  {PHASE_LABEL[p]}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {s.status === "error" && (
        <div className="rounded-xl border border-sc-error/40 bg-sc-error/10 p-4 text-sm sm:text-xs text-sc-error">
          {s.error ?? "The session failed."} The journal below is preserved; Retry resumes from it.
        </div>
      )}
      {s.status === "cancelled" && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-4 text-sm sm:text-xs text-sc-muted">
          Cancelled before composition. The journal below shows how far it got.
        </div>
      )}

      {s.answer && (
        <div className="rounded-xl border border-sc-border bg-sc-surface px-5 py-6 sm:px-8 sm:py-8">
          <div className="flex items-center gap-2 mb-5 text-sc-meta text-xs uppercase tracking-wider">
            <BookOpen size={14} /> The answer
            <div className="ml-auto flex items-center gap-1 normal-case tracking-normal">
              <SpeakerButton speakerId={`deep-thought-${s.id}`} text={s.answer.replace(/^##\s+/gm, "")} settings={voiceSettings} small />
              <button
                onClick={() => navigator.clipboard.writeText(s.answer ?? "")}
                className="text-xs text-sc-dim hover:text-white flex items-center gap-1 px-1.5 py-1"
              >
                <Check size={12} /> Copy
              </button>
            </div>
          </div>
          <div
            className="max-w-[66ch] mx-auto text-sc-text-bright"
            style={{ fontFamily: "Georgia, 'Iowan Old Style', 'Times New Roman', serif", fontSize: "1.075rem", lineHeight: 1.75 }}
          >
            {paragraphs.map((p, i) => {
              // '## ' lines are mini-chapter titles - the composition
              // prompt asks for one per line of thought, so the answer
              // reads like a small book instead of one undifferentiated
              // wall of prose.
              if (p.startsWith("## ")) {
                return (
                  <h3 key={i} className={`${i === 0 ? "" : "mt-9"} mb-1 text-white font-semibold`} style={{ fontSize: "1.2rem", letterSpacing: "0.01em" }}>
                    {p.slice(3).trim()}
                  </h3>
                )
              }
              return <p key={i} className={i === 0 ? "" : "mt-5"}>{p}</p>
            })}
          </div>
        </div>
      )}

      <TechSpecs s={s} />

      {s.journal.length > 0 && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-4 sm:p-5">
          <div className="text-xs uppercase tracking-wider text-sc-meta mb-3 flex items-center gap-2">
            <Sparkles size={13} /> The thinking journal
            <span className="normal-case tracking-normal text-sc-dim">({s.journal.length} entries)</span>
          </div>
          <div className="space-y-2">
            {s.journal.map((e, i) => (
              <div key={i} className="rounded-lg border border-sc-border/60 bg-sc-bg-raised/40">
                <button
                  onClick={() => setOpenEntry(openEntry === i ? null : i)}
                  className="w-full flex items-center gap-2 px-3 py-2 text-left"
                >
                  <span className="text-sm sm:text-xs text-white min-w-0 truncate">{e.title}</span>
                  <span className={`text-[10px] uppercase tracking-wide shrink-0 ${KIND_TONE[e.kind] ?? "text-sc-dim"}`}>{e.kind}</span>
                  <span className="ml-auto text-[10px] text-sc-dim whitespace-nowrap shrink-0">
                    {e.duration_ms ? fmtDur(e.duration_ms) : ""}
                  </span>
                </button>
                {openEntry === i && (
                  <div className="px-3 pb-3 border-t border-sc-border/40 pt-2">
                    {(e.model || e.effort || e.tokens) && (
                      <div className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-sc-dim">
                        {e.model && <span>model: <span className="text-sc-muted">{e.model}</span></span>}
                        {e.effort && <span>effort: <span className="text-sc-muted">{e.effort}</span></span>}
                        {typeof e.tokens === "number" && e.tokens > 0 && <span>{e.tokens.toLocaleString()} tokens</span>}
                        {typeof e.cost_usd === "number" && e.cost_usd > 0 && <span>${e.cost_usd.toFixed(4)}</span>}
                        {typeof e.tool_calls === "number" && e.tool_calls > 0 && <span>{e.tool_calls} tool call{e.tool_calls === 1 ? "" : "s"}</span>}
                      </div>
                    )}
                    <div className="text-sm sm:text-[13px] text-sc-text-secondary whitespace-pre-wrap leading-relaxed">
                      {e.content}
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ===== Main page =====

export default function DeepThought() {
  const qc = useQueryClient()
  const [openId, setOpenId] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)

  const { data } = useQuery({
    queryKey: ["deep-thought-sessions", showArchived],
    queryFn: () => apiFetch<{ sessions: SessionListItem[] }>(`/v1/deep-thought${showArchived ? "?archived=1" : ""}`),
    refetchInterval: (q) => (q.state.data?.sessions.some((s) => isActive(s.status)) ? 8000 : false),
  })
  const sessions = data?.sessions ?? []
  const running = sessions.find((s) => isActive(s.status))

  const unarchive = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/deep-thought/${id}/unarchive`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deep-thought-sessions"] }),
  })

  if (openId) return <SessionView id={openId} onBack={() => setOpenId(null)} />

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-2xl font-bold text-white">Deep Thought</h1>
        <span className="text-xs text-sc-dim">for the questions a quick answer never satisfies</span>
        <button
          onClick={() => setShowArchived((v) => !v)}
          className={`ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border transition-colors ${
            showArchived ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:text-white"
          }`}
        >
          <Archive size={12} /> {showArchived ? "Back to current" : "Archived"}
        </button>
      </div>

      {!showArchived && (running ? (
        <button
          onClick={() => setOpenId(running.id)}
          className="w-full text-left rounded-xl border border-sc-accent/50 bg-sc-accent/10 p-4 hover:bg-sc-accent/15 transition-colors"
        >
          <div className="flex items-center gap-2 text-sm text-white">
            <Loader2 size={15} className="animate-spin text-sc-accent shrink-0" />
            <span className="truncate">{running.question}</span>
          </div>
          <div className="mt-1 text-xs text-sc-muted">
            {PHASE_LABEL[running.phase] ?? running.phase} · {elapsedLabel(running.started_at)} elapsed of {minutesLabel(running.duration_minutes)} minimum · tap to watch it think
          </div>
        </button>
      ) : (
        <>
          <Composer onStarted={setOpenId} />
          <HowItWorks />
        </>
      ))}

      {showArchived && sessions.length === 0 && (
        <div className="p-8 text-center rounded-lg border border-sc-border bg-sc-surface/40">
          <p className="text-sm text-sc-muted">Nothing archived.</p>
          <p className="text-xs text-sc-dim mt-1">Finished sessions can be archived from their page; they land here, restorable any time.</p>
        </div>
      )}

      {sessions.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs uppercase tracking-wider text-sc-meta">{showArchived ? "Archived sessions" : "Past sessions"}</div>
          {sessions.filter((s) => !running || s.id !== running.id).map((s) => (
            <div
              key={s.id}
              role="button"
              tabIndex={0}
              onClick={() => setOpenId(s.id)}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") setOpenId(s.id) }}
              className="w-full text-left rounded-xl border border-sc-border bg-sc-surface p-4 hover:border-sc-border-strong transition-colors cursor-pointer"
            >
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-white line-clamp-2">{s.question}</div>
                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-sc-dim">
                    <span className={
                      s.status === "done" ? "text-green-500" : s.status === "error" ? "text-sc-error" : "text-sc-muted"
                    }>{s.status}</span>
                    <span>{s.rounds_completed} rounds</span>
                    <span>{new Date(s.created_at).toLocaleDateString()}</span>
                  </div>
                </div>
                {showArchived && (
                  <button
                    onClick={(e) => { e.stopPropagation(); unarchive.mutate(s.id) }}
                    disabled={unarchive.isPending}
                    className="shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] border border-sc-border text-sc-muted hover:text-white disabled:opacity-50"
                  >
                    <ArchiveRestore size={11} /> Restore
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
