/**
 * Coverage for the useVoiceSettings hook.
 *
 * This is a small LOGIC + HOOK module: chat voice preferences backed by
 * localStorage. It imports nothing but React (no react-router / react-query /
 * api / fetch), and the only browser surface it touches is window.localStorage
 * (real in jsdom) plus navigator.language (read once at module load for the
 * DEFAULT_VOICE_SETTINGS.language fallback).
 *
 * We exercise:
 *   - DEFAULT_VOICE_SETTINGS shape + the navigator.language fallback constant,
 *   - load(): first-mount with no stored value, with a valid stored value
 *     (merged over defaults), and with malformed JSON (catch → defaults),
 *   - the persistence effect writing JSON back to the storage key,
 *   - the quota/private-mode catch when localStorage.setItem throws,
 *   - set() (single key), update() (partial patch), and reset().
 *
 * The test lives in src/chat/voice/__tests__/, so the hook is
 * "../useVoiceSettings". Vitest + @testing-library/react in jsdom (see
 * vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import {
  useVoiceSettings,
  DEFAULT_VOICE_SETTINGS,
  type VoiceSettings,
} from "../useVoiceSettings"

const STORAGE_KEY = "sc.voice.settings.v1"

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
})

/** Read what the hook persisted, parsed back to an object. */
function readStored(): VoiceSettings | null {
  const raw = window.localStorage.getItem(STORAGE_KEY)
  return raw ? (JSON.parse(raw) as VoiceSettings) : null
}

// ── DEFAULT_VOICE_SETTINGS ─────────────────────────────────────────────────────

describe("useVoiceSettings - DEFAULT_VOICE_SETTINGS", () => {
  it("exposes the documented default shape", () => {
    expect(DEFAULT_VOICE_SETTINGS).toMatchObject({
      enable_readback: true,
      auto_read_replies: false,
      auto_send_after_voice: false,
      voice_uri: null,
      rate: 1.0,
      pitch: 1.0,
    })
    // language is derived from navigator.language; in jsdom that's a real BCP-47
    // tag (or the "en-US" fallback) - either way a non-empty string.
    expect(typeof DEFAULT_VOICE_SETTINGS.language).toBe("string")
    expect(DEFAULT_VOICE_SETTINGS.language.length).toBeGreaterThan(0)
  })
})

// ── load(): initial state ──────────────────────────────────────────────────────

describe("useVoiceSettings - initial load", () => {
  it("returns the defaults when nothing is stored", () => {
    const { result } = renderHook(() => useVoiceSettings())
    expect(result.current.settings).toEqual(DEFAULT_VOICE_SETTINGS)
  })

  it("merges stored values over the defaults (partial stored object)", () => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ auto_read_replies: true, rate: 1.5, voice_uri: "Google US English" }),
    )
    const { result } = renderHook(() => useVoiceSettings())
    expect(result.current.settings).toEqual({
      ...DEFAULT_VOICE_SETTINGS,
      auto_read_replies: true,
      rate: 1.5,
      voice_uri: "Google US English",
    })
    // Untouched keys keep their defaults.
    expect(result.current.settings.enable_readback).toBe(true)
    expect(result.current.settings.pitch).toBe(1.0)
  })

  it("falls back to the defaults when the stored JSON is malformed", () => {
    window.localStorage.setItem(STORAGE_KEY, "{not valid json")
    const { result } = renderHook(() => useVoiceSettings())
    expect(result.current.settings).toEqual(DEFAULT_VOICE_SETTINGS)
  })

  it("treats an empty stored string as 'nothing stored' and returns the defaults", () => {
    window.localStorage.setItem(STORAGE_KEY, "")
    const { result } = renderHook(() => useVoiceSettings())
    expect(result.current.settings).toEqual(DEFAULT_VOICE_SETTINGS)
  })
})

// ── persistence effect ─────────────────────────────────────────────────────────

describe("useVoiceSettings - persistence", () => {
  it("writes the current settings to localStorage on mount", () => {
    renderHook(() => useVoiceSettings())
    expect(readStored()).toEqual(DEFAULT_VOICE_SETTINGS)
  })

  it("persists a single-key change made via set()", () => {
    const { result } = renderHook(() => useVoiceSettings())
    act(() => result.current.set("enable_readback", false))
    expect(result.current.settings.enable_readback).toBe(false)
    expect(readStored()?.enable_readback).toBe(false)
    // Other keys are preserved through the write.
    expect(readStored()?.rate).toBe(1.0)
  })

  it("swallows a quota / private-mode error thrown by setItem", () => {
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError")
      })
    // The effect runs inside the render and must not throw despite setItem failing.
    expect(() => renderHook(() => useVoiceSettings())).not.toThrow()
    expect(setItemSpy).toHaveBeenCalled()
  })
})

// ── set() ───────────────────────────────────────────────────────────────────────

describe("useVoiceSettings - set", () => {
  it("updates exactly one key and leaves the rest intact", () => {
    const { result } = renderHook(() => useVoiceSettings())
    act(() => result.current.set("rate", 1.75))
    expect(result.current.settings.rate).toBe(1.75)
    expect(result.current.settings.pitch).toBe(1.0)
    expect(result.current.settings.enable_readback).toBe(true)
  })

  it("can set the nullable voice_uri to a string and back to null", () => {
    const { result } = renderHook(() => useVoiceSettings())
    act(() => result.current.set("voice_uri", "Alex"))
    expect(result.current.settings.voice_uri).toBe("Alex")
    act(() => result.current.set("voice_uri", null))
    expect(result.current.settings.voice_uri).toBe(null)
    expect(readStored()?.voice_uri).toBe(null)
  })

  it("keeps a stable set() reference across renders", () => {
    const { result, rerender } = renderHook(() => useVoiceSettings())
    const first = result.current.set
    rerender()
    expect(result.current.set).toBe(first)
  })
})

// ── update() ─────────────────────────────────────────────────────────────────────

describe("useVoiceSettings - update", () => {
  it("applies a multi-key partial patch in one shot", () => {
    const { result } = renderHook(() => useVoiceSettings())
    act(() =>
      result.current.update({
        auto_read_replies: true,
        auto_send_after_voice: true,
        language: "fr-FR",
      }),
    )
    expect(result.current.settings).toMatchObject({
      auto_read_replies: true,
      auto_send_after_voice: true,
      language: "fr-FR",
    })
    // Unpatched keys remain at their prior values.
    expect(result.current.settings.enable_readback).toBe(true)
    expect(result.current.settings.rate).toBe(1.0)
    expect(readStored()?.language).toBe("fr-FR")
  })

  it("is a no-op for the empty patch", () => {
    const { result } = renderHook(() => useVoiceSettings())
    const before = result.current.settings
    act(() => result.current.update({}))
    expect(result.current.settings).toEqual(before)
  })

  it("keeps a stable update() reference across renders", () => {
    const { result, rerender } = renderHook(() => useVoiceSettings())
    const first = result.current.update
    rerender()
    expect(result.current.update).toBe(first)
  })
})

// ── reset() ──────────────────────────────────────────────────────────────────────

describe("useVoiceSettings - reset", () => {
  it("restores the defaults after arbitrary edits", () => {
    const { result } = renderHook(() => useVoiceSettings())
    act(() => {
      result.current.update({ rate: 2.0, pitch: 0.5, voice_uri: "Samantha", enable_readback: false })
    })
    expect(result.current.settings.rate).toBe(2.0)

    act(() => result.current.reset())
    expect(result.current.settings).toEqual(DEFAULT_VOICE_SETTINGS)
    // The reset is also flushed to storage by the persistence effect.
    expect(readStored()).toEqual(DEFAULT_VOICE_SETTINGS)
  })

  it("keeps a stable reset() reference across renders", () => {
    const { result, rerender } = renderHook(() => useVoiceSettings())
    const first = result.current.reset
    rerender()
    expect(result.current.reset).toBe(first)
  })
})
