/**
 * Single source of truth for "is this run actively running, paused, or terminal?"
 *
 * Pre-fix the page derived its own `isActivelyRunning` from
 * `run.status === "running"` while the agent-progress transformer
 * treated anything-non-paused-non-terminal as "running" - including
 * "pending". Result: a freshly-queued run (status=pending, about to
 * execute) showed the "Running" status pill but a frozen amber timer
 * because the page refused to tick. Same window opened for ~3s after
 * every clarification resume (awaiting_input → pending → running).
 *
 * This module makes the three buckets mutually exclusive and shared
 * across the page, the transformer, and the card. Pending is grouped
 * with running because from the user's perspective the run is "going"
 * - the queue pickup is invisible and the elapsed counter should not
 * stop.
 *
 * `lifecycle_phase = "blocked"` overrides everything: it's authoritative
 * for the BlockedReport flow even when agent_runs.status hasn't caught
 * up yet.
 */

/** Statuses where the agent is actively progressing or about to be. */
export const RUNNING_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "active",
  "executing",
  "in_progress",
  "thinking",
  "tool_running",
  "resumed",
  // Pending is "queued, about to run" - UX-wise the user sees this
  // as "running" (the brief window between resume and the worker
  // picking up the job). Do NOT show PAUSED for pending.
  "pending",
]);

/** Statuses where the run is waiting on user input or external resolution. */
export const PAUSED_STATUSES: ReadonlySet<string> = new Set([
  "paused",
  "blocked",
  "needs_input",
  "awaiting_user",
  "awaiting_input",
  "waiting_for_user",
  "clarification_needed",
]);

/** Statuses where the run is finished. Timer freezes; no amber. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "stopped",
]);

export interface StatusInputs {
  status: string | null | undefined;
  /** From the joined tasks row. When "blocked" it overrides the status
   *  bucket because BlockedReport flows through a separate path that
   *  can lag agent_runs.status. */
  lifecycle_phase?: string | null;
}

/** True iff the run should show a ticking white timer + no amber. */
export function isRunningStatus({ status, lifecycle_phase }: StatusInputs): boolean {
  if (lifecycle_phase === "blocked") return false;
  if (!status) return false;
  if (PAUSED_STATUSES.has(status) || TERMINAL_STATUSES.has(status)) return false;
  return RUNNING_STATUSES.has(status);
}

/** True iff the run should show a frozen amber timer + a PAUSED-class label. */
export function isPausedStatus({ status, lifecycle_phase }: StatusInputs): boolean {
  if (lifecycle_phase === "blocked") return true;
  if (!status) return false;
  return PAUSED_STATUSES.has(status);
}

/** True iff the run is terminal (completed / failed / cancelled / stopped). */
export function isTerminalStatus({ status }: StatusInputs): boolean {
  if (!status) return false;
  return TERMINAL_STATUSES.has(status);
}
