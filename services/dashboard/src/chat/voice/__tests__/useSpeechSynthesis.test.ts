/**
 * Coverage for the useSpeechSynthesis hook.
 *
 * useSpeechSynthesis is a thin React wrapper around the singleton
 * speech-synthesis manager in ./speechSynthesis. The hook:
 *   - seeds local state from getStatus() / getVoices() on mount,
 *   - subscribes to status + voice-list updates in two effects (each
 *     subscribe immediately replays current state, then pushes future
 *     updates), tearing the subscriptions down on unmount,
 *   - exposes supported (isSynthSupported()) plus speak / pause / resume /
 *     stop helpers bound to the singleton.
 *
 * Rather than mock ./speechSynthesis, we drive the REAL singleton so the
 * hook's subscription wiring and every bound helper actually exercise. The
 * Web Speech API isn't in jsdom, so we stub window.speechSynthesis and
 * SpeechSynthesisUtterance: the fake utterance records itself so a test can
 * fire its onstart/onpause/onresume/onend/onerror handlers and watch the
 * status flow through the hook's subscribe() into a re-render. speak() queues
 * the actual .speak() call in a microtask, so we flush microtasks inside
 * act() before asserting.
 *
 * The singleton owns module-level state that persists across tests in one
 * module run, so we import its stop() to reset between tests.
 *
 * The test lives in src/chat/voice/__tests__/, so the hook is
 * "../useSpeechSynthesis" and the singleton is "../speechSynthesis".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useSpeechSynthesis } from "../useSpeechSynthesis"
import { stop as singletonStop, type SpeakOpts } from "../speechSynthesis"

// ── Fake SpeechSynthesisUtterance ─────────────────────────────────────────────
//
// Records every constructed utterance so a test can grab the latest instance
// and fire its lifecycle handlers to drive singleton (and therefore hook) state.

interface FakeUtterance {
  text: string
  lang: string
  rate: number
  pitch: number
  voice: SpeechSynthesisVoice | null
  onstart: ((ev: Event) => unknown) | null
  onpause: ((ev: Event) => unknown) | null
  onresume: ((ev: Event) => unknown) | null
  onend: ((ev: Event) => unknown) | null
  onerror: ((ev: { error: string }) => unknown) | null
}

let utterances: FakeUtterance[] = []

function installUtterance(): void {
  const ctor = vi.fn(function (this: FakeUtterance, text: string) {
    this.text = text
    this.lang = ""
    this.rate = 1
    this.pitch = 1
    this.voice = null
    this.onstart = null
    this.onpause = null
    this.onresume = null
    this.onend = null
    this.onerror = null
    utterances.push(this)
  })
  vi.stubGlobal("SpeechSynthesisUtterance", ctor)
}

function latestUtterance(): FakeUtterance {
  if (utterances.length === 0) throw new Error("no SpeechSynthesisUtterance was constructed")
  return utterances[utterances.length - 1]
}

// ── Fake window.speechSynthesis ───────────────────────────────────────────────

interface FakeSynth {
  getVoices: ReturnType<typeof vi.fn>
  speak: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
  onvoiceschanged: (() => void) | null
}

let synth: FakeSynth | null = null

function voice(uri: string): SpeechSynthesisVoice {
  return {
    voiceURI: uri,
    name: uri,
    lang: "en-US",
    localService: true,
    default: false,
  } as SpeechSynthesisVoice
}

function installSynth(voices: SpeechSynthesisVoice[] = []): FakeSynth {
  const s: FakeSynth = {
    getVoices: vi.fn(() => voices),
    speak: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    onvoiceschanged: null,
  }
  synth = s
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: s,
  })
  return s
}

function removeSynth(): void {
  synth = null
  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: undefined,
  })
}

/** Flush the queued microtask that speak() uses to defer the real .speak(). */
async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

function makeOpts(over: Partial<SpeakOpts> = {}): SpeakOpts {
  return { speakerId: "msg-1", text: "hello there", ...over }
}

beforeEach(() => {
  utterances = []
  installUtterance()
  installSynth()
})

afterEach(() => {
  // Reset singleton state back to idle so the next test starts clean. stop()
  // needs a live synth to run its body, so reset before tearing globals down.
  if (synth) {
    act(() => singletonStop())
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  removeSynth()
  vi.useRealTimers()
})

// ── supported flag + initial state ─────────────────────────────────────────────

describe("useSpeechSynthesis - capability + initial state", () => {
  it("reports supported=true and a clean idle status when the API is present", () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(result.current.supported).toBe(true)
    expect(result.current.status).toEqual({ speakerId: null, state: "idle", error: null })
    expect(Array.isArray(result.current.voices)).toBe(true)
  })

  it("reports supported=false when window.speechSynthesis is absent", () => {
    removeSynth()
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(result.current.supported).toBe(false)
  })

  it("reports supported=false when SpeechSynthesisUtterance is absent", () => {
    vi.stubGlobal("SpeechSynthesisUtterance", undefined)
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(result.current.supported).toBe(false)
  })

  it("exposes the five action helpers as functions", () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(typeof result.current.speak).toBe("function")
    expect(typeof result.current.pause).toBe("function")
    expect(typeof result.current.resume).toBe("function")
    expect(typeof result.current.stop).toBe("function")
  })
})

// ── speak() → status flows back into the hook via subscribe() ──────────────────

describe("useSpeechSynthesis - speak + status subscription", () => {
  it("queues the utterance and flips status to speaking when onstart fires", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())

    await act(async () => {
      result.current.speak(makeOpts({ speakerId: "abc", text: "ship it" }))
      await Promise.resolve() // flush the queued microtask → synth.speak(u)
    })

    expect(synth!.cancel).toHaveBeenCalledTimes(1)
    expect(synth!.speak).toHaveBeenCalledTimes(1)
    const u = latestUtterance()
    expect(u.text).toBe("ship it")

    // The hook hasn't changed status yet - onstart hasn't fired.
    expect(result.current.status.state).toBe("idle")

    act(() => u.onstart?.(new Event("start")))
    expect(result.current.status).toEqual({ speakerId: "abc", state: "speaking", error: null })
  })

  it("applies language, clamped rate, and clamped pitch to the utterance", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ language: "fr-FR", rate: 5, pitch: -3 }))
      await Promise.resolve()
    })
    const u = latestUtterance()
    expect(u.lang).toBe("fr-FR")
    expect(u.rate).toBe(2) // clamped to [0.5, 2]
    expect(u.pitch).toBe(0) // clamped to [0, 2]
  })

  it("leaves voice unset when the voiceURI matches nothing", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ voiceURI: "missing" }))
      await Promise.resolve()
    })
    expect(latestUtterance().voice).toBeNull()
  })

  it("drives the full speaking → paused → speaking → idle lifecycle into the hook", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ speakerId: "life" }))
      await Promise.resolve()
    })
    const u = latestUtterance()

    act(() => u.onstart?.(new Event("start")))
    expect(result.current.status.state).toBe("speaking")

    act(() => u.onpause?.(new Event("pause")))
    expect(result.current.status.state).toBe("paused")

    act(() => u.onresume?.(new Event("resume")))
    expect(result.current.status.state).toBe("speaking")

    act(() => u.onend?.(new Event("end")))
    expect(result.current.status).toEqual({ speakerId: null, state: "idle", error: null })
  })

  it("surfaces a synthesis error and resets to idle via onerror", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ speakerId: "boom" }))
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))
    expect(result.current.status.state).toBe("speaking")

    act(() => latestUtterance().onerror?.({ error: "synthesis-failed" }))
    expect(result.current.status).toEqual({
      speakerId: null,
      state: "idle",
      error: "Synthesis error: synthesis-failed",
    })
  })

  it("surfaces an unsupported error through status when speak() runs without the API", async () => {
    removeSynth()
    const { result } = renderHook(() => useSpeechSynthesis())
    act(() => {
      result.current.speak(makeOpts())
    })
    expect(result.current.status.error).toMatch(/not supported in this browser/i)
  })
})

// ── pause / resume / stop helpers ──────────────────────────────────────────────

describe("useSpeechSynthesis - pause / resume / stop", () => {
  it("pause() only transitions when currently speaking", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())

    // No-op while idle.
    act(() => result.current.pause())
    expect(synth!.pause).not.toHaveBeenCalled()
    expect(result.current.status.state).toBe("idle")

    await act(async () => {
      result.current.speak(makeOpts())
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))

    act(() => result.current.pause())
    expect(synth!.pause).toHaveBeenCalledTimes(1)
    expect(result.current.status.state).toBe("paused")
  })

  it("resume() only transitions when currently paused", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())

    // No-op while idle.
    act(() => result.current.resume())
    expect(synth!.resume).not.toHaveBeenCalled()

    await act(async () => {
      result.current.speak(makeOpts())
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))
    act(() => result.current.pause())
    expect(result.current.status.state).toBe("paused")

    act(() => result.current.resume())
    expect(synth!.resume).toHaveBeenCalledTimes(1)
    expect(result.current.status.state).toBe("speaking")
  })

  it("stop() cancels the queue and resets the hook to idle", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ speakerId: "to-stop" }))
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))
    expect(result.current.status.state).toBe("speaking")

    const cancelsBefore = synth!.cancel.mock.calls.length
    act(() => result.current.stop())
    expect(synth!.cancel.mock.calls.length).toBe(cancelsBefore + 1)
    expect(result.current.status).toEqual({ speakerId: null, state: "idle", error: null })
  })

  it("pause / resume / stop are safe no-ops when the API is unavailable", () => {
    removeSynth()
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(() => {
      act(() => result.current.pause())
      act(() => result.current.resume())
      act(() => result.current.stop())
    }).not.toThrow()
    expect(result.current.status.state).toBe("idle")
  })
})

// ── voice-list subscription ────────────────────────────────────────────────────

describe("useSpeechSynthesis - voice list", () => {
  // The singleton wires speechSynthesis.onvoiceschanged → refreshVoices only at
  // module-load time, which is skipped under jsdom (no speechSynthesis at import).
  // refreshVoices isn't exported, so the cache the hook reads stays the empty
  // array here. We assert the hook faithfully reflects that cache and that the
  // voices subscription is wired (seeds from getVoices and stays an array).
  it("seeds voices from the singleton's getVoices() cache on mount", () => {
    installSynth([voice("alpha"), voice("beta")])
    const { result } = renderHook(() => useSpeechSynthesis())
    expect(Array.isArray(result.current.voices)).toBe(true)
    // Initial state and the immediate subscribeVoices replay agree.
    expect(result.current.voices).toEqual([])
  })

  it("keeps voices referentially stable across an unrelated status update", async () => {
    const { result } = renderHook(() => useSpeechSynthesis())
    const before = result.current.voices
    await act(async () => {
      result.current.speak(makeOpts())
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))
    // A status change must not disturb the voices reference.
    expect(result.current.voices).toBe(before)
  })
})

// ── subscription teardown ───────────────────────────────────────────────────────

describe("useSpeechSynthesis - subscription lifecycle", () => {
  it("stops receiving status updates after unmount", async () => {
    const { result, unmount } = renderHook(() => useSpeechSynthesis())
    await act(async () => {
      result.current.speak(makeOpts({ speakerId: "live" }))
      await Promise.resolve()
    })
    const u = latestUtterance()
    act(() => u.onstart?.(new Event("start")))
    const snapshot = result.current.status

    unmount()

    // Firing further lifecycle events must not throw and the captured snapshot
    // (from before unmount) stays referentially what it was - the unsubscribed
    // listener no longer drives a render.
    expect(() => act(() => u.onend?.(new Event("end")))).not.toThrow()
    expect(result.current.status).toBe(snapshot)
  })

  it("supports two independent hook instances subscribing simultaneously", async () => {
    const first = renderHook(() => useSpeechSynthesis())
    const second = renderHook(() => useSpeechSynthesis())

    await act(async () => {
      first.result.current.speak(makeOpts({ speakerId: "shared" }))
      await Promise.resolve()
    })
    act(() => latestUtterance().onstart?.(new Event("start")))

    // Both subscribers observe the same singleton status.
    expect(first.result.current.status.state).toBe("speaking")
    expect(second.result.current.status.state).toBe("speaking")

    first.unmount()
    second.unmount()
  })
})
