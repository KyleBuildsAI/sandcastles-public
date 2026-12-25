/**
 * Global process-level safety net.
 *
 * On Node >= 15 (this runs on v22) an *unhandled* promise rejection terminates
 * the process by default. Most of the codebase attaches `.catch` to its
 * fire-and-forget promises, but a single missed one (a background job, a stray
 * timer) would otherwise take the whole API down.
 *
 * Policy (deliberate, not accidental): log at fatal with the full stack,
 * forward to Sentry/GlitchTip when enabled, and KEEP SERVING. The
 * request/job that triggered the error has already failed on its own;
 * for a personal always-on server, staying up beats a crash-restart loop,
 * and docker's restart policy covers truly fatal states (OOM, exit). Express
 * already isolates synchronous handler errors, so what reaches here is
 * out-of-band (event emitters, timers) and rare. Nothing is swallowed:
 * every hit produces a fatal log line + an error-tracker event.
 */
import { rootLogger } from "./observability/pino-logger.js";
import { captureException } from "./observability/sentry.js";

let installed = false;

export function installProcessGuards(): void {
  if (installed) return;
  installed = true;

  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    rootLogger.fatal({ component: "process", err, kind: "unhandledRejection" }, "Unhandled promise rejection (recovering deliberately)");
    captureException(err, { kind: "unhandledRejection" });
  });

  process.on("uncaughtException", (err) => {
    rootLogger.fatal({ component: "process", err, kind: "uncaughtException" }, "Uncaught exception (recovering deliberately)");
    captureException(err, { kind: "uncaughtException" });
  });
}
