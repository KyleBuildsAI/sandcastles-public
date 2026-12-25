/**
 * KAIROS scheduler - drives detector evaluation on a 60s repeatable
 * BullMQ job, runs on the dedicated `sandcastles-kairos` queue so a
 * long agent task on `sandcastles-tasks` can't starve it.
 *
 * Flow per tick:
 *   1. For each detector in the registry:
 *      a. Read kairos_detector_state row.
 *      b. If row missing → cold-start grace: write the row with
 *         last_outcome='cold-start-skip' and SKIP this evaluation.
 *         Restart storms produce one "cold-start" row per detector,
 *         not an alert flood.
 *      c. If last_evaluated_at < intervalSeconds ago → skip (this
 *         tick belongs to a faster-cadence detector that hasn't
 *         landed yet).
 *      d. Else: invoke detector.evaluate(ctx) inside try/catch. One
 *         detector throwing must never stop the rest from running.
 *      e. Update the state row with the new last_evaluated_at,
 *         last_outcome ('ok' | 'error'), last_error.
 *
 * Each tick is short (~ms per detector when nothing's wrong, plus
 * the actual detection work which Brain has confirmed should be
 * sub-second for the cheap path).
 */
import { kairosQueue, createKairosWorker } from "../queue.js";
import { query } from "../db.js";
import { childLogger } from "../observability/pino-logger.js";

const kairosLog = childLogger({ component: "kairos" });
import { publishAlert, resolveAlert } from "./publish.js";
import { DETECTORS } from "./detectors/index.js";
import { resumeWorkflow, ResumeError } from "../workflows/executor.js";
import {
  sweepOrphanedSandboxes,
  WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME,
} from "../workflows/sandbox-sweep.js";
import { logEvent } from "../observability/logger.js";
import type { DetectorContext } from "./types.js";

const KAIROS_REPEATABLE_NAME = "kairos-evaluator";
const KAIROS_REPEATABLE_INTERVAL_MS = 60_000;

/** Second repeatable on the same kairosQueue (Prompt A - Gates).
 *  Scans workflow_run_checkpoints for awaiting rows past their
 *  timeout_at and auto-resumes them with resumed_by='timeout'.
 *  Separate job name + dispatcher branch keeps detector evaluation
 *  cleanly isolated from workflow timeout work, matching the
 *  structure the existing dispatcher comment anticipates. */
const KAIROS_TIMEOUT_SWEEP_NAME = "workflow-checkpoint-timeout-sweep";

/** Third repeatable on the same kairosQueue (D3 - orphaned-sandbox sweep).
 *  Periodic cleanup of per-run sandbox directories from workflow runs that
 *  paused-and-abandoned. Hourly cadence by default (configurable via env);
 *  the sweep is cheap when no orphans exist (one indexed query, zero rows
 *  in 99% of ticks). Separate job name + dispatcher branch keeps it cleanly
 *  isolated from detector evaluation and timeout sweep. */
const SANDBOX_SWEEP_INTERVAL_MS = parseInt(
  process.env.SANDBOX_SWEEP_INTERVAL_HOURS ?? "168",
  10,
) * 60 * 60 * 1000;
const TIMEOUT_SWEEP_LIMIT = 100;

let workerStarted = false;

async function evaluateAllDetectors(): Promise<void> {
  for (const det of DETECTORS) {
    try {
      const stateRow = await query<{ last_evaluated_at: string | null }>(
        `SELECT last_evaluated_at FROM kairos_detector_state WHERE detector_id = $1`,
        [det.id],
      );

      // Cold-start grace: never run a detector on its first tick after
      // boot. Write the state row, return without firing the body.
      if (stateRow.rows.length === 0) {
        await query(
          `INSERT INTO kairos_detector_state (detector_id, last_evaluated_at, last_outcome)
                VALUES ($1, NOW(), 'cold-start-skip')
            ON CONFLICT (detector_id) DO UPDATE
              SET last_evaluated_at = EXCLUDED.last_evaluated_at,
                  last_outcome = EXCLUDED.last_outcome`,
          [det.id],
        );
        continue;
      }

      // Cadence gate: skip if the detector's interval hasn't elapsed.
      if (stateRow.rows[0].last_evaluated_at) {
        const elapsedS = (Date.now() - new Date(stateRow.rows[0].last_evaluated_at).getTime()) / 1000;
        if (elapsedS < det.intervalSeconds) continue;
      }

      // Bind resolveAlert to this detector's id so detector code can
      // call ctx.resolveAlert(dedupeKey) without re-passing detectorId
      // - symmetric with publishAlert (which derives detectorId from
      // the input.detectorId field rather than a closure, but the
      // resolve signature was simpler with a closure since it only
      // needs the key).
      const detectorId = det.id;
      const ctx: DetectorContext = {
        publishAlert,
        resolveAlert: (dedupeKey: string) => resolveAlert(detectorId, dedupeKey),
      };
      try {
        await det.evaluate(ctx);
        await query(
          `UPDATE kairos_detector_state
              SET last_evaluated_at = NOW(),
                  last_outcome = 'ok',
                  last_error = NULL
            WHERE detector_id = $1`,
          [det.id],
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await query(
          `UPDATE kairos_detector_state
              SET last_evaluated_at = NOW(),
                  last_outcome = 'error',
                  last_error = $2
            WHERE detector_id = $1`,
          [det.id, msg],
        );
        kairosLog.warn({ detector: det.id, error: msg }, `detector "${det.id}" threw`);
      }
    } catch (err) {
      // Catch-all so a broken state-row read can't break the whole
      // tick. Other detectors continue.
      kairosLog.warn({ detector: det.id, err }, `scheduler outer-loop error for "${det.id}"`);
    }
  }
}

/**
 * Workflow checkpoint timeout sweep (Prompt A - Gates).
 *
 * Selects awaiting checkpoint rows past their deadline (capped at
 * TIMEOUT_SWEEP_LIMIT per tick - remaining rows pick up next tick),
 * and auto-resumes each via resumeWorkflow with resumed_by='timeout'.
 *
 * Both `ResumeError` codes are swallowed as benign races:
 *   - 'conflict' covers manual-override before the sweep landed
 *     (user clicked Continue first, our sweep is now late).
 *   - 'not_found' covers double-sweep across overlapping ticks
 *     (the row was already moved out of 'awaiting' before our
 *     SELECT-then-resume window closed).
 *
 * Unexpected throws are warn-logged via the observability logger
 * with structured metadata and the sweep continues - one bad row
 * doesn't poison the rest of the batch.
 */
async function sweepCheckpointTimeouts(): Promise<void> {
  const rows = await query<{ id: string; run_id: string; checkpoint_node_id: string }>(
    `SELECT id, run_id, checkpoint_node_id
       FROM workflow_run_checkpoints
      WHERE timeout_at IS NOT NULL
        AND timeout_at <= NOW()
        AND status = 'awaiting'
      LIMIT $1`,
    [TIMEOUT_SWEEP_LIMIT],
  );
  for (const r of rows.rows) {
    try {
      await resumeWorkflow(r.run_id, r.checkpoint_node_id, "timeout");
      kairosLog.info({ checkpoint: r.id, run: r.run_id }, "gates timeout-resumed checkpoint");
    } catch (err) {
      if (err instanceof ResumeError) {
        // Swallow: benign race with manual Continue or with a
        // prior sweep tick that already resumed this row.
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      logEvent("warn", "gates", "timeout-resume failed", {
        metadata: { runId: r.run_id, checkpointNodeId: r.checkpoint_node_id, error: msg },
      });
    }
  }
}

/**
 * Boot integration. Idempotent - safe to call from index.ts on every
 * boot. Removes any prior repeatable with the same name first so a
 * code change to the interval takes effect on next deploy without
 * leaving stale repeatables behind.
 */
export async function startKairos(): Promise<void> {
  if (workerStarted) return;
  workerStarted = true;

  // Remove existing repeatables with this name (idempotent on
  // restart). BullMQ identifies repeatables by name + repeat key.
  // Covers both repeatables (evaluator + timeout sweep) so an
  // interval change to either takes effect on the next boot.
  try {
    const repeatables = await kairosQueue.getRepeatableJobs();
    for (const r of repeatables) {
      if (
        r.name === KAIROS_REPEATABLE_NAME ||
        r.name === KAIROS_TIMEOUT_SWEEP_NAME ||
        r.name === WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME
      ) {
        await kairosQueue.removeRepeatableByKey(r.key);
      }
    }
  } catch (err) {
    kairosLog.warn({ err }, "could not list repeatables on boot");
  }

  // Register the evaluator repeatable.
  await kairosQueue.add(
    KAIROS_REPEATABLE_NAME,
    {},
    {
      repeat: { every: KAIROS_REPEATABLE_INTERVAL_MS },
      removeOnComplete: true,
      removeOnFail: false,
    },
  );

  // Register the workflow checkpoint timeout sweep repeatable.
  // Same 60s cadence as the evaluator. Cheap query (indexed partial
  // scan on idx_wrc_timeout, no rows in 99% of ticks).
  await kairosQueue.add(
    KAIROS_TIMEOUT_SWEEP_NAME,
    {},
    {
      repeat: { every: KAIROS_REPEATABLE_INTERVAL_MS },
      removeOnComplete: true,
      removeOnFail: false,
    },
  );

  // Register the orphaned-sandbox sweep repeatable (D3). Hourly-or-weekly
  // cadence (defaults to 7 days), much slower than the evaluator + timeout
  // sweep. Targets paused-and-abandoned runs only; cheap when no orphans
  // exist (one JOIN query, zero rows in 99% of ticks).
  await kairosQueue.add(
    WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME,
    {},
    {
      repeat: { every: SANDBOX_SWEEP_INTERVAL_MS },
      removeOnComplete: true,
      removeOnFail: false,
    },
  );

  // Start the worker. Dispatches by job name - evaluator, timeout sweep,
  // or orphaned-sandbox sweep. Adding future kairos jobs is a one-case-add
  // not a refactor.
  createKairosWorker(async (job) => {
    if (job.name === KAIROS_REPEATABLE_NAME) {
      await evaluateAllDetectors();
      return;
    }
    if (job.name === KAIROS_TIMEOUT_SWEEP_NAME) {
      await sweepCheckpointTimeouts();
      return;
    }
    if (job.name === WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME) {
      await sweepOrphanedSandboxes();
      return;
    }
    kairosLog.warn({ jobName: job.name }, "worker received unknown job name");
  });

  kairosLog.info(
    { evaluator_interval_s: KAIROS_REPEATABLE_INTERVAL_MS / 1000, sandbox_sweep_h: SANDBOX_SWEEP_INTERVAL_MS / 1000 / 60 / 60 },
    "kairos scheduler started"
  );
}

/** Test/verification entry point - runs one evaluation pass synchronously
 *  without going through the BullMQ queue. Used by the curl-side
 *  verification so we don't have to wait 60s for the next tick. */
export async function evaluateOnceForTest(): Promise<void> {
  await evaluateAllDetectors();
}

/** Test/verification entry point - runs one timeout sweep pass synchronously.
 *  Mirrors evaluateOnceForTest. Used by the gates verification to avoid
 *  waiting 60s for the sweep tick. */
export async function sweepCheckpointTimeoutsOnceForTest(): Promise<void> {
  await sweepCheckpointTimeouts();
}
