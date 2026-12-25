// Fire-and-forget client-error reporting. Unhandled UI errors (React render
// crashes caught by the ErrorBoundary, plus global window errors and unhandled
// promise rejections) are POSTed to /v1/errors/client, which records them in
// the server log. The meta-harness self-improvement scan reads those, so a
// recurring crash becomes something the system tries to fix - not just a dead
// end for the user.
//
// Deliberately NOT using apiFetch: a failed report must never redirect or throw,
// and a 401 here should be silently ignored (not bounce the user to /login).

interface ErrorExtra {
  stack?: string
  componentStack?: string
  source?: "react" | "window" | "promise"
}

// De-dupe within a session so one repeating error doesn't spam the server.
const seen = new Set<string>()

export function reportClientError(message: string, extra: ErrorExtra = {}): void {
  try {
    const msg = (message || "Unknown error").slice(0, 500)
    const key = `${extra.source ?? "react"}:${msg}`
    if (seen.has(key)) return
    seen.add(key)
    if (seen.size > 200) seen.clear() // bound memory over a long-lived session

    const body = JSON.stringify({
      message: msg,
      source: extra.source ?? "react",
      url: typeof location !== "undefined" ? location.pathname : undefined,
      stack: extra.stack,
      componentStack: extra.componentStack,
    })

    // sendBeacon survives a reload/navigation and sends cookies for auth; fall
    // back to keepalive fetch where it's unavailable.
    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
      navigator.sendBeacon("/v1/errors/client", new Blob([body], { type: "application/json" }))
    } else {
      fetch("/v1/errors/client", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        credentials: "include",
      }).catch(() => {})
    }
  } catch {
    // Reporting must never itself throw.
  }
}

/** Install global handlers for errors that don't pass through React. Call once
 *  at startup. */
export function installGlobalErrorReporting(): void {
  if (typeof window === "undefined") return
  window.addEventListener("error", (e) => {
    reportClientError(e.message || String((e as ErrorEvent).error ?? "window error"), {
      stack: (e as ErrorEvent).error?.stack,
      source: "window",
    })
  })
  window.addEventListener("unhandledrejection", (e) => {
    const reason = (e as PromiseRejectionEvent).reason
    reportClientError(`Unhandled promise rejection: ${reason?.message ?? String(reason)}`, {
      stack: reason?.stack,
      source: "promise",
    })
  })
}
