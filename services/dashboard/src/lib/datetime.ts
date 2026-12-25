/**
 * v1.4.2 Issue 3 - locale-aware datetime formatters.
 *
 * The agent UI used a mix of toLocaleDateString() (date only),
 * toLocaleTimeString() (time only, no zone), and toLocaleString()
 * (no zone), which made it hard to triage runs across timezones or
 * during DST transitions.
 *
 * Standardized on Intl.DateTimeFormat with timeZoneName: "short" so
 * the renderer always includes a timezone abbreviation (PDT/PST/EDT
 * /UTC/etc). Browser locale wins - we never hardcode a zone name. DST
 * transitions are handled correctly by the platform.
 *
 * Three formatters cover the agent UI surfaces:
 *   - formatDateTime  - full timestamp ("May 1, 2026, 8:42 PM PDT")
 *   - formatTime      - time only with zone ("8:42 PM PDT")
 *   - formatDuration  - wall-clock elapsed in m:ss / h:mm:ss
 *
 * All three accept a string OR Date; null/undefined return an em dash.
 */

const fullFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const timeOnlyFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

function toDate(input: string | Date | null | undefined): Date | null {
  if (input == null) return null;
  const d = input instanceof Date ? input : new Date(input);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function formatDateTime(input: string | Date | null | undefined): string {
  const d = toDate(input);
  return d ? fullFormatter.format(d) : "-";
}

export function formatTime(input: string | Date | null | undefined): string {
  const d = toDate(input);
  return d ? timeOnlyFormatter.format(d) : "-";
}
