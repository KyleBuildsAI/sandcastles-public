/**
 * Chapter 30 - task lifecycle helper.
 *
 * The lifecycle_phase column (Migration 048) and the existing nine-
 * state `status` column live side-by-side per §A.7 - "the existing
 * nine task states remain accurate, but is now subdivided." Every
 * advance through the lifecycle therefore updates BOTH columns in
 * lockstep:
 *
 *   intake     → status: received
 *   clarify    → status: planning             (clarification pass running)
 *   plan       → status: awaiting_input       (Plan Card pending approval)
 *   approve    → status: awaiting_input       (transient)
 *   execute    → status: executing
 *   deliver    → status: completed
 *   failed     → status: failed
 *   cancelled  → status: cancelled
 *
 * Before this helper, three different call sites
 * (orchestrator/plan-card.ts, orchestrator/clarification.ts,
 * routes/lifecycle.ts) each issued their own ad-hoc UPDATE statement,
 * sometimes with both columns and sometimes only one. Drift between
 * the two columns is a real risk: a task that says
 * status='executing' but lifecycle_phase='plan' will confuse every
 * downstream caller.
 *
 * `setTaskPhase()` is the single source of truth for the mapping. Use
 * it for every lifecycle advance. Direct UPDATEs against
 * lifecycle_phase or status (without going through this helper) are
 * legitimate only for one-off cases the helper doesn't model - e.g.
 * the executor flipping status='executing' → 'completed' when the
 * orchestrator hits its terminal subtask. Those keep their existing
 * SQL.
 */
import { query } from "./db.js"
import { broadcastEvent } from "./websocket.js"
import { logEvent } from "./observability/logger.js"

export type LifecyclePhase =
  | "intake" | "clarify" | "plan" | "approve" | "execute"
  | "deliver" | "failed" | "cancelled"
  // v1.4.0 - agent reliability hardening. 'blocked' is a resumable
  // distinct-from-failed state for stalls, capability gaps, loop
  // detection, and recoverable infra errors. The agent runner sets it;
  // the user resumes it.
  | "blocked"

/**
 * Mapping from lifecycle_phase → tasks.status. Some phases share a
 * status (intake/approve are both transient, execute/deliver share
 * 'executing' until the executor flips to 'completed'). When undefined
 * the helper does NOT touch status; the caller owns it.
 */
const PHASE_TO_STATUS: Record<LifecyclePhase, string | undefined> = {
  intake:    "received",
  clarify:   "planning",
  plan:      "awaiting_input",
  approve:   "awaiting_input",
  execute:   "executing",
  // 'deliver' is the brief moment between the executor finishing the
  // last subtask and writing the final output. The executor itself
  // flips status to 'completed' shortly after; we don't pre-empt that
  // by writing 'completed' here, so we leave status untouched.
  deliver:   undefined,
  failed:    "failed",
  cancelled: "cancelled",
  blocked:   "blocked",
}

/**
 * BlockedReport - payload describing why a task entered the blocked
 * state. Persisted on `tasks.error_details` (so existing readers see
 * the same column) and broadcast on the task_blocked WS event. Surface
 * layers (Telegram, Web, CLI) render it with a "Resume" affordance -
 * blocked is recoverable, unlike failed.
 */
export interface BlockedReport {
  /** Short tag - drives the renderer's choice of icon/CTA. */
  reason:
    | "stall_timeout"           // per-step soft timeout exceeded
    | "loop_detected"           // legacy generic; v1.4.0 Phase E uses the four specific reasons below
    | "action_loop"             // same hash(tool, args, error_class) twice in current plan item
    | "chain_loop"              // signature in step N matches step N-1
    | "semantic_loop"           // last 3 think blocks share cosine similarity > threshold
    | "parse_loop"              // 3 consecutive JSON parse failures on think output
    | "capability_gap"          // tool the run needs isn't granted
    | "constraint_violation"    // post-plan validator caught a constraint widening
    | "tool_validation"         // preflight validator rejected the tool call before dispatch
    | "awaiting_clarification"  // mandatory human-in-loop gate after initial plan, before research
    | "duration_cap"            // v1.4.2 - wall-clock cap (agent_runs.max_duration_seconds + extension) exceeded
    | "infra_error"             // FK violation, DB transient, etc.
    | "other"
  /** One-line human summary. <=160 chars. */
  summary: string
  /** Phase the run was in when it blocked (think/act/observe/replan/etc). */
  phase?: string
  /** Subtask key or step number the block occurred on. */
  step?: string | number
  /** Free-form metadata the surface can render in deep-trace. */
  metadata?: Record<string, unknown>
}

/**
 * Mark a task as blocked. Wraps setTaskPhase with the blocked-specific
 * payload contract so callers can't forget to write the report.
 */
export async function setTaskBlocked(
  taskId: string,
  report: BlockedReport,
): Promise<number> {
  // Persist the report on tasks.error_details so existing readers
  // (TaskDetail.tsx, trace endpoints) keep working.
  await query(
    "UPDATE tasks SET error_details = $1 WHERE id = $2",
    [JSON.stringify({ ...report, blocked: true }), taskId],
  )
  return setTaskPhase(taskId, "blocked", {
    extraEventData: { blocked_report: report },
  })
}

export interface SetTaskPhaseOptions {
  /** When true, broadcast a task_phase_changed WS event after the
   *  update. Defaults to true; set false only when the caller has
   *  already emitted the event itself (route layer does this). */
  broadcast?: boolean
  /** Old phase to include on the WS payload. When omitted, the
   *  helper SELECTs the current row to read it before the update. */
  oldPhase?: LifecyclePhase
  /** Extra payload to merge into the WS event's data field. */
  extraEventData?: Record<string, unknown>
}

/**
 * Advance a task through one lifecycle transition. Updates BOTH
 * `lifecycle_phase` and `status` (when the phase has a status mapping)
 * in a single UPDATE so the two columns can never drift. Optionally
 * broadcasts a task_phase_changed WS event.
 *
 * Returns the rows-affected count (0 when the task id doesn't exist).
 */
export async function setTaskPhase(
  taskId: string,
  newPhase: LifecyclePhase,
  options: SetTaskPhaseOptions = {},
): Promise<number> {
  const { broadcast = true, oldPhase, extraEventData } = options

  // Resolve the old phase only when the caller didn't supply it AND
  // we're going to broadcast. Saves a DB round-trip on hot paths.
  let priorPhase: LifecyclePhase | undefined = oldPhase
  if (broadcast && priorPhase === undefined) {
    try {
      const r = await query<{ lifecycle_phase: LifecyclePhase }>(
        "SELECT lifecycle_phase FROM tasks WHERE id = $1",
        [taskId],
      )
      priorPhase = r.rows[0]?.lifecycle_phase
    } catch {
      priorPhase = undefined
    }
  }

  const newStatus = PHASE_TO_STATUS[newPhase]
  let rowCount = 0
  if (newStatus !== undefined) {
    const r = await query(
      "UPDATE tasks SET lifecycle_phase = $1, status = $2 WHERE id = $3",
      [newPhase, newStatus, taskId],
    )
    rowCount = r.rowCount ?? 0
  } else {
    const r = await query(
      "UPDATE tasks SET lifecycle_phase = $1 WHERE id = $2",
      [newPhase, taskId],
    )
    rowCount = r.rowCount ?? 0
  }

  if (rowCount === 0) {
    logEvent("warn", "lifecycle", `setTaskPhase: no rows updated`, {
      taskId, metadata: { new_phase: newPhase },
    })
    return 0
  }

  if (broadcast) {
    broadcastEvent({
      type: "task_phase_changed",
      task_id: taskId,
      data: {
        oldPhase: priorPhase ?? null,
        newPhase,
        ...(newStatus !== undefined ? { status: newStatus } : {}),
        ...(extraEventData ?? {}),
      },
      timestamp: new Date().toISOString(),
    })
  }

  return rowCount
}

export const _testing = { PHASE_TO_STATUS }
