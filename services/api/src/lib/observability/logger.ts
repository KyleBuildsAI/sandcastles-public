import { query } from "../db.js";
import { rootLogger } from "./pino-logger.js";

type LogLevel = "debug" | "info" | "warn" | "error";

interface LogOptions {
  taskId?: string;
  subtaskId?: string;
  metadata?: Record<string, unknown>;
}

export function logEvent(
  level: LogLevel,
  component: string,
  message: string,
  options?: LogOptions
): Promise<void> {
  // Stdout via the shared pino root logger. Correlation ids (cid, jobId,
  // requestId, ...) are injected by the pino mixin from AsyncLocalStorage;
  // explicit taskId/subtaskId args stay authoritative for the fields the
  // callers have always set.
  rootLogger[level](
    {
      component,
      ...(options?.taskId ? { task_id: options.taskId, cid: options.taskId } : {}),
      ...(options?.subtaskId ? { subtask_id: options.subtaskId } : {}),
      ...(options?.metadata ?? {}),
    },
    message
  );

  // DB insert - never throws. Returns a Promise so callers that need
  // a durable audit (e.g., a PUT that should not 200 before the audit
  // row is committed) can await; legacy fire-and-forget callers can
  // safely ignore the return value.
  return query(
    `INSERT INTO log_entries (level, component, message, task_id, subtask_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      level,
      component,
      message,
      options?.taskId ?? null,
      options?.subtaskId ?? null,
      JSON.stringify(options?.metadata ?? {}),
    ]
  ).then(() => undefined).catch(() => undefined);
}
