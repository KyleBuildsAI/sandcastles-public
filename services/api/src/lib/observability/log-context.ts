/**
 * Correlation context for logging, carried on AsyncLocalStorage so any log
 * line emitted anywhere below an entry point (HTTP request, BullMQ job)
 * automatically carries the ids without threading parameters through every
 * call. The pino root logger reads this store in its mixin, so EVERY line -
 * including ones from modules that know nothing about tasks - is filterable
 * by cid.
 *
 * The correlation id (cid) convention:
 *   - orchestrated tasks: cid === the task UUID, minted at task creation
 *     (POST /v1/tasks, runScheduledTask) and stamped into every BullMQ job
 *     payload by the queue wrapper in lib/queue.ts
 *   - agent runs: cid === the task/run id in the job payload
 *   - plain HTTP requests: a per-request UUID from the middleware in
 *     index.ts
 *   - repeatable jobs with no task: a per-run UUID minted by the worker
 *     wrapper
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface LogContext {
  /** Correlation id - one filter traces a task end to end. */
  cid?: string;
  taskId?: string;
  subtaskId?: string;
  agentId?: string;
  jobId?: string;
  jobName?: string;
  requestId?: string;
}

const store = new AsyncLocalStorage<LogContext>();

/** Run fn with ctx merged over any surrounding context. */
export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  const parent = store.getStore();
  return store.run({ ...parent, ...ctx }, fn);
}

export function getLogContext(): LogContext | undefined {
  return store.getStore();
}
