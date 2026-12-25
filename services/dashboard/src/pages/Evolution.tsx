import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { TrendingUp, TrendingDown, Sparkles, Boxes, Brain, Zap, Loader2, Lightbulb, Activity, Check } from "../components/lucide"

interface Point { week: string; value: number }
interface ScorePoint { week: string; score: number }
interface Delta { current: number; previous: number; delta_pct: number }
interface Suggestion { id: string; title: string | null; rationale: string | null; category: string | null; severity: string | null; risk_level: string | null; source?: string }
interface RecentImprovement { title: string; category: string; applied_at: string; executed: boolean }
interface Evolution {
  generated_at: string
  narrative: string
  score: { value: number; delta_30d: number; series: ScorePoint[] }
  capabilities: { total: number; added_30d: number; items: Array<{ table: string; count: number }>; series: Point[] }
  knowledge: { facts: number; facts_added_30d: number; core_memory: number; summaries: number; series: Point[] }
  self_improvement: {
    total_changes: number; applied: number; applied_30d: number
    by_category: Array<{ category: string; count: number }>
    candidates_approved: number; experiments: number; failures_analyzed: number; router_recommendations: number
    series: Point[]
    recent: RecentImprovement[]
  }
  efficiency: {
    cost_per_call: Delta; latency_ms: Delta; error_rate: Delta
    local_savings_usd: { total: number; last_30d: number }; calls_30d: number; series: Point[]
  }
  activity: { messages: number; messages_30d: number; tasks: number; runs: number }
  suggestions: Suggestion[]
}

const LABELS: Record<string, string> = {
  skills: "Skills", tools: "Tools", workflows: "Workflows", widgets: "Widgets", apps: "Apps",
  assistants: "Assistants", agents: "Agents", custom_integrations: "Integrations", mcp_servers: "MCP servers",
  sandbar_designs: "Designs", drawings: "Drawings", reports: "Reports", deep_research_runs: "Research runs",
}
const fmt = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`
const money = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`

// Inline SVG area+line sparkline. Normalizes values to the box height.
function Spark({ values, color = "var(--color-sc-accent)", h = 40, w = 140, fill = true }: { values: number[]; color?: string; h?: number; w?: number; fill?: boolean }) {
  const vals = values.length ? values : [0, 0]
  const min = Math.min(...vals), max = Math.max(...vals)
  const range = max - min || 1
  const step = w / Math.max(1, vals.length - 1)
  const pts = vals.map((v, i) => [i * step, h - 4 - ((v - min) / range) * (h - 8)] as const)
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")
  const area = `${line} L${w},${h} L0,${h} Z`
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="overflow-visible">
      {fill && <path d={area} fill={color} opacity={0.12} />}
      <path d={line} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r={2.5} fill={color} />
    </svg>
  )
}

// Larger area chart for the hero score, with soft gridlines.
function AreaChart({ values, h = 120 }: { values: number[]; h?: number }) {
  const w = 640
  const vals = values.length ? values : [0, 0]
  const min = Math.min(...vals) * 0.9, max = Math.max(...vals) * 1.05
  const range = max - min || 1
  const step = w / Math.max(1, vals.length - 1)
  const pts = vals.map((v, i) => [i * step, h - ((v - min) / range) * (h - 10) - 5] as const)
  const line = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="w-full" style={{ height: h }}>
      <defs>
        <linearGradient id="scoreGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--color-sc-accent)" stopOpacity="0.35" />
          <stop offset="100%" stopColor="var(--color-sc-accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((g) => <line key={g} x1={0} x2={w} y1={h * g} y2={h * g} stroke="var(--color-sc-border)" strokeWidth={0.5} opacity={0.5} />)}
      <path d={`${line} L${w},${h} L0,${h} Z`} fill="url(#scoreGrad)" />
      <path d={line} fill="none" stroke="var(--color-sc-accent)" strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r={4} fill="var(--color-sc-accent)" />
    </svg>
  )
}

function DeltaBadge({ value, goodDown = false, suffix = "%" }: { value: number; goodDown?: boolean; suffix?: string }) {
  if (!value) return <span className="text-[11px] text-sc-dim">no change</span>
  const good = goodDown ? value < 0 : value > 0
  const Icon = value > 0 ? TrendingUp : TrendingDown
  return (
    <span className={`inline-flex items-center gap-0.5 text-[11px] font-medium ${good ? "text-emerald-400" : "text-red-400"}`}>
      <Icon size={11} />{value > 0 ? "+" : ""}{value}{suffix}
    </span>
  )
}

function MetricTile({ label, value, sub }: { label: string; value: string; sub?: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
      <div className="text-[11px] text-sc-dim uppercase tracking-wide">{label}</div>
      <div className="text-xl font-bold text-white mt-0.5">{value}</div>
      {sub && <div className="mt-0.5">{sub}</div>}
    </div>
  )
}

function Section({ icon, title, subtitle, series, seriesLabel, children }: {
  icon: React.ReactNode; title: string; subtitle: string; series?: number[]; seriesLabel?: string; children: React.ReactNode
}) {
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
      <div className="flex items-start justify-between gap-4 mb-4">
        <div>
          <h2 className="text-base font-semibold text-white flex items-center gap-2">{icon} {title}</h2>
          <p className="text-xs text-sc-muted mt-0.5">{subtitle}</p>
        </div>
        {series && series.length > 1 && (
          <div className="text-right shrink-0">
            <Spark values={series} />
            {seriesLabel && <div className="text-[10px] text-sc-dim mt-0.5">{seriesLabel}</div>}
          </div>
        )}
      </div>
      {children}
    </div>
  )
}

export default function Evolution() {
  const { data, isLoading, error } = useQuery({
    queryKey: ["evolution"],
    queryFn: () => apiFetch<Evolution>("/v1/evolution"),
    refetchInterval: 60_000,
  })

  if (isLoading) return <div className="flex items-center gap-2 text-sm text-sc-muted p-8"><Loader2 size={16} className="animate-spin" /> Measuring the system…</div>
  if (error || !data) return <div className="text-sm text-sc-error p-8">Couldn't load evolution metrics: {(error as Error)?.message}</div>

  const d = data
  const sev: Record<string, string> = { critical: "border-red-500/40 text-red-300 bg-red-500/10", warn: "border-amber-500/40 text-amber-300 bg-amber-500/10" }

  return (
    <div className="max-w-5xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2"><TrendingUp size={22} className="text-sc-accent" /> Evolution</h1>
        <p className="text-sm text-sc-muted mt-1.5 max-w-3xl leading-relaxed">
          Proof, in numbers, that SandCastles is a self-improving system: it gains capabilities, accumulates
          knowledge, applies improvements to itself, and gets more efficient the more you use it.
        </p>
      </div>

      {/* Hero: System Score */}
      <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="text-[11px] text-sc-dim uppercase tracking-wide">System Score</div>
            <div className="flex items-end gap-3">
              <span className="text-5xl font-bold text-white leading-none">{d.score.value}</span>
              <span className="text-sm text-sc-dim mb-1">/ 100</span>
              <span className="mb-1"><DeltaBadge value={d.score.delta_30d} suffix=" pts" /></span>
            </div>
            <div className="text-xs text-sc-muted mt-1">over the last 90 days</div>
          </div>
        </div>
        <div className="mt-4"><AreaChart values={d.score.series.map((s) => s.score)} /></div>
        <p className="text-sm text-sc-text mt-3 leading-relaxed border-t border-sc-border pt-3">{d.narrative}</p>
      </div>

      {/* Capabilities */}
      <Section icon={<Boxes size={17} className="text-sc-accent" />} title="Capabilities" seriesLabel="12-week growth"
        subtitle={`${d.capabilities.total} things the system can do, +${d.capabilities.added_30d} in the last 30 days`}
        series={d.capabilities.series.map((p) => p.value)}>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
          {d.capabilities.items.map((it) => (
            <div key={it.table} className="rounded-lg border border-sc-border bg-sc-bg-raised px-3 py-2">
              <div className="text-lg font-bold text-white">{it.count}</div>
              <div className="text-[11px] text-sc-muted">{LABELS[it.table] ?? it.table}</div>
            </div>
          ))}
        </div>
      </Section>

      {/* Self-improvement */}
      <Section icon={<Sparkles size={17} className="text-sc-accent" />} title="Self-improvement" seriesLabel="applied over time"
        subtitle={`The recursive engine: ${d.self_improvement.applied} improvements applied to the system itself, +${d.self_improvement.applied_30d} in 30 days`}
        series={d.self_improvement.series.map((p) => p.value)}>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <MetricTile label="Applied" value={fmt(d.self_improvement.applied)} sub={<span className="text-[11px] text-sc-dim">of {d.self_improvement.total_changes} proposed</span>} />
          <MetricTile label="Candidates approved" value={fmt(d.self_improvement.candidates_approved)} />
          <MetricTile label="Experiments run" value={fmt(d.self_improvement.experiments)} />
          <MetricTile label="Router tuning" value={fmt(d.self_improvement.router_recommendations)} />
        </div>
        {d.self_improvement.by_category.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-3">
            {d.self_improvement.by_category.slice(0, 8).map((c) => (
              <span key={c.category} className="text-[11px] px-2 py-0.5 rounded-full border border-sc-border bg-sc-bg-raised text-sc-muted">{c.category} · {c.count}</span>
            ))}
          </div>
        )}
        {(d.self_improvement.recent ?? []).length > 0 && (
          <div className="mt-4 pt-3 border-t border-sc-border">
            <div className="text-[11px] text-sc-dim uppercase tracking-wide mb-2">Latest changes it made to itself</div>
            <ul className="space-y-1.5">
              {d.self_improvement.recent.map((r, i) => (
                <li key={i} className="flex items-start gap-2 text-xs">
                  <Check size={12} className="text-emerald-400 shrink-0 mt-0.5" />
                  <span className="min-w-0 text-sc-text">
                    {r.title}
                    <span className="text-sc-dim"> · {r.category}{r.executed ? " · auto-executed" : ""} · {new Date(r.applied_at).toLocaleDateString()}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      {/* Knowledge */}
      <Section icon={<Brain size={17} className="text-sc-accent" />} title="Knowledge" seriesLabel="facts learned"
        subtitle={`What the system has learned and remembers, +${d.knowledge.facts_added_30d} facts in 30 days`}
        series={d.knowledge.series.map((p) => p.value)}>
        <div className="grid grid-cols-3 gap-2">
          <MetricTile label="Facts" value={fmt(d.knowledge.facts)} />
          <MetricTile label="Core memory" value={fmt(d.knowledge.core_memory)} />
          <MetricTile label="Summaries" value={fmt(d.knowledge.summaries)} />
        </div>
      </Section>

      {/* Efficiency */}
      <Section icon={<Zap size={17} className="text-sc-accent" />} title="Efficiency" seriesLabel="cost / call"
        subtitle={`How cheaply, quickly and reliably it runs, across ${fmt(d.efficiency.calls_30d)} calls in 30 days`}
        series={d.efficiency.series.map((p) => p.value)}>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <MetricTile label="Cost / call" value={money(d.efficiency.cost_per_call.current)} sub={<DeltaBadge value={d.efficiency.cost_per_call.delta_pct} goodDown />} />
          <MetricTile label="Latency" value={`${(d.efficiency.latency_ms.current / 1000).toFixed(1)}s`} sub={<DeltaBadge value={d.efficiency.latency_ms.delta_pct} goodDown />} />
          <MetricTile label="Error rate" value={`${(d.efficiency.error_rate.current * 100).toFixed(1)}%`} sub={<DeltaBadge value={d.efficiency.error_rate.delta_pct} goodDown />} />
          <MetricTile label="Local savings" value={money(d.efficiency.local_savings_usd.total)} sub={<span className="text-[11px] text-sc-dim">+{money(d.efficiency.local_savings_usd.last_30d)} / 30d</span>} />
        </div>
      </Section>

      {/* Activity */}
      <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
        <h2 className="text-base font-semibold text-white flex items-center gap-2 mb-1"><Activity size={17} className="text-sc-accent" /> Activity</h2>
        <p className="text-xs text-sc-muted mb-4">Usage is the fuel: the more it is used, the more it learns and improves.</p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <MetricTile label="Messages" value={fmt(d.activity.messages)} sub={<span className="text-[11px] text-sc-dim">+{fmt(d.activity.messages_30d)} / 30d</span>} />
          <MetricTile label="Tasks" value={fmt(d.activity.tasks)} />
          <MetricTile label="Agent & research runs" value={fmt(d.activity.runs)} />
          <MetricTile label="Improvements/1k msgs" value={d.activity.messages ? (d.self_improvement.applied / d.activity.messages * 1000).toFixed(1) : "0"} />
        </div>
      </div>

      {/* Suggestions */}
      <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
        <h2 className="text-base font-semibold text-white flex items-center gap-2 mb-1"><Lightbulb size={17} className="text-amber-400" /> Suggested improvements</h2>
        <p className="text-xs text-sc-muted mb-4">
          The system's own recommendations for where it can get better ({d.suggestions.length} open). These come from the meta-harness self-improvement engine.
        </p>
        {d.suggestions.length === 0 ? (
          <p className="text-sm text-sc-dim">No open suggestions right now. The system is caught up.</p>
        ) : (
          <div className="space-y-2">
            {d.suggestions.map((s) => (
              <div key={s.id} className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-medium text-white">{s.title || "Improvement"}</div>
                    {s.rationale && <p className="text-xs text-sc-muted mt-0.5 leading-relaxed">{s.rationale}</p>}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {s.source && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded-full border ${s.source === "gap-scan" ? "border-sky-500/40 text-sky-300 bg-sky-500/10" : "border-sc-border text-sc-dim"}`}>
                        {s.source === "gap-scan" ? "gap scan" : "meta-harness"}
                      </span>
                    )}
                    {s.category && <span className="text-[10px] px-1.5 py-0.5 rounded-full border border-sc-border text-sc-dim">{s.category}</span>}
                    {s.severity && sev[s.severity] && <span className={`text-[10px] px-1.5 py-0.5 rounded-full border ${sev[s.severity]}`}>{s.severity}</span>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
