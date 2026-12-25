/**
 * Context tools - read-only "what time is it / where am I" lookups
 * exposed to assistants. Mirrors the calendar.ts pattern: a single
 * `executeContextTool(name, input, ctx)` dispatcher; the registry
 * routes both names to it.
 *
 * Two tools:
 *   get_current_datetime  - local time at the user's stored timezone
 *   get_user_location     - the configured user_location row
 *
 * The same data also feeds the system-prompt user-context block via
 * lib/prompt/user-context.ts. Tools exist for the cases where the
 * model wants a precise, machine-readable answer (e.g. "schedule
 * the meeting for tomorrow at 2 PM local") rather than the prose
 * snippet injected at turn start.
 */
import { query } from "../db.js";

interface ContextToolInput {
  timezone?: string;
}

interface DateTimeResult {
  iso: string;
  weekday: string;
  date_human: string;
  time_human: string;
  tz: string;
  tz_abbr: string;
  unix: number;
}

interface LocationResult {
  configured: boolean;
  hint?: string;
  label?: string;
  city?: string;
  region?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  timezone?: string;
  updated_at?: string;
}

export async function executeContextTool(
  name: string,
  input: ContextToolInput,
): Promise<{ success: boolean; result: string; error?: string }> {
  try {
    if (name === "get_current_datetime") {
      const tz = await resolveTimezone(input.timezone);
      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        hour12: true,
      });
      const parts = formatter.formatToParts(now);
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";

      const result: DateTimeResult = {
        iso: now.toISOString(),
        weekday: get("weekday"),
        date_human: `${get("month")} ${get("day")}, ${get("year")}`,
        time_human: `${get("hour")}:${get("minute")} ${get("dayPeriod")}`.trim(),
        tz,
        tz_abbr: get("timeZoneName"),
        unix: Math.floor(now.getTime() / 1000),
      };
      return { success: true, result: JSON.stringify(result) };
    }

    if (name === "get_user_location") {
      const r = await query<{
        label: string | null;
        city: string | null;
        region: string | null;
        country: string | null;
        latitude: string | null;
        longitude: string | null;
        timezone: string;
        updated_at: Date;
      }>(
        "SELECT label, city, region, country, latitude, longitude, timezone, updated_at FROM user_location WHERE id = 1",
      );
      const row = r.rows[0];
      if (!row || (!row.city && !row.country)) {
        const hintResult: LocationResult = {
          configured: false,
          hint: "Set your location in Settings > Context.",
        };
        return { success: true, result: JSON.stringify(hintResult) };
      }
      const result: LocationResult = { configured: true, timezone: row.timezone };
      if (row.label) result.label = row.label;
      if (row.city) result.city = row.city;
      if (row.region) result.region = row.region;
      if (row.country) result.country = row.country;
      if (row.latitude !== null) result.latitude = parseFloat(row.latitude);
      if (row.longitude !== null) result.longitude = parseFloat(row.longitude);
      result.updated_at = row.updated_at.toISOString();
      return { success: true, result: JSON.stringify(result) };
    }

    return { success: false, result: "", error: `Unknown context tool: ${name}` };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolution order matches the executor / prompt block:
 *   explicit param  >  stored user_location.timezone  >  env TZ  >  fallback.
 */
async function resolveTimezone(explicit?: string): Promise<string> {
  if (explicit && isValidTimezone(explicit)) return explicit;
  try {
    const r = await query<{ timezone: string }>("SELECT timezone FROM user_location WHERE id = 1");
    const stored = r.rows[0]?.timezone;
    if (stored && isValidTimezone(stored)) return stored;
  } catch {
    // soft-fail and fall through
  }
  const envTz = process.env.TZ;
  if (envTz && isValidTimezone(envTz)) return envTz;
  return "America/Los_Angeles";
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
