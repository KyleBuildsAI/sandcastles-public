// React Error Boundary - stops one bad render from crashing the whole app to a
// blank screen. Shows a calm, plain-language message (no framework jargon); the
// real error is logged to the console and tucked behind a "Technical details"
// toggle for anyone who needs it.
import { Component, type ReactNode } from "react"
import { reportClientError } from "../lib/reportError"

interface State {
  hasError: boolean
  error?: Error
}

export default class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { hasError: false }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: { componentStack?: string }) {
    // Keep the technical error in the console so it's still debuggable.
    console.error("Unhandled UI error:", error, info)
    // Report it so the meta-harness can fold recurring crashes into its
    // self-improvement scan (fire-and-forget; never throws).
    reportClientError(error.message, {
      stack: error.stack,
      componentStack: info?.componentStack,
      source: "react",
    })
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="min-h-screen flex items-center justify-center p-8"
          style={{ background: "var(--color-sc-bg, #0a0a0a)" }}
        >
          <div className="max-w-md text-center">
            <h1 className="text-2xl font-bold text-sc-text-bright mb-3">Something went wrong</h1>
            <p className="text-sm text-sc-muted leading-relaxed mb-6">
              This page didn&rsquo;t load properly. It&rsquo;s usually just a temporary glitch &mdash; reloading
              will most likely fix it. If it keeps happening, head back to the home page and try again in a moment.
            </p>
            <div className="flex items-center justify-center gap-2">
              <button
                onClick={() => window.location.reload()}
                className="px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110"
              >
                Reload page
              </button>
              <button
                onClick={() => { window.location.href = "/" }}
                className="px-4 py-2 rounded-lg border border-sc-border text-sc-text text-sm hover:bg-sc-hover"
              >
                Go to home page
              </button>
            </div>
            {this.state.error?.message && (
              <details className="mt-8 text-left">
                <summary className="text-[11px] text-sc-dim cursor-pointer hover:text-sc-muted select-none">
                  Technical details
                </summary>
                <p className="mt-1.5 text-[11px] text-sc-dim font-mono break-words whitespace-pre-wrap">
                  {this.state.error.message}
                </p>
              </details>
            )}
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
