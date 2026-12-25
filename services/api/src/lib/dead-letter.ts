/**
 * Dead-letter queue (DLQ).
 *
 * A BullMQ job that permanently fails - retries exhausted, or stalled past the
 * limit because a worker crashed mid-job - is captured here into the
 * `dead_letter` Postgres table with its full payload, error, and stack. The
 * owning task (if the payload carries a taskId) is flipped to `failed` with a
 * human-readable reason. Nothing is lost in Redis, and every entry is
 * inspectable and retryable from the dashboard.
 *
 * The capture is invoked from the worker `failed` event (lib/queue.ts) and must
 * never throw: a failure in failure-handling would take the worker down.
 */
import type { Job } from "bullmq";
import { query } from "./db.js";
import { childLogger } from "./observability/pino-logger.js";

const log = childLogger({ component: "dead-letter" });

export interface DeadLetterRow {
  id: string;
  queue_name: string;
  job_id: string;
  job_name: string;
  job_data: Record<string, unknown>;
  error_message: string | null;
  error_stack: string | null;
  attempts_made: number;
  max_attempts: number;
  failure_kind: "error" | "stalled";
  task_id: string | null;
  cid: string | null;
  status: "dead" | "retried" | "resolved";
  failed_at: string;
  retried_at: string | null;
  retry_job_id: string | null;
  resolved_at: string | null;
  created_at: string;
}

/**
 * Decide whether a `failed` event represents a FINAL failure (job will not be
 * retried) versus an intermediate attempt that BullMQ will retry.
 *
 * - Retry exhaustion: attemptsMade >= configured attempts.
 * - Stall exhaustion: BullMQ moves a job to failed with a "stalled" reason once
 *   it stalls more than maxStalledCount times; attemptsMade may still be below
 *   the attempt limit, so we detect it from the error text.
 */
export function isFinalFailure(job: Job | undefined, err: Error | undefined): boolean {
  if (!job) return false;
  const attempts = job.opts?.attempts ?? 1;
  const attemptsMade = job.attemptsMade ?? 0;
  if (attemptsMade >= attempts) return true;
  const msg = err?.message ?? "";
  return /stalled/i.test(msg);
}

function failureKind(err: Error | undefined): "error" | "stalled" {
  return /stalled/i.test(err?.message ?? "") ? "stalled" : "error";
}

/** Human-readable reason stored on the failed task. */
function taskReason(job: Job, err: Error | undefined, attemptsMade: number): string {
  const kind = failureKind(err) === "stalled" ? "stalled (worker crash)" : "failed";
  const base = err?.message ? err.message.split("\n")[0] : "unknown error";
  return `Background job '${job.name}' ${kind} after ${attemptsMade} attempt(s): ${base}`;
}

/**
 * Record a permanently-failed job into the dead_letter table and fail the
 * owning task. Idempotent on (queue_name, job_id) while a live 'dead' row
 * exists (partial unique index). Never throws.
 */
export async function recordDeadLetter(
  queueName: string,
  job: Job | undefined,
  err: Error | undefined,
): Promise<void> {
  if (!job) return;
  try {
    const data = (job.data ?? {}) as Record<string, unknown>;
    const attemptsMade = job.attemptsMade ?? 0;
    const maxAttempts = job.opts?.attempts ?? 1;
    const taskId = typeof data.taskId === "string" ? data.taskId : null;
    const cid = typeof data.cid === "string" ? data.cid : taskId;
    const kind = failureKind(err);

    const inserted = await query<{ id: string }>(
      `INSERT INTO dead_letter
         (queue_name, job_id, job_name, job_data, error_message, error_stack,
          attempts_made, max_attempts, failure_kind, task_id, cid)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (queue_name, job_id) WHERE status = 'dead' DO NOTHING
       RETURNING id`,
      [
        queueName,
        String(job.id ?? "unknown"),
        job.name,
        JSON.stringify(data),
        err?.message ?? null,
        err?.stack ?? null,
        attemptsMade,
        maxAttempts,
        kind,
        taskId,
        cid,
      ],
    );

    if (inserted.rows.length === 0) {
      // A live dead row already exists for this job - nothing more to do.
      return;
    }

    log.error(
      {
        deadLetterId: inserted.rows[0].id,
        queue: queueName,
        jobId: job.id,
        jobName: job.name,
        attemptsMade,
        maxAttempts,
        failureKind: kind,
        taskId,
        cid,
      },
      `dead-lettered job '${job.name}' after ${attemptsMade} attempt(s)`,
    );

    // Fail the owning task with a human-readable reason. The WHERE guard keeps
    // us from clobbering a task that already reached a terminal state (the DAG
    // executor may have failed it first through its own path).
    if (taskId) {
      await query(
        `UPDATE tasks
            SET status = 'failed',
                error_details = $1,
                completed_at = COALESCE(completed_at, now())
          WHERE id = $2
            AND status NOT IN ('completed', 'failed', 'cancelled')`,
        [JSON.stringify({ error: taskReason(job, err, attemptsMade), dead_lettered: true }), taskId],
      );
    }
  } catch (e) {
    // Failure-handling must never crash the worker.
    log.error({ err: e, queue: queueName, jobId: job?.id }, "recordDeadLetter failed");
  }
}

export interface ListDeadLetterOpts {
  status?: "dead" | "retried" | "resolved";
  queueName?: string;
  limit?: number;
  offset?: number;
}

export async function listDeadLetter(opts: ListDeadLetterOpts = {}): Promise<{ rows: DeadLetterRow[]; total: number; counts: Record<string, number> }> {
  const conds: string[] = [];
  const params: unknown[] = [];
  let i = 1;
  if (opts.status) { conds.push(`status = $${i++}`); params.push(opts.status); }
  if (opts.queueName) { conds.push(`queue_name = $${i++}`); params.push(opts.queueName); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);

  const rows = await query<DeadLetterRow>(
    `SELECT * FROM dead_letter ${where} ORDER BY failed_at DESC LIMIT $${i++} OFFSET $${i++}`,
    [...params, limit, offset],
  );
  const totalRes = await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM dead_letter ${where}`, params);
  const countRes = await query<{ status: string; n: string }>(
    `SELECT status, COUNT(*)::text AS n FROM dead_letter GROUP BY status`,
  );
  const counts: Record<string, number> = { dead: 0, retried: 0, resolved: 0 };
  for (const r of countRes.rows) counts[r.status] = parseInt(r.n, 10);

  return { rows: rows.rows, total: parseInt(totalRes.rows[0]?.n ?? "0", 10), counts };
}

export async function getDeadLetter(id: string): Promise<DeadLetterRow | null> {
  const r = await query<DeadLetterRow>("SELECT * FROM dead_letter WHERE id = $1", [id]);
  return r.rows[0] ?? null;
}

/**
 * Re-enqueue a dead-lettered job with fresh attempts and mark the row
 * 'retried'. Returns the new BullMQ job id. The job is re-added to its original
 * queue with its original name and payload; the standardized defaultJobOptions
 * (attempts + backoff) apply to the new job.
 */
export async function retryDeadLetter(id: string): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
  const row = await getDeadLetter(id);
  if (!row) return { ok: false, error: "not found" };
  if (row.status === "retried") return { ok: false, error: "already retried" };

  // Import lazily to avoid a circular import (queue.ts -> dead-letter.ts).
  const { taskQueue, kairosQueue } = await import("./queue.js");
  const q = row.queue_name === "sandcastles-kairos" ? kairosQueue : taskQueue;

  const job = await q.add(row.job_name, row.job_data, {});
  const newJobId = String(job.id ?? "");

  await query(
    `UPDATE dead_letter
        SET status = 'retried', retried_at = now(), retry_job_id = $1
      WHERE id = $2`,
    [newJobId, id],
  );

  // If the original job owned a task that we failed, put it back into planning
  // so the retried work has somewhere to land. Best-effort.
  if (row.task_id) {
    await query(
      `UPDATE tasks SET status = 'planning', error_details = NULL, completed_at = NULL
         WHERE id = $1 AND status = 'failed'`,
      [row.task_id],
    ).catch(() => { /* non-fatal */ });
  }

  log.info({ deadLetterId: id, newJobId, queue: row.queue_name, jobName: row.job_name }, "retried dead-lettered job");
  return { ok: true, jobId: newJobId };
}

/** Mark a dead-letter row resolved without retrying (dismiss). */
export async function resolveDeadLetter(id: string): Promise<boolean> {
  const r = await query(
    `UPDATE dead_letter SET status = 'resolved', resolved_at = now()
       WHERE id = $1 AND status = 'dead' RETURNING id`,
    [id],
  );
  return r.rows.length > 0;
}
