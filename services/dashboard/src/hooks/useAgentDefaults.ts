/**
 * Persisted user preferences for agent run defaults.
 *
 * localStorage today; structured so a future move to a backend
 * preferences table is a one-line swap (replace the load/save
 * functions with apiFetch calls). The shape stays the same - every
 * caller already destructures from the hook return.
 *
 * Keys are namespaced under "agentDefaults.v1" so a future schema
 * bump can rev the key without touching legacy data.
 */
import { useEffect, useState, useCallback } from "react"

export type ClarificationMode = "heavy" | "balanced" | "minimal"

export interface AgentDefaults {
  /** Default max_iterations for new runs (1-500). */
  maxSteps: number
  /** Default max_cost_usd for new runs (0.0001-1000). */
  maxCost: number
  /** Default max_duration in MINUTES (5-240). UI-facing unit; the
   *  /v1/agents/:slug/runs endpoint converts to seconds at submit. */
  maxDurationMin: number
  /** How much human-in-loop pausing the runner does. */
  clarificationMode: ClarificationMode
  /** Ceiling for concurrent sub-agent execution (1-8). Stored today
   *  so the future scheduler has a knob to read. The runner currently
   *  executes sequentially regardless; the Kanban "Parallel-ready"
   *  badge surfaces which cards would run in parallel under this cap. */
  maxParallelSubAgents: number
}

export const DEFAULT_AGENT_DEFAULTS: AgentDefaults = {
  maxSteps: 50,                  // matches backend agents.max_iterations DEFAULT 50
  maxCost: 5.00,                 // matches backend agents.max_cost_usd DEFAULT 5.00
  maxDurationMin: 60,            // matches RunDialog DURATION_DEFAULT_MIN
  clarificationMode: "heavy",    // spec default: always ask 1-3 MC questions
  maxParallelSubAgents: 2,       // spec default for parallel sub-agent ceiling
}

const STORAGE_KEY = "agentDefaults.v1"

function clampInt(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : fallback
  return Math.max(lo, Math.min(hi, v))
}
function clampNum(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : fallback
  return Math.max(lo, Math.min(hi, v))
}
function isMode(v: unknown): v is ClarificationMode {
  return v === "heavy" || v === "balanced" || v === "minimal"
}

function loadFromStorage(): AgentDefaults {
  if (typeof window === "undefined") return DEFAULT_AGENT_DEFAULTS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_AGENT_DEFAULTS
    const parsed = JSON.parse(raw) as Partial<AgentDefaults>
    return {
      maxSteps:             clampInt(parsed.maxSteps,             1,    500, DEFAULT_AGENT_DEFAULTS.maxSteps),
      maxCost:              clampNum(parsed.maxCost,              0.01, 50,  DEFAULT_AGENT_DEFAULTS.maxCost),
      maxDurationMin:       clampInt(parsed.maxDurationMin,       5,    240, DEFAULT_AGENT_DEFAULTS.maxDurationMin),
      clarificationMode:    isMode(parsed.clarificationMode) ? parsed.clarificationMode : DEFAULT_AGENT_DEFAULTS.clarificationMode,
      maxParallelSubAgents: clampInt(parsed.maxParallelSubAgents, 1,    8,   DEFAULT_AGENT_DEFAULTS.maxParallelSubAgents),
    }
  } catch {
    return DEFAULT_AGENT_DEFAULTS
  }
}

function saveToStorage(d: AgentDefaults): void {
  if (typeof window === "undefined") return
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(d)) } catch { /* ignore quota */ }
}

/**
 * React hook. Returns the current defaults + setters.
 *
 * The setters update both component state AND localStorage atomically
 * so a settings change in one tab is observable on next read in any
 * other tab/window (no live cross-tab sync - explicit refresh needed
 * for multi-window consistency, which is an acceptable tradeoff for
 * this prefs surface).
 */
export function useAgentDefaults() {
  const [defaults, setDefaults] = useState<AgentDefaults>(() => loadFromStorage())

  useEffect(() => {
    saveToStorage(defaults)
  }, [defaults])

  const setMaxSteps = useCallback((n: number) => {
    setDefaults((prev) => ({ ...prev, maxSteps: clampInt(n, 1, 500, prev.maxSteps) }))
  }, [])
  const setMaxCost = useCallback((n: number) => {
    setDefaults((prev) => ({ ...prev, maxCost: clampNum(n, 0.01, 50, prev.maxCost) }))
  }, [])
  const setMaxDurationMin = useCallback((n: number) => {
    setDefaults((prev) => ({ ...prev, maxDurationMin: clampInt(n, 5, 240, prev.maxDurationMin) }))
  }, [])
  const setClarificationMode = useCallback((m: ClarificationMode) => {
    setDefaults((prev) => ({ ...prev, clarificationMode: m }))
  }, [])
  const setMaxParallelSubAgents = useCallback((n: number) => {
    setDefaults((prev) => ({ ...prev, maxParallelSubAgents: clampInt(n, 1, 8, prev.maxParallelSubAgents) }))
  }, [])
  const reset = useCallback(() => setDefaults(DEFAULT_AGENT_DEFAULTS), [])

  return { defaults, setMaxSteps, setMaxCost, setMaxDurationMin, setClarificationMode, setMaxParallelSubAgents, reset }
}

/**
 * Non-React reader for callsites that need defaults at submit time
 * without subscribing to changes (e.g., the RunDialog body builder
 * if the user hasn't customized that field). Always reads fresh from
 * localStorage - caller decides whether to fall back to backend
 * defaults when localStorage is unavailable.
 */
export function readAgentDefaults(): AgentDefaults {
  return loadFromStorage()
}
