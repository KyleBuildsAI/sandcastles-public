import { useNavigate } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { useStatus } from "../hooks/useTasks"
import {
  DollarSign, Bell, Activity, Server, ShieldCheck, Clock, ArrowRight,
  CheckCircle2, Cpu, MemoryStick, CalendarDays,
} from "../components/lucide"

// ── Data shapes ───────────────────────────────────────────────────────────────

interface SystemMetrics {
  cpu: { cores: number; usage_pct: number; per_core_pct: number[]; load: { one: number; five: number; fifteen: number } }
  memory: { used_bytes: number; free_bytes: number; total_bytes: number; used_pct: number; source?: string }
  disk: Array<{ path: string; used_bytes: number; free_bytes: number; total_bytes: number; used_pct: number }>
  uptime_seconds: number
  sampled_at: string
}
interface DockerStats {
  available: boolean
  total_used_bytes: number
  count: number
  containers: Array<{ name: string; image: string; state: string; cpu_pct: number | null }>
  source: string
}
interface CostResp {
  total_cost: number
  call_count: number
  total_input_tokens: number
  total_output_tokens: number
  by_model: Array<{ model: string; cost: number; calls: number }>
  alerts: {
    daily: { threshold: number; current: number; exceeded: boolean }
    monthly: { threshold: number; current: number; exceeded: boolean }
  }
}
interface KairosAlert {
  id: string; detector_id: string; severity: "info" | "warn" | "critical"
  title: string; body: string | null; occurrence_count: number
  first_seen_at: string; last_seen_at: string; resolved_at: string | null; acknowledged_at: string | null
}

// ── Formatting ────────────────────────────────────────────────────────────────

function fmtBytes(n: number): string {
  const KiB = 1024, MiB = KiB * 1024, GiB = MiB * 1024
  if (n >= GiB) return `${(n / GiB).toFixed(1)} GiB`
  if (n >= MiB) return `${(n / MiB).toFixed(0)} MiB`
  if (n >= KiB) return `${(n / KiB).toFixed(0)} KiB`
  return `${n} B`
}
function fmtUptime(sec: number): string {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}
function fmtUsd(n: number): string {
  if (!isFinite(n)) return "$0.00"
  if (n >= 1000) return `$${n.toLocaleString(undefined, { maximumFractionDigits: 0 })}`
  return `$${n.toFixed(2)}`
}
function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return `${n}`
}
function relTime(iso: string): string {
  const t = new Date(iso).getTime()
  if (!isFinite(t)) return ""
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60); if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

// ── Building blocks ───────────────────────────────────────────────────────────

function Card({ title, icon: Icon, action, children, className = "", bodyClassName = "" }: {
  title: string; icon: React.ComponentType<{ size?: number; className?: string }>
  action?: React.ReactNode; children: React.ReactNode; className?: string; bodyClassName?: string
}) {
  return (
    <section className={`rounded-xl border border-sc-border bg-sc-surface flex flex-col ${className}`}>
      <header className="flex items-center gap-2 px-4 py-2.5 border-b border-sc-border/70">
        <Icon size={15} className="text-sc-muted" />
        <h2 className="text-sm font-semibold text-white">{title}</h2>
        {action && <div className="ml-auto">{action}</div>}
      </header>
      <div className={`p-4 flex-1 ${bodyClassName}`}>{children}</div>
    </section>
  )
}

function LinkAction({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} className="inline-flex items-center gap-1 text-xs text-sc-dim hover:text-sc-accent transition-colors">
      {children} <ArrowRight size={12} />
    </button>
  )
}

function Kpi({ icon: Icon, label, value, sub, tone = "default", onClick }: {
  icon: React.ComponentType<{ size?: number; className?: string }>
  label: string; value: string; sub?: string
  tone?: "default" | "good" | "warn" | "bad"; onClick?: () => void
}) {
  const accent =
    tone === "bad" ? "text-red-300" : tone === "warn" ? "text-amber-300" : tone === "good" ? "text-emerald-300" : "text-sc-muted"
  const ring =
    tone === "bad" ? "border-red-500/30" : tone === "warn" ? "border-amber-500/30" : "border-sc-border"
  return (
    <div
      onClick={onClick}
      className={`rounded-xl border ${ring} bg-sc-surface p-4 ${onClick ? "cursor-pointer hover:border-sc-border-strong transition-colors" : ""}`}
    >
      <div className="flex items-center justify-between">
        <span className="text-[11px] uppercase tracking-wide text-sc-dim">{label}</span>
        <Icon size={15} className={accent} />
      </div>
      <div className="mt-2 text-2xl font-semibold text-white tabular-nums leading-none">{value}</div>
      {sub && <div className={`mt-1.5 text-xs ${tone === "default" ? "text-sc-meta" : accent}`}>{sub}</div>}
    </div>
  )
}

function Pill({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-sc-border bg-sc-bg-raised px-2 py-1 text-[11px] text-sc-text-secondary tabular-nums">
      {children}
    </span>
  )
}

// Host-vs-SandCastles meter cell: value + sub above a slim bar.
function Meter({ pct, value, sub, tone }: { pct: number; value: string; sub?: string; tone: "host" | "sc" }) {
  const clamped = Math.min(Math.max(pct, 0), 100)
  const color = tone === "sc" ? "bg-sc-accent" : pct > 90 ? "bg-red-500" : pct > 75 ? "bg-amber-500" : "bg-emerald-500"
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-semibold text-white tabular-nums leading-none">{value}</span>
        {sub && <span className="text-[10px] text-sc-meta truncate">{sub}</span>}
      </div>
      <div className="w-full max-w-[180px] h-1.5 rounded-full bg-sc-elevated mt-1.5">
        <div className={`h-1.5 rounded-full ${color} transition-all`} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  )
}

function BudgetBar({ label, current, threshold }: { label: string; current: number; threshold: number }) {
  const hasBudget = threshold > 0
  const pct = hasBudget ? (current / threshold) * 100 : 0
  const clamped = Math.min(Math.max(pct, 0), 100)
  const color = pct >= 100 ? "bg-red-500" : pct >= 80 ? "bg-amber-500" : "bg-emerald-500"
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-sc-muted">{label}</span>
        <span className="text-sm font-semibold text-white tabular-nums">
          {fmtUsd(current)}
          {hasBudget && <span className="text-xs text-sc-meta font-normal"> / {fmtUsd(threshold)}</span>}
        </span>
      </div>
      <div className="w-full h-2 rounded-full bg-sc-elevated mt-1.5">
        <div className={`h-2 rounded-full ${hasBudget ? color : "bg-sc-border-strong"} transition-all`} style={{ width: `${hasBudget ? clamped : 0}%` }} />
      </div>
      {hasBudget && (
        <div className={`mt-1 text-[10px] tabular-nums ${pct >= 100 ? "text-red-300" : pct >= 80 ? "text-amber-300" : "text-sc-meta"}`}>
          {pct.toFixed(0)}% of budget{pct >= 100 ? " - over" : ""}
        </div>
      )}
    </div>
  )
}

const SEV: Record<KairosAlert["severity"], { dot: string; text: string }> = {
  info: { dot: "bg-sc-accent", text: "text-sc-accent" },
  warn: { dot: "bg-amber-400", text: "text-amber-300" },
  critical: { dot: "bg-red-500", text: "text-red-300" },
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function Home() {
  const navigate = useNavigate()
  const { data: status } = useStatus()

  const { data: sys } = useQuery({ queryKey: ["system-metrics"], queryFn: () => apiFetch<SystemMetrics>("/v1/status/system"), refetchInterval: 5000 })
  const { data: docker } = useQuery({ queryKey: ["docker-stats"], queryFn: () => apiFetch<DockerStats>("/v1/status/docker"), refetchInterval: 15000 })
  const { data: cost } = useQuery({ queryKey: ["cost", "month"], queryFn: () => apiFetch<CostResp>("/v1/cost?period=month"), refetchInterval: 60000 })
  const { data: alertsData } = useQuery({ queryKey: ["home-alerts"], queryFn: () => apiFetch<{ alerts: KairosAlert[] }>("/v1/kairos/alerts?limit=20"), refetchInterval: 30000 })

  const s = status as Record<string, unknown> | undefined
  const health = s?.health as Record<string, string> | undefined
  const tasks = s?.tasks as Record<string, number> | undefined

  const allContainers = docker?.containers ?? []
  const services = allContainers.filter((c) => c.name.startsWith("sandcastles-"))
  const shownServices = services.length > 0 ? services : allContainers
  const scCpuPct = services.reduce((sum, c) => sum + (c.cpu_pct ?? 0), 0)
  const scRamBytes = docker?.available ? docker.total_used_bytes : null
  const scRamSharePct = scRamBytes != null && sys?.memory.total_bytes ? (scRamBytes / sys.memory.total_bytes) * 100 : null

  const activeAlerts = (alertsData?.alerts ?? []).filter((a) => a.resolved_at === null)
  const criticalCount = activeAlerts.filter((a) => a.severity === "critical").length
  const todaySpend = cost?.alerts.daily.current ?? 0
  const monthSpend = cost?.alerts.monthly.current ?? 0
  const dailyBudget = cost?.alerts.daily.threshold ?? 0
  const monthlyBudget = cost?.alerts.monthly.threshold ?? 0
  const topModels = (cost?.by_model ?? []).filter((m) => m.cost > 0).slice(0, 4)
  const modelMax = topModels[0]?.cost ?? 0

  const healthRows: Array<[string, string]> = [
    ["API", health ? "ok" : "error"],
    ["PostgreSQL", health?.database ?? "error"],
    ["Redis", health?.redis ?? "error"],
    ["LiteLLM", health?.llm ?? "error"],
  ]
  const healthyCount = healthRows.filter(([, v]) => v === "ok").length

  return (
    <div className="space-y-5 max-w-7xl">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Overview</h1>
          <p className="text-sm text-sc-dim mt-0.5">System health, spend, and alerts at a glance.</p>
        </div>
        {sys && (
          <div className="flex items-center gap-2">
            <Pill><Clock size={12} className="text-sc-meta" /> up {fmtUptime(sys.uptime_seconds)}</Pill>
            <Pill><Activity size={12} className="text-sc-meta" /> load {sys.cpu.load.one.toFixed(2)} · {sys.cpu.load.five.toFixed(2)} · {sys.cpu.load.fifteen.toFixed(2)}</Pill>
          </div>
        )}
      </div>

      {/* KPI row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi icon={DollarSign} label="Spend today" value={fmtUsd(todaySpend)}
          sub={dailyBudget > 0 ? `of ${fmtUsd(dailyBudget)} budget` : `${cost?.call_count ?? 0} calls this month`}
          tone={cost?.alerts.daily.exceeded ? "bad" : "default"} onClick={() => navigate("/cost")} />
        <Kpi icon={CalendarDays} label="This month" value={fmtUsd(monthSpend)}
          sub={monthlyBudget > 0 ? `of ${fmtUsd(monthlyBudget)} budget` : "month to date"}
          tone={cost?.alerts.monthly.exceeded ? "bad" : "default"} onClick={() => navigate("/cost")} />
        <Kpi icon={Bell} label="Active alerts" value={String(activeAlerts.length)}
          sub={criticalCount > 0 ? `${criticalCount} critical` : "all clear"}
          tone={criticalCount > 0 ? "bad" : activeAlerts.length > 0 ? "warn" : "good"} onClick={() => navigate("/alerts")} />
        <Kpi icon={Activity} label="Active tasks" value={String(tasks?.active ?? 0)}
          sub={`${tasks?.completed_today ?? 0} completed today`} onClick={() => navigate("/tasks")} />
      </div>

      {/* Main grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
        {/* Left column (2/3) - flex so the last card fills to match the right column */}
        <div className="lg:col-span-2 flex flex-col gap-4">
          <Card title="Costs" icon={DollarSign} action={<LinkAction onClick={() => navigate("/cost")}>Cost details</LinkAction>}>
            <div className="grid sm:grid-cols-2 gap-4">
              <BudgetBar label="Today" current={todaySpend} threshold={dailyBudget} />
              <BudgetBar label="This month" current={monthSpend} threshold={monthlyBudget} />
            </div>
            <div className="grid grid-cols-3 gap-3 mt-4 pt-4 border-t border-sc-border/70">
              <div><div className="text-[10px] uppercase tracking-wide text-sc-dim">Calls (mo)</div><div className="text-lg font-semibold text-white tabular-nums">{fmtCompact(cost?.call_count ?? 0)}</div></div>
              <div><div className="text-[10px] uppercase tracking-wide text-sc-dim">Tokens in</div><div className="text-lg font-semibold text-white tabular-nums">{fmtCompact(cost?.total_input_tokens ?? 0)}</div></div>
              <div><div className="text-[10px] uppercase tracking-wide text-sc-dim">Tokens out</div><div className="text-lg font-semibold text-white tabular-nums">{fmtCompact(cost?.total_output_tokens ?? 0)}</div></div>
            </div>
            {topModels.length > 0 && (
              <div className="mt-4 pt-4 border-t border-sc-border/70">
                <div className="text-[10px] uppercase tracking-wide text-sc-dim mb-2">Top models this month</div>
                <div className="space-y-2">
                  {topModels.map((m) => (
                    <div key={m.model} className="flex items-center gap-3">
                      <span className="text-xs text-sc-text-secondary truncate w-40 shrink-0">{m.model}</span>
                      <div className="flex-1 h-1.5 rounded-full bg-sc-elevated overflow-hidden">
                        <div className="h-1.5 rounded-full bg-sc-accent" style={{ width: `${modelMax > 0 ? (m.cost / modelMax) * 100 : 0}%` }} />
                      </div>
                      <span className="text-xs text-white tabular-nums w-16 text-right shrink-0">{fmtUsd(m.cost)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Card>

          <Card title="System" icon={Server} className="flex-1"
            action={sys && <span className="text-[11px] text-sc-meta tabular-nums">{sys.cpu.cores} cores · {fmtBytes(sys.memory.total_bytes)}</span>}>
            {sys ? (
              <>
                <div className="grid grid-cols-[auto_1fr_1fr] gap-x-6 gap-y-3.5 items-center">
                  <span />
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-sc-text-secondary">Host</span>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-sc-accent">SandCastles</span>

                  <span className="inline-flex items-center gap-1.5 text-xs text-sc-muted"><Cpu size={13} /> CPU</span>
                  <Meter tone="host" pct={sys.cpu.usage_pct} value={`${sys.cpu.usage_pct.toFixed(1)}%`} sub="host" />
                  <Meter tone="sc" pct={scCpuPct} value={`${scCpuPct.toFixed(1)}%`} sub="all services" />

                  <span className="inline-flex items-center gap-1.5 text-xs text-sc-muted"><MemoryStick size={13} /> Memory</span>
                  <Meter tone="host" pct={sys.memory.used_pct} value={`${sys.memory.used_pct.toFixed(0)}%`} sub={`${fmtBytes(sys.memory.used_bytes)} / ${fmtBytes(sys.memory.total_bytes)}`} />
                  <Meter tone="sc" pct={scRamSharePct ?? 0} value={scRamBytes != null ? fmtBytes(scRamBytes) : "-"} sub={scRamSharePct != null ? `${scRamSharePct.toFixed(1)}% of host` : "aggregate"} />
                </div>
                {shownServices.length > 0 && (
                  <div className="mt-4 pt-3 border-t border-sc-border/70 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2">
                    {shownServices.map((c) => (
                      <span key={c.name} className="inline-flex items-center gap-1.5 text-[11px] text-sc-text-secondary">
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${c.state === "running" ? "bg-emerald-500" : "bg-sc-dim"}`} />
                        <span>{c.name.replace(/^sandcastles-/, "")}</span>
                        <span className="text-sc-meta tabular-nums">{typeof c.cpu_pct === "number" ? `${c.cpu_pct.toFixed(1)}%` : "-"}</span>
                      </span>
                    ))}
                  </div>
                )}
              </>
            ) : <div className="text-sm text-sc-meta">Loading system metrics…</div>}
          </Card>
        </div>

        {/* Right column (1/3) */}
        <div className="flex flex-col gap-4">
          <Card title="Alerts" icon={Bell} action={<LinkAction onClick={() => navigate("/alerts")}>All</LinkAction>}>
            {activeAlerts.length === 0 ? (
              <div className="flex items-center gap-2 text-sm text-emerald-300/90 py-2">
                <CheckCircle2 size={16} /> All clear - no active alerts.
              </div>
            ) : (
              <div className="space-y-2.5">
                {activeAlerts.slice(0, 5).map((a) => (
                  <div key={a.id} className="flex items-start gap-2.5">
                    <span className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${SEV[a.severity].dot}`} />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-sc-text-bright leading-snug">{a.title}</div>
                      <div className="text-[10px] text-sc-meta mt-0.5">
                        <span className={SEV[a.severity].text}>{a.severity}</span> · {relTime(a.last_seen_at)}{a.occurrence_count > 1 ? ` · ${a.occurrence_count}×` : ""}
                      </div>
                    </div>
                  </div>
                ))}
                {activeAlerts.length > 5 && (
                  <button onClick={() => navigate("/alerts")} className="text-[11px] text-sc-dim hover:text-sc-accent">+{activeAlerts.length - 5} more</button>
                )}
              </div>
            )}
          </Card>

          <Card title="Services" icon={ShieldCheck} className="flex-1" bodyClassName="flex flex-col justify-center"
            action={<span className={`text-[11px] tabular-nums ${healthyCount === healthRows.length ? "text-emerald-300" : "text-amber-300"}`}>{healthyCount}/{healthRows.length} up</span>}>
            <div className="space-y-2">
              {healthRows.map(([name, st]) => (
                <div key={name} className="flex items-center justify-between py-0.5">
                  <span className="text-sm text-sc-text-secondary">{name}</span>
                  <span className={`inline-flex items-center gap-1.5 text-xs ${st === "ok" ? "text-emerald-300" : "text-red-300"}`}>
                    <span className={`w-2 h-2 rounded-full ${st === "ok" ? "bg-emerald-500" : "bg-red-500"}`} />
                    {st === "ok" ? "Operational" : "Down"}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}
