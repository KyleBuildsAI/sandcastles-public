/**
 * Orphaned-sandbox sweep (D3).
 *
 * Periodic cleanup of per-run sandbox directories from workflow runs that
 * paused-and-abandoned. Closes the workflow-stack-era gap around
 * `/workspace/workflow-runs/` growing unbounded for paused runs that
 * never resume - Prompt B.1's cleanup runs at TERMINAL state only.
 *
 * Definition of "orphaned":
 *   workflow_runs.status = 'paused'
 *   AND workflow_run_checkpoints.status = 'awaiting'  (the current pause)
 *   AND workflow_run_checkpoints.paused_at < NOW() - retention
 *
 * The checkpoint JOIN handles runs that pause/resume cycle correctly:
 * each pause creates a new checkpoint row, and the status flip to
 * 'resumed' on resume marks the prior cycle as historical. Filtering on
 * cp.status='awaiting' targets only the CURRENT pause.
 *
 * Scheduler integration mirrors workflow-checkpoint-timeout-sweep
 * (KAIROS scheduler.ts): named constant + batch limit + try/catch per
 * row so one bad sandbox doesn't poison the batch. Registered as a
 * separate repeatable in startKairos.
 *
 * Soft-delete contract: workflow_run row stays in the DB; only the
 * filesystem sandbox directory is removed. Run history preserved.
 *
 * Two related operational debt items surfaced by Phase 0, both OUT of
 * D3's scope:
 *   TODO(brain): audit Prompt B.1's terminal-state sandbox cleanup.
 *   Phase 0 of D3 surfaced 5 sandbox directories for non-paused runs
 *   (succeeded/failed/cancelled), suggesting cleanup-at-terminal-state
 *   isn't firing reliably. D3 doesn't fix this; it only handles
 *   paused-and-abandoned orphans. Investigate whether cleanup is gated
 *   incorrectly, races with other operations, or fails silently.
 *
 *   TODO(brain): investigate orphaned awaiting checkpoint rows. Phase 0
 *   found 3 workflow_run_checkpoints with status='awaiting' whose parent
 *   workflow_runs are not paused (advanced to succeeded/failed/cancelled
 *   without checkpoint status updating). Likely a missed status
 *   transition in the resume flow. Doesn't affect D3 (sweep filters on
 *   both wr.status='paused' AND cp.status='awaiting' so this case
 *   correctly produces zero matches) but may confuse other queries.
 */
import { readdir, lstat, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

export const WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME = "workflow-orphaned-sandbox-sweep";
const SWEEP_BATCH_LIMIT = 100;
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const SANDBOX_ROOT = join(WORKSPACE_DIR, "workflow-runs");

export interface SweepResult {
  swept: Array<{ runId: string; bytesFreed: number }>;
  skipped: Array<{ runId: string; reason: string }>;
  errors: Array<{ runId: string; error: string }>;
  totalBytesFreed: number;
}

/**
 * Recursive directory-size walker. Uses lstat so symlinks are NOT
 * followed (sandbox dirs shouldn't contain them but defense-in-depth).
 * Tolerates files that vanish between readdir and lstat (concurrent
 * removal or filesystem race).
 */
async function computeDirSize(dirPath: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return 0;
    throw err;
  }
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await computeDirSize(full);
    } else if (entry.isFile()) {
      try {
        const stats = await lstat(full);
        total += stats.size;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") throw err;
      }
    }
    // Skip symlinks defensively.
  }
  return total;
}

export async function sweepOrphanedSandboxes(): Promise<SweepResult> {
  const swept: SweepResult["swept"] = [];
  const skipped: SweepResult["skipped"] = [];
  const errors: SweepResult["errors"] = [];

  if (process.env.SANDBOX_SWEEP_DISABLE === "true") {
    return { swept, skipped, errors, totalBytesFreed: 0 };
  }

  const retentionDays = parseInt(process.env.SANDBOX_SWEEP_RETENTION_DAYS ?? "30", 10);
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  // Retention anchor: cp.paused_at is the literal pause timestamp
  // (NOT NULL DEFAULT now()). Joining on cp.status='awaiting' AND
  // wr.status='paused' captures only the CURRENT pause for runs that
  // are actually paused - natural for pause/resume cycling.
  const rows = await query<{ id: string }>(
    `SELECT DISTINCT wr.id
       FROM workflow_runs wr
       JOIN workflow_run_checkpoints cp ON cp.run_id = wr.id
      WHERE wr.status = 'paused'
        AND cp.status = 'awaiting'
        AND cp.paused_at < $1
      LIMIT $2`,
    [cutoff, SWEEP_BATCH_LIMIT],
  );

  const workspaceRoot = resolve(SANDBOX_ROOT);

  for (const row of rows.rows) {
    const runId = row.id;
    const sandboxPath = join(SANDBOX_ROOT, runId);

    // Defense in depth: refuse to rm outside the workspace root. Run IDs
    // from gen_random_uuid() can't trigger this, but a future regression
    // making runId user-influenceable would. Same pattern as
    // file:read/file:write's sandbox traversal protection.
    const resolved = resolve(sandboxPath);
    if (resolved !== workspaceRoot && !resolved.startsWith(workspaceRoot + sep)) {
      errors.push({ runId, error: `path escapes workspace root: ${resolved}` });
      continue;
    }

    try {
      const bytesFreed = await computeDirSize(sandboxPath);
      if (bytesFreed === 0) {
        // Directory already gone (or empty). Treat as already-cleaned.
        skipped.push({ runId, reason: "directory_not_found" });
        continue;
      }
      await rm(sandboxPath, { recursive: true, force: true });
      swept.push({ runId, bytesFreed });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        skipped.push({ runId, reason: "directory_not_found" });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ runId, error: msg });
      }
    }
  }

  const totalBytesFreed = swept.reduce((sum, s) => sum + s.bytesFreed, 0);

  await logEvent("info", "sandbox-sweep", "sweep completed", {
    metadata: {
      retentionDays,
      eligibleCount: rows.rows.length,
      sweptCount: swept.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      totalBytesFreed,
      // Full per-runId details intentionally omitted for log_entries
      // size. Available via the manual-trigger endpoint's response.
    },
  });

  return { swept, skipped, errors, totalBytesFreed };
}

/**
 * Test/verification entry point - runs one sweep pass synchronously
 * without going through BullMQ. Mirrors sweepCheckpointTimeoutsOnceForTest.
 */
export const sweepOrphanedSandboxesOnceForTest = sweepOrphanedSandboxes;
