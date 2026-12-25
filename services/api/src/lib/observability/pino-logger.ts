/**
 * Shared pino root logger - the single stdout sink for the API service.
 *
 * Every line is one JSON object with:
 *   - service      (base binding, SERVICE_NAME env, default sandcastles-api)
 *   - level        (string label, not pino's numeric level)
 *   - time         (ISO 8601)
 *   - cid/taskId/subtaskId/agentId/jobId/jobName/requestId - injected by
 *     the mixin from AsyncLocalStorage (lib/observability/log-context.ts),
 *     so correlation ids appear on every line under an entry point without
 *     each call site knowing about them.
 *
 * Secrets policy: the redact list censors common credential-shaped keys at
 * any depth. Prompt/response payloads are NEVER logged unless
 * LOG_PROMPTS=true (see lib/llm.ts).
 *
 * Use `logEvent` (lib/observability/logger.ts) for anything that should
 * also land in the log_entries table (Debug View); use `rootLogger` /
 * `childLogger` directly for stdout-only operational lines.
 */
import { pino, type Logger } from "pino";
import { config } from "../config/env.js";
import { getLogContext } from "./log-context.js";

const REDACT_KEYS = [
  "authorization",
  "api_key",
  "apiKey",
  "password",
  "pin",
  "token",
  "secret",
  "cookie",
];

// Censor each key at the top level and one and two levels deep; pino redact
// paths are not recursive globs, so enumerate the depths we log at.
const redactPaths = REDACT_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]);

export const rootLogger = pino({
  level: config.LOG_LEVEL,
  base: { service: config.SERVICE_NAME },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level(label) {
      return { level: label };
    },
  },
  redact: { paths: redactPaths, censor: "[redacted]" },
  mixin() {
    const ctx = getLogContext();
    return ctx ? { ...ctx } : {};
  },
});

/** Child logger with fixed bindings (e.g. { component: "worker" }). */
export function childLogger(bindings: Record<string, unknown>): Logger {
  return rootLogger.child(bindings);
}
