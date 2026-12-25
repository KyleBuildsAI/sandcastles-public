/**
 * Coverage for the singleton speech-synthesis manager.
 *
 * speechSynthesis.ts is a LOGIC module: a module-level singleton wrapping the
 * Web Speech API. It exposes pure-ish functions (speak/pause/resume/stop,
 * subscribe/getStatus, getVoices/subscribeVoices, isSynthSupported) over shared
 * mutable state, and runs an IMPORT-TIME block that reads window.speechSynthesis
 * (refreshVoices + onvoiceschanged registration).
 *
 * jsdom ships neither window.speechSynthesis nor SpeechSynthesisUtterance, so we
 * install fakes BEFORE importing. Because the singleton caches state at module
 * scope (and registers the voiceschanged handler at import time), each scenario
 * that needs a clean singleton calls vi.resetModules() and re-imports via a
 * dynamic import() helper - that re-runs the import-time block against whatever
 * globals are currently installed.
 *
 * The fake SpeechSynthesisUtterance records the handlers speak() assigns
 * (onstart/onpause/onresume/onend/onerror) so a test can drive them by hand and
 * push the singleton through every state transition. speak() defers the real
 * window.speechSynthesis.speak() into a microtask, so we flush microtasks after
 * calling it.
 *
 * The module is "../speechSynthesis" from src/chat/voice/__tests__/. No router,
 * react-query, or api/fetch - pure browser-API surface.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// ── Fake SpeechSynthesisUtterance ────────────────────────────────────────────
//
// Captures every constructed utterance so a test can grab the latest and fire
// its handlers. Mirrors the assignable handler set speak() touches.

interface FakeVoice {
  voiceURI: string
  name: string
  lang: string
  localService: boolean
  default: boolean
}

interface FakeUtterance {
  text: string
  voice: FakeVoice | null
  lang: string
  rate: number
  pitch: number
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
    this.voice = null
    this.lang = ""
    this.rate = 1
    this.pitch = 1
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

// ── Fake speechSynthesis ──────────────────────────────────────────────────────

interface FakeSynth {
  speak: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
  getVoices: ReturnType<typeof vi.fn>
  onvoiceschanged: (() => void) | null
}

let synth: FakeSynth
let voiceList: FakeVoice[] = []

function makeVoice(over: Partial<FakeVoice> = {}): FakeVoice {
  return { voiceURI: "uri", name: "Voice", lang: "en-US", localService: true, default: false, ...over }
}

function installSynth(): void {
  synth = {
    speak: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    getVoices: vi.fn(() => voiceList),
    onvoiceschanged: null,
  }
  // window.speechSynthesis must be assignable; jsdom's window has no such prop,
  // so defineProperty installs a configurable one.
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synth })
}

function removeSynth(): void {
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: undefined })
}

// ── Module loader ──────────────────────────────────────────────────────────────
//
// Re-imports the singleton fresh so the import-time block (refreshVoices +
// onvoiceschanged wiring) runs against the globals currently installed.

type SynthModule = typeof import("../speechSynthesis")

async function loadModule(): Promise<SynthModule> {
  vi.resetModules()
  return import("../speechSynthesis")
}

/** Flush the microtask queue so the queueMicrotask(() => speak(u)) in speak() runs. */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  utterances = []
  voiceList = []
  vi.unstubAllGlobals()
  installSynth()
  installUtterance()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  removeSynth()
  vi.useRealTimers()
})

// ── Import-time voice wiring ────────────────────────────────────────────────────

describe("speechSynthesis - import-time voice wiring", () => {
  it("refreshes the voice cache at import and registers onvoiceschanged", async () => {
    voiceList = [makeVoice({ voiceURI: "v1" }), makeVoice({ voiceURI: "v2" })]
    const mod = await loadModule()

    expect(synth.getVoices).toHaveBeenCalled()
    expect(typeof synth.onvoiceschanged).toBe("function")
    expect(mod.getVoices().map((v) => v.voiceURI)).toEqual(["v1", "v2"])
  })

  it("does not throw at import when speechSynthesis is absent", async () => {
    removeSynth()
    const mod = await loadModule()
    // refreshVoices() bails on the missing-synth guard → empty cache.
    expect(mod.getVoices()).toEqual([])
    expect(mod.isSynthSupported()).toBe(false)
  })

  it("notifies voice subscribers when onvoiceschanged fires with a new list", async () => {
    voiceList = [makeVoice({ voiceURI: "first" })]
    const mod = await loadModule()

    const seen: string[][] = []
    mod.subscribeVoices((voices) => seen.push(voices.map((v) => v.voiceURI)))
    // The subscribe call delivers the current cache synchronously.
    expect(seen[0]).toEqual(["first"])

    // Chrome populates voices async → onvoiceschanged → refreshVoices re-reads.
    voiceList = [makeVoice({ voiceURI: "first" }), makeVoice({ voiceURI: "second" })]
    synth.onvoiceschanged?.()
    expect(seen[seen.length - 1]).toEqual(["first", "second"])
  })
})

// ── isSynthSupported ─────────────────────────────────────────────────────────

describe("speechSynthesis - isSynthSupported", () => {
  it("is true when speechSynthesis and the utterance constructor both exist", async () => {
    const mod = await loadModule()
    expect(mod.isSynthSupported()).toBe(true)
  })

  it("is false when speechSynthesis is missing", async () => {
    removeSynth()
    const mod = await loadModule()
    expect(mod.isSynthSupported()).toBe(false)
  })

  it("is false when the utterance constructor is missing", async () => {
    vi.stubGlobal("SpeechSynthesisUtterance", undefined)
    const mod = await loadModule()
    expect(mod.isSynthSupported()).toBe(false)
  })
})

// ── subscribe / getStatus ──────────────────────────────────────────────────────

describe("speechSynthesis - subscribe & getStatus", () => {
  it("delivers the current idle status immediately on subscribe", async () => {
    const mod = await loadModule()
    const onStatus = vi.fn()
    const unsubscribe = mod.subscribe(onStatus)
    expect(onStatus).toHaveBeenCalledWith({ speakerId: null, state: "idle", error: null })
    expect(mod.getStatus()).toEqual({ speakerId: null, state: "idle", error: null })
    unsubscribe()
  })

  it("stops delivering after unsubscribe", async () => {
    const mod = await loadModule()
    const onStatus = vi.fn()
    const unsubscribe = mod.subscribe(onStatus)
    onStatus.mockClear()
    unsubscribe()
    // A stop() would normally notify; after unsubscribe the listener is silent.
    mod.stop()
    expect(onStatus).not.toHaveBeenCalled()
  })

  it("delivers the current voice cache immediately on subscribeVoices and unsubscribes", async () => {
    voiceList = [makeVoice({ voiceURI: "vx" })]
    const mod = await loadModule()
    const onVoices = vi.fn()
    const unsubscribe = mod.subscribeVoices(onVoices)
    expect(onVoices).toHaveBeenCalledWith([expect.objectContaining({ voiceURI: "vx" })])
    onVoices.mockClear()
    unsubscribe()
    // After unsubscribe, an onvoiceschanged refresh no longer reaches it.
    synth.onvoiceschanged?.()
    expect(onVoices).not.toHaveBeenCalled()
  })
})

// ── speak - unsupported branch ──────────────────────────────────────────────────

describe("speechSynthesis - speak when unsupported", () => {
  it("sets a friendly error and notifies without constructing an utterance", async () => {
    removeSynth()
    const mod = await loadModule()
    const onStatus = vi.fn()
    mod.subscribe(onStatus)
    onStatus.mockClear()

    mod.speak({ speakerId: "m1", text: "hi" })

    expect(mod.getStatus().error).toMatch(/not supported in this browser/i)
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringMatching(/not supported/i) }),
    )
    expect(utterances).toHaveLength(0)
  })
})

// ── speak - supported branch + lifecycle handlers ───────────────────────────────

describe("speechSynthesis - speak lifecycle", () => {
  it("cancels any current utterance, builds one, and queues the real speak() in a microtask", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "m1", text: "hello world" })

    expect(synth.cancel).toHaveBeenCalledTimes(1)
    const u = latestUtterance()
    expect(u.text).toBe("hello world")
    // The real speak() is deferred - not called synchronously.
    expect(synth.speak).not.toHaveBeenCalled()

    await flushMicrotasks()
    expect(synth.speak).toHaveBeenCalledTimes(1)
    expect(synth.speak).toHaveBeenCalledWith(u)
  })

  it("onstart flips the status to speaking with the speakerId and clears any error", async () => {
    const mod = await loadModule()
    const onStatus = vi.fn()
    mod.subscribe(onStatus)
    mod.speak({ speakerId: "msg-7", text: "go" })
    const u = latestUtterance()

    u.onstart?.(new Event("start"))
    expect(mod.getStatus()).toEqual({ speakerId: "msg-7", state: "speaking", error: null })
    expect(onStatus).toHaveBeenCalledWith({ speakerId: "msg-7", state: "speaking", error: null })
  })

  it("onpause and onresume move between paused and speaking", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "p1", text: "pausing" })
    const u = latestUtterance()
    u.onstart?.(new Event("start"))

    u.onpause?.(new Event("pause"))
    expect(mod.getStatus().state).toBe("paused")

    u.onresume?.(new Event("resume"))
    expect(mod.getStatus().state).toBe("speaking")
  })

  it("onend resets to idle when the ending utterance is still the current speaker", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "e1", text: "done" })
    const u = latestUtterance()
    u.onstart?.(new Event("start"))

    u.onend?.(new Event("end"))
    expect(mod.getStatus()).toEqual({ speakerId: null, state: "idle", error: null })
  })

  it("onend from a superseded utterance does NOT clear the newer speaker", async () => {
    const mod = await loadModule()
    // First utterance starts speaking.
    mod.speak({ speakerId: "old", text: "one" })
    const uOld = latestUtterance()
    uOld.onstart?.(new Event("start"))

    // A second speak() supersedes it; the new one becomes the current speaker.
    mod.speak({ speakerId: "new", text: "two" })
    const uNew = latestUtterance()
    uNew.onstart?.(new Event("start"))
    expect(mod.getStatus().speakerId).toBe("new")

    // The OLD utterance ends late → guard (currentSpeakerId === "old") is false → no reset.
    uOld.onend?.(new Event("end"))
    expect(mod.getStatus()).toEqual({ speakerId: "new", state: "speaking", error: null })
  })

  it("onerror records the synthesis error and returns to idle", async () => {
    const mod = await loadModule()
    const onStatus = vi.fn()
    mod.subscribe(onStatus)
    mod.speak({ speakerId: "err1", text: "boom" })
    const u = latestUtterance()
    u.onstart?.(new Event("start"))

    u.onerror?.({ error: "synthesis-failed" })
    const status = mod.getStatus()
    expect(status.error).toBe("Synthesis error: synthesis-failed")
    expect(status.speakerId).toBe(null)
    expect(status.state).toBe("idle")
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({ error: "Synthesis error: synthesis-failed" }),
    )
  })
})

// ── speak - option application (voice / lang / rate / pitch clamping) ────────────

describe("speechSynthesis - speak option application", () => {
  it("applies a matching voice, language, and clamps rate/pitch into range", async () => {
    voiceList = [makeVoice({ voiceURI: "good-voice", name: "Good" })]
    const mod = await loadModule()

    mod.speak({
      speakerId: "opt1",
      text: "config",
      voiceURI: "good-voice",
      language: "es-ES",
      rate: 5, // clamps to 2 (max)
      pitch: -3, // clamps to 0 (min)
    })
    const u = latestUtterance()
    expect(u.voice?.voiceURI).toBe("good-voice")
    expect(u.lang).toBe("es-ES")
    expect(u.rate).toBe(2)
    expect(u.pitch).toBe(0)
  })

  it("clamps rate up to the 0.5 floor and pitch down to the 2 ceiling", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "opt2", text: "x", rate: 0.1, pitch: 9 })
    const u = latestUtterance()
    expect(u.rate).toBe(0.5)
    expect(u.pitch).toBe(2)
  })

  it("passes through in-range rate and pitch values unchanged", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "opt3", text: "y", rate: 1.25, pitch: 1.5 })
    const u = latestUtterance()
    expect(u.rate).toBe(1.25)
    expect(u.pitch).toBe(1.5)
  })

  it("ignores a voiceURI that matches no cached voice (leaves the default voice)", async () => {
    voiceList = [makeVoice({ voiceURI: "present" })]
    const mod = await loadModule()
    mod.speak({ speakerId: "opt4", text: "z", voiceURI: "absent" })
    const u = latestUtterance()
    expect(u.voice).toBe(null)
  })

  it("leaves voice/lang/rate/pitch at defaults when no options are given", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "opt5", text: "bare" })
    const u = latestUtterance()
    expect(u.voice).toBe(null)
    expect(u.lang).toBe("")
    expect(u.rate).toBe(1)
    expect(u.pitch).toBe(1)
  })

  it("ignores a null voiceURI (falsy → skips the voice lookup)", async () => {
    voiceList = [makeVoice({ voiceURI: "present" })]
    const mod = await loadModule()
    mod.speak({ speakerId: "opt6", text: "n", voiceURI: null })
    const u = latestUtterance()
    expect(u.voice).toBe(null)
  })
})

// ── pause / resume guards ────────────────────────────────────────────────────────

describe("speechSynthesis - pause/resume guards", () => {
  it("pause() pauses the engine and flips to paused only while speaking", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "pr1", text: "talk" })
    latestUtterance().onstart?.(new Event("start"))
    expect(mod.getStatus().state).toBe("speaking")

    mod.pause()
    expect(synth.pause).toHaveBeenCalledTimes(1)
    expect(mod.getStatus().state).toBe("paused")
  })

  it("pause() is a no-op when not currently speaking", async () => {
    const mod = await loadModule()
    // idle → pause guarded.
    mod.pause()
    expect(synth.pause).not.toHaveBeenCalled()
    expect(mod.getStatus().state).toBe("idle")
  })

  it("resume() resumes the engine and flips to speaking only while paused", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "pr2", text: "talk" })
    latestUtterance().onstart?.(new Event("start"))
    mod.pause()
    expect(mod.getStatus().state).toBe("paused")

    mod.resume()
    expect(synth.resume).toHaveBeenCalledTimes(1)
    expect(mod.getStatus().state).toBe("speaking")
  })

  it("resume() is a no-op when not paused", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "pr3", text: "talk" })
    latestUtterance().onstart?.(new Event("start"))
    // speaking → resume guarded.
    mod.resume()
    expect(synth.resume).not.toHaveBeenCalled()
    expect(mod.getStatus().state).toBe("speaking")
  })

  it("pause() and resume() are no-ops when synthesis is unsupported", async () => {
    removeSynth()
    const mod = await loadModule()
    expect(() => mod.pause()).not.toThrow()
    expect(() => mod.resume()).not.toThrow()
  })
})

// ── stop ─────────────────────────────────────────────────────────────────────────

describe("speechSynthesis - stop", () => {
  it("cancels the engine and resets status to idle, notifying subscribers", async () => {
    const mod = await loadModule()
    mod.speak({ speakerId: "s1", text: "talk" })
    latestUtterance().onstart?.(new Event("start"))
    expect(mod.getStatus().state).toBe("speaking")

    const onStatus = vi.fn()
    mod.subscribe(onStatus)
    onStatus.mockClear()

    mod.stop()
    expect(synth.cancel).toHaveBeenCalled()
    expect(mod.getStatus()).toEqual({ speakerId: null, state: "idle", error: null })
    expect(onStatus).toHaveBeenCalledWith({ speakerId: null, state: "idle", error: null })
  })

  it("stop() is a no-op when synthesis is unsupported", async () => {
    removeSynth()
    const mod = await loadModule()
    expect(() => mod.stop()).not.toThrow()
    expect(mod.getStatus()).toEqual({ speakerId: null, state: "idle", error: null })
  })
})
