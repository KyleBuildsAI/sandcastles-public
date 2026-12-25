/**
 * Coverage for the useSandyPipeline hook - the STT + chat + TTS pipeline for
 * the non-realtime voice providers (WebSpeech, ElevenLabs).
 *
 * useSandyPipeline is a React hook (renderHook), not a component. It touches a
 * large surface of browser audio/speech APIs that jsdom does not implement, so
 * we install controllable stubs and capture the lifecycle callbacks the hook
 * registers (SpeechRecognition.onstart/onresult/onerror/onend,
 * SpeechSynthesisUtterance.onend/onerror, Audio.onended/onerror, and the
 * requestAnimationFrame tick) then drive them by hand from inside act().
 *
 * Seams installed per test (all via vi.stubGlobal / Object.defineProperty and
 * torn down in afterEach):
 *   - navigator.mediaDevices.getUserMedia → fake MediaStream w/ tracks
 *   - AudioContext (createAnalyser / createMediaStreamSource / close)
 *   - window.SpeechRecognition / webkitSpeechRecognition (capturable instance)
 *   - window.speechSynthesis + SpeechSynthesisUtterance
 *   - global Audio + URL.createObjectURL / revokeObjectURL
 *   - requestAnimationFrame / cancelAnimationFrame (synchronous-once stub)
 *   - localStorage, fetch, atob
 *
 * The hook lives at src/chat/voice/useSandyPipeline.ts; this test is at
 * src/chat/voice/__tests__/, so the hook is "../useSandyPipeline".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useSandyPipeline, type PipelineProvider, type UseSandyPipelineOpts } from "../useSandyPipeline"

// ── SpeechRecognition fake ───────────────────────────────────────────────────
//
// Records every constructed instance so a test can grab the latest and drive
// its onstart/onresult/onerror/onend handlers by hand.

interface FakeSR {
  lang: string
  continuous: boolean
  interimResults: boolean
  onstart: (() => void) | null
  onresult: ((ev: unknown) => void) | null
  onerror: ((e: { error?: string }) => void) | null
  onend: (() => void) | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
}

let recognitions: FakeSR[] = []
let srStartThrows = false

function installSpeechRecognition(present = true): void {
  if (!present) {
    vi.stubGlobal("SpeechRecognition", undefined)
    vi.stubGlobal("webkitSpeechRecognition", undefined)
    return
  }
  const ctor = vi.fn(function (this: FakeSR) {
    this.lang = ""
    this.continuous = false
    this.interimResults = false
    this.onstart = null
    this.onresult = null
    this.onerror = null
    this.onend = null
    this.start = vi.fn(() => {
      if (srStartThrows) throw new Error("InvalidStateError: already started")
    })
    this.stop = vi.fn()
    recognitions.push(this)
  }) as unknown as new () => FakeSR
  // Hook reads window.SpeechRecognition || window.webkitSpeechRecognition.
  vi.stubGlobal("SpeechRecognition", undefined)
  vi.stubGlobal("webkitSpeechRecognition", ctor)
}

function latestSR(): FakeSR {
  if (recognitions.length === 0) throw new Error("no SpeechRecognition was constructed")
  return recognitions[recognitions.length - 1]
}

/** Build a SpeechRecognition onresult event payload. */
function srEvent(
  parts: Array<{ transcript: string; isFinal: boolean }>,
  resultIndex = 0,
): unknown {
  const results = parts.map((p) => ({ isFinal: p.isFinal, 0: { transcript: p.transcript } }))
  return { resultIndex, results }
}

// ── AudioContext fake ────────────────────────────────────────────────────────

class FakeAnalyser {
  fftSize = 0
  getByteTimeDomainData(buf: Uint8Array): void {
    // Write a mild non-128 signal so the RMS math runs across a branch.
    for (let i = 0; i < buf.length; i++) buf[i] = i % 2 === 0 ? 140 : 116
  }
  connect = vi.fn()
  disconnect = vi.fn()
}

let audioContexts: FakeAudioContext[] = []
let audioCtxClose: ReturnType<typeof vi.fn>

class FakeAudioContext {
  sampleRate = 48000
  analyser = new FakeAnalyser()
  createAnalyser(): FakeAnalyser {
    return this.analyser
  }
  createMediaStreamSource(): { connect: ReturnType<typeof vi.fn> } {
    return { connect: vi.fn() }
  }
  close: ReturnType<typeof vi.fn>
  constructor() {
    this.close = audioCtxClose
    audioContexts.push(this)
  }
}

// ── getUserMedia / MediaStream fake ──────────────────────────────────────────

interface FakeTrack {
  enabled: boolean
  stop: ReturnType<typeof vi.fn>
  getSettings?: () => { sampleRate?: number; channelCount?: number }
}

interface FakeStream {
  getTracks: () => FakeTrack[]
  getAudioTracks: () => FakeTrack[]
}

let micTracks: FakeTrack[] = []
let gumImpl: () => Promise<FakeStream>

function makeStream(withSettings = true): FakeStream {
  const track: FakeTrack = {
    enabled: true,
    stop: vi.fn(),
    getSettings: withSettings
      ? () => ({ sampleRate: 48000, channelCount: 1 })
      : undefined,
  }
  micTracks = [track]
  return {
    getTracks: () => micTracks,
    getAudioTracks: () => micTracks,
  }
}

function installMediaDevices(): void {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(() => gumImpl()) },
  })
}

// ── speechSynthesis + utterance fake ─────────────────────────────────────────

let utterances: FakeUtterance[] = []
let speakImpl: (u: FakeUtterance) => void

class FakeUtterance {
  text: string
  onend: (() => void) | null = null
  onerror: ((e: { error?: string }) => void) | null = null
  constructor(text: string) {
    this.text = text
    utterances.push(this)
  }
}

function installSpeechSynthesis(): { cancel: ReturnType<typeof vi.fn>; speak: ReturnType<typeof vi.fn> } {
  const synth = {
    cancel: vi.fn(),
    speak: vi.fn((u: FakeUtterance) => speakImpl(u)),
  }
  vi.stubGlobal("speechSynthesis", synth)
  vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance as unknown as typeof SpeechSynthesisUtterance)
  return synth
}

// ── Audio + URL fake ─────────────────────────────────────────────────────────

let audios: FakeAudio[] = []
let audioPlayImpl: () => Promise<void>

class FakeAudio {
  src: string
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  pause = vi.fn()
  play: ReturnType<typeof vi.fn>
  constructor(src: string) {
    this.src = src
    this.play = vi.fn(() => audioPlayImpl())
    audios.push(this)
  }
}

function latestAudio(): FakeAudio {
  if (audios.length === 0) throw new Error("no Audio was constructed")
  return audios[audios.length - 1]
}

// ── requestAnimationFrame ─────────────────────────────────────────────────────
//
// The mic-meter tick re-schedules itself every frame. We hand back an id and
// let a test fire exactly one frame on demand to avoid an infinite loop.

let rafCallbacks: Array<(t: number) => void> = []
let rafId = 0
let cancelAnimationFrameSpy: ReturnType<typeof vi.fn>

function installRaf(): void {
  rafCallbacks = []
  rafId = 0
  cancelAnimationFrameSpy = vi.fn()
  vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
    rafCallbacks.push(cb)
    return ++rafId
  })
  vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrameSpy)
}

/** Fire the most-recently scheduled rAF callback once. */
function fireRaf(): void {
  const cb = rafCallbacks.pop()
  if (cb) cb(performance.now())
}

// ── localStorage stub ─────────────────────────────────────────────────────────

function installLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial))
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => void store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size },
  } as unknown as Storage)
  return store
}

// ── fetch response builder ─────────────────────────────────────────────────────

interface MockRespOpts {
  ok?: boolean
  status?: number
  headers?: Record<string, string>
  json?: unknown
  blobSize?: number
}

function mockResponse(opts: MockRespOpts = {}): Response {
  const headerMap = new Map<string, string>(
    Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: (name: string) => headerMap.get(name.toLowerCase()) ?? null },
    json: async () => {
      if (opts.json === undefined) throw new Error("no json")
      return opts.json
    },
    blob: async () => ({ size: opts.blobSize ?? 1024 }) as unknown as Blob,
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

// ── Per-test wiring ────────────────────────────────────────────────────────────

function renderPipeline(provider: PipelineProvider = "webspeech", opts: UseSandyPipelineOpts = {}) {
  return renderHook(({ p, o }) => useSandyPipeline(p, o), {
    initialProps: { p: provider, o: opts },
  })
}

beforeEach(() => {
  recognitions = []
  audioContexts = []
  utterances = []
  audios = []
  micTracks = []
  srStartThrows = false

  audioCtxClose = vi.fn(() => Promise.resolve())
  gumImpl = () => Promise.resolve(makeStream())
  speakImpl = () => {}
  audioPlayImpl = () => Promise.resolve()

  installSpeechRecognition(true)
  vi.stubGlobal("AudioContext", FakeAudioContext as unknown as typeof AudioContext)
  installMediaDevices()
  installSpeechSynthesis()
  vi.stubGlobal("Audio", FakeAudio as unknown as typeof Audio)
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:fake-url"),
    revokeObjectURL: vi.fn(),
  })
  vi.stubGlobal("atob", (s: string) => Buffer.from(s, "base64").toString("binary"))
  installRaf()
  installLocalStorage({})

  fetchMock = vi.fn(async () => mockResponse({ json: { reply: "" } }))
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** Run connect() and resolve the awaited getUserMedia microtask. */
async function doConnect(result: { current: ReturnType<typeof useSandyPipeline> }): Promise<void> {
  await act(async () => {
    await result.current.connect()
  })
}

// ── Initial shape ──────────────────────────────────────────────────────────────

describe("useSandyPipeline - initial state", () => {
  it("starts idle with empty text and the documented public shape", () => {
    const { result } = renderPipeline("webspeech")
    expect(result.current.state).toBe("idle")
    expect(result.current.userText).toBe("")
    expect(result.current.assistantText).toBe("")
    expect(result.current.error).toBeNull()
    expect(result.current.visual).toBeNull()
    expect(result.current.intent).toBeNull()
    expect(result.current.thinking).toBeNull()
    expect(result.current.visualMeta).toBeNull()
    expect(result.current.lastRoundTrip).toBeNull()
    expect(result.current.visualLayerStatus).toBeNull()
    // Telemetry seeds voiceModel from the provider.
    expect(result.current.telemetryRef.current.telemetry.voiceModel).toBe("webspeech")
    expect(result.current.eventsRef.current).toEqual([])
    // Function surface.
    for (const fn of ["connect", "disconnect", "sendText", "setHolding", "setMuted", "clearVisual"]) {
      expect(typeof (result.current as Record<string, unknown>)[fn]).toBe("function")
    }
  })

  it("disconnect is a no-op when nothing is connected", () => {
    const { result } = renderPipeline("webspeech")
    act(() => result.current.disconnect())
    expect(result.current.state).toBe("idle")
    expect(result.current.eventsRef.current).toHaveLength(0)
  })
})

// ── connect(): mic + SR happy path ───────────────────────────────────────────

describe("useSandyPipeline - connect", () => {
  it("acquires the mic, opens an AudioContext, starts SpeechRecognition and goes listening", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    expect(audioContexts).toHaveLength(1)
    expect(recognitions).toHaveLength(1)
    const rec = latestSR()
    expect(rec.lang).toBe("en-US")
    expect(rec.interimResults).toBe(true)
    expect(rec.start).toHaveBeenCalled()

    // Telemetry captured from track settings + audio context.
    const tel = result.current.telemetryRef.current.telemetry
    expect(tel.micCapturing).toBe(true)
    expect(tel.micSampleRate).toBe(48000)
    expect(tel.micChannelCount).toBe(1)
    expect(tel.audioContextSampleRate).toBe(48000)

    // SR.onstart drives state → listening.
    act(() => rec.onstart?.())
    expect(result.current.state).toBe("listening")

    // CONNECT/READY events logged.
    const tags = result.current.eventsRef.current.map((e) => e.tag)
    expect(tags).toContain("CONNECT_START")
    expect(tags).toContain("GUM_GRANTED")
    expect(tags).toContain("READY")
  })

  it("runs the mic-meter tick and raises micRms above zero", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => fireRaf())
    expect(result.current.levelsRef.current.levels.micRms).toBeGreaterThan(0)
  })

  it("is idempotent - a second connect while live does not re-acquire the mic", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    await doConnect(result)
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1)
    expect(recognitions).toHaveLength(1)
  })

  it("tolerates a track without getSettings (telemetry stays null)", async () => {
    gumImpl = () => Promise.resolve(makeStream(false))
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    const tel = result.current.telemetryRef.current.telemetry
    expect(tel.micSampleRate).toBeNull()
    expect(tel.micChannelCount).toBeNull()
  })
})

// ── connect(): error branches ────────────────────────────────────────────────

describe("useSandyPipeline - connect errors", () => {
  it("surfaces a mic-denied error when getUserMedia rejects", async () => {
    gumImpl = () => Promise.reject(new Error("Permission denied"))
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("Mic denied")
    expect(result.current.error).toContain("Permission denied")
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("GUM_DENIED")
    // No SR constructed because we returned early.
    expect(recognitions).toHaveLength(0)
  })

  it("handles a non-Error rejection from getUserMedia", async () => {
    gumImpl = () => Promise.reject("nope")
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("nope")
  })

  it("errors out and tears down the mic when SpeechRecognition is unavailable", async () => {
    installSpeechRecognition(false)
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("SpeechRecognition unavailable")
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("SR_UNAVAILABLE")
    // Mic stream was stopped on teardown.
    expect(micTracks[0].stop).toHaveBeenCalled()
  })

  it("surfaces a start failure when rec.start throws", async () => {
    srStartThrows = true
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    expect(result.current.state).toBe("error")
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("SR_START_FAIL")
  })
})

// ── SpeechRecognition result handling ────────────────────────────────────────

describe("useSandyPipeline - onresult (auto-turn)", () => {
  it("shows interim transcript as userText without sending", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => latestSR().onresult?.(srEvent([{ transcript: "hello ", isFinal: false }])))
    expect(result.current.userText).toBe("hello ")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("on a final transcript POSTs the pipeline and (webspeech) speaks the reply", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: { "Content-Type": "application/json" },
        json: { reply: "Hi there", model: "gpt", latency_ms: 12, intent: "chat" },
      }),
    )
    const { result } = renderPipeline("webspeech")
    await doConnect(result)

    await act(async () => {
      latestSR().onresult?.(srEvent([{ transcript: "hello world", isFinal: true }]))
    })

    expect(fetchMock).toHaveBeenCalledWith("/v1/voice/tts-pipeline", expect.objectContaining({ method: "POST" }))
    expect(result.current.userText).toBe("hello world")
    expect(result.current.assistantText).toBe("Hi there")
    expect(result.current.intent).toBe("chat")
    expect(result.current.state).toBe("speaking")
    // voiceModel merged provider+model.
    expect(result.current.telemetryRef.current.telemetry.voiceModel).toBe("webspeech+gpt")
    // An utterance was spoken.
    expect(utterances).toHaveLength(1)
    expect(utterances[0].text).toBe("Hi there")
  })
})

// ── WebSpeech TTS lifecycle ──────────────────────────────────────────────────

describe("useSandyPipeline - webspeech playback lifecycle", () => {
  async function speakAndGetUtterance(result: { current: ReturnType<typeof useSandyPipeline> }) {
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "application/json" }, json: { reply: "spoken reply" } }),
    )
    await doConnect(result)
    await act(async () => {
      latestSR().onresult?.(srEvent([{ transcript: "say it", isFinal: true }]))
    })
    return utterances[utterances.length - 1]
  }

  it("returns to listening and restarts recognition on utterance end (unmuted)", async () => {
    const { result } = renderPipeline("webspeech")
    const u = await speakAndGetUtterance(result)
    const rec = latestSR()
    rec.start.mockClear()
    act(() => u.onend?.())
    expect(result.current.state).toBe("listening")
    expect(rec.start).toHaveBeenCalled()
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("WEBSPEECH_DONE")
  })

  it("does not restart recognition on utterance end while muted", async () => {
    const { result } = renderPipeline("webspeech")
    const u = await speakAndGetUtterance(result)
    act(() => result.current.setMuted(true))
    const rec = latestSR()
    rec.start.mockClear()
    act(() => u.onend?.())
    expect(rec.start).not.toHaveBeenCalled()
  })

  it("suppresses the benign 'canceled' / 'interrupted' utterance errors", async () => {
    const { result } = renderPipeline("webspeech")
    const u = await speakAndGetUtterance(result)
    act(() => u.onerror?.({ error: "canceled" }))
    expect(result.current.state).not.toBe("error")
    act(() => u.onerror?.({ error: "interrupted" }))
    expect(result.current.state).not.toBe("error")
    expect(result.current.error).toBeNull()
  })

  it("surfaces a real utterance error", async () => {
    const { result } = renderPipeline("webspeech")
    const u = await speakAndGetUtterance(result)
    act(() => u.onerror?.({ error: "synthesis-failed" }))
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("webspeech: synthesis-failed")
  })

  it("falls back to '?' when the utterance error has no .error field", async () => {
    const { result } = renderPipeline("webspeech")
    const u = await speakAndGetUtterance(result)
    act(() => u.onerror?.({}))
    expect(result.current.error).toBe("webspeech: ?")
  })
})

// ── ElevenLabs audio-stream path ─────────────────────────────────────────────

describe("useSandyPipeline - elevenlabs audio path", () => {
  function elevenHeaders(over: Record<string, string> = {}): Record<string, string> {
    return {
      "Content-Type": "audio/mpeg",
      "X-Sandy-Reply-Text": Buffer.from("spoken reply", "binary").toString("base64"),
      "X-Sandy-Chat-Model": "eleven-model",
      ...over,
    }
  }

  it("plays streamed audio, surfaces the decoded reply text and merges the model", async () => {
    fetchMock.mockResolvedValue(mockResponse({ headers: elevenHeaders(), blobSize: 4096 }))
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("read this aloud")
    })
    expect(result.current.assistantText).toBe("spoken reply")
    expect(result.current.state).toBe("speaking")
    expect(result.current.telemetryRef.current.telemetry.voiceModel).toBe("elevenlabs+eleven-model")
    expect(result.current.telemetryRef.current.telemetry.totalAudioBytesReceived).toBe(4096)
    expect(audios).toHaveLength(1)
    expect(latestAudio().play).toHaveBeenCalled()
  })

  it("decodes intent / visual / thinking / visual-meta headers on the audio path", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: elevenHeaders({
          "X-Sandy-Intent": "visual_assist",
          "X-Sandy-Visual-Format": "html",
          "X-Sandy-Visual-Content": Buffer.from("<b>hi</b>", "binary").toString("base64"),
          "X-Sandy-Thinking-Status": Buffer.from("pondering", "binary").toString("base64"),
          "X-Sandy-Visual-Model": "smart-1",
          "X-Sandy-Visual-Latency-Ms": "250",
        }),
      }),
    )
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("draw a box")
    })
    expect(result.current.intent).toBe("visual_assist")
    expect(result.current.visual).toEqual({ format: "html", content: "<b>hi</b>" })
    expect(result.current.thinking).toEqual({ exposed: false, text: "pondering", source: "elevenlabs" })
    expect(result.current.visualMeta).toEqual({ model: "smart-1", latencyMs: 250 })
  })

  it("clears the visual when the audio response carries no visual headers", async () => {
    fetchMock.mockResolvedValue(mockResponse({ headers: elevenHeaders() }))
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("just chat")
    })
    expect(result.current.visual).toBeNull()
    expect(result.current.visualMeta).toBeNull()
  })

  it("ignores a visual header whose format is not in the allow-list", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: elevenHeaders({
          "X-Sandy-Visual-Format": "json",
          "X-Sandy-Visual-Content": Buffer.from("{}", "binary").toString("base64"),
        }),
      }),
    )
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("bogus visual")
    })
    expect(result.current.visual).toBeNull()
  })

  it("returns to listening and restarts recognition when audio playback ends", async () => {
    fetchMock.mockResolvedValue(mockResponse({ headers: elevenHeaders() }))
    const { result } = renderPipeline("elevenlabs")
    await doConnect(result)
    await act(async () => {
      latestSR().onresult?.(srEvent([{ transcript: "go", isFinal: true }]))
    })
    const rec = latestSR()
    rec.start.mockClear()
    act(() => latestAudio().onended?.())
    expect(result.current.state).toBe("listening")
    expect(rec.start).toHaveBeenCalled()
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("ELEVENLABS_DONE")
  })

  it("surfaces a playback error when the audio element errors", async () => {
    fetchMock.mockResolvedValue(mockResponse({ headers: elevenHeaders() }))
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("go")
    })
    act(() => latestAudio().onerror?.())
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("audio playback failed")
  })

  it("surfaces a blocked-autoplay error when audio.play rejects", async () => {
    audioPlayImpl = () => Promise.reject(new Error("NotAllowedError"))
    fetchMock.mockResolvedValue(mockResponse({ headers: elevenHeaders() }))
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("go")
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("audio play blocked")
    expect(result.current.error).toContain("NotAllowedError")
  })

  it("handles an empty reply-text header (no atob decode)", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "audio/mpeg" } }),
    )
    const { result } = renderPipeline("elevenlabs")
    await act(async () => {
      await result.current.sendText("go")
    })
    expect(result.current.assistantText).toBe("")
    expect(result.current.state).toBe("speaking")
  })
})

// ── JSON visual + thinking + deep-task on the webspeech path ──────────────────

describe("useSandyPipeline - JSON response branches", () => {
  it("sets a JSON visual + visual meta + thinking + intent", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: { "Content-Type": "application/json" },
        json: {
          reply: "here you go",
          intent: "visual_assist",
          visual: { format: "svg", content: "<svg/>" },
          visual_model: "vis-9",
          visual_latency_ms: 99,
          thinking: { exposed: true, text: "reasoning" },
        },
      }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("make a chart")
    })
    expect(result.current.visual).toEqual({ format: "svg", content: "<svg/>" })
    expect(result.current.visualMeta).toEqual({ model: "vis-9", latencyMs: 99 })
    expect(result.current.thinking).toEqual({ exposed: true, text: "reasoning", source: "webspeech" })
    expect(result.current.intent).toBe("visual_assist")
  })

  it("clears the visual on a plain chat JSON turn", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "application/json" }, json: { reply: "ok" } }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("first")
    })
    expect(result.current.visual).toBeNull()
    expect(result.current.visualMeta).toBeNull()
  })

  it("fires onTaskStarted when a deep task id comes back with a conversation id", async () => {
    const onTaskStarted = vi.fn()
    const onConversationId = vi.fn()
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: { "Content-Type": "application/json", "X-Sandy-Conversation-Id": "conv-1" },
        json: { reply: "kicked off", task_id: "task-42" },
      }),
    )
    const { result } = renderPipeline("webspeech", { onTaskStarted, onConversationId })
    await act(async () => {
      await result.current.sendText("research quantum computing trends")
    })
    expect(onConversationId).toHaveBeenCalledWith("conv-1")
    expect(onTaskStarted).toHaveBeenCalledWith({
      task_id: "task-42",
      summary: "research quantum computing trends",
      conversation_id: "conv-1",
    })
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("DEEP_TASK_STARTED")
  })

  it("fires onTaskStarted from the X-Sandy-Task-Id header on the audio path", async () => {
    const onTaskStarted = vi.fn()
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: {
          "Content-Type": "audio/mpeg",
          "X-Sandy-Conversation-Id": "conv-9",
          "X-Sandy-Task-Id": "task-hdr",
          "X-Sandy-Reply-Text": Buffer.from("done", "binary").toString("base64"),
        },
      }),
    )
    const { result } = renderPipeline("elevenlabs", { onTaskStarted })
    await act(async () => {
      await result.current.sendText("kick a deep task")
    })
    expect(onTaskStarted).toHaveBeenCalledWith(
      expect.objectContaining({ task_id: "task-hdr", conversation_id: "conv-9" }),
    )
  })

  it("does not speak when webspeech JSON has no reply field", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "application/json" }, json: { model: "m" } }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("nothing back")
    })
    expect(utterances).toHaveLength(0)
  })
})

// ── conversation-id + visual-model wiring into the POST body ──────────────────

describe("useSandyPipeline - request body", () => {
  it("sends conversation_id and visualModel from opts in the POST body, with the auth token", async () => {
    installLocalStorage({ sandcastles_token: "tok-xyz" })
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "application/json" }, json: { reply: "ok" } }),
    )
    const { result } = renderPipeline("webspeech", { conversationId: "conv-pre", visualModel: "smart-x" })
    await act(async () => {
      await result.current.sendText("hi")
    })
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(init.body as string)
    expect(body).toMatchObject({
      transcript: "hi",
      provider: "webspeech",
      conversation_id: "conv-pre",
      visualModel: "smart-x",
    })
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok-xyz")
  })

  it("omits conversation_id / visualModel / Authorization when none are set", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({ headers: { "Content-Type": "application/json" }, json: { reply: "ok" } }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("hi")
    })
    const init = fetchMock.mock.calls[0][1] as RequestInit
    const body = JSON.parse(init.body as string)
    expect(body.conversation_id).toBeUndefined()
    expect(body.visualModel).toBeUndefined()
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined()
  })

  it("ignores an empty / whitespace-only transcript", async () => {
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("   ")
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ── HTTP / network error branches ─────────────────────────────────────────────

describe("useSandyPipeline - error responses", () => {
  it("surfaces a server error body (detail + hint + reply) on a non-ok response", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        ok: false,
        status: 500,
        headers: { "Content-Type": "application/json" },
        json: { error: "boom", hint: "try later", reply: "sorry" },
      }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("hi")
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("boom - try later")
    expect(result.current.assistantText).toBe("sorry")
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("PIPELINE_ERR")
  })

  it("falls back to HTTP status when the error body is unparseable", async () => {
    fetchMock.mockResolvedValue(mockResponse({ ok: false, status: 503 }))
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("hi")
    })
    expect(result.current.error).toBe("HTTP 503")
  })

  it("surfaces a network error when fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"))
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("hi")
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("network down")
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("PIPELINE_NET_ERR")
  })

  it("silently ignores an aborted request without flagging an error", async () => {
    fetchMock.mockRejectedValue(new Error("The user aborted a request."))
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("hi")
    })
    expect(result.current.error).toBeNull()
    expect(result.current.state).toBe("thinking")
  })
})

// ── Hold-to-finish gesture ─────────────────────────────────────────────────────

describe("useSandyPipeline - hold-to-finish", () => {
  it("accumulates final fragments while holding instead of sending each one", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setHolding(true))
    // A second setHolding(true) is a no-op (already holding).
    act(() => result.current.setHolding(true))

    act(() => latestSR().onresult?.(srEvent([{ transcript: "part one", isFinal: true }])))
    act(() => latestSR().onresult?.(srEvent([{ transcript: "plus interim", isFinal: false }])))
    // Held final + interim are joined with a single separating space.
    expect(result.current.userText).toBe("part one plus interim")
    expect(fetchMock).not.toHaveBeenCalled()

    // Release flushes the assembled turn into the pipeline.
    await act(async () => {
      result.current.setHolding(false)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body.transcript).toBe("part one plus interim")
    const tags = result.current.eventsRef.current.map((e) => e.tag)
    expect(tags).toContain("HOLD_START")
    expect(tags).toContain("HOLD_END")
    expect(tags).toContain("SR_FINAL_HELD")
  })

  it("does not POST when hold is released with an empty buffer", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setHolding(true))
    await act(async () => {
      result.current.setHolding(false)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("ignores a release when not currently holding", () => {
    const { result } = renderPipeline("webspeech")
    act(() => result.current.setHolding(false))
    expect(result.current.eventsRef.current.map((e) => e.tag)).not.toContain("HOLD_END")
  })
})

// ── Mute / unmute ──────────────────────────────────────────────────────────────

describe("useSandyPipeline - mute", () => {
  it("mutes: stops SR, disables the mic track and flattens the meter", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setMuted(true))
    expect(latestSR().stop).toHaveBeenCalled()
    expect(micTracks[0].enabled).toBe(false)
    expect(result.current.telemetryRef.current.telemetry.micCapturing).toBe(false)
    expect(result.current.levelsRef.current.levels.micRms).toBe(0)
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("MUTE")
  })

  it("unmutes: re-enables the track and restarts SR", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setMuted(true))
    const rec = latestSR()
    rec.start.mockClear()
    act(() => result.current.setMuted(false))
    expect(micTracks[0].enabled).toBe(true)
    expect(rec.start).toHaveBeenCalled()
    expect(result.current.telemetryRef.current.telemetry.micCapturing).toBe(true)
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("UNMUTE")
  })

  it("is idempotent - setting the same mute value again does nothing", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setMuted(true))
    const rec = latestSR()
    rec.stop.mockClear()
    act(() => result.current.setMuted(true))
    expect(rec.stop).not.toHaveBeenCalled()
  })
})

// ── SR onend auto-restart + onerror ────────────────────────────────────────────

describe("useSandyPipeline - SR lifecycle handlers", () => {
  it("auto-restarts recognition on onend while live and unmuted", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    const rec = latestSR()
    rec.start.mockClear()
    act(() => rec.onend?.())
    expect(rec.start).toHaveBeenCalled()
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("SR_END")
  })

  it("does not auto-restart on onend while muted", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => result.current.setMuted(true))
    const rec = latestSR()
    rec.start.mockClear()
    act(() => rec.onend?.())
    expect(rec.start).not.toHaveBeenCalled()
  })

  it("ignores benign no-speech / aborted SR errors", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => latestSR().onerror?.({ error: "no-speech" }))
    expect(result.current.state).not.toBe("error")
    act(() => latestSR().onerror?.({ error: "aborted" }))
    expect(result.current.state).not.toBe("error")
  })

  it("surfaces a real SR error", async () => {
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    act(() => latestSR().onerror?.({ error: "network" }))
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("STT: network")
  })
})

// ── disconnect + clearVisual ────────────────────────────────────────────────────

describe("useSandyPipeline - disconnect", () => {
  it("tears down recognition, mic and playback, resets flags and goes idle", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: { "Content-Type": "application/json" },
        json: { reply: "hi", intent: "chat", visual: { format: "html", content: "<p/>" } },
      }),
    )
    const { result } = renderPipeline("webspeech")
    await doConnect(result)
    await act(async () => {
      latestSR().onresult?.(srEvent([{ transcript: "set a visual", isFinal: true }]))
    })
    expect(result.current.visual).not.toBeNull()

    const rec = latestSR()
    act(() => result.current.disconnect())
    expect(rec.stop).toHaveBeenCalled()
    expect(micTracks[0].stop).toHaveBeenCalled()
    expect(audioCtxClose).toHaveBeenCalled()
    expect(result.current.state).toBe("idle")
    expect(result.current.visual).toBeNull()
    expect(result.current.intent).toBeNull()
    expect(result.current.eventsRef.current.map((e) => e.tag)).toContain("DISCONNECT")
  })

  it("clearVisual drops the visual + meta without disconnecting", async () => {
    fetchMock.mockResolvedValue(
      mockResponse({
        headers: { "Content-Type": "application/json" },
        json: { reply: "hi", visual: { format: "markdown", content: "# t" }, visual_model: "m", visual_latency_ms: 5 },
      }),
    )
    const { result } = renderPipeline("webspeech")
    await act(async () => {
      await result.current.sendText("show markdown")
    })
    expect(result.current.visual).not.toBeNull()
    expect(result.current.visualMeta).not.toBeNull()
    act(() => result.current.clearVisual())
    expect(result.current.visual).toBeNull()
    expect(result.current.visualMeta).toBeNull()
  })
})
