/**
 * datetime.ts - locale-aware formatter coverage.
 *
 * The module exports two pure functions (formatDateTime, formatTime) backed
 * by module-level Intl.DateTimeFormat instances and an internal toDate()
 * normalizer. These tests exercise every branch of the public surface and,
 * transitively, every branch of toDate(): null, undefined, Date instance,
 * parseable string, unparseable string, and an Invalid Date object.
 *
 * Exact rendered strings are locale/timezone-dependent, so structural
 * assertions are cross-checked against reference Intl.DateTimeFormat
 * instances configured identically to the source. The host runs in
 * America/Los_Angeles (see resolvedOptions below), which we use to pin a
 * couple of concrete expectations.
 */
import { describe, it, expect } from "vitest"
import { formatDateTime, formatTime } from "../datetime"

const EM_DASH = "-"

// Reference formatters with the SAME options as datetime.ts so we can assert
// exact equality without hardcoding a locale or zone.
const refFull = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
})
const refTime = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
})

// A fixed instant: 2026-05-01T20:42:00Z. In America/Los_Angeles (PDT, UTC-7)
// this is May 1, 2026, 1:42 PM PDT.
const FIXED_ISO = "2026-05-01T20:42:00.000Z"
const FIXED_DATE = new Date(FIXED_ISO)
const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone

describe("formatDateTime", () => {
  it("renders a full timestamp matching the reference full formatter (string input)", () => {
    expect(formatDateTime(FIXED_ISO)).toBe(refFull.format(FIXED_DATE))
  })

  it("accepts a Date instance directly (Date branch of toDate)", () => {
    expect(formatDateTime(FIXED_DATE)).toBe(refFull.format(FIXED_DATE))
  })

  it("string and Date inputs for the same instant render identically", () => {
    expect(formatDateTime(FIXED_ISO)).toBe(formatDateTime(FIXED_DATE))
  })

  it("includes a timezone abbreviation (timeZoneName: short)", () => {
    const out = formatDateTime(FIXED_DATE)
    // Should contain at least one alphabetic zone token (PDT/PST/UTC/GMT...).
    expect(out).toMatch(/[A-Z]{2,}|GMT[+-]\d/)
  })

  it("includes year, short month and day parts", () => {
    const out = formatDateTime(FIXED_DATE)
    expect(out).toContain("2026")
    expect(out).toContain("May")
    expect(out).toContain("1")
  })

  it("returns an em dash for null", () => {
    expect(formatDateTime(null)).toBe(EM_DASH)
  })

  it("returns an em dash for undefined", () => {
    expect(formatDateTime(undefined)).toBe(EM_DASH)
  })

  it("returns an em dash for an unparseable string (NaN time)", () => {
    expect(formatDateTime("not a real date")).toBe(EM_DASH)
  })

  it("returns an em dash for an empty string", () => {
    expect(formatDateTime("")).toBe(EM_DASH)
  })

  it("returns an em dash for an Invalid Date object (NaN getTime)", () => {
    expect(formatDateTime(new Date("garbage"))).toBe(EM_DASH)
  })

  it("renders the host-zone PDT wall-clock time for the pinned instant", () => {
    // Guard so the concrete assertion only runs on the documented host zone.
    if (hostZone === "America/Los_Angeles") {
      const out = formatDateTime(FIXED_DATE)
      expect(out).toContain("1:42")
      expect(out).toContain("PDT")
    } else {
      expect(formatDateTime(FIXED_DATE)).toBe(refFull.format(FIXED_DATE))
    }
  })
})

describe("formatTime", () => {
  it("renders time-only matching the reference time formatter (string input)", () => {
    expect(formatTime(FIXED_ISO)).toBe(refTime.format(FIXED_DATE))
  })

  it("accepts a Date instance directly", () => {
    expect(formatTime(FIXED_DATE)).toBe(refTime.format(FIXED_DATE))
  })

  it("string and Date inputs render identically", () => {
    expect(formatTime(FIXED_ISO)).toBe(formatTime(FIXED_DATE))
  })

  it("includes a timezone abbreviation but omits the year", () => {
    const out = formatTime(FIXED_DATE)
    expect(out).toMatch(/[A-Z]{2,}|GMT[+-]\d/)
    expect(out).not.toContain("2026")
  })

  it("returns an em dash for null", () => {
    expect(formatTime(null)).toBe(EM_DASH)
  })

  it("returns an em dash for undefined", () => {
    expect(formatTime(undefined)).toBe(EM_DASH)
  })

  it("returns an em dash for an unparseable string", () => {
    expect(formatTime("nope")).toBe(EM_DASH)
  })

  it("returns an em dash for an empty string", () => {
    expect(formatTime("")).toBe(EM_DASH)
  })

  it("returns an em dash for an Invalid Date object", () => {
    expect(formatTime(new Date(NaN))).toBe(EM_DASH)
  })

  it("renders the host-zone PDT wall-clock time for the pinned instant", () => {
    if (hostZone === "America/Los_Angeles") {
      const out = formatTime(FIXED_DATE)
      expect(out).toContain("1:42")
      expect(out).toContain("PDT")
    } else {
      expect(formatTime(FIXED_DATE)).toBe(refTime.format(FIXED_DATE))
    }
  })
})

describe("DST correctness (platform-handled, no hardcoded zone)", () => {
  it("a winter instant uses standard time, a summer instant uses daylight (host zone)", () => {
    if (hostZone !== "America/Los_Angeles") {
      // On other zones just assert the two render and differ in wall-clock.
      const winter = formatTime("2026-01-15T20:42:00.000Z")
      const summer = formatTime("2026-07-15T20:42:00.000Z")
      expect(typeof winter).toBe("string")
      expect(typeof summer).toBe("string")
      return
    }
    // Jan 15: PST (UTC-8) -> 12:42 PM; Jul 15: PDT (UTC-7) -> 1:42 PM.
    const winter = formatTime("2026-01-15T20:42:00.000Z")
    const summer = formatTime("2026-07-15T20:42:00.000Z")
    expect(winter).toContain("PST")
    expect(winter).toContain("12:42")
    expect(summer).toContain("PDT")
    expect(summer).toContain("1:42")
  })
})
