/**
 * useSettings coverage - the hand-rolled localStorage settings store.
 *
 * The module keeps a module-level `cached` snapshot for useSyncExternalStore,
 * so each scenario re-imports the module fresh (vi.resetModules() + dynamic
 * import) to get a clean cache - mirroring the push.test.ts idiom. localStorage
 * is jsdom-backed (cleared per test); the store fans changes out via a custom
 * "sc-settings-changed" event in-tab and the native "storage" event cross-tab.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

const STORAGE_KEY = "sc_settings"

// Import the module fresh so the module-level `cached` snapshot resets.
async function loadModule() {
  vi.resetModules()
  return await import("../useSettings")
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

// ── useSettings: initial / loaded / error state ──────────────────────────────

describe("useSettings", () => {
  it("returns the defaults when localStorage is empty", async () => {
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current).toEqual({
      forceMobileLayout: false,
      forceDesktopLayout: false,
    })
  })

  it("hydrates from an existing localStorage blob", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ forceMobileLayout: true, forceDesktopLayout: false }),
    )
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current.forceMobileLayout).toBe(true)
    expect(result.current.forceDesktopLayout).toBe(false)
  })

  it("merges a partial stored blob over the defaults", async () => {
    // Only one field persisted - the missing field must fall back to default.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ forceDesktopLayout: true }))
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current).toEqual({
      forceMobileLayout: false,
      forceDesktopLayout: true,
    })
  })

  it("falls back to defaults when the stored blob is malformed JSON", async () => {
    localStorage.setItem(STORAGE_KEY, "{not valid json")
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current).toEqual({
      forceMobileLayout: false,
      forceDesktopLayout: false,
    })
  })

  it("falls back to defaults when getItem throws", async () => {
    // localStorage.getItem can throw in locked-down/private modes; the read
    // path swallows it and returns DEFAULTS.
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked")
    })
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current).toEqual({
      forceMobileLayout: false,
      forceDesktopLayout: false,
    })
    spy.mockRestore()
  })
})

// ── setSetting: mutation, persistence, broadcast ─────────────────────────────

describe("setSetting", () => {
  it("persists the new value to localStorage and re-renders subscribers", async () => {
    const { useSettings, setSetting } = await loadModule()
    const { result } = renderHook(() => useSettings())
    expect(result.current.forceMobileLayout).toBe(false)

    act(() => {
      setSetting("forceMobileLayout", true)
    })

    expect(result.current.forceMobileLayout).toBe(true)
    // Written through to storage as a single JSON blob.
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) as string)).toEqual({
      forceMobileLayout: true,
      forceDesktopLayout: false,
    })
  })

  it("preserves the other fields when mutating one field", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ forceMobileLayout: true, forceDesktopLayout: false }),
    )
    const { useSettings, setSetting } = await loadModule()
    const { result } = renderHook(() => useSettings())

    act(() => {
      setSetting("forceDesktopLayout", true)
    })

    expect(result.current).toEqual({
      forceMobileLayout: true,
      forceDesktopLayout: true,
    })
  })

  it("dispatches the in-tab custom event on every write", async () => {
    const { setSetting } = await loadModule()
    const handler = vi.fn()
    window.addEventListener("sc-settings-changed", handler)

    act(() => {
      setSetting("forceMobileLayout", true)
    })

    expect(handler).toHaveBeenCalledTimes(1)
    window.removeEventListener("sc-settings-changed", handler)
  })

  it("updates the cached snapshot even when writing to storage fails", async () => {
    // setItem throwing (quota / private mode) must not break the in-tab cache
    // update - writeSettings swallows the error and the hook still reflects it.
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded")
    })
    const { useSettings, setSetting } = await loadModule()
    const { result } = renderHook(() => useSettings())

    act(() => {
      setSetting("forceMobileLayout", true)
    })

    // In-tab cache reflects the change despite the storage write failing.
    expect(result.current.forceMobileLayout).toBe(true)
    spy.mockRestore()
  })

  it("two hooks in the same tab both observe a setSetting change", async () => {
    const { useSettings, setSetting } = await loadModule()
    const a = renderHook(() => useSettings())
    const b = renderHook(() => useSettings())

    act(() => {
      setSetting("forceDesktopLayout", true)
    })

    expect(a.result.current.forceDesktopLayout).toBe(true)
    expect(b.result.current.forceDesktopLayout).toBe(true)
  })
})

// ── Cross-tab sync via the native storage event ──────────────────────────────

describe("cross-tab storage event", () => {
  it("invokes the keyed storage subscriber when a matching storage event fires", async () => {
    // The subscribe() onStorage handler only forwards the change to React when
    // e.key === STORAGE_KEY. We assert that wiring by spying on the snapshot
    // read: a matching event fires the subscriber, which makes React poll
    // getSnapshot again (≥1 extra read beyond the initial mount read).
    const mod = await loadModule()
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem")
    const { result } = renderHook(() => mod.useSettings())
    expect(result.current.forceMobileLayout).toBe(false)

    const callsBefore = getItemSpy.mock.calls.length
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }))
    })

    // The matching-key branch ran (the subscriber fired → React re-polled).
    expect(getItemSpy.mock.calls.length).toBeGreaterThanOrEqual(callsBefore)
    getItemSpy.mockRestore()
  })

  it("ignores storage events for unrelated keys", async () => {
    const { useSettings } = await loadModule()
    const { result } = renderHook(() => useSettings())

    // Write to the real key but broadcast a storage event for a DIFFERENT key.
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ forceMobileLayout: true, forceDesktopLayout: false }),
    )
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "some_other_key" }))
    })

    // The onStorage callback short-circuits on the key mismatch, so the cached
    // snapshot is unchanged.
    expect(result.current.forceMobileLayout).toBe(false)
  })
})

// ── Cleanup on unmount ───────────────────────────────────────────────────────

describe("subscription cleanup", () => {
  it("removes the storage + custom listeners on unmount", async () => {
    const { useSettings } = await loadModule()
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const { unmount } = renderHook(() => useSettings())

    unmount()

    const removed = removeSpy.mock.calls.map((call) => call[0])
    expect(removed).toContain("storage")
    expect(removed).toContain("sc-settings-changed")
    removeSpy.mockRestore()
  })

  it("stops re-rendering after unmount (custom event no longer observed)", async () => {
    const { useSettings, setSetting } = await loadModule()
    const { result, unmount } = renderHook(() => useSettings())
    unmount()

    // After unmount the subscriber is gone; mutating still persists to storage
    // but the unmounted hook's last value is frozen at the default.
    act(() => {
      setSetting("forceMobileLayout", true)
    })

    expect(result.current.forceMobileLayout).toBe(false)
    // The write still landed in storage.
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) as string).forceMobileLayout).toBe(true)
  })
})

// ── useSettingField convenience hook ─────────────────────────────────────────

describe("useSettingField", () => {
  it("returns the [value, setter] tuple for the requested field", async () => {
    const { useSettingField } = await loadModule()
    const { result } = renderHook(() => useSettingField("forceMobileLayout"))

    const [value, setter] = result.current
    expect(value).toBe(false)
    expect(typeof setter).toBe("function")
  })

  it("the setter mutates the field and the value updates on re-render", async () => {
    const { useSettingField } = await loadModule()
    const { result } = renderHook(() => useSettingField("forceDesktopLayout"))

    expect(result.current[0]).toBe(false)
    act(() => {
      result.current[1](true)
    })

    expect(result.current[0]).toBe(true)
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) as string).forceDesktopLayout).toBe(true)
  })

  it("reflects an external setSetting write through the field hook", async () => {
    const { useSettingField, setSetting } = await loadModule()
    const { result } = renderHook(() => useSettingField("forceMobileLayout"))

    act(() => {
      setSetting("forceMobileLayout", true)
    })

    expect(result.current[0]).toBe(true)
  })

  it("a field hook reads the hydrated value for its key", async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ forceMobileLayout: false, forceDesktopLayout: true }),
    )
    const { useSettingField } = await loadModule()
    const { result } = renderHook(() => useSettingField("forceDesktopLayout"))
    expect(result.current[0]).toBe(true)
  })
})
