/**
 * KAIROS - proactive monitoring control panel.
 *
 * KAIROS is SandCastles' early-warning layer: small "detectors" run on a
 * shared 60s scheduler tick and raise alerts (dashboard + Telegram) when
 * something is going wrong - a scheduled job silently stopped firing, an
 * automation is failing over and over, or an AI model is erroring out.
 *
 * This page is the human face of that system. It explains what each
 * detector does in plain language, shows what's currently firing, and
 * lets you tune each detector's sensitivity. The tuning knobs write to
 * `kairos_detector_config` via PUT/DELETE and take effect on the next
 * 60s tick - no restart.
 *
 * Data sources (both existing endpoints - this page adds no API surface):
 *   GET /v1/kairos/config   → live knob values per detector
 *   GET /v1/kairos/alerts   → the alert feed (active + historical)
 *
 * The human-readable copy (what/why/example, friendly knob labels) lives
 * in KAIROS_CATALOG below. Detectors are known to the frontend so we can
 * render all of them - including ones that have no user-tunable knobs yet.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Radar, RefreshCw, Save, RotateCcw, AlertTriangle, CalendarClock,
  AlertOctagon, ServerCrash, ShieldCheck, Clock, Bell, Activity,
  type LucideIcon,
} from "../components/lucide"

// ── Types (match the API responses) ──────────────────────────────────────────

interface Knob {
  detector_id: string
  key: string
  value: number | string | boolean
  data_type: "integer" | "float" | "string" | "boolean"
  description: string | null
  updated_at: string
}
interface DetectorGroup { detector_id: string; knobs: Knob[] }

interface Alert {
  id: string
  detector_id: string
  severity: "info" | "warn" | "critical"
  title: string
  body: string | null
  occurrence_count: number
  first_seen_at: string
  last_seen_at: string
  acknowledged_at: string | null
  resolved_at: string | null
}

// ── Human-readable catalog ────────────────────────────────────────────────────
// The plain-English story for each detector. `id` matches the detector id
// used everywhere else. `knobs` maps each raw knob key to a friendly label,
// a unit, and a one-line "what turning this does" hint.

interface KnobCopy { label: string; unit?: string; help: string }
interface DetectorCopy {
  id: string
  name: string
  icon: LucideIcon
  watches: string
  why: string
  example: string
  cadenceLabel: string
  severityLabel: string
  /** friendly copy per knob key; detectors with no tunable knobs omit this */
  knobs?: Record<string, KnobCopy>
  /** read-only settings to show for detectors that aren't user-tunable yet */
  fixed?: { label: string; value: string; note: string }[]
}

const KAIROS_CATALOG: DetectorCopy[] = [
  {
    id: "scheduled-workflow-missed-window",
    name: "Missed Scheduled Job",
    icon: CalendarClock,
    watches: "Scheduled automations that were supposed to run but didn't.",
    why:
      "If a job you depend on quietly stops firing - a nightly backup, a morning briefing - you'd normally only notice much later when the result is missing. This catches the miss within a minute of the scheduled time.",
    example: "Your 7:00 AM news digest hasn't run by 7:02 AM → you get a heads-up.",
    cadenceLabel: "Checks every minute",
    severityLabel: "Warning",
    fixed: [
      { label: "Grace period", value: "120 sec", note: "how late a run may be before it counts as missed" },
      { label: "Timing wiggle-room", value: "60 sec", note: "runs slightly early or late still count as on-time" },
    ],
  },
  {
    id: "workflow-failure-streak",
    name: "Repeated Workflow Failures",
    icon: AlertOctagon,
    watches: "The same automation failing several times in a row.",
    why:
      "A single failure is usually a blip and not worth a notification. Several in a row means something is actually broken and won't fix itself. This tells the two apart - so you aren't spammed by one-offs but you do hear about real breakage.",
    example: "Your 'sort downloads' workflow fails 3 runs straight → warning. 5 straight → critical (also pings Telegram).",
    cadenceLabel: "Checks every minute",
    severityLabel: "Warning → Critical",
    knobs: {
      threshold_n: {
        label: "Failures before alerting",
        unit: "runs in a row",
        help: "Lower = more sensitive, you hear about trouble sooner. Higher = only sustained, undeniable breakage.",
      },
      lookback_hours: {
        label: "History window",
        unit: "hours",
        help: "How far back to look when counting the streak. Old failures beyond this are ignored.",
      },
      critical_severity_at: {
        label: "Escalate to critical at",
        unit: "runs in a row",
        help: "The streak length that upgrades a warning to a critical alert (which also pings Telegram).",
      },
    },
  },
  {
    id: "litellm-error-spike",
    name: "AI Model Erroring Out",
    icon: ServerCrash,
    watches: "An AI model suddenly failing a large share of its requests.",
    why:
      "When a provider has an outage, an API key expires, or you hit a rate limit, calls start failing. Without this you'd just experience things 'not working' with no explanation. This names the exact model and shows the real error text.",
    example: "claude-sonnet fails 100% of calls over the last hour → critical alert naming the model and the error.",
    cadenceLabel: "Checks every minute",
    severityLabel: "Warning → Critical",
    knobs: {
      window_minutes: {
        label: "Measurement window",
        unit: "minutes",
        help: "The rolling period the failure rate is measured over. Shorter = reacts faster but jumpier.",
      },
      min_calls: {
        label: "Minimum activity",
        unit: "calls",
        help: "Don't judge a model until it has made at least this many calls - avoids false alarms from one or two flukes.",
      },
      error_rate_threshold: {
        label: "Failure rate that triggers an alert",
        unit: "%",
        help: "Alert when this share of calls fail within the window. 50%+ escalates to critical.",
      },
    },
  },
]

const SEV_TONE: Record<Alert["severity"], { dot: string; text: string; border: string; bg: string }> = {
  info:     { dot: "bg-sc-accent",  text: "text-sc-accent",  border: "border-sc-border-strong", bg: "bg-sc-surface/40" },
  warn:     { dot: "bg-amber-400",  text: "text-amber-300",  border: "border-amber-500/30",     bg: "bg-amber-500/5" },
  critical: { dot: "bg-red-500",    text: "text-red-300",    border: "border-red-500/30",       bg: "bg-red-500/5" },
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function KairosConfig() {
  const qc = useQueryClient()

  const { data: configData, refetch: refetchConfig, isLoading } = useQuery({
    queryKey: ["kairos-config"],
    queryFn: () => apiFetch<{ detectors: DetectorGroup[] }>("/v1/kairos/config"),
  })
  const { data: alertsData, refetch: refetchAlerts } = useQuery({
    queryKey: ["kairos-alerts"],
    queryFn: () => apiFetch<{ alerts: Alert[] }>("/v1/kairos/alerts?limit=200"),
    refetchInterval: 30_000,
  })

  const knobsByDetector = new Map<string, Knob[]>()
  for (const d of configData?.detectors ?? []) knobsByDetector.set(d.detector_id, d.knobs)

  const alerts = alertsData?.alerts ?? []
  const catalogIds = new Set(KAIROS_CATALOG.map((d) => d.id))
  const activeAlerts = alerts.filter((a) => a.resolved_at === null)
  const activeDetectorAlerts = activeAlerts.filter((a) => catalogIds.has(a.detector_id))

  const refetchAll = () => { refetchConfig(); refetchAlerts() }

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <Radar size={22} /> KAIROS
          </h1>
          <p className="text-sm text-sc-dim mt-1 max-w-2xl leading-relaxed">
            KAIROS is your system's early-warning layer. A handful of automatic <em>detectors</em> quietly
            watch for things going wrong - a scheduled job that stopped running, an automation failing over
            and over, or an AI model erroring out - and raise an alert (here and on Telegram) the moment they
            notice. Below: what each one watches, what's firing right now, and dials to make each more or less
            sensitive.
          </p>
        </div>
        <button
          onClick={refetchAll}
          disabled={isLoading}
          className="text-xs px-3 py-1.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong inline-flex items-center gap-1.5 shrink-0"
        >
          <RefreshCw size={11} className={isLoading ? "animate-spin" : ""} /> Refresh
        </button>
      </div>

      {/* Live status strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <StatTile
          icon={<ShieldCheck size={15} />}
          label="Monitoring"
          value="Active"
          sub={`${KAIROS_CATALOG.length} detectors watching`}
          tone="good"
        />
        <StatTile
          icon={<Bell size={15} />}
          label="Active alerts"
          value={String(activeDetectorAlerts.length)}
          sub={activeDetectorAlerts.length === 0 ? "all clear" : "needs a look"}
          tone={activeDetectorAlerts.some((a) => a.severity === "critical") ? "bad" : activeDetectorAlerts.length > 0 ? "warn" : "good"}
        />
        <StatTile
          icon={<Clock size={15} />}
          label="Check frequency"
          value="Every 60s"
          sub="continuous, around the clock"
          tone="default"
        />
      </div>

      {/* Active alerts feed */}
      <section>
        <h2 className="text-sm font-semibold text-sc-text-bright mb-2 flex items-center gap-1.5">
          <Activity size={14} /> What's firing now
        </h2>
        {activeDetectorAlerts.length === 0 ? (
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-4 text-sm text-emerald-200/90 flex items-center gap-2">
            <ShieldCheck size={16} /> No active alerts - every detector is currently happy.
          </div>
        ) : (
          <div className="space-y-2">
            {activeDetectorAlerts.map((a) => {
              const t = SEV_TONE[a.severity]
              const cat = KAIROS_CATALOG.find((d) => d.id === a.detector_id)
              return (
                <div key={a.id} className={`rounded-xl border ${t.border} ${t.bg} p-3`}>
                  <div className="flex items-start gap-2.5">
                    <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${t.dot}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className={`text-[10px] uppercase tracking-wide font-semibold ${t.text}`}>{a.severity}</span>
                        <span className="text-sm font-medium text-white">{a.title}</span>
                      </div>
                      {a.body && <div className="text-xs text-sc-text-secondary mt-1 leading-relaxed line-clamp-3">{a.body}</div>}
                      <div className="text-[10px] text-sc-dim mt-1.5">
                        {cat ? cat.name : a.detector_id} · seen {a.occurrence_count}× · first {relTime(a.first_seen_at)}
                        {a.acknowledged_at ? " · acknowledged" : ""}
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Detector cards */}
      <section>
        <h2 className="text-sm font-semibold text-sc-text-bright mb-2 flex items-center gap-1.5">
          <Radar size={14} /> The detectors
        </h2>
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
          {KAIROS_CATALOG.map((cat) => (
            <DetectorCard
              key={cat.id}
              copy={cat}
              knobs={knobsByDetector.get(cat.id) ?? []}
              alerts={alerts.filter((a) => a.detector_id === cat.id)}
              onMutated={() => qc.invalidateQueries({ queryKey: ["kairos-config"] })}
            />
          ))}
        </div>
      </section>
    </div>
  )
}

// ── Pieces ────────────────────────────────────────────────────────────────────

function StatTile({ icon, label, value, sub, tone }: {
  icon: React.ReactNode; label: string; value: string; sub: string
  tone: "good" | "warn" | "bad" | "default"
}) {
  const ring =
    tone === "bad" ? "border-red-500/30 bg-red-500/5"
      : tone === "warn" ? "border-amber-500/30 bg-amber-500/5"
      : tone === "good" ? "border-emerald-500/25 bg-emerald-500/5"
      : "border-sc-border bg-sc-surface/40"
  const valTone =
    tone === "bad" ? "text-red-300" : tone === "warn" ? "text-amber-300" : tone === "good" ? "text-emerald-300" : "text-white"
  return (
    <div className={`rounded-xl border ${ring} p-3`}>
      <div className="text-[10px] uppercase tracking-wide text-sc-dim flex items-center gap-1.5">{icon} {label}</div>
      <div className={`text-xl font-semibold mt-1 ${valTone}`}>{value}</div>
      <div className="text-[11px] text-sc-meta mt-0.5">{sub}</div>
    </div>
  )
}

function DetectorCard({ copy, knobs, alerts, onMutated }: {
  copy: DetectorCopy; knobs: Knob[]; alerts: Alert[]; onMutated: () => void
}) {
  const Icon = copy.icon
  const active = alerts.filter((a) => a.resolved_at === null)
  const totalFires = alerts.reduce((n, a) => n + (a.occurrence_count || 1), 0)
  const lastFired = alerts.length > 0
    ? alerts.reduce((m, a) => (a.last_seen_at > m ? a.last_seen_at : m), alerts[0].last_seen_at)
    : null

  return (
    <div className={`rounded-xl border ${active.length > 0 ? "border-red-500/30" : "border-sc-border"} bg-sc-surface/40 p-4 flex flex-col`}>
      {/* Title row */}
      <div className="flex items-start gap-2.5 mb-2">
        <div className="mt-0.5 shrink-0 text-sc-sand"><Icon size={18} /></div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-white leading-tight">{copy.name}</div>
          <div className="flex items-center gap-1.5 mt-1">
            <Badge>{copy.severityLabel}</Badge>
            <Badge muted>{copy.cadenceLabel}</Badge>
          </div>
        </div>
      </div>

      {/* Plain-English story */}
      <div className="space-y-1.5 text-xs leading-relaxed">
        <p className="text-sc-text-secondary"><span className="text-sc-dim">Watches for - </span>{copy.watches}</p>
        <p className="text-sc-text-secondary"><span className="text-sc-dim">Why it matters - </span>{copy.why}</p>
        <p className="text-sc-text-secondary italic border-l-2 border-sc-border-strong pl-2"><span className="not-italic text-sc-dim">e.g. </span>{copy.example}</p>
      </div>

      {/* Recent activity */}
      <div className="mt-3 rounded border border-sc-border bg-sc-bg/40 px-2.5 py-1.5 text-[11px] flex items-center gap-1.5">
        {active.length > 0 ? (
          <><span className="w-1.5 h-1.5 rounded-full bg-red-500" /><span className="text-red-300 font-medium">{active.length} active now</span><span className="text-sc-dim">· {totalFires}× total · last {relTime(lastFired!)}</span></>
        ) : lastFired ? (
          <><span className="w-1.5 h-1.5 rounded-full bg-emerald-400" /><span className="text-emerald-300">Quiet now</span><span className="text-sc-dim">· fired {totalFires}× before · last {relTime(lastFired)}</span></>
        ) : (
          <><span className="w-1.5 h-1.5 rounded-full bg-sc-border-strong" /><span className="text-sc-dim">No alerts yet - nothing has tripped this detector.</span></>
        )}
      </div>

      {/* Knobs */}
      <div className="mt-3 pt-3 border-t border-sc-border">
        <div className="text-[10px] uppercase tracking-wide text-sc-dim mb-2">Sensitivity</div>
        {copy.knobs && knobs.length > 0 ? (
          <div className="space-y-2">
            {knobs.map((k) => (
              <KnobRow key={k.key} knob={k} copy={copy.knobs?.[k.key]} onMutated={onMutated} />
            ))}
          </div>
        ) : copy.fixed ? (
          <div className="space-y-1.5">
            {copy.fixed.map((f) => (
              <div key={f.label} className="flex items-baseline justify-between gap-2 text-xs">
                <span className="text-sc-text-secondary">{f.label} <span className="text-sc-meta">· {f.note}</span></span>
                <span className="text-sc-text-bright tabular-nums shrink-0">{f.value}</span>
              </div>
            ))}
            <p className="text-[10px] text-sc-meta pt-1">These are fixed defaults - not yet adjustable from here.</p>
          </div>
        ) : (
          <p className="text-[11px] text-sc-meta">No adjustable settings.</p>
        )}
      </div>
    </div>
  )
}

function Badge({ children, muted }: { children: React.ReactNode; muted?: boolean }) {
  return (
    <span className={`text-[9px] uppercase tracking-wide px-1.5 py-0.5 rounded ${muted ? "bg-sc-elevated text-sc-dim" : "bg-sc-sand/15 text-sc-sand"}`}>
      {children}
    </span>
  )
}

function KnobRow({ knob, copy, onMutated }: { knob: Knob; copy?: KnobCopy; onMutated: () => void }) {
  const initial = String(knob.value)
  const [draft, setDraft] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const dirty = draft !== initial

  const saveMut = useMutation({
    mutationFn: (newValue: number | string | boolean) =>
      apiFetch(`/v1/kairos/config/${knob.detector_id}/${knob.key}`, { method: "PUT", body: JSON.stringify({ value: newValue }) }),
    onSuccess: () => { setError(null); onMutated() },
    onError: (e: Error) => setError(e.message),
  })
  const resetMut = useMutation({
    mutationFn: () => apiFetch(`/v1/kairos/config/${knob.detector_id}/${knob.key}`, { method: "DELETE" }),
    onSuccess: () => { setError(null); onMutated() },
    onError: (e: Error) => setError(e.message),
  })

  const handleSave = () => {
    let parsed: number | string | boolean
    if (knob.data_type === "integer" || knob.data_type === "float") {
      const n = Number(draft)
      if (!Number.isFinite(n)) { setError(`Must be a number`); return }
      parsed = n
    } else if (knob.data_type === "boolean") {
      parsed = draft === "true"
    } else {
      parsed = draft
    }
    saveMut.mutate(parsed)
  }

  const label = copy?.label ?? knob.key
  const help = copy?.help ?? knob.description ?? ""

  return (
    <div className="rounded border border-sc-border bg-sc-bg/40 p-2.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-sc-text-secondary">{label}</div>
          {copy?.unit && <div className="text-[10px] text-sc-meta">{copy.unit}</div>}
        </div>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          className={`w-20 text-sm tabular-nums bg-sc-elevated border rounded px-2 py-1 text-sc-text-bright focus:outline-none focus:border-sc-sand ${dirty ? "border-amber-500/50" : "border-sc-border-strong"}`}
          inputMode={knob.data_type === "integer" ? "numeric" : knob.data_type === "float" ? "decimal" : "text"}
        />
        <button
          onClick={handleSave}
          disabled={!dirty || saveMut.isPending}
          className="text-xs px-2 py-1 rounded bg-sc-sand text-sc-bg font-medium hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
          title="Save - takes effect on the next 60s check"
        >
          <Save size={10} /> {saveMut.isPending ? "…" : "Save"}
        </button>
        <button
          onClick={() => { if (confirm(`Reset "${label}" to its default?`)) resetMut.mutate() }}
          disabled={resetMut.isPending}
          className="text-xs px-1.5 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-secondary disabled:opacity-40 inline-flex items-center"
          title="Reset to default"
        >
          <RotateCcw size={10} />
        </button>
      </div>
      {help && <p className="text-[10px] text-sc-meta mt-1.5 leading-snug">{help}</p>}
      {error && (
        <div className="mt-1.5 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded p-1.5 inline-flex items-start gap-1.5">
          <AlertTriangle size={11} className="mt-0.5 shrink-0" /> {error}
        </div>
      )}
    </div>
  )
}

// ── util ──────────────────────────────────────────────────────────────────────

function relTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return "-"
  const s = Math.max(0, Math.floor((Date.now() - then) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60); if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24); return `${d}d ago`
}
