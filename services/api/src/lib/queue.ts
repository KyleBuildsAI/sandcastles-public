import { Queue, Worker, type Job, type Processor, type JobsOptions, type WorkerOptions } from "bullmq";
import { randomUUID } from "node:crypto";
import { config } from "./config/env.js";
import { getLogContext, runWithLogContext } from "./observability/log-context.js";
import { childLogger } from "./observability/pino-logger.js";
import { captureException } from "./observability/sentry.js";
import { recordDeadLetter, isFinalFailure } from "./dead-letter.js";

const url = new URL(config.REDIS_URL || "redis://localhost:6379");

export const connection = {
  host: url.hostname,
  port: parseInt(url.port || "6379", 10),
  password: url.password || undefined,
};

/**
 * Standardized job options for every queue. Individual call sites may override
 * (e.g. expensive agent runs pin `attempts: 1`), but the baseline is:
 *   - 3 attempts with exponential backoff (5s, 10s, 20s) so a transient blip
 *     recovers on its own instead of becoming a permanent failure,
 *   - completed jobs pruned by age + count so Redis does not grow without
 *     bound,
 *   - failed jobs NEVER auto-deleted: they are kept in Redis and, on final
 *     failure, copied into the dead_letter table so nothing ever vanishes.
 */
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 5000 },
  removeOnComplete: { age: 24 * 3600, count: 1000 },
  removeOnFail: false,
};

/**
 * Stalled-job detection. A job whose worker crashes mid-execution stops
 * renewing its lock; after `lockDuration` it is considered stalled. The stalled
 * checker (every `stalledInterval`) moves it back to waiting and reprocesses it,
 * up to `maxStalledCount` times, after which it is failed - and our `failed`
 * handler dead-letters it. Nothing stays stuck in `active` forever.
 */
const WORKER_STALL_OPTIONS: Pick<WorkerOptions, "stalledInterval" | "maxStalledCount" | "lockDuration"> = {
  lockDuration: 60_000,
  stalledInterval: 30_000,
  maxStalledCount: 2,
};

/**
 * Correlation-id stamping at the single enqueue chokepoint: every job
 * payload object gets a `cid` (the task UUID when the payload carries a
 * taskId, else the ambient cid from AsyncLocalStorage) so a task can be
 * traced across process boundaries with one filter. Call sites keep using
 * `taskQueue.add(...)` unchanged.
 */
function withCorrelation(queue: Queue): Queue {
  const originalAdd = queue.add.bind(queue);
  queue.add = (async (name: string, data: unknown, opts?: unknown) => {
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      if (!record.cid) {
        const cid = (record.taskId as string | undefined) ?? getLogContext()?.cid;
        if (cid) data = { ...record, cid };
      }
    }
    return originalAdd(name as never, data as never, opts as never);
  }) as typeof queue.add;
  return queue;
}

export const taskQueue = withCorrelation(new Queue("sandcastles-tasks", { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }));

/**
 * Idempotently (re)register a repeatable cron job on the task queue: clear
 * any prior repeatable with the same name, remove the legacy delayed job
 * left behind by the old jobId-based chain, then add the cron repeatable.
 *
 * The old chain (delayed job + re-add from inside the handler) silently
 * broke after every run: BullMQ cannot remove a locked active job, and the
 * subsequent add with the same jobId was deduped against it - so nothing
 * got re-queued until the next api restart. Repeatables fire the next
 * iteration automatically; handlers must NOT self-re-arm.
 */
export async function syncRepeatableCron(jobName: string, pattern: string): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const job of jobs) {
      if (job.name === jobName) await taskQueue.removeRepeatableByKey(job.key);
    }
  } catch { /* ignore */ }
  try {
    const legacy = await taskQueue.getJob(jobName);
    if (legacy) await legacy.remove().catch(() => {});
  } catch { /* ignore */ }

  await taskQueue.add(jobName, {}, {
    repeat: { pattern, tz: "America/Los_Angeles" },
    removeOnComplete: true,
    removeOnFail: false,
  });
}

/**
 * Wrap a processor so every job runs inside a log context carrying the
 * correlation id (from the stamped payload, falling back to taskId, then a
 * fresh UUID for task-less repeatables) plus jobId/jobName/agentId. Every
 * log line the job emits - from any module - inherits these fields via the
 * pino mixin.
 */
function withJobLogContext<T>(processor: Processor<T>): Processor<T> {
  return (job, token) => {
    const data = (job.data ?? {}) as Record<string, unknown>;
    const cid = (data.cid as string | undefined)
      ?? (data.taskId as string | undefined)
      ?? randomUUID();
    return runWithLogContext({
      cid,
      taskId: data.taskId as string | undefined,
      agentId: (data.runId as string | undefined) ?? (data.agentId as string | undefined),
      jobId: job.id,
      jobName: job.name,
    }, () => processor(job, token));
  };
}

/**
 * Central worker observability: error (worker-level, e.g. Redis loss),
 * failed (job threw after retries), and stalled events all log with stack
 * traces and forward to Sentry/GlitchTip when enabled. Nothing is
 * swallowed silently.
 */
function attachWorkerObservability<T>(worker: Worker<T>, queueName: string): void {
  const log = childLogger({ component: "queue", queue: queueName });
  worker.on("error", (err) => {
    log.error({ err }, `worker error on ${queueName}`);
    captureException(err, { queue: queueName });
  });
  worker.on("failed", async (job, err) => {
    const data = (job?.data ?? {}) as Record<string, unknown>;
    const final = isFinalFailure(job, err);
    log.error({
      err,
      jobId: job?.id,
      jobName: job?.name,
      cid: (data.cid as string | undefined) ?? (data.taskId as string | undefined),
      attemptsMade: job?.attemptsMade,
      maxAttempts: job?.opts?.attempts,
      finalFailure: final,
    }, `job ${final ? "failed permanently" : "attempt failed (will retry)"}: ${job?.name ?? "unknown"}`);
    captureException(err, { queue: queueName, jobId: job?.id, jobName: job?.name, finalFailure: final });
    // Only dead-letter on FINAL failure (retries exhausted or stalled out), not
    // on intermediate attempts that BullMQ will retry.
    if (final) {
      await recordDeadLetter(queueName, job, err);
    }
  });
  worker.on("stalled", (jobId) => {
    log.warn({ jobId }, `job stalled on ${queueName} (worker may have crashed mid-job; will be reprocessed)`);
  });
}

export function createWorker<T = unknown>(processor: Processor<T>): Worker<T> {
  const worker = new Worker<T>("sandcastles-tasks", withJobLogContext(processor), {
    connection,
    concurrency: 3,
    ...WORKER_STALL_OPTIONS,
  });
  attachWorkerObservability(worker, "sandcastles-tasks");
  return worker;
}

// KAIROS lives on its own queue with its own worker so a long agent
// task on `sandcastles-tasks` can't starve a 60s detector evaluator.
// Same Redis instance - separate queue name + dedicated worker pool.
// Concurrency 1 because every detector evaluator pass is short and
// runs against the same DB; no benefit to overlapping passes.
export const kairosQueue = withCorrelation(new Queue("sandcastles-kairos", { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }));

export function createKairosWorker<T = unknown>(processor: Processor<T>): Worker<T> {
  const worker = new Worker<T>("sandcastles-kairos", withJobLogContext(processor), {
    connection,
    concurrency: 1,
    ...WORKER_STALL_OPTIONS,
  });
  attachWorkerObservability(worker, "sandcastles-kairos");
  return worker;
}

export type { Job };

// Paid CLI jobs have no automatic retries: interrupted work needs review.
export const voiceJobQueue = withCorrelation(new Queue("sandcastles-voice-cli", {
  connection, defaultJobOptions: { attempts: 1, removeOnComplete: false, removeOnFail: false },
}));
export function createVoiceWorker<T = unknown>(processor: Processor<T>): Worker<T> {
  const worker = new Worker<T>("sandcastles-voice-cli", withJobLogContext(processor), {
    connection, concurrency: config.SANDY_VOICE_JOB_CONCURRENCY ?? 2,
    lockDuration: 60000, stalledInterval: 30000, maxStalledCount: 0,
  });
  attachWorkerObservability(worker, "sandcastles-voice-cli");
  return worker;
}
