import type { AgentRun, AgentDefinition } from "./types.js";
import type { BlockedReport } from "../lifecycle.js";

export interface GuardResult {
  allowed: boolean;
  /** When true, the runner pauses the run with status="awaiting_input"
   *  and the existing soft Continue (+steps / +cost) panel renders. */
  askUser?: boolean;
  /** When set, the runner records a BlockedReport with this reason
   *  alongside pausing the run. v1.4.2 introduces "duration_cap" - the
   *  first guard reason that uses both pathways: status flips to
   *  awaiting_input (so the existing /input endpoint accepts the
   *  resume) AND a blocked_report is written so the dashboard renders
   *  the duration_cap variant in BlockedPanel. The other Blocked
   *  reasons (loop_detected, capability_gap, etc.) come from the
   *  runner directly, not from checkGuards. */
  blockedReason?: BlockedReport["reason"];
  reason?: string;
  warning?: string;
  /** Free-form metadata the caller can fold into a BlockedReport. */
  blockedMetadata?: Record<string, unknown>;
}

/**
 * v1.4.0.1 Issue 2 - read run-scoped extensions from agent_runs.context.
 * Pre-fix, "Continue (+N steps)" mutated the agent row globally; this
 * function combines the canonical agent cap with any run-level
 * extension to produce the run's effective cap. Falls back to the
 * agent cap when no extension is recorded.
 *
 * v1.4.2 - duration extends here too. Base value is run.max_duration_seconds
 * (set at run creation, defaulting from AGENT_CAPS_DEFAULT_MAX_DURATION_SECONDS).
 * extend_duration_seconds in run.context accumulates with every Continue
 * extension click. NULL base = no cap (legacy rows only).
 */
export function effectiveCaps(
  run: AgentRun,
  agent: AgentDefinition,
): { maxIter: number; maxCost: number; maxDurationSeconds: number | null } {
  const ctx = (run.context as Record<string, unknown> | null | undefined) ?? {};
  const extendSteps = Number(ctx.extend_steps ?? 0) || 0;
  const extendCost = Number(ctx.extend_cost ?? 0) || 0;
  const extendDuration = Number(ctx.extend_duration_seconds ?? 0) || 0;
  const baseDuration = run.max_duration_seconds;

  // Per-run override precedence (migration 061): if the user set a
  // custom Max Steps / Max Cost in the RunDialog, those values were
  // stored on the run row and take precedence over the agent default.
  // NULL means "use agent default" - preserves legacy behavior for
  // runs created before migration 061.
  const baseMaxIter = run.max_iterations ?? agent.max_iterations;
  const baseMaxCost = Number(run.max_cost_usd ?? agent.max_cost_usd);

  return {
    maxIter: baseMaxIter + extendSteps,
    maxCost: baseMaxCost + extendCost,
    maxDurationSeconds: baseDuration === null ? null : baseDuration + extendDuration,
  };
}

export function checkGuards(run: AgentRun, agent: AgentDefinition): GuardResult {
  const { maxIter, maxCost, maxDurationSeconds } = effectiveCaps(run, agent);

  // Iteration limit - ask user instead of hard-failing
  if (run.current_step >= maxIter) {
    return { allowed: false, askUser: true, reason: `Reached ${maxIter} steps. Continue working?` };
  }
  if (run.current_step >= maxIter * 0.8) {
    return { allowed: true, warning: `Approaching step limit: ${run.current_step}/${maxIter}` };
  }

  // Cost limit - ask user instead of hard-failing
  const costNum = Number(run.cost_usd);
  if (costNum >= maxCost) {
    return { allowed: false, askUser: true, reason: `Reached cost budget ($${costNum.toFixed(4)} / $${maxCost.toFixed(2)}). Continue working?` };
  }
  if (costNum >= maxCost * 0.8) {
    return { allowed: true, warning: `Approaching cost limit: $${costNum.toFixed(4)} / $${maxCost.toFixed(2)}` };
  }

  // v1.5 - ACTIVE-runtime duration cap. Pre-fix used wall-clock
  // (Date.now() - started_at), so any clarification pause counted
  // against the budget - a run paused 60 minutes for a question would
  // hit the cap with under 2 minutes of actual thinking.
  //
  // Active runtime formula (mirrors the GET handler exactly so the
  // dashboard's "1m 29s / 1h" display and this guard agree):
  //
  //   endpoint = paused_at if currently paused (paused/awaiting_input)
  //            = now       otherwise
  //   active_elapsed_seconds = max(0, (endpoint - started_at) - total_paused_seconds)
  //
  // Statuses excluded from budget: paused, awaiting_input, blocked
  // (because paused_at is set on entry to those states by setRunStatus
  // and total_paused_seconds is incremented on exit). Terminal states
  // freeze the value at completed_at via the same formula.
  if (maxDurationSeconds !== null && run.started_at) {
    const startedMs = new Date(run.started_at).getTime();
    const isPaused = run.status === "paused" || run.status === "awaiting_input";
    const endpointMs = (isPaused && run.paused_at)
      ? new Date(run.paused_at).getTime()
      : Date.now();
    const totalPaused = Number((run as unknown as { total_paused_seconds?: number }).total_paused_seconds ?? 0);
    const activeElapsedSeconds = Math.max(
      0,
      Math.floor((endpointMs - startedMs) / 1000) - totalPaused,
    );

    if (activeElapsedSeconds >= maxDurationSeconds) {
      const minutes = Math.round(maxDurationSeconds / 60);
      return {
        allowed: false,
        blockedReason: "duration_cap",
        reason: `The run reached its active runtime limit of ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        blockedMetadata: {
          max_duration_seconds: maxDurationSeconds,
          active_elapsed_seconds: activeElapsedSeconds,
          total_paused_seconds: totalPaused,
        },
      };
    }
    if (activeElapsedSeconds >= maxDurationSeconds * 0.8) {
      const secsLeft = maxDurationSeconds - activeElapsedSeconds;
      const minsLeft = Math.max(1, Math.ceil(secsLeft / 60));
      return { allowed: true, warning: `${minsLeft} minutes of active runtime remaining before the cap` };
    }
  }

  return { allowed: true };
}
