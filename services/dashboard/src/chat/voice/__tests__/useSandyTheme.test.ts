/**
 * Coverage for useSandyTheme - a tiny hook that owns the Sandy color theme.
 *
 * The hook:
 *   - lazily reads the persisted theme from localStorage on mount (default "gold",
 *     "blue" when stored, "gold" for any garbage / missing value),
 *   - persists the current theme to localStorage in an effect on every change,
 *   - swallows a throwing localStorage.setItem (private-mode disabled storage),
 *   - exposes setTheme (direct set) + toggle (gold⇄blue) and the matching
 *     PALETTES tokens for the active theme.
 *
 * No router / react-query / api / fetch - only localStorage, which jsdom ships,
 * so we drive the hook directly with renderHook + act and only stub
 * localStorage.setItem when we need to exercise the catch branch.
 *
 * The test lives in src/chat/voice/__tests__/, so the hook is "../useSandyTheme".
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useSandyTheme, type SandyTheme } from "../useSandyTheme"

const STORAGE_KEY = "sandy-theme"

// The exact palette values the hook returns for each theme. Kept here so a token
// assertion fails loudly if the source palette drifts.
const GOLD_TOKENS = { glow: "#f5b400", core: "#fde68a", ring: "#a16207", accent: "#fde68a" }
const BLUE_TOKENS = { glow: "#3b82f6", core: "#bfdbfe", ring: "#1d4ed8", accent: "#bfdbfe" }

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

// ── lazy initial read ─────────────────────────────────────────────────────────

describe("useSandyTheme - initial read from localStorage", () => {
  it("defaults to 'gold' with gold tokens when nothing is stored", () => {
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("gold")
    expect(result.current.tokens).toEqual(GOLD_TOKENS)
  })

  it("reads a stored 'blue' theme and returns blue tokens", () => {
    window.localStorage.setItem(STORAGE_KEY, "blue")
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("blue")
    expect(result.current.tokens).toEqual(BLUE_TOKENS)
  })

  it("reads a stored 'gold' theme verbatim", () => {
    window.localStorage.setItem(STORAGE_KEY, "gold")
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("gold")
  })

  it("falls back to 'gold' for an unrecognized stored value", () => {
    window.localStorage.setItem(STORAGE_KEY, "chartreuse")
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("gold")
    expect(result.current.tokens).toEqual(GOLD_TOKENS)
  })

  it("falls back to 'gold' for an empty stored value", () => {
    window.localStorage.setItem(STORAGE_KEY, "")
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("gold")
  })
})

// ── persistence effect ─────────────────────────────────────────────────────────

describe("useSandyTheme - persistence", () => {
  it("writes the initial theme to localStorage on mount", () => {
    renderHook(() => useSandyTheme())
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("gold")
  })

  it("persists the new theme after setTheme", () => {
    const { result } = renderHook(() => useSandyTheme())
    act(() => result.current.setTheme("blue"))
    expect(result.current.theme).toBe("blue")
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("blue")
  })

  it("swallows a throwing localStorage.setItem (private-mode storage)", () => {
    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError: storage disabled")
      })

    // Mount must not throw even though the persistence effect's setItem throws.
    let result: ReturnType<typeof renderHook<ReturnType<typeof useSandyTheme>, unknown>>["result"]
    expect(() => {
      ;({ result } = renderHook(() => useSandyTheme()))
    }).not.toThrow()
    expect(setItem).toHaveBeenCalledWith(STORAGE_KEY, "gold")

    // A subsequent change still updates in-session state without throwing.
    expect(() => act(() => result.current.setTheme("blue"))).not.toThrow()
    expect(result.current.theme).toBe("blue")
  })
})

// ── setTheme ───────────────────────────────────────────────────────────────────

describe("useSandyTheme - setTheme", () => {
  it("sets the theme directly and swaps the tokens", () => {
    const { result } = renderHook(() => useSandyTheme())
    act(() => result.current.setTheme("blue"))
    expect(result.current.theme).toBe("blue")
    expect(result.current.tokens).toEqual(BLUE_TOKENS)

    act(() => result.current.setTheme("gold"))
    expect(result.current.theme).toBe("gold")
    expect(result.current.tokens).toEqual(GOLD_TOKENS)
  })
})

// ── toggle ─────────────────────────────────────────────────────────────────────

describe("useSandyTheme - toggle", () => {
  it("flips gold → blue → gold and persists each step", () => {
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("gold")

    act(() => result.current.toggle())
    expect(result.current.theme).toBe("blue")
    expect(result.current.tokens).toEqual(BLUE_TOKENS)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("blue")

    act(() => result.current.toggle())
    expect(result.current.theme).toBe("gold")
    expect(result.current.tokens).toEqual(GOLD_TOKENS)
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("gold")
  })

  it("toggles from a stored 'blue' start back to 'gold'", () => {
    window.localStorage.setItem(STORAGE_KEY, "blue")
    const { result } = renderHook(() => useSandyTheme())
    expect(result.current.theme).toBe("blue")

    act(() => result.current.toggle())
    expect(result.current.theme).toBe("gold")
  })

  it("keeps a stable toggle identity across re-renders", () => {
    const { result, rerender } = renderHook(() => useSandyTheme())
    const firstToggle = result.current.toggle
    rerender()
    expect(result.current.toggle).toBe(firstToggle)
  })
})

// ── tokens narrow surface ──────────────────────────────────────────────────────

describe("useSandyTheme - tokens", () => {
  it("exposes exactly the four named tokens", () => {
    const { result } = renderHook(() => useSandyTheme())
    expect(Object.keys(result.current.tokens).sort()).toEqual(
      ["accent", "core", "glow", "ring"],
    )
  })

  it("accepts the SandyTheme type for both legal values", () => {
    const themes: SandyTheme[] = ["gold", "blue"]
    const { result } = renderHook(() => useSandyTheme())
    themes.forEach((t) => {
      act(() => result.current.setTheme(t))
      expect(result.current.theme).toBe(t)
    })
  })
})
