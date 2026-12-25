/**
 * SandyThinkingBar - user-facing progress strip for the parallel
 * visual layer. The realtime voice keeps state "listening" while the
 * smart loop works in the background, so without this the operator
 * gets zero feedback for the 2-15 s a visual takes to build.
 *
 * Driven by visual_layer WS frames:
 *   classifying → subtle bar, "Thinking…"
 *   building    → bar + live per-tool label ("Finding photos…")
 *   done        → brief "Done · N.Ns" flash, only if a build phase was
 *                 actually shown (chat turns classify → done without a
 *                 build and must not flash a bar on every utterance)
 *   failed      → brief red "Couldn't build that", then hides
 *
 * The bar's sweep animation is disabled under prefers-reduced-motion
 * (a static fill remains, so progress is still communicated).
 */
import { useEffect, useState } from "react"

export interface VisualLayerStatus {
  status: "classifying" | "building" | "done" | "failed"
  intent?: string
  latency_ms?: number
  error?: string
  detail?: string
}

const DONE_FLASH_MS = 1800
const FAILED_FLASH_MS = 2500

type View =
  | { kind: "hidden" }
  | { kind: "active"; label: string }
  | { kind: "done"; label: string }
  | { kind: "failed"; label: string }

interface BarState {
  view: View
  /** Whether the current turn ever showed a build phase - gates the
   *  "done" flash so pure chat turns never flash a completed bar. */
  sawBuilding: boolean
  /** The status prop this state was derived from (each WS frame makes
   *  a fresh object, so reference identity detects new frames). */
  from: VisualLayerStatus | null
}

function transition(status: VisualLayerStatus | null, sawBuilding: boolean): Omit<BarState, "from"> {
  if (!status) return { view: { kind: "hidden" }, sawBuilding: false }
  switch (status.status) {
    case "classifying":
      return { view: { kind: "active", label: "Thinking…" }, sawBuilding: false }
    case "building":
      return { view: { kind: "active", label: status.detail ?? "Working on it…" }, sawBuilding: true }
    case "done": {
      if (!sawBuilding) return { view: { kind: "hidden" }, sawBuilding: false }
      const secs = typeof status.latency_ms === "number" ? ` · ${(status.latency_ms / 1000).toFixed(1)}s` : ""
      return { view: { kind: "done", label: `Done${secs}` }, sawBuilding: false }
    }
    case "failed":
      return { view: { kind: "failed", label: "Couldn't build that" }, sawBuilding: false }
  }
}

export default function SandyThinkingBar({ status, verbose = false }: { status: VisualLayerStatus | null; verbose?: boolean }) {
  const [bar, setBar] = useState<BarState>({ view: { kind: "hidden" }, sawBuilding: false, from: null })

  // Adjust state during render on prop change (the React-endorsed
  // derived-state pattern) - no effect, no cascading render lint.
  if (status !== bar.from) {
    setBar({ from: status, ...transition(status, bar.sawBuilding) })
  }

  // Terminal flashes hide themselves. setState here runs inside the
  // timer callback (an external system), which the hooks lint allows.
  useEffect(() => {
    if (bar.view.kind !== "done" && bar.view.kind !== "failed") return
    const flashMs = bar.view.kind === "done" ? DONE_FLASH_MS : FAILED_FLASH_MS
    const timer = setTimeout(() => {
      setBar((current) => (current.view === bar.view ? { ...current, view: { kind: "hidden" } } : current))
    }, flashMs)
    return () => clearTimeout(timer)
  }, [bar.view])

  const { view } = bar
  if (view.kind === "hidden") return null

  const isFailed = view.kind === "failed"
  const isDone = view.kind === "done"

  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col items-center gap-1 mt-1"
      style={{ animation: "sandy-thinkbar-in 160ms ease-out both" }}
    >
      <style>{`
        @keyframes sandy-thinkbar-in {
          from { opacity: 0; transform: translateY(2px); }
          to   { opacity: 1; transform: translateY(0); }
        }
        @keyframes sandy-thinkbar-sweep {
          from { transform: translateX(-140%); }
          to   { transform: translateX(340%); }
        }
        @media (prefers-reduced-motion: reduce) {
          .sandy-thinkbar-sweep { animation: none !important; transform: none !important; width: 100% !important; opacity: 0.55; }
        }
      `}</style>
      <div className="w-56 h-1 rounded-full overflow-hidden bg-white/10" aria-hidden="true">
        {isDone || isFailed ? (
          <div
            className="h-full w-full rounded-full"
            style={{ background: isFailed ? "#f87171" : "var(--sandy-accent)", opacity: 0.85 }}
          />
        ) : (
          <div
            className="sandy-thinkbar-sweep h-full w-2/5 rounded-full"
            style={{
              background: "linear-gradient(90deg, transparent, var(--sandy-accent), transparent)",
              animation: "sandy-thinkbar-sweep 1.3s ease-in-out infinite",
            }}
          />
        )}
      </div>
      <div className={`text-[11px] tracking-wide ${isFailed ? "text-sc-error" : "text-sc-muted"}`}>
        {view.label}
      </div>
      {/* Developer "show thinking": surface the raw visual-layer reasoning -
          the phase, classified intent, and the current step detail. */}
      {verbose && status && (
        <div className="text-[10px] font-mono text-sc-dim max-w-[22rem] text-center leading-tight px-2">
          {[status.status, status.intent, status.detail].filter(Boolean).join(" · ")}
        </div>
      )}
    </div>
  )
}
