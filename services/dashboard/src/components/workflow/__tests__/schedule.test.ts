/**
 * Unit tests for the visual-schedule helpers (schedule.ts).
 *
 * This module is pure - no React, no I/O, no fetch - so these are plain
 * data-in / data-out assertions. We drive every exported function
 * (defaultSchedule, detectBrowserTimezone, scheduleToCron, describeSchedule,
 * cronToSchedule, validateSchedule) plus the exported constants
 * (COMMON_TIMEZONES, DAY_OF_WEEK_LABELS) through every branch. The private
 * helpers (stripPad, clamp, formatTime12, formatDateLong, friendlyTimezone)
 * are exercised indirectly via the public surface.
 *
 * Vitest, jsdom environment (per vitest.config.ts). The file is `.test.ts`
 * (no JSX). Extensionless import to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  defaultSchedule,
  detectBrowserTimezone,
  scheduleToCron,
  describeSchedule,
  cronToSchedule,
  validateSchedule,
  COMMON_TIMEZONES,
  DAY_OF_WEEK_LABELS,
} from "../schedule"
import type { Schedule, RepeatMode, EndCondition } from "../schedule"

// ── detectBrowserTimezone ─────────────────────────────────────────────────

describe("detectBrowserTimezone", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("returns the resolved IANA zone from Intl when available", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () => ({ resolvedOptions: () => ({ timeZone: "Europe/Paris" }) }) as unknown as Intl.DateTimeFormat,
    )
    expect(detectBrowserTimezone()).toBe("Europe/Paris")
  })

  it("falls back to America/Los_Angeles when the resolved zone is empty", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(
      () => ({ resolvedOptions: () => ({ timeZone: "" }) }) as unknown as Intl.DateTimeFormat,
    )
    expect(detectBrowserTimezone()).toBe("America/Los_Angeles")
  })

  it("falls back to America/Los_Angeles when Intl throws", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new Error("no Intl here")
    })
    expect(detectBrowserTimezone()).toBe("America/Los_Angeles")
  })

  it("returns a non-empty string in the real jsdom environment", () => {
    // No mock - exercise the genuine resolved-options path.
    const tz = detectBrowserTimezone()
    expect(typeof tz).toBe("string")
    expect(tz.length).toBeGreaterThan(0)
  })
})

// ── defaultSchedule ───────────────────────────────────────────────────────

describe("defaultSchedule", () => {
  it("returns a daily 09:00 schedule that never ends, with a detected tz", () => {
    const s = defaultSchedule()
    expect(s.repeat).toBe("daily")
    expect(s.start_time).toBe("09:00")
    expect(s.end_condition).toEqual({ type: "never" })
    expect(typeof s.timezone).toBe("string")
    expect((s.timezone ?? "").length).toBeGreaterThan(0)
  })

  it("returns a fresh object each call (no shared mutable state)", () => {
    const a = defaultSchedule()
    const b = defaultSchedule()
    expect(a).not.toBe(b)
    expect(a.end_condition).not.toBe(b.end_condition)
  })
})

// ── scheduleToCron ────────────────────────────────────────────────────────

describe("scheduleToCron", () => {
  it("returns empty string for repeat:'none' (one-shot, no cron)", () => {
    expect(scheduleToCron({ repeat: "none", start_time: "09:00" })).toBe("")
  })

  it("returns empty string for repeat:'custom' (advanced cron is user-owned)", () => {
    expect(scheduleToCron({ repeat: "custom", start_time: "09:00" })).toBe("")
  })

  it("builds an hourly cron at the chosen minute", () => {
    expect(scheduleToCron({ repeat: "hourly", start_time: "08:15" })).toBe("15 * * * *")
  })

  it("strips the zero-pad on the minute for hourly", () => {
    expect(scheduleToCron({ repeat: "hourly", start_time: "08:05" })).toBe("5 * * * *")
  })

  it("builds a daily cron at HH:MM with padding stripped", () => {
    expect(scheduleToCron({ repeat: "daily", start_time: "09:30" })).toBe("30 9 * * *")
  })

  it("builds a daily cron at midnight (00:00 → '0 0')", () => {
    expect(scheduleToCron({ repeat: "daily", start_time: "00:00" })).toBe("0 0 * * *")
  })

  it("defaults the time to 09:00 when start_time is absent", () => {
    expect(scheduleToCron({ repeat: "daily" })).toBe("0 9 * * *")
  })

  it("builds a weekdays cron (Mon-Fri)", () => {
    expect(scheduleToCron({ repeat: "weekdays", start_time: "07:45" })).toBe("45 7 * * 1-5")
  })

  it("builds a weekly cron from sorted, comma-joined days", () => {
    expect(
      scheduleToCron({ repeat: "weekly", start_time: "10:00", weekly_days: [5, 1, 3] }),
    ).toBe("0 10 * * 1,3,5")
  })

  it("defaults weekly to Monday when no days are selected", () => {
    expect(scheduleToCron({ repeat: "weekly", start_time: "10:00", weekly_days: [] })).toBe(
      "0 10 * * 1",
    )
  })

  it("defaults weekly to Monday when weekly_days is undefined", () => {
    expect(scheduleToCron({ repeat: "weekly", start_time: "10:00" })).toBe("0 10 * * 1")
  })

  it("does not mutate the caller's weekly_days array when sorting", () => {
    const days = [6, 0, 2]
    scheduleToCron({ repeat: "weekly", start_time: "10:00", weekly_days: days })
    expect(days).toEqual([6, 0, 2])
  })

  it("builds a monthly cron at the chosen day-of-month", () => {
    expect(scheduleToCron({ repeat: "monthly", start_time: "06:00", monthly_day: 15 })).toBe(
      "0 6 15 * *",
    )
  })

  it("defaults monthly day to 1 when monthly_day is absent", () => {
    expect(scheduleToCron({ repeat: "monthly", start_time: "06:00" })).toBe("0 6 1 * *")
  })

  it("clamps an out-of-range monthly_day up to 31", () => {
    expect(scheduleToCron({ repeat: "monthly", start_time: "06:00", monthly_day: 99 })).toBe(
      "0 6 31 * *",
    )
  })

  it("clamps an out-of-range monthly_day up from 0 to 1", () => {
    expect(scheduleToCron({ repeat: "monthly", start_time: "06:00", monthly_day: 0 })).toBe(
      "0 6 1 * *",
    )
  })

  it("coerces a non-numeric minute to 0 via stripPad", () => {
    // "ab" has no colon-split second part → mm becomes undefined → "09:00"
    // default kicks in only when start_time is nullish, so we force a bad time
    // where the minute parses to NaN and stripPad returns "0".
    expect(scheduleToCron({ repeat: "hourly", start_time: "08:xx" })).toBe("0 * * * *")
  })
})

// ── describeSchedule ──────────────────────────────────────────────────────

describe("describeSchedule", () => {
  it("describes a one-shot run with no date", () => {
    expect(describeSchedule({ repeat: "none", start_time: "14:30", timezone: "UTC" })).toBe(
      "Runs once at 2:30 PM, UTC",
    )
  })

  it("describes a one-shot run on a specific date", () => {
    expect(
      describeSchedule({ repeat: "none", start_time: "09:00", start_date: "2026-05-06", timezone: "UTC" }),
    ).toBe("Runs once on May 6, 2026 at 9:00 AM, UTC")
  })

  it("describes an hourly run using the raw minute", () => {
    expect(describeSchedule({ repeat: "hourly", start_time: "08:15", timezone: "UTC" })).toBe(
      "Runs every hour at :15, UTC",
    )
  })

  it("describes an hourly run defaulting the minute to 00 when no minute part", () => {
    // start_time of "07" splits to ["07"], so the minute part is undefined.
    expect(describeSchedule({ repeat: "hourly", start_time: "07", timezone: "UTC" })).toBe(
      "Runs every hour at :00, UTC",
    )
  })

  it("describes a daily run", () => {
    expect(describeSchedule({ repeat: "daily", start_time: "09:00", timezone: "UTC" })).toBe(
      "Runs every day at 9:00 AM, UTC",
    )
  })

  it("describes a weekday run with the Mon-Fri label", () => {
    expect(describeSchedule({ repeat: "weekdays", start_time: "07:45", timezone: "UTC" })).toBe(
      "Runs every weekday (Mon-Fri) at 7:45 AM, UTC",
    )
  })

  it("describes a weekly run with sorted long day names", () => {
    expect(
      describeSchedule({ repeat: "weekly", start_time: "10:00", weekly_days: [5, 1], timezone: "UTC" }),
    ).toBe("Runs every Monday, Friday at 10:00 AM, UTC")
  })

  it("describes a weekly run defaulting to Monday when no days selected", () => {
    expect(
      describeSchedule({ repeat: "weekly", start_time: "10:00", weekly_days: [], timezone: "UTC" }),
    ).toBe("Runs every Monday at 10:00 AM, UTC")
  })

  it("describes a weekly run defaulting to Monday when weekly_days undefined", () => {
    expect(describeSchedule({ repeat: "weekly", start_time: "10:00", timezone: "UTC" })).toBe(
      "Runs every Monday at 10:00 AM, UTC",
    )
  })

  it("describes a monthly run, clamping the day", () => {
    expect(
      describeSchedule({ repeat: "monthly", start_time: "06:00", monthly_day: 99, timezone: "UTC" }),
    ).toBe("Runs on day 31 of every month at 6:00 AM, UTC")
  })

  it("describes a monthly run defaulting the day to 1", () => {
    expect(describeSchedule({ repeat: "monthly", start_time: "06:00", timezone: "UTC" })).toBe(
      "Runs on day 1 of every month at 6:00 AM, UTC",
    )
  })

  it("describes a custom schedule", () => {
    expect(describeSchedule({ repeat: "custom", start_time: "06:00", timezone: "UTC" })).toBe(
      "Custom schedule (cron in Advanced), UTC",
    )
  })

  it("defaults the time to 09:00 when start_time is absent", () => {
    expect(describeSchedule({ repeat: "daily", timezone: "UTC" })).toBe(
      "Runs every day at 9:00 AM, UTC",
    )
  })

  it("appends the friendly Pacific Time label for America/Los_Angeles", () => {
    expect(describeSchedule({ repeat: "daily", start_time: "09:00", timezone: "America/Los_Angeles" })).toBe(
      "Runs every day at 9:00 AM, Pacific Time",
    )
  })

  it("falls back to the raw IANA name for an unmapped timezone", () => {
    expect(describeSchedule({ repeat: "daily", start_time: "09:00", timezone: "Antarctica/Troll" })).toBe(
      "Runs every day at 9:00 AM, Antarctica/Troll",
    )
  })

  it("uses the detected timezone when none is supplied", () => {
    const out = describeSchedule({ repeat: "daily", start_time: "09:00" })
    expect(out.startsWith("Runs every day at 9:00 AM, ")).toBe(true)
    expect(out.length).toBeGreaterThan("Runs every day at 9:00 AM, ".length)
  })

  it("appends an on_date end condition", () => {
    expect(
      describeSchedule({
        repeat: "daily",
        start_time: "09:00",
        timezone: "UTC",
        end_condition: { type: "on_date", date: "2026-12-31" },
      }),
    ).toBe("Runs every day at 9:00 AM, UTC. Ends on December 31, 2026")
  })

  it("appends an after_runs end condition with a singular 'run' for count 1", () => {
    expect(
      describeSchedule({
        repeat: "daily",
        start_time: "09:00",
        timezone: "UTC",
        end_condition: { type: "after_runs", count: 1 },
      }),
    ).toBe("Runs every day at 9:00 AM, UTC. Stops after 1 run")
  })

  it("appends an after_runs end condition with a plural 'runs' for count > 1", () => {
    expect(
      describeSchedule({
        repeat: "daily",
        start_time: "09:00",
        timezone: "UTC",
        end_condition: { type: "after_runs", count: 5 },
      }),
    ).toBe("Runs every day at 9:00 AM, UTC. Stops after 5 runs")
  })

  it("adds no end suffix for a 'never' end condition", () => {
    expect(
      describeSchedule({
        repeat: "daily",
        start_time: "09:00",
        timezone: "UTC",
        end_condition: { type: "never" },
      }),
    ).toBe("Runs every day at 9:00 AM, UTC")
  })

  it("defaults a missing end_condition to 'never' (no suffix)", () => {
    const out = describeSchedule({ repeat: "daily", start_time: "09:00", timezone: "UTC" })
    expect(out.includes(". Ends")).toBe(false)
    expect(out.includes(". Stops")).toBe(false)
  })

  it("falls back to the raw time string when the time is unparseable (NaN guard)", () => {
    // formatTime12 returns the input verbatim when hh/mm are NaN.
    expect(describeSchedule({ repeat: "daily", start_time: "ab:cd", timezone: "UTC" })).toBe(
      "Runs every day at ab:cd, UTC",
    )
  })

  it("formats noon as 12:00 PM and midnight as 12:00 AM", () => {
    expect(describeSchedule({ repeat: "daily", start_time: "12:00", timezone: "UTC" })).toBe(
      "Runs every day at 12:00 PM, UTC",
    )
    expect(describeSchedule({ repeat: "daily", start_time: "00:00", timezone: "UTC" })).toBe(
      "Runs every day at 12:00 AM, UTC",
    )
  })

  it("returns the raw ISO date when the date has empty components (formatDateLong guard)", () => {
    // "0000-00-00" → y/m/d all 0 → falsy → returns the input string.
    expect(
      describeSchedule({ repeat: "none", start_time: "09:00", start_date: "0000-00-00", timezone: "UTC" }),
    ).toBe("Runs once on 0000-00-00 at 9:00 AM, UTC")
  })
})

// ── cronToSchedule ────────────────────────────────────────────────────────

describe("cronToSchedule", () => {
  it("returns null for an empty string", () => {
    expect(cronToSchedule("")).toBeNull()
  })

  it("returns null for a non-string input", () => {
    expect(cronToSchedule(undefined as unknown as string)).toBeNull()
    expect(cronToSchedule(null as unknown as string)).toBeNull()
    expect(cronToSchedule(123 as unknown as string)).toBeNull()
  })

  it("returns null when the cron does not have exactly 5 fields", () => {
    expect(cronToSchedule("0 9 * *")).toBeNull() // 4 fields
    expect(cronToSchedule("0 9 * * * *")).toBeNull() // 6 fields
  })

  it("parses an hourly cron back into an hourly schedule", () => {
    const s = cronToSchedule("15 * * * *")
    expect(s?.repeat).toBe("hourly")
    expect(s?.start_time).toBe("00:15")
  })

  it("zero-pads the hourly minute back to two digits", () => {
    const s = cronToSchedule("5 * * * *")
    expect(s?.start_time).toBe("00:05")
  })

  it("parses a daily cron back into a daily schedule", () => {
    const s = cronToSchedule("30 9 * * *")
    expect(s?.repeat).toBe("daily")
    expect(s?.start_time).toBe("09:30")
  })

  it("zero-pads both daily fields", () => {
    const s = cronToSchedule("5 8 * * *")
    expect(s?.start_time).toBe("08:05")
  })

  it("parses a weekdays cron back into a weekdays schedule", () => {
    const s = cronToSchedule("45 7 * * 1-5")
    expect(s?.repeat).toBe("weekdays")
    expect(s?.start_time).toBe("07:45")
  })

  it("parses a single-day weekly cron", () => {
    const s = cronToSchedule("0 10 * * 3")
    expect(s?.repeat).toBe("weekly")
    expect(s?.weekly_days).toEqual([3])
    expect(s?.start_time).toBe("10:00")
  })

  it("parses a multi-day weekly cron preserving order", () => {
    const s = cronToSchedule("0 10 * * 1,3,5")
    expect(s?.repeat).toBe("weekly")
    expect(s?.weekly_days).toEqual([1, 3, 5])
  })

  it("parses a Sunday (0) weekly cron", () => {
    const s = cronToSchedule("0 10 * * 0,6")
    expect(s?.repeat).toBe("weekly")
    expect(s?.weekly_days).toEqual([0, 6])
  })

  it("parses a monthly cron back into a monthly schedule", () => {
    const s = cronToSchedule("0 6 15 * *")
    expect(s?.repeat).toBe("monthly")
    expect(s?.monthly_day).toBe(15)
    expect(s?.start_time).toBe("06:00")
  })

  it("trims surrounding whitespace and collapses internal spacing", () => {
    const s = cronToSchedule("   30   9   *   *   *   ")
    expect(s?.repeat).toBe("daily")
    expect(s?.start_time).toBe("09:30")
  })

  it("returns null for a builder-unrecognized cron shape (named ranges)", () => {
    expect(cronToSchedule("0 9 * * MON-FRI")).toBeNull()
  })

  it("returns null for a step/interval cron the builder cannot model", () => {
    expect(cronToSchedule("*/5 * * * *")).toBeNull()
  })

  it("returns null when a weekly dow contains an out-of-range day", () => {
    // 7 is out of the 0-6 range the weekly regex allows.
    expect(cronToSchedule("0 10 * * 1,7")).toBeNull()
  })

  it("does not classify '1-5' dow with a non-* day-of-month as weekdays", () => {
    // dom is "3", not "*", so the weekdays branch is skipped; and "1-5" is not
    // a comma-list of single digits, so weekly is skipped too → null.
    expect(cronToSchedule("0 9 3 * 1-5")).toBeNull()
  })

  it("hydrated schedules carry the defaultSchedule end_condition and timezone", () => {
    const s = cronToSchedule("30 9 * * *")
    expect(s?.end_condition).toEqual({ type: "never" })
    expect(typeof s?.timezone).toBe("string")
  })
})

// ── round-trip: scheduleToCron ↔ cronToSchedule ───────────────────────────

describe("scheduleToCron ↔ cronToSchedule round-trip", () => {
  it("preserves a daily schedule", () => {
    const cron = scheduleToCron({ repeat: "daily", start_time: "09:30" })
    const back = cronToSchedule(cron)
    expect(back?.repeat).toBe("daily")
    expect(back?.start_time).toBe("09:30")
  })

  it("preserves a weekdays schedule", () => {
    const cron = scheduleToCron({ repeat: "weekdays", start_time: "07:45" })
    const back = cronToSchedule(cron)
    expect(back?.repeat).toBe("weekdays")
    expect(back?.start_time).toBe("07:45")
  })

  it("preserves a weekly schedule (days sorted on the way out)", () => {
    const cron = scheduleToCron({ repeat: "weekly", start_time: "10:00", weekly_days: [5, 1, 3] })
    const back = cronToSchedule(cron)
    expect(back?.repeat).toBe("weekly")
    expect(back?.weekly_days).toEqual([1, 3, 5])
    expect(back?.start_time).toBe("10:00")
  })

  it("preserves a monthly schedule", () => {
    const cron = scheduleToCron({ repeat: "monthly", start_time: "06:00", monthly_day: 15 })
    const back = cronToSchedule(cron)
    expect(back?.repeat).toBe("monthly")
    expect(back?.monthly_day).toBe(15)
    expect(back?.start_time).toBe("06:00")
  })

  it("maps an hourly schedule into the 00:MM hourly form", () => {
    const cron = scheduleToCron({ repeat: "hourly", start_time: "08:15" })
    const back = cronToSchedule(cron)
    expect(back?.repeat).toBe("hourly")
    expect(back?.start_time).toBe("00:15")
  })
})

// ── validateSchedule ──────────────────────────────────────────────────────

describe("validateSchedule", () => {
  it("returns null for a custom schedule regardless of other fields", () => {
    expect(
      validateSchedule({ repeat: "custom", start_time: "nonsense", start_date: "bad" }),
    ).toBeNull()
  })

  it("returns null for a valid daily schedule", () => {
    expect(validateSchedule({ repeat: "daily", start_time: "09:00" })).toBeNull()
  })

  it("rejects a malformed start_time", () => {
    expect(validateSchedule({ repeat: "daily", start_time: "9:00" })).toBe("Time must be HH:MM")
    expect(validateSchedule({ repeat: "daily", start_time: "0900" })).toBe("Time must be HH:MM")
  })

  it("accepts an absent start_time", () => {
    expect(validateSchedule({ repeat: "daily" })).toBeNull()
  })

  it("rejects a malformed start_date", () => {
    expect(validateSchedule({ repeat: "daily", start_time: "09:00", start_date: "2026/01/01" })).toBe(
      "Date must be YYYY-MM-DD",
    )
  })

  it("accepts a well-formed start_date", () => {
    expect(
      validateSchedule({ repeat: "daily", start_time: "09:00", start_date: "2026-01-01" }),
    ).toBeNull()
  })

  it("rejects a weekly schedule with no days selected", () => {
    expect(validateSchedule({ repeat: "weekly", start_time: "09:00", weekly_days: [] })).toBe(
      "Pick at least one day of the week",
    )
  })

  it("rejects a weekly schedule with undefined weekly_days", () => {
    expect(validateSchedule({ repeat: "weekly", start_time: "09:00" })).toBe(
      "Pick at least one day of the week",
    )
  })

  it("accepts a weekly schedule with at least one day", () => {
    expect(
      validateSchedule({ repeat: "weekly", start_time: "09:00", weekly_days: [1] }),
    ).toBeNull()
  })

  it("rejects a monthly schedule with a day below 1", () => {
    expect(validateSchedule({ repeat: "monthly", start_time: "09:00", monthly_day: 0 })).toBe(
      "Day of month must be 1-31",
    )
  })

  it("rejects a monthly schedule with a day above 31", () => {
    expect(validateSchedule({ repeat: "monthly", start_time: "09:00", monthly_day: 32 })).toBe(
      "Day of month must be 1-31",
    )
  })

  it("rejects a monthly schedule with no monthly_day (defaults to 0 → invalid)", () => {
    expect(validateSchedule({ repeat: "monthly", start_time: "09:00" })).toBe(
      "Day of month must be 1-31",
    )
  })

  it("accepts a monthly schedule with a valid day", () => {
    expect(
      validateSchedule({ repeat: "monthly", start_time: "09:00", monthly_day: 15 }),
    ).toBeNull()
  })

  it("rejects an on_date end condition with a malformed date", () => {
    expect(
      validateSchedule({
        repeat: "daily",
        start_time: "09:00",
        end_condition: { type: "on_date", date: "31-12-2026" },
      }),
    ).toBe("End date must be YYYY-MM-DD")
  })

  it("accepts an on_date end condition with a well-formed date", () => {
    expect(
      validateSchedule({
        repeat: "daily",
        start_time: "09:00",
        end_condition: { type: "on_date", date: "2026-12-31" },
      }),
    ).toBeNull()
  })

  it("rejects an after_runs end condition with a count below 1", () => {
    expect(
      validateSchedule({
        repeat: "daily",
        start_time: "09:00",
        end_condition: { type: "after_runs", count: 0 },
      }),
    ).toBe("End-after count must be ≥ 1")
  })

  it("accepts an after_runs end condition with count ≥ 1", () => {
    expect(
      validateSchedule({
        repeat: "daily",
        start_time: "09:00",
        end_condition: { type: "after_runs", count: 1 },
      }),
    ).toBeNull()
  })

  it("ignores a 'never' end condition", () => {
    expect(
      validateSchedule({
        repeat: "daily",
        start_time: "09:00",
        end_condition: { type: "never" },
      }),
    ).toBeNull()
  })

  it("validates a none (one-shot) schedule by its time/date only", () => {
    expect(validateSchedule({ repeat: "none", start_time: "09:00", start_date: "2026-05-06" })).toBeNull()
    expect(validateSchedule({ repeat: "none", start_time: "bad" })).toBe("Time must be HH:MM")
  })
})

// ── exported constants ────────────────────────────────────────────────────

describe("exported constants", () => {
  it("COMMON_TIMEZONES is a non-empty list including key zones", () => {
    expect(Array.isArray(COMMON_TIMEZONES)).toBe(true)
    expect(COMMON_TIMEZONES.length).toBeGreaterThan(0)
    expect(COMMON_TIMEZONES).toContain("America/Los_Angeles")
    expect(COMMON_TIMEZONES).toContain("UTC")
    expect(COMMON_TIMEZONES).toContain("Australia/Sydney")
  })

  it("DAY_OF_WEEK_LABELS lists Sun..Sat in order", () => {
    expect(DAY_OF_WEEK_LABELS).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"])
  })

  it("DAY_OF_WEEK_LABELS indices line up with the cron day-of-week numbering", () => {
    // 0=Sun..6=Sat - confirm the weekly describe path agrees with the labels.
    expect(DAY_OF_WEEK_LABELS[0]).toBe("Sun")
    expect(DAY_OF_WEEK_LABELS[6]).toBe("Sat")
  })
})

// ── type-level smoke (compilation-only, exercises the exported types) ─────

describe("exported types", () => {
  it("RepeatMode / EndCondition / Schedule are usable in test code", () => {
    const mode: RepeatMode = "weekly"
    const end: EndCondition = { type: "after_runs", count: 3 }
    const s: Schedule = { repeat: mode, end_condition: end, weekly_days: [1] }
    expect(s.repeat).toBe("weekly")
    expect(end.type).toBe("after_runs")
  })
})
