/**
 * Optional Sentry-compatible error tracking (self-hosted GlitchTip).
 *
 * Entirely gated by SENTRY_DSN: unset (the default) means the SDK is never
 * imported and captureException is a no-op, so the stack runs exactly as
 * before. Set SENTRY_DSN to the GlitchTip project DSN (see
 * docker-compose.glitchtip.yml) and recreate the api container to enable.
 *
 * captureException never throws: it is called from error paths (process
 * guards, worker events, express error handler) where a second failure
 * must not mask the first.
 */
import { config } from "../config/env.js";
import { rootLogger } from "./pino-logger.js";
import { getLogContext } from "./log-context.js";

type SentryModule = typeof import("@sentry/node");

let sentry: SentryModule | null = null;

export async function initSentry(): Promise<void> {
  const dsn = config.SENTRY_DSN;
  if (!dsn) {
    rootLogger.info({ component: "sentry" }, "SENTRY_DSN not set; error tracking disabled");
    return;
  }
  try {
    const mod = await import("@sentry/node");
    mod.init({
      dsn,
      environment: config.NODE_ENV,
      release: process.env.SENTRY_RELEASE || undefined,
      // Error tracking only - no performance tracing volume.
      tracesSampleRate: 0,
    });
    sentry = mod;
    rootLogger.info({ component: "sentry" }, "Sentry SDK initialized (GlitchTip)");
  } catch (err) {
    rootLogger.error(
      { component: "sentry", err },
      "Sentry SDK failed to initialize; continuing without error tracking"
    );
  }
}

export function captureException(err: unknown, extra?: Record<string, unknown>): void {
  if (!sentry) return;
  try {
    const ctx = getLogContext();
    sentry.captureException(err, {
      extra: { ...ctx, ...extra },
      tags: ctx?.cid ? { cid: ctx.cid } : undefined,
    });
  } catch {
    // Never let error reporting break an error path.
  }
}
