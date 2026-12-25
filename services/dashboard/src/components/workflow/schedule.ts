/**
 * Visual-schedule helpers - pure functions, no React. Powers the
 * schedule-builder field type (Field.tsx) and the Trigger node's
 * human-readable preview.
 *
 * The builder writes back to the existing `schedule` cron field on
 * the node so the executor side keeps reading exactly what it always
 * read. Users never need to know cron exists - we hide it behind an
 * Advanced section with a toggle.
 *
 * Cron format: 5-field standard (minute hour day-of-month month day-of-week).
 * Compatible with cron-parser used by /v1/schedules.
 */

export type RepeatMode =
  | "none"      // one-shot at start_date+start_time
  | "hourly"    // every hour at :MM
  | "daily"     // every day at HH:MM
  | "weekdays"  // Mon-Fri at HH:MM
  | "weekly"    // selected days of week at HH:MM
  | "monthly"   // selected day-of-month at HH:MM
  | "custom"    // user-supplied cron string

export type EndCondition =
  | { type: "never" }
  | { type: "on_date"; date: string }       // YYYY-MM-DD
  | { type: "after_runs"; count: number }

export interface Schedule {
  start_date?: string         // YYYY-MM-DD
  start_time?: string         // HH:MM (24-hour)
  timezone?: string           // IANA, defaults to browser tz
  repeat: RepeatMode
  weekly_days?: number[]      // 0=Sun..6=Sat
  monthly_day?: number        // 1..31
  end_condition?: EndCondition
}

const DAY_NAMES_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const DAY_NAMES_LONG  = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const

export function defaultSchedule(): Schedule {
  return {
    repeat: "daily",
    start_time: "09:00",
    timezone: detectBrowserTimezone(),
    end_condition: { type: "never" },
  }
}

export function detectBrowserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "America/Los_Angeles" }
  catch { return "America/Los_Angeles" }
}

/** Build a 5-field cron expression from the visual schedule. Returns
 *  empty string for `repeat: 'none'` (one-shot, no cron) and for
 *  `repeat: 'custom'` (user fills cron in advanced). */
export function scheduleToCron(s: Schedule): string {
  const [hh, mm] = (s.start_time ?? "09:00").split(":").map((x) => x.padStart(2, "0"))
  switch (s.repeat) {
    case "none":     return ""
    case "hourly":   return `${stripPad(mm)} * * * *`
    case "daily":    return `${stripPad(mm)} ${stripPad(hh)} * * *`
    case "weekdays": return `${stripPad(mm)} ${stripPad(hh)} * * 1-5`
    case "weekly": {
      const days = (s.weekly_days ?? []).slice().sort((a, b) => a - b)
      if (days.length === 0) return `${stripPad(mm)} ${stripPad(hh)} * * 1` // Mon as a sane default
      return `${stripPad(mm)} ${stripPad(hh)} * * ${days.join(",")}`
    }
    case "monthly": {
      const dom = clamp(s.monthly_day ?? 1, 1, 31)
      return `${stripPad(mm)} ${stripPad(hh)} ${dom} * *`
    }
    case "custom":   return ""
  }
}

/** Plain-English preview. Lives next to the controls in the inspector
 *  so the user always sees what their picks mean. */
export function describeSchedule(s: Schedule): string {
  const time = s.start_time ?? "09:00"
  const tz = s.timezone ?? detectBrowserTimezone()
  const tzLabel = friendlyTimezone(tz)
  const niceTime = formatTime12(time)

  let body: string
  switch (s.repeat) {
    case "none":
      body = s.start_date
        ? `Runs once on ${formatDateLong(s.start_date)} at ${niceTime}`
        : `Runs once at ${niceTime}`
      break
    case "hourly":
      body = `Runs every hour at :${time.split(":")[1] ?? "00"}`
      break
    case "daily":
      body = `Runs every day at ${niceTime}`
      break
    case "weekdays":
      body = `Runs every weekday (Mon-Fri) at ${niceTime}`
      break
    case "weekly": {
      const days = (s.weekly_days ?? []).slice().sort((a, b) => a - b)
      const dayLabels = days.length === 0 ? "Monday" : days.map((d) => DAY_NAMES_LONG[d]).join(", ")
      body = `Runs every ${dayLabels} at ${niceTime}`
      break
    }
    case "monthly": {
      const dom = clamp(s.monthly_day ?? 1, 1, 31)
      body = `Runs on day ${dom} of every month at ${niceTime}`
      break
    }
    case "custom":
      body = `Custom schedule (cron in Advanced)`
      break
  }

  // Timezone suffix.
  body += `, ${tzLabel}`

  // End condition suffix.
  const ec = s.end_condition ?? { type: "never" }
  if (ec.type === "on_date") body += `. Ends on ${formatDateLong(ec.date)}`
  else if (ec.type === "after_runs") body += `. Stops after ${ec.count} run${ec.count === 1 ? "" : "s"}`

  return body
}

/** Try to parse an existing cron expression back into a Schedule so
 *  the builder hydrates correctly when a user edits an old node.
 *  Returns null when the cron doesn't fit a builder-recognized shape;
 *  in that case the inspector falls through to repeat='custom' and
 *  shows the raw string in Advanced. */
export function cronToSchedule(cron: string): Schedule | null {
  if (!cron || typeof cron !== "string") return null
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [m, h, dom, mon, dow] = parts

  // Hourly: "X * * * *"
  if (h === "*" && dom === "*" && mon === "*" && dow === "*" && /^\d+$/.test(m)) {
    return { ...defaultSchedule(), repeat: "hourly", start_time: `00:${m.padStart(2, "0")}` }
  }
  // Daily: "X Y * * *"
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === "*" && mon === "*" && dow === "*") {
    return { ...defaultSchedule(), repeat: "daily", start_time: `${h.padStart(2, "0")}:${m.padStart(2, "0")}` }
  }
  // Weekdays: "X Y * * 1-5"
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === "*" && mon === "*" && dow === "1-5") {
    return { ...defaultSchedule(), repeat: "weekdays", start_time: `${h.padStart(2, "0")}:${m.padStart(2, "0")}` }
  }
  // Weekly: "X Y * * 1,3,5"
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && dom === "*" && mon === "*" && /^[0-6](,[0-6])*$/.test(dow)) {
    const days = dow.split(",").map(Number)
    return { ...defaultSchedule(), repeat: "weekly", weekly_days: days,
             start_time: `${h.padStart(2, "0")}:${m.padStart(2, "0")}` }
  }
  // Monthly: "X Y D * *"
  if (/^\d+$/.test(m) && /^\d+$/.test(h) && /^\d+$/.test(dom) && mon === "*" && dow === "*") {
    return { ...defaultSchedule(), repeat: "monthly", monthly_day: parseInt(dom, 10),
             start_time: `${h.padStart(2, "0")}:${m.padStart(2, "0")}` }
  }
  return null
}

/** Validate a Schedule. Returns the first user-visible error or null. */
export function validateSchedule(s: Schedule): string | null {
  if (s.repeat === "custom") return null   // user owns the cron string in advanced
  if (s.start_time && !/^\d{2}:\d{2}$/.test(s.start_time)) return "Time must be HH:MM"
  if (s.start_date && !/^\d{4}-\d{2}-\d{2}$/.test(s.start_date)) return "Date must be YYYY-MM-DD"
  if (s.repeat === "weekly" && (!s.weekly_days || s.weekly_days.length === 0)) {
    return "Pick at least one day of the week"
  }
  if (s.repeat === "monthly") {
    const d = s.monthly_day ?? 0
    if (d < 1 || d > 31) return "Day of month must be 1-31"
  }
  if (s.end_condition?.type === "on_date" && !/^\d{4}-\d{2}-\d{2}$/.test(s.end_condition.date)) {
    return "End date must be YYYY-MM-DD"
  }
  if (s.end_condition?.type === "after_runs" && s.end_condition.count < 1) {
    return "End-after count must be ≥ 1"
  }
  return null
}

// ── Local helpers ────────────────────────────────────────────────────

function stripPad(s: string): string {
  // "09" → "9", "00" → "0" (cron tolerates both, but cleaner to write).
  const n = parseInt(s, 10)
  return Number.isNaN(n) ? "0" : String(n)
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n))
}

function formatTime12(time: string): string {
  // "14:30" → "2:30 PM"
  const [hh, mm] = time.split(":").map((x) => parseInt(x, 10))
  if (Number.isNaN(hh) || Number.isNaN(mm)) return time
  const h12 = ((hh + 11) % 12) + 1
  const ampm = hh < 12 ? "AM" : "PM"
  return `${h12}:${String(mm).padStart(2, "0")} ${ampm}`
}

function formatDateLong(iso: string): string {
  // "2026-05-06" → "May 6, 2026". Use a fixed locale so the preview
  // doesn't reshape under a non-en user agent.
  try {
    const [y, m, d] = iso.split("-").map((x) => parseInt(x, 10))
    if (!y || !m || !d) return iso
    const date = new Date(Date.UTC(y, m - 1, d))
    return new Intl.DateTimeFormat("en-US", {
      month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
    }).format(date)
  } catch {
    return iso
  }
}

function friendlyTimezone(tz: string): string {
  // Best-effort short label: "America/Los_Angeles" → "Pacific Time"
  // for common US zones; everything else stays as the IANA name so
  // the user sees what they picked.
  const map: Record<string, string> = {
    "America/Los_Angeles": "Pacific Time",
    "America/Denver":      "Mountain Time",
    "America/Chicago":     "Central Time",
    "America/New_York":    "Eastern Time",
    "Europe/London":       "London time",
    "Europe/Berlin":       "Central European time",
    "Asia/Tokyo":          "Tokyo time",
    "Australia/Sydney":    "Sydney time",
    "UTC":                 "UTC",
  }
  return map[tz] ?? tz
}

export const COMMON_TIMEZONES: string[] = [
  "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York",
  "Europe/London", "Europe/Berlin", "Europe/Paris", "Europe/Madrid",
  "Asia/Tokyo", "Asia/Shanghai", "Asia/Kolkata", "Asia/Dubai",
  "Australia/Sydney", "Pacific/Auckland", "UTC",
]

export const DAY_OF_WEEK_LABELS = DAY_NAMES_SHORT
