import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { ChevronLeft, ChevronRight, Loader2, CalendarDays } from "../components/lucide"

// One expanded run of a schedule/system job, as returned by
// GET /v1/schedules/calendar. `at` is a UTC ISO instant; we render it in the
// viewer's local timezone so the grid reads naturally.
interface CalendarOccurrence {
  source_id: string
  kind: "user" | "system"
  name: string
  at: string
  timezone: string
  cron: string
  category: string | null
}

type Mode = "day" | "week" | "month"

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]

// Two-tone scheme: blue = your tasks, red = system. Kept high-contrast so the
// two are easy to tell apart at a glance; the system category (Observability,
// Models, …) still shows as a text badge in the day/agenda rows.
function dotClass(o: CalendarOccurrence): string {
  return o.kind === "user" ? "bg-sc-accent" : "bg-red-500"
}

function startOfDay(d: Date): Date { const x = new Date(d); x.setHours(0, 0, 0, 0); return x }
function addDays(d: Date, n: number): Date { const x = new Date(d); x.setDate(x.getDate() + n); return x }
function addMonths(d: Date, n: number): Date { const x = new Date(d); x.setDate(1); x.setMonth(x.getMonth() + n); return x }
function startOfWeek(d: Date): Date { const x = startOfDay(d); x.setDate(x.getDate() - x.getDay()); return x } // Sunday
function startOfMonthGrid(d: Date): Date { const x = startOfDay(d); x.setDate(1); x.setDate(1 - x.getDay()); return x }

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
}

export default function ScheduleCalendar({ onSelectUser }: { onSelectUser?: (id: string) => void }) {
  // Granularity. Defaults to Day - the most focused view; a full month at once
  // is a lot to scan. Key is versioned so an older default doesn't stick.
  const [mode, setMode] = useState<Mode>(() => {
    const s = typeof localStorage !== "undefined" ? localStorage.getItem("sc_sched_cal_mode_v2") : null
    return s === "day" || s === "week" || s === "month" ? s : "day"
  })
  useEffect(() => {
    try { localStorage.setItem("sc_sched_cal_mode_v2", mode) } catch { /* ignore */ }
  }, [mode])

  // The focused day. Day view shows it; week/month show the period containing it.
  const [anchor, setAnchor] = useState<Date>(() => startOfDay(new Date()))

  const { rangeStart, rangeEnd } = useMemo(() => {
    if (mode === "day") return { rangeStart: startOfDay(anchor), rangeEnd: addDays(startOfDay(anchor), 1) }
    if (mode === "week") { const s = startOfWeek(anchor); return { rangeStart: s, rangeEnd: addDays(s, 7) } }
    const s = startOfMonthGrid(anchor)
    return { rangeStart: s, rangeEnd: addDays(s, 42) }
  }, [mode, anchor])

  const { data, isLoading } = useQuery({
    queryKey: ["schedules-calendar", rangeStart.toISOString(), rangeEnd.toISOString()],
    queryFn: () => apiFetch<{ occurrences: CalendarOccurrence[]; truncated: boolean }>(
      `/v1/schedules/calendar?from=${encodeURIComponent(rangeStart.toISOString())}&to=${encodeURIComponent(rangeEnd.toISOString())}`,
    ),
    refetchInterval: 60000,
  })

  // Bucket occurrences by local day. The server sorts ascending by `at`, so
  // each day's list stays time-ordered.
  const byDay = useMemo(() => {
    const map = new Map<string, CalendarOccurrence[]>()
    for (const o of data?.occurrences ?? []) {
      const k = dayKey(new Date(o.at))
      const arr = map.get(k)
      if (arr) arr.push(o)
      else map.set(k, [o])
    }
    return map
  }, [data])

  const todayKey = dayKey(new Date())

  const navigate = (dir: 1 | -1) => {
    setAnchor((a) => (mode === "day" ? addDays(a, dir) : mode === "week" ? addDays(a, dir * 7) : addMonths(a, dir)))
  }
  const goToday = () => setAnchor(startOfDay(new Date()))
  const drillToDay = (d: Date) => { setAnchor(startOfDay(d)); setMode("day") }

  const label = useMemo(() => {
    if (mode === "day") return anchor.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", year: "numeric" })
    if (mode === "week") {
      const s = startOfWeek(anchor)
      const e = addDays(s, 6)
      return `${s.toLocaleDateString([], { month: "short", day: "numeric" })} - ${e.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}`
    }
    return `${MONTHS[anchor.getMonth()]} ${anchor.getFullYear()}`
  }, [mode, anchor])

  // A full-width agenda row (Day view + drill targets).
  const eventRow = (o: CalendarOccurrence, i: number) => (
    <button
      key={i}
      onClick={() => { if (o.kind === "user" && onSelectUser) onSelectUser(o.source_id) }}
      className={`w-full flex items-center gap-3 px-3 py-2 text-left ${o.kind === "user" ? "hover:bg-sc-elevated/50" : "cursor-default"}`}
    >
      <span className="text-xs font-mono text-sc-text-secondary w-16 shrink-0 tabular-nums">{fmtTime(o.at)}</span>
      <span className={`shrink-0 w-2 h-2 rounded-full ${dotClass(o)}`} />
      <span className="text-sm text-sc-text-bright truncate flex-1 min-w-0">{o.name}</span>
      <span className={`text-[9px] px-1.5 py-0.5 rounded uppercase shrink-0 ${o.kind === "user" ? "bg-sc-accent/10 text-sc-accent" : "bg-sc-border-strong text-sc-muted"}`}>
        {o.kind === "user" ? "Task" : (o.category ?? "System")}
      </span>
    </button>
  )

  // A compact pill (month cells + week columns).
  const eventPill = (o: CalendarOccurrence, j: number, clickable = false) => {
    const inner = (
      <>
        <span className={`shrink-0 w-1.5 h-1.5 rounded-full ${dotClass(o)}`} />
        <span className="text-[10px] text-sc-text-secondary truncate">
          <span className="text-sc-dim">{fmtTime(o.at)}</span> {o.name}
        </span>
      </>
    )
    if (clickable) {
      return (
        <button
          key={j}
          onClick={() => { if (o.kind === "user" && onSelectUser) onSelectUser(o.source_id) }}
          title={`${fmtTime(o.at)} · ${o.name}`}
          className={`flex items-center gap-1 min-w-0 w-full text-left rounded px-1 py-0.5 ${o.kind === "user" ? "hover:bg-sc-elevated" : ""}`}
        >
          {inner}
        </button>
      )
    }
    return <div key={j} className="flex items-center gap-1 min-w-0 px-1" title={`${fmtTime(o.at)} · ${o.name}`}>{inner}</div>
  }

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <button onClick={() => navigate(-1)} aria-label="Previous" className="p-1.5 rounded border border-sc-border-strong text-sc-dim hover:text-white hover:bg-sc-elevated">
            <ChevronLeft size={16} />
          </button>
          <h2 className="text-base font-bold text-white text-center min-w-[12rem] whitespace-nowrap">{label}</h2>
          <button onClick={() => navigate(1)} aria-label="Next" className="p-1.5 rounded border border-sc-border-strong text-sc-dim hover:text-white hover:bg-sc-elevated">
            <ChevronRight size={16} />
          </button>
          <button onClick={goToday} className="ml-1 px-2.5 py-1 rounded border border-sc-border-strong text-xs text-sc-text-secondary hover:bg-sc-elevated">Today</button>
          {isLoading && <Loader2 size={14} className="animate-spin text-sc-dim" />}
        </div>
        <div className="flex items-center gap-3">
          <div className="flex items-center rounded-lg border border-sc-border-strong overflow-hidden">
            {(["day", "week", "month"] as Mode[]).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`px-2.5 py-1 text-xs capitalize ${mode === m ? "bg-sc-accent text-white" : "text-sc-dim hover:bg-sc-elevated"}`}
              >
                {m}
              </button>
            ))}
          </div>
          <div className="hidden sm:flex items-center gap-3 text-[10px] text-sc-dim">
            <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-sc-accent" /> Your tasks</span>
            <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-red-500" /> System</span>
          </div>
        </div>
      </div>

      {data?.truncated && (
        <div className="text-[10px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1">
          Showing a capped number of runs for this range - very frequent schedules are truncated.
        </div>
      )}

      {/* ── Day ─────────────────────────────────────────────── */}
      {mode === "day" && (() => {
        const occs = byDay.get(dayKey(anchor)) ?? []
        return (
          <div className="rounded-lg border border-sc-border bg-sc-surface/40">
            <div className="px-3 py-2 border-b border-sc-border flex items-center gap-2">
              <CalendarDays size={14} className="text-sc-accent" />
              <h3 className="text-sm font-semibold text-sc-text-bright">{occs.length} run{occs.length === 1 ? "" : "s"} scheduled</h3>
            </div>
            {occs.length === 0 ? (
              <div className="px-3 py-6 text-xs text-sc-dim italic text-center">Nothing scheduled for this day.</div>
            ) : (
              <div className="divide-y divide-sc-border/60">{occs.map((o, i) => eventRow(o, i))}</div>
            )}
          </div>
        )
      })()}

      {/* ── Week ────────────────────────────────────────────── */}
      {mode === "week" && (
        <div className="overflow-x-auto">
          <div className="grid grid-cols-7 gap-2 min-w-[720px]">
            {Array.from({ length: 7 }, (_, i) => addDays(startOfWeek(anchor), i)).map((d) => {
              const k = dayKey(d)
              const isToday = k === todayKey
              const occs = byDay.get(k) ?? []
              return (
                <div key={k} className={`rounded-lg border bg-sc-surface/40 overflow-hidden ${isToday ? "border-sc-accent" : "border-sc-border"}`}>
                  <button
                    onClick={() => drillToDay(d)}
                    className="w-full px-2 py-1.5 border-b border-sc-border flex items-center justify-between hover:bg-sc-elevated/40"
                  >
                    <span className="text-[10px] uppercase tracking-wide text-sc-dim">{WEEKDAYS[d.getDay()]}</span>
                    <span className={`text-xs font-semibold h-5 w-5 flex items-center justify-center rounded-full ${isToday ? "bg-sc-accent text-white" : "text-sc-text-secondary"}`}>{d.getDate()}</span>
                  </button>
                  <div className="p-1 flex flex-col gap-0.5 min-h-[96px]">
                    {occs.length === 0
                      ? <span className="text-[10px] text-sc-meta italic px-1 py-1">-</span>
                      : occs.map((o, j) => eventPill(o, j, true))}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Month ───────────────────────────────────────────── */}
      {mode === "month" && (
        <div className="rounded-lg border border-sc-border bg-sc-surface overflow-hidden">
          <div className="grid grid-cols-7 border-b border-sc-border bg-sc-surface/60">
            {WEEKDAYS.map((w) => (
              <div key={w} className="px-2 py-1.5 text-[10px] font-medium text-sc-dim text-center uppercase tracking-wide">{w}</div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {Array.from({ length: 42 }, (_, i) => addDays(startOfMonthGrid(anchor), i)).map((d, i) => {
              const k = dayKey(d)
              const inMonth = d.getMonth() === anchor.getMonth()
              const isToday = k === todayKey
              const occs = byDay.get(k) ?? []
              return (
                <button
                  key={k}
                  onClick={() => drillToDay(d)}
                  title="Open this day"
                  className={`min-h-[84px] text-left p-1.5 border-b border-r border-sc-border/60 flex flex-col gap-1 transition-colors
                    ${i % 7 === 6 ? "border-r-0" : ""}
                    ${i >= 35 ? "border-b-0" : ""}
                    ${inMonth ? "bg-transparent" : "bg-sc-bg/40"}
                    hover:bg-sc-elevated/40`}
                >
                  <div className="flex items-center justify-between">
                    <span className={`text-xs font-medium h-5 w-5 flex items-center justify-center rounded-full
                      ${isToday ? "bg-sc-accent text-white" : inMonth ? "text-sc-text-secondary" : "text-sc-meta"}`}>
                      {d.getDate()}
                    </span>
                    {occs.length > 0 && <span className="text-[9px] text-sc-dim">{occs.length}</span>}
                  </div>
                  <div className="flex flex-col gap-0.5 overflow-hidden">
                    {occs.slice(0, 3).map((o, j) => eventPill(o, j))}
                    {occs.length > 3 && <span className="text-[9px] text-sc-dim pl-2.5">+{occs.length - 3} more</span>}
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
