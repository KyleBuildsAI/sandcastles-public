/**
 * KAIROS shared types - used by publish, sinks, detectors, scheduler,
 * routes, and the dashboard hook.
 */
export type AlertSeverity = "info" | "warn" | "critical";

export type AlertSink = "dashboard" | "telegram"; // Discord/email/sms = future entries on alert_routes.sinks[]

export interface AlertRow {
  id: string;
  detector_id: string;
  dedupe_key: string;
  severity: AlertSeverity;
  title: string;
  body: string | null;
  context: unknown;
  first_seen_at: string;
  last_seen_at: string;
  occurrence_count: number;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
}

export interface PublishAlertInput {
  detectorId: string;
  /** Stable key for "this is the same alert as last time" - e.g.
   *  `${workflow_id}:${schedule_should_have_fired_iso}`. */
  dedupeKey: string;
  severity: AlertSeverity;
  title: string;
  body?: string;
  context?: unknown;
  /** How long to coalesce repeated firings into one row (default 1h).
   *  After this window the prior row is marked resolved and a fresh
   *  row + sink fan-out fires. */
  dedupeWindowSeconds?: number;
}

export interface DetectorContext {
  /** publishAlert closure pre-bound to the running detector - sinks
   *  fire automatically per the alert_routes severity routing. */
  publishAlert: (input: PublishAlertInput) => Promise<void>;
  /** Mark any active alert for (this detector, dedupeKey) as resolved.
   *  Detectors with a recovery signal (e.g. "the failing workflow just
   *  succeeded") call this so the dashboard's active-alerts query
   *  reflects current state instead of waiting for the dedup window
   *  to expire. Idempotent - returns 0 if nothing matched. */
  resolveAlert: (dedupeKey: string) => Promise<number>;
}

export interface Detector {
  id: string;
  name: string;
  defaultSeverity: AlertSeverity;
  /** How often the scheduler should call evaluate(). Other detectors
   *  on different cadences can run on the same scheduler tick - each
   *  pass checks last_evaluated_at. */
  intervalSeconds: number;
  evaluate: (ctx: DetectorContext) => Promise<void>;
}
