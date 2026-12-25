/**
 * Renders the one-line user-context block injected into every
 * assistant turn's system prompt when the user has enabled it in
 * Settings > Context.
 *
 * Format (minimal - the only verbosity active at launch):
 *   <user_context>Tue May 5 2026, 2:32 PM PDT, San Francisco, CA</user_context>
 *
 * Construction rules:
 *   - inject_datetime=true  → prepend weekday + date + time + tz abbr
 *   - inject_location=true AND configured → append "City, Region"
 *     (or "City, Country" if region NULL)
 *   - inject_location=true AND NOT configured → omit location only
 *   - both off  → return empty string (caller should not append at all)
 *
 * verbosity='detailed' is wired (column + UI) but stubbed here to the
 * minimal formatter. Leaves the path open for a follow-up without
 * blocking ship.
 *
 * Mirrors the connected-stack helper pattern (lib/prompt/connected-stack.ts):
 * one async function, queries in parallel, plain-text return.
 */
import { query } from "../db.js";

interface UserContextOpts {
  /** Defaults to now(). Tests can pin this. */
  now?: Date;
}

export async function renderUserContextBlock(opts: UserContextOpts = {}): Promise<string> {
  const [profile, location] = await Promise.all([
    getContextToggles(),
    getLocation(),
  ]);

  if (!profile.injectDatetime && !profile.injectLocation) return "";

  const segments: string[] = [];

  if (profile.injectDatetime) {
    segments.push(formatDatetime(opts.now ?? new Date(), location?.timezone ?? "America/Los_Angeles"));
  }

  if (profile.injectLocation && location && location.city) {
    segments.push(formatLocation(location));
  }

  if (segments.length === 0) return "";
  return `<user_context>${segments.join(", ")}</user_context>`;
}

interface Toggles {
  injectDatetime: boolean;
  injectLocation: boolean;
  verbosity: "minimal" | "detailed";
}

interface LocationRow {
  city: string | null;
  region: string | null;
  country: string | null;
  timezone: string;
}

async function getContextToggles(): Promise<Toggles> {
  try {
    const r = await query<{
      context_inject_datetime: boolean;
      context_inject_location: boolean;
      context_verbosity: string;
    }>(
      "SELECT context_inject_datetime, context_inject_location, context_verbosity FROM user_profile WHERE id = 1",
    );
    const row = r.rows[0];
    if (!row) return { injectDatetime: true, injectLocation: false, verbosity: "minimal" };
    return {
      injectDatetime: row.context_inject_datetime,
      injectLocation: row.context_inject_location,
      verbosity: row.context_verbosity === "detailed" ? "detailed" : "minimal",
    };
  } catch {
    return { injectDatetime: false, injectLocation: false, verbosity: "minimal" };
  }
}

async function getLocation(): Promise<LocationRow | null> {
  try {
    const r = await query<LocationRow>(
      "SELECT city, region, country, timezone FROM user_location WHERE id = 1",
    );
    return r.rows[0] ?? null;
  } catch {
    return null;
  }
}

function formatDatetime(now: Date, tz: string): string {
  // "Tue May 5 2026, 2:32 PM PDT"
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
  const dayPeriod = get("dayPeriod");
  return `${get("weekday")} ${get("month")} ${get("day")} ${get("year")}, ${get("hour")}:${get("minute")}${dayPeriod ? " " + dayPeriod : ""} ${get("timeZoneName")}`.trim();
}

function formatLocation(loc: LocationRow): string {
  // City-only by design: the user controls just City + timezone, so the
  // injected location stays coarse (no region/country/precise coordinates).
  if (loc.city) return loc.city;
  return "";
}
