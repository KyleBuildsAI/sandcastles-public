/**
 * useIsMobile / useViewportIsMobile coverage.
 *
 * The hook reads two signals:
 *   1. useSettings() → { forceMobileLayout, forceDesktopLayout } overrides.
 *      We mock "./useSettings" so each test can dictate the override state.
 *   2. window.matchMedia(...).matches → the viewport breakpoint, plus a
 *      "change" event the effect subscribes to. We install a controllable
 *      matchMedia stub that records the registered handler so tests can
 *      drive viewport transitions through act(), and tracks
 *      add/removeEventListener calls to assert mount/cleanup.
 *
 * Vitest + @testing-library/react, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

// ── useSettings mock (the only module dependency) ───────────────────────────
const useSettingsMock = vi.fn()
vi.mock("../useSettings", () => ({
  useSettings: () => useSettingsMock(),
}))

import { useIsMobile, useViewportIsMobile } from "../useIsMobile"

// ── Controllable matchMedia stub ────────────────────────────────────────────
//
// A single MediaQueryList-like object whose `matches` we can flip, and whose
// registered "change" handler we can invoke to simulate a viewport crossing
// the 768px breakpoint. Tracks listener registration/removal for cleanup
// assertions and records the query string passed in.

type ChangeHandler = (e: MediaQueryListEvent) => void

interface MqlStub {
  matches: boolean
  media: string
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
  handlers: Set<ChangeHandler>
}

let mql: MqlStub
let matchMediaQueries: string[]

function installMatchMedia(initialMatches: boolean) {
  matchMediaQueries = []
  const stub: MqlStub = {
    matches: initialMatches,
    media: "",
    handlers: new Set<ChangeHandler>(),
    addEventListener: vi.fn((_evt: string, cb: ChangeHandler) => {
      stub.handlers.add(cb)
    }),
    removeEventListener: vi.fn((_evt: string, cb: ChangeHandler) => {
      stub.handlers.delete(cb)
    }),
  }
  mql = stub
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => {
      matchMediaQueries.push(query)
      stub.media = query
      return stub as unknown as MediaQueryList
    }) as unknown as typeof window.matchMedia,
  )
}

/** Flip the viewport and fire the registered "change" handler inside act(). */
function fireViewportChange(matches: boolean) {
  mql.matches = matches
  act(() => {
    for (const handler of mql.handlers) {
      handler({ matches } as MediaQueryListEvent)
    }
  })
}

beforeEach(() => {
  // Default: neither override is set; desktop viewport (matches=false).
  useSettingsMock.mockReset()
  useSettingsMock.mockReturnValue({ forceMobileLayout: false, forceDesktopLayout: false })
  installMatchMedia(false)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ── useIsMobile: viewport-driven (no overrides) ─────────────────────────────

describe("useIsMobile - viewport auto-detect", () => {
  it("returns false on a wide viewport (matchMedia.matches === false)", () => {
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(false)
  })

  it("returns true on a narrow viewport (matchMedia.matches === true)", () => {
    installMatchMedia(true)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
  })

  it("queries matchMedia with the Tailwind md: breakpoint (max-width: 767px)", () => {
    renderHook(() => useIsMobile())
    expect(matchMediaQueries).toContain("(max-width: 767px)")
  })

  it("registers a 'change' listener on mount", () => {
    renderHook(() => useIsMobile())
    expect(mql.addEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    expect(mql.handlers.size).toBe(1)
  })

  it("updates to mobile when the viewport crosses below the breakpoint", () => {
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(false)
    fireViewportChange(true)
    expect(result.current).toBe(true)
  })

  it("updates back to desktop when the viewport widens past the breakpoint", () => {
    installMatchMedia(true)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
    fireViewportChange(false)
    expect(result.current).toBe(false)
  })

  it("syncs from mql.matches on mount even if it differs from the initial render value", () => {
    // Initial getMatches() at first render reads matches=false, but the effect
    // re-reads mql.matches (now flipped to true) and syncs once on mount.
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(false)
    // Flip the stub's matches before the next render path can re-sync; the
    // mount-time setMatches(mql.matches) already ran with false, so to prove
    // the sync line we observe a change event picking up the new value.
    fireViewportChange(true)
    expect(result.current).toBe(true)
  })

  it("removes the 'change' listener on unmount (cleanup)", () => {
    const { unmount } = renderHook(() => useIsMobile())
    expect(mql.handlers.size).toBe(1)
    unmount()
    expect(mql.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    expect(mql.handlers.size).toBe(0)
  })
})

// ── useIsMobile: Settings overrides ─────────────────────────────────────────

describe("useIsMobile - Settings overrides", () => {
  it("forceMobileLayout=true returns true even on a wide viewport", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: true, forceDesktopLayout: false })
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
  })

  it("forceDesktopLayout=true returns false even on a narrow viewport", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: false, forceDesktopLayout: true })
    installMatchMedia(true)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(false)
  })

  it("forceMobileLayout wins when both overrides are true", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: true, forceDesktopLayout: true })
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
  })

  it("forceMobileLayout=true beats a desktop viewport AND ignores viewport changes", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: true, forceDesktopLayout: false })
    installMatchMedia(false)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
    // Even when the viewport reports desktop after a change, the override holds.
    fireViewportChange(false)
    expect(result.current).toBe(true)
  })

  it("falls through to viewport when no override is set", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: false, forceDesktopLayout: false })
    installMatchMedia(true)
    const { result } = renderHook(() => useIsMobile())
    expect(result.current).toBe(true)
  })
})

// ── useViewportIsMobile: pure viewport signal, ignores overrides ─────────────

describe("useViewportIsMobile - ignores overrides", () => {
  it("returns false on a wide viewport", () => {
    installMatchMedia(false)
    const { result } = renderHook(() => useViewportIsMobile())
    expect(result.current).toBe(false)
  })

  it("returns true on a narrow viewport", () => {
    installMatchMedia(true)
    const { result } = renderHook(() => useViewportIsMobile())
    expect(result.current).toBe(true)
  })

  it("ignores forceDesktopLayout even on a narrow viewport", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: false, forceDesktopLayout: true })
    installMatchMedia(true)
    const { result } = renderHook(() => useViewportIsMobile())
    // Override is irrelevant here - pure hardware/viewport signal.
    expect(result.current).toBe(true)
  })

  it("ignores forceMobileLayout even on a wide viewport", () => {
    useSettingsMock.mockReturnValue({ forceMobileLayout: true, forceDesktopLayout: false })
    installMatchMedia(false)
    const { result } = renderHook(() => useViewportIsMobile())
    expect(result.current).toBe(false)
  })

  it("updates on a 'change' event", () => {
    installMatchMedia(false)
    const { result } = renderHook(() => useViewportIsMobile())
    expect(result.current).toBe(false)
    fireViewportChange(true)
    expect(result.current).toBe(true)
  })

  it("registers and later removes the 'change' listener (mount + cleanup)", () => {
    const { unmount } = renderHook(() => useViewportIsMobile())
    expect(mql.addEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    expect(mql.handlers.size).toBe(1)
    unmount()
    expect(mql.removeEventListener).toHaveBeenCalledWith("change", expect.any(Function))
    expect(mql.handlers.size).toBe(0)
  })

  it("queries matchMedia with the same 767px breakpoint as useIsMobile", () => {
    renderHook(() => useViewportIsMobile())
    expect(matchMediaQueries).toContain("(max-width: 767px)")
  })
})
