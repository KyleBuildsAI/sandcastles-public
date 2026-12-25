/**
 * useAgentDefaults coverage - the localStorage-backed agent run defaults store.
 *
 * The hook seeds its useState from loadFromStorage() and persists via a
 * useEffect on every `defaults` change. localStorage is jsdom-backed (cleared
 * per test). Unlike useSettings there is no module-level cache or cross-tab
 * broadcast - each useAgentDefaults() call owns independent React state - so we
 * import the module statically (no vi.resetModules() needed) and drive the
 * setters through act().
 *
 * We exercise: the DEFAULT_AGENT_DEFAULTS contract, every load/parse/clamp
 * branch (out-of-range, non-number, NaN, malformed JSON, getItem throwing,
 * every clarification mode + an invalid one), the save-on-mount/save-on-change
 * effect, all five setters plus reset (including their clamping), the
 * setItem-throws swallow path, hook independence, and the readAgentDefaults
 * non-React reader.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import {
  useAgentDefaults,
  readAgentDefaults,
  DEFAULT_AGENT_DEFAULTS,
} from "../useAgentDefaults"
import type { AgentDefaults } from "../useAgentDefaults"

const STORAGE_KEY = "agentDefaults.v1"

function seed(blob: unknown): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(blob))
}
function stored(): AgentDefaults {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) as string) as AgentDefaults
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

// ── DEFAULT_AGENT_DEFAULTS contract ──────────────────────────────────────────

describe("DEFAULT_AGENT_DEFAULTS", () => {
  it("exposes the documented spec defaults", () => {
    expect(DEFAULT_AGENT_DEFAULTS).toEqual({
      maxSteps: 50,
      maxCost: 5.0,
      maxDurationMin: 60,
      clarificationMode: "heavy",
      maxParallelSubAgents: 2,
    })
  })
})

// ── loadFromStorage (via initial hook state) ─────────────────────────────────

describe("useAgentDefaults - initial load", () => {
  it("returns the defaults when localStorage is empty", () => {
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("hydrates an in-range stored blob verbatim", () => {
    const blob: AgentDefaults = {
      maxSteps: 120,
      maxCost: 12.5,
      maxDurationMin: 90,
      clarificationMode: "balanced",
      maxParallelSubAgents: 4,
    }
    seed(blob)
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(blob)
  })

  it("accepts the 'minimal' clarification mode", () => {
    seed({ clarificationMode: "minimal" })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.clarificationMode).toBe("minimal")
  })

  it("falls back to the default mode for an invalid clarificationMode", () => {
    seed({ clarificationMode: "aggressive" })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.clarificationMode).toBe("heavy")
  })

  it("clamps over-range numeric fields to their ceilings", () => {
    seed({
      maxSteps: 9999, // > 500
      maxCost: 999, // > 50
      maxDurationMin: 9999, // > 240
      maxParallelSubAgents: 99, // > 8
    })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.maxSteps).toBe(500)
    expect(result.current.defaults.maxCost).toBe(50)
    expect(result.current.defaults.maxDurationMin).toBe(240)
    expect(result.current.defaults.maxParallelSubAgents).toBe(8)
  })

  it("clamps under-range numeric fields to their floors", () => {
    seed({
      maxSteps: 0, // < 1
      maxCost: 0.0001, // < 0.01
      maxDurationMin: 1, // < 5
      maxParallelSubAgents: 0, // < 1
    })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.maxSteps).toBe(1)
    expect(result.current.defaults.maxCost).toBe(0.01)
    expect(result.current.defaults.maxDurationMin).toBe(5)
    expect(result.current.defaults.maxParallelSubAgents).toBe(1)
  })

  it("floors fractional integer fields (clampInt) while keeping maxCost as a float", () => {
    seed({ maxSteps: 33.9, maxDurationMin: 45.7, maxParallelSubAgents: 3.6, maxCost: 7.25 })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.maxSteps).toBe(33)
    expect(result.current.defaults.maxDurationMin).toBe(45)
    expect(result.current.defaults.maxParallelSubAgents).toBe(3)
    expect(result.current.defaults.maxCost).toBe(7.25)
  })

  it("uses per-field defaults when stored values are non-numbers or NaN", () => {
    // Non-number strings and NaN exercise the `typeof n === 'number' &&
    // Number.isFinite(n)` guard in both clampInt and clampNum → fallback.
    seed({
      maxSteps: "lots",
      maxCost: null,
      maxDurationMin: undefined,
      maxParallelSubAgents: Number.NaN,
    })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("fills every field from defaults for a totally empty object blob", () => {
    seed({})
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("falls back to defaults when the stored blob is malformed JSON", () => {
    localStorage.setItem(STORAGE_KEY, "{not valid json")
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("falls back to defaults when getItem throws (locked-down storage)", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
    spy.mockRestore()
  })
})

// ── Save-on-mount / save-on-change effect ────────────────────────────────────

describe("useAgentDefaults - persistence effect", () => {
  it("persists the defaults to localStorage on mount", () => {
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    renderHook(() => useAgentDefaults())
    // The save useEffect runs after the initial commit.
    expect(stored()).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("re-writes storage whenever defaults change", () => {
    const { result } = renderHook(() => useAgentDefaults())

    act(() => {
      result.current.setMaxSteps(200)
    })

    expect(result.current.defaults.maxSteps).toBe(200)
    expect(stored().maxSteps).toBe(200)
  })

  it("swallows a setItem failure without breaking in-state values", () => {
    // setItem throwing (quota / private mode) must not throw out of the effect;
    // the saveToStorage try/catch swallows it and React state still updates.
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    const { result } = renderHook(() => useAgentDefaults())

    act(() => {
      result.current.setMaxCost(9)
    })

    expect(result.current.defaults.maxCost).toBe(9)
    spy.mockRestore()
  })
})

// ── Setters: mutation + clamping + persistence ───────────────────────────────

describe("useAgentDefaults - setters", () => {
  it("setMaxSteps clamps and persists an in-range value", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxSteps(75))
    expect(result.current.defaults.maxSteps).toBe(75)
    expect(stored().maxSteps).toBe(75)
  })

  it("setMaxSteps clamps an out-of-range value to the ceiling", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxSteps(100000))
    expect(result.current.defaults.maxSteps).toBe(500)
  })

  it("setMaxSteps floors a fractional value", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxSteps(42.8))
    expect(result.current.defaults.maxSteps).toBe(42)
  })

  it("setMaxCost clamps and persists, keeping decimals", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxCost(3.33))
    expect(result.current.defaults.maxCost).toBe(3.33)
    expect(stored().maxCost).toBe(3.33)
  })

  it("setMaxCost clamps below the floor up to 0.01", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxCost(0))
    expect(result.current.defaults.maxCost).toBe(0.01)
  })

  it("setMaxCost falls back to the previous value for a non-finite input", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxCost(8))
    // NaN is non-finite → clampNum uses the `fallback`, which is prev.maxCost.
    act(() => result.current.setMaxCost(Number.NaN))
    expect(result.current.defaults.maxCost).toBe(8)
  })

  it("setMaxDurationMin clamps and persists", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxDurationMin(30))
    expect(result.current.defaults.maxDurationMin).toBe(30)
    act(() => result.current.setMaxDurationMin(9999))
    expect(result.current.defaults.maxDurationMin).toBe(240)
    act(() => result.current.setMaxDurationMin(1))
    expect(result.current.defaults.maxDurationMin).toBe(5)
  })

  it("setClarificationMode accepts each valid mode", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setClarificationMode("balanced"))
    expect(result.current.defaults.clarificationMode).toBe("balanced")
    act(() => result.current.setClarificationMode("minimal"))
    expect(result.current.defaults.clarificationMode).toBe("minimal")
    act(() => result.current.setClarificationMode("heavy"))
    expect(result.current.defaults.clarificationMode).toBe("heavy")
    expect(stored().clarificationMode).toBe("heavy")
  })

  it("setMaxParallelSubAgents clamps to the 1-8 range and persists", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxParallelSubAgents(5))
    expect(result.current.defaults.maxParallelSubAgents).toBe(5)
    act(() => result.current.setMaxParallelSubAgents(50))
    expect(result.current.defaults.maxParallelSubAgents).toBe(8)
    act(() => result.current.setMaxParallelSubAgents(0))
    expect(result.current.defaults.maxParallelSubAgents).toBe(1)
    expect(stored().maxParallelSubAgents).toBe(1)
  })

  it("mutating one field preserves the others", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxSteps(150))
    act(() => result.current.setClarificationMode("minimal"))
    expect(result.current.defaults).toEqual({
      ...DEFAULT_AGENT_DEFAULTS,
      maxSteps: 150,
      clarificationMode: "minimal",
    })
  })

  it("keeps setter identities stable across re-renders (useCallback)", () => {
    const { result, rerender } = renderHook(() => useAgentDefaults())
    const before = {
      setMaxSteps: result.current.setMaxSteps,
      setMaxCost: result.current.setMaxCost,
      setMaxDurationMin: result.current.setMaxDurationMin,
      setClarificationMode: result.current.setClarificationMode,
      setMaxParallelSubAgents: result.current.setMaxParallelSubAgents,
      reset: result.current.reset,
    }
    rerender()
    expect(result.current.setMaxSteps).toBe(before.setMaxSteps)
    expect(result.current.setMaxCost).toBe(before.setMaxCost)
    expect(result.current.setMaxDurationMin).toBe(before.setMaxDurationMin)
    expect(result.current.setClarificationMode).toBe(before.setClarificationMode)
    expect(result.current.setMaxParallelSubAgents).toBe(before.setMaxParallelSubAgents)
    expect(result.current.reset).toBe(before.reset)
  })
})

// ── reset ────────────────────────────────────────────────────────────────────

describe("useAgentDefaults - reset", () => {
  it("restores every field to DEFAULT_AGENT_DEFAULTS and persists", () => {
    seed({
      maxSteps: 200,
      maxCost: 20,
      maxDurationMin: 120,
      clarificationMode: "minimal",
      maxParallelSubAgents: 6,
    })
    const { result } = renderHook(() => useAgentDefaults())
    expect(result.current.defaults.maxSteps).toBe(200)

    act(() => result.current.reset())

    expect(result.current.defaults).toEqual(DEFAULT_AGENT_DEFAULTS)
    expect(stored()).toEqual(DEFAULT_AGENT_DEFAULTS)
  })
})

// ── Hook independence (no shared module store) ───────────────────────────────

describe("useAgentDefaults - independence", () => {
  it("two separate hook instances do NOT share live React state", () => {
    const a = renderHook(() => useAgentDefaults())
    const b = renderHook(() => useAgentDefaults())

    act(() => a.result.current.setMaxSteps(321))

    // 'a' updated; 'b' has its own useState and is unaffected until remount.
    expect(a.result.current.defaults.maxSteps).toBe(321)
    expect(b.result.current.defaults.maxSteps).toBe(DEFAULT_AGENT_DEFAULTS.maxSteps)
    // The write did land in storage, so a freshly-mounted hook sees it.
    expect(stored().maxSteps).toBe(321)
  })

  it("a hook mounted after a write hydrates from the persisted value", () => {
    const a = renderHook(() => useAgentDefaults())
    act(() => a.result.current.setMaxDurationMin(123))

    const b = renderHook(() => useAgentDefaults())
    expect(b.result.current.defaults.maxDurationMin).toBe(123)
  })
})

// ── readAgentDefaults non-React reader ───────────────────────────────────────

describe("readAgentDefaults", () => {
  it("returns the defaults when storage is empty", () => {
    expect(readAgentDefaults()).toEqual(DEFAULT_AGENT_DEFAULTS)
  })

  it("reads and clamps the persisted blob fresh from localStorage", () => {
    seed({
      maxSteps: 1000, // clamps to 500
      maxCost: 12,
      maxDurationMin: 30,
      clarificationMode: "balanced",
      maxParallelSubAgents: 3,
    })
    expect(readAgentDefaults()).toEqual({
      maxSteps: 500,
      maxCost: 12,
      maxDurationMin: 30,
      clarificationMode: "balanced",
      maxParallelSubAgents: 3,
    })
  })

  it("observes a write made through the hook (always reads fresh)", () => {
    const { result } = renderHook(() => useAgentDefaults())
    act(() => result.current.setMaxParallelSubAgents(7))
    expect(readAgentDefaults().maxParallelSubAgents).toBe(7)
  })
})
