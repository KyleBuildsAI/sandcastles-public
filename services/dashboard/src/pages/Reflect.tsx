/**
 * Reflect - understand how you use SandCastles.
 *
 * Modeled on Claude Reflect (July 2026): pick a lookback window (1/3/6/12
 * months), see WHEN you use the system - a GitHub-style activity heatmap,
 * weekday/hour rhythms, streaks - and WHAT you use it for (feature mix,
 * models, spend). "Reflect with AI" writes a short narrative over the
 * aggregates and conversation titles only (never message bodies) and always
 * ends with one mindful-use question.
 */
import { useMemo, useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import ReportMarkdown from "../components/ReportMarkdown"
import Switch from "../components/ui/Switch"
import {
  Sparkles, Loader2, Flame, CalendarDays, Clock, MessageSquare, Bot, DollarSign, RefreshCw,
} from "../components/lucide"

interface DayCell { day: string; total: number; chat: number; task: number; agent: number }
interface Stats {
  months: number
  by_weekday: Array<{ weekday: number; n: number }>
  by_hour: Array<{ hour: number; n: number }>
  streak: { current: number; longest: number; active_days: number }
  totals: { conversations: number; messages: number; tasks: number; agent_runs: number; spend: number; this_week: number; last_week: number }
  top_models: Array<{ model: string; calls: number; cost: number }>
  features: Array<{ feature: string; n: number }>
}
interface Report { id: string; months: number; body: string; question: string | null; created_at: string }

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const RANGES = [1, 3, 6, 12] as const

function hourLabel(h: number): string {
  if (h === 0) return "midnight"
  if (h === 12) return "noon"
  return h < 12 ? `${h} AM` : `${h - 12} PM`
}

/** GitHub-style contribution heatmap: columns = weeks, rows = Sun..Sat. */
function Heatmap({ days, months }: { days: DayCell[]; months: number }) {
  const { weeks, monthLabels, max } = useMemo(() => {
    const byDay = new Map(days.map((d) => [d.day, d]))
    const end = new Date()
    const start = new Date(end)
    start.setMonth(start.getMonth() - months)
    start.setDate(start.getDate() - start.getDay()) // back to Sunday
    const weeksArr: Array<Array<{ day: string; cell: DayCell | null; future: boolean }>> = []
    const labels: Array<{ index: number; label: string }> = []
    let lastMonth = -1
    const cursor = new Date(start)
    while (cursor <= end) {
      const week: Array<{ day: string; cell: DayCell | null; future: boolean }> = []
      for (let i = 0; i < 7; i++) {
        const iso = cursor.toLocaleDateString("en-CA")
        week.push({ day: iso, cell: byDay.get(iso) ?? null, future: cursor > end })
        cursor.setDate(cursor.getDate() + 1)
      }
      const firstOfWeek = new Date(week[0].day)
      if (firstOfWeek.getMonth() !== lastMonth) {
        lastMonth = firstOfWeek.getMonth()
        labels.push({ index: weeksArr.length, label: firstOfWeek.toLocaleDateString([], { month: "short" }) })
      }
      weeksArr.push(week)
    }
    const maxN = Math.max(1, ...days.map((d) => d.total))
    return { weeks: weeksArr, monthLabels: labels, max: maxN }
  }, [days, months])

  const level = (n: number) => n === 0 ? 0 : n <= max * 0.25 ? 1 : n <= max * 0.5 ? 2 : n <= max * 0.75 ? 3 : 4
  const CELL_STYLES = [
    "bg-sc-elevated",
    "bg-sc-accent/25", "bg-sc-accent/50", "bg-sc-accent/75", "bg-sc-accent",
  ]

  return (
    <div className="overflow-x-auto pb-1">
      <div className="inline-block min-w-0">
        <div className="flex text-[9px] text-sc-dim mb-1 ml-8">
          {weeks.map((_, i) => {
            const lbl = monthLabels.find((m) => m.index === i)
            return <div key={i} className="w-[13px] shrink-0">{lbl ? lbl.label : ""}</div>
          })}
        </div>
        <div className="flex gap-0">
          <div className="flex flex-col justify-between text-[9px] text-sc-dim pr-1.5 py-px w-8 shrink-0">
            <span>Sun</span><span>Wed</span><span>Sat</span>
          </div>
          <div className="flex gap-[3px]">
            {weeks.map((week, wi) => (
              <div key={wi} className="flex flex-col gap-[3px]">
                {week.map((d) => (
                  <div
                    key={d.day}
                    title={d.future ? "" : `${d.day}: ${d.cell?.total ?? 0} action${(d.cell?.total ?? 0) === 1 ? "" : "s"}${d.cell ? ` (${d.cell.chat} chat, ${d.cell.task} tasks, ${d.cell.agent} agent runs)` : ""}`}
                    className={`w-[10px] h-[10px] rounded-[2px] ${d.future ? "opacity-0" : CELL_STYLES[level(d.cell?.total ?? 0)]}`}
                  />
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-1 mt-2 ml-8 text-[9px] text-sc-dim">
          Less {CELL_STYLES.map((c, i) => <span key={i} className={`w-[10px] h-[10px] rounded-[2px] inline-block ${c}`} />)} More
        </div>
      </div>
    </div>
  )
}

function MiniBars({ data, labelOf, highlight }: {
  data: Array<{ key: number; n: number }>
  labelOf: (k: number) => string
  highlight: number | null
}) {
  const max = Math.max(1, ...data.map((d) => d.n))
  return (
    <div className="flex items-end gap-[2px] h-16">
      {data.map((d) => (
        <div key={d.key} className="flex-1 h-full flex items-end min-w-0" title={`${labelOf(d.key)}: ${d.n}`}>
          <div className={`w-full rounded-t ${d.key === highlight ? "bg-sc-accent" : "bg-sc-accent/30"}`}
            style={{ height: `${Math.max(d.n > 0 ? 6 : 2, (d.n / max) * 100)}%` }} />
        </div>
      ))}
    </div>
  )
}

export default function Reflect() {
  const qc = useQueryClient()
  const [months, setMonths] = useState<(typeof RANGES)[number]>(3)

  const activityQ = useQuery({
    queryKey: ["reflect-activity", months],
    queryFn: () => apiFetch<{ days: DayCell[] }>(`/v1/reflect/activity?months=${months}`),
  })
  const statsQ = useQuery({
    queryKey: ["reflect-stats", months],
    queryFn: () => apiFetch<Stats>(`/v1/reflect/stats?months=${months}`),
  })
  const reportsQ = useQuery({
    queryKey: ["reflect-reports"],
    queryFn: () => apiFetch<{ reports: Report[] }>("/v1/reflect/reports"),
  })
  const generate = useMutation({
    mutationFn: () => apiFetch<Report>("/v1/reflect/generate", { method: "POST", body: JSON.stringify({ months }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["reflect-reports"] }),
  })

  // Weekly digest preference (Sunday 6 PM push + Telegram). Default on.
  const prefsQ = useQuery({
    queryKey: ["preferences"],
    queryFn: () => apiFetch<{ preferences: Record<string, unknown> }>("/v1/preferences"),
  })
  const digestOn = prefsQ.data ? prefsQ.data.preferences.reflect_digest_enabled !== "false" && prefsQ.data.preferences.reflect_digest_enabled !== false : true
  const setDigest = useMutation({
    mutationFn: (on: boolean) => apiFetch("/v1/preferences", { method: "PUT", body: JSON.stringify({ preferences: { reflect_digest_enabled: on } }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["preferences"] }),
  })

  const stats = statsQ.data
  const days = activityQ.data?.days ?? []
  const busiestDay = stats && stats.by_weekday.length > 0
    ? stats.by_weekday.reduce((a, b) => (b.n > a.n ? b : a)) : null
  const busiestHour = stats && stats.by_hour.length > 0
    ? stats.by_hour.reduce((a, b) => (b.n > a.n ? b : a)) : null
  const weekDelta = stats ? stats.totals.this_week - stats.totals.last_week : 0
  const latestReport = (reportsQ.data?.reports ?? [])[0]

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      {/* Header */}
      <div className="flex items-start gap-3 flex-wrap">
        <div className="w-11 h-11 rounded-xl bg-sc-accent/15 border border-sc-accent/30 flex items-center justify-center shrink-0">
          <Sparkles className="text-sc-accent" size={22} />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-bold text-sc-text">Reflect</h1>
          <p className="text-sm text-sc-muted">How you actually use SandCastles: your rhythms, your topics, your patterns. The AI reflection reads only aggregates and conversation titles, never your messages.</p>
        </div>
        <div className="flex rounded-lg border border-sc-border overflow-hidden text-xs shrink-0">
          {RANGES.map((m) => (
            <button key={m} onClick={() => setMonths(m)}
              className={`px-2.5 py-1.5 ${months === m ? "bg-sc-accent text-white" : "text-sc-muted hover:bg-sc-hover"}`}>
              {m}mo
            </button>
          ))}
        </div>
      </div>

      {/* Headline insights */}
      {stats && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
            <div className="text-[11px] text-sc-muted flex items-center gap-1"><CalendarDays size={12} /> Your day</div>
            <div className="text-lg font-bold text-sc-text mt-0.5">{busiestDay ? WEEKDAYS[busiestDay.weekday] : "-"}</div>
            <div className="text-[10px] text-sc-dim">most active weekday</div>
          </div>
          <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
            <div className="text-[11px] text-sc-muted flex items-center gap-1"><Clock size={12} /> Your hour</div>
            <div className="text-lg font-bold text-sc-text mt-0.5">{busiestHour ? hourLabel(busiestHour.hour) : "-"}</div>
            <div className="text-[10px] text-sc-dim">peak usage time</div>
          </div>
          <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
            <div className="text-[11px] text-sc-muted flex items-center gap-1"><Flame size={12} className="text-amber-400" /> Streak</div>
            <div className="text-lg font-bold text-sc-text mt-0.5 tabular-nums">{stats.streak.current} day{stats.streak.current === 1 ? "" : "s"}</div>
            <div className="text-[10px] text-sc-dim">longest {stats.streak.longest} · active {stats.streak.active_days} days</div>
          </div>
          <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3">
            <div className="text-[11px] text-sc-muted flex items-center gap-1"><MessageSquare size={12} /> This week</div>
            <div className="text-lg font-bold text-sc-text mt-0.5 tabular-nums">{stats.totals.this_week}</div>
            <div className={`text-[10px] ${weekDelta >= 0 ? "text-emerald-400" : "text-sc-dim"}`}>{weekDelta >= 0 ? "▲" : "▼"} {Math.abs(weekDelta)} vs last week</div>
          </div>
        </div>
      )}

      {/* Heatmap */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4">
        <div className="text-xs font-medium text-sc-text mb-3">Activity - every chat message, task, and agent run</div>
        {activityQ.isLoading
          ? <div className="text-sm text-sc-muted py-6 text-center"><Loader2 size={14} className="animate-spin inline mr-2" />Loading…</div>
          : <Heatmap days={days} months={months} />}
      </div>

      {/* Rhythms */}
      {stats && (
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="rounded-xl border border-sc-border bg-sc-surface p-4">
            <div className="text-xs font-medium text-sc-text mb-2">By weekday</div>
            <MiniBars
              data={Array.from({ length: 7 }, (_, i) => ({ key: i, n: stats.by_weekday.find((w) => w.weekday === i)?.n ?? 0 }))}
              labelOf={(k) => WEEKDAYS[k]}
              highlight={busiestDay?.weekday ?? null}
            />
            <div className="flex justify-between text-[9px] text-sc-dim mt-1"><span>Sun</span><span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span></div>
          </div>
          <div className="rounded-xl border border-sc-border bg-sc-surface p-4">
            <div className="text-xs font-medium text-sc-text mb-2">By hour of day</div>
            <MiniBars
              data={Array.from({ length: 24 }, (_, i) => ({ key: i, n: stats.by_hour.find((h) => h.hour === i)?.n ?? 0 }))}
              labelOf={hourLabel}
              highlight={busiestHour?.hour ?? null}
            />
            <div className="flex justify-between text-[9px] text-sc-dim mt-1"><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>11p</span></div>
          </div>
        </div>
      )}

      {/* What you use */}
      {stats && (
        <div className="grid sm:grid-cols-2 gap-3">
          <div className="rounded-xl border border-sc-border bg-sc-surface p-4 space-y-2">
            <div className="text-xs font-medium text-sc-text">What you did ({months}mo)</div>
            {[
              { label: "Chat messages", n: stats.totals.messages, icon: <MessageSquare size={12} /> },
              { label: "Conversations", n: stats.totals.conversations, icon: <MessageSquare size={12} /> },
              { label: "Tasks run", n: stats.totals.tasks, icon: <Bot size={12} /> },
              { label: "Agent runs", n: stats.totals.agent_runs, icon: <Bot size={12} /> },
              ...stats.features.map((f) => ({ label: f.feature, n: f.n, icon: <Sparkles size={12} /> })),
            ].map((row) => (
              <div key={row.label} className="flex items-center gap-2 text-xs">
                <span className="text-sc-dim">{row.icon}</span>
                <span className="text-sc-muted flex-1">{row.label}</span>
                <span className="text-sc-text font-medium tabular-nums">{row.n.toLocaleString()}</span>
              </div>
            ))}
            <div className="flex items-center gap-2 text-xs pt-1 border-t border-sc-border">
              <DollarSign size={12} className="text-sc-dim" />
              <span className="text-sc-muted flex-1">Model spend</span>
              <span className="text-sc-text font-medium tabular-nums">${stats.totals.spend.toFixed(2)}</span>
            </div>
          </div>
          <div className="rounded-xl border border-sc-border bg-sc-surface p-4 space-y-2">
            <div className="text-xs font-medium text-sc-text">Models you leaned on</div>
            {stats.top_models.length === 0 && <div className="text-xs text-sc-dim">No model calls in this window.</div>}
            {stats.top_models.map((m) => {
              const maxCalls = Math.max(1, ...stats.top_models.map((x) => x.calls))
              return (
                <div key={m.model} className="text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-sc-muted flex-1 truncate">{m.model}</span>
                    <span className="text-sc-dim tabular-nums">{m.calls.toLocaleString()} calls · ${m.cost.toFixed(2)}</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-sc-elevated mt-1 overflow-hidden">
                    <div className="h-full bg-sc-accent/60" style={{ width: `${(m.calls / maxCalls) * 100}%` }} />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* AI reflection */}
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles size={14} className="text-sc-accent" />
          <div className="text-xs font-medium text-sc-text">Your reflection</div>
          <button onClick={() => generate.mutate()} disabled={generate.isPending}
            className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sc-accent text-white text-xs font-medium hover:brightness-110 disabled:opacity-50">
            {generate.isPending ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {latestReport ? "Reflect again" : "Reflect with AI"}
          </button>
        </div>
        {generate.isError && <div className="text-xs text-sc-error">{(generate.error as Error)?.message ?? "Couldn't generate."}</div>}
        {!latestReport && !generate.isPending && (
          <p className="text-xs text-sc-dim">Get a short, personal read on your usage: what you worked on, your working style, and one question worth sitting with. Uses only the numbers above and your conversation titles.</p>
        )}
        {latestReport && (
          <div className="space-y-3">
            <div className="text-[10px] text-sc-dim">{new Date(latestReport.created_at).toLocaleString()} · last {latestReport.months} month{latestReport.months === 1 ? "" : "s"}</div>
            <div className="text-sm"><ReportMarkdown content={latestReport.body} /></div>
            {latestReport.question && (
              <div className="rounded-lg border border-sc-accent/30 bg-sc-accent/5 px-3 py-2.5 text-sm text-sc-text">
                <span className="text-[10px] uppercase tracking-wide text-sc-accent block mb-1">Worth reflecting on</span>
                {latestReport.question}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Weekly digest */}
      <div className="rounded-xl border border-sc-border bg-sc-surface px-4 py-3 flex items-center gap-4">
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-sc-text">Weekly digest</div>
          <p className="text-xs text-sc-dim mt-0.5">Every Sunday at 6 PM, get "your week in SandCastles" on your phone (push) and Telegram: actions, busiest day, spend. Quiet weeks send nothing.</p>
        </div>
        <Switch id="reflect-digest" checked={digestOn} onCheckedChange={(v) => setDigest.mutate(v)} ariaLabel="Weekly digest" />
      </div>
    </div>
  )
}
