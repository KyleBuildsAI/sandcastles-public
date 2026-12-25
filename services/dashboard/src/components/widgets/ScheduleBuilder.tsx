import { useState, useEffect } from "react"

/**
 * Two-field recurrence builder for widget refresh schedules. Field 1 is the
 * frequency unit; field 2 adjusts to it (an interval for minutes/hours, a time
 * for daily, a weekday/day-of-month plus time for weekly/monthly). It emits a
 * standard 5-field cron and shows a live plain-English summary. The parent owns
 * the cron string (posted to /v1/schedules).
 */
type Unit = "minutes" | "hours" | "daily" | "weekly" | "monthly"

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function to12h(hhmm: string): string {
  const [h, m] = hhmm.split(":").map((n) => parseInt(n, 10) || 0)
  const period = h < 12 ? "AM" : "PM"
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${String(m).padStart(2, "0")} ${period}`
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, isNaN(v) ? lo : v))

const INPUT = "text-xs bg-sc-surface border border-sc-border rounded px-2 py-1.5 text-sc-text-bright focus:outline-none focus:border-sc-accent [color-scheme:dark]"

export default function ScheduleBuilder({ onChange }: { onChange: (cron: string) => void }) {
  const [unit, setUnit] = useState<Unit>("daily")
  const [every, setEvery] = useState(30)     // interval for minutes / hours
  const [time, setTime] = useState("08:00")   // HH:MM for daily / weekly / monthly
  const [weekday, setWeekday] = useState(1)    // 0-6 for weekly
  const [dayOfMonth, setDayOfMonth] = useState(1) // 1-31 for monthly

  const [h, m] = time.split(":").map((n) => parseInt(n, 10) || 0)

  let cron = ""
  let summary = ""
  switch (unit) {
    case "minutes":
      cron = `*/${every} * * * *`
      summary = `Every ${every} minute${every === 1 ? "" : "s"}`
      break
    case "hours":
      cron = `0 */${every} * * *`
      summary = `Every ${every} hour${every === 1 ? "" : "s"}, on the hour`
      break
    case "daily":
      cron = `${m} ${h} * * *`
      summary = `Every day at ${to12h(time)}`
      break
    case "weekly":
      cron = `${m} ${h} * * ${weekday}`
      summary = `Every ${WEEKDAYS[weekday]} at ${to12h(time)}`
      break
    case "monthly":
      cron = `${m} ${h} ${dayOfMonth} * *`
      summary = `On day ${dayOfMonth} of each month at ${to12h(time)}`
      break
  }

  // Emit the cron whenever any field changes (and on mount).
  useEffect(() => { onChange(cron) }, [cron]) // eslint-disable-line react-hooks/exhaustive-deps

  const showTime = unit === "daily" || unit === "weekly" || unit === "monthly"

  return (
    <div className="w-full space-y-2">
      <div className="flex items-center flex-wrap gap-2">
        {/* Field 1 - frequency unit */}
        <select value={unit} onChange={(e) => setUnit(e.target.value as Unit)} className={INPUT.replace("text-sc-text-bright", "text-sc-text")}>
          <option value="minutes">Every N minutes</option>
          <option value="hours">Every N hours</option>
          <option value="daily">Daily</option>
          <option value="weekly">Weekly</option>
          <option value="monthly">Monthly</option>
        </select>

        {/* Field 2 - adjusts to the unit */}
        {(unit === "minutes" || unit === "hours") && (
          <label className="flex items-center gap-1.5 text-xs text-sc-muted">
            every
            <input type="number" min={1} max={unit === "minutes" ? 59 : 23} value={every}
              onChange={(e) => setEvery(clamp(parseInt(e.target.value, 10), 1, unit === "minutes" ? 59 : 23))}
              className={`w-16 ${INPUT}`} />
            {unit === "minutes" ? "minutes" : "hours"}
          </label>
        )}

        {unit === "weekly" && (
          <select value={weekday} onChange={(e) => setWeekday(parseInt(e.target.value, 10))} className={INPUT.replace("text-sc-text-bright", "text-sc-text")}>
            {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
        )}

        {unit === "monthly" && (
          <label className="flex items-center gap-1.5 text-xs text-sc-muted">
            on day
            <input type="number" min={1} max={31} value={dayOfMonth}
              onChange={(e) => setDayOfMonth(clamp(parseInt(e.target.value, 10), 1, 31))}
              className={`w-16 ${INPUT}`} />
          </label>
        )}

        {showTime && (
          <label className="flex items-center gap-1.5 text-xs text-sc-muted">
            at
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={INPUT} />
          </label>
        )}
      </div>

      <p className="text-[11px] text-sc-dim">
        <span className="text-sc-accent font-medium">{summary}</span> · your local time
      </p>
    </div>
  )
}
