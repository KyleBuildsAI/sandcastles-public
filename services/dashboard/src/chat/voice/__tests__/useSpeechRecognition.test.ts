/**
 * Coverage for the useSpeechRecognition hook.
 *
 * The hook wraps the Web Speech API behind a small state machine and falls back
 * to MediaRecorder + POST /v1/voice/transcribe when SpeechRecognition is absent.
 * jsdom ships none of those browser APIs, so we stub each one and capture the
 * handlers the hook registers (onstart/onresult/onend/onerror, ondataavailable/
 * onstop) then drive them by hand from inside act() to push the hook through
 * every state transition.
 *
 * Three capability worlds are exercised independently because capability is
 * detected once at mount (lazy useState):
 *   - native:      window.SpeechRecognition present
 *   - fallback:    no SR, but MediaRecorder + navigator.mediaDevices.getUserMedia
 *   - unsupported: none of the above
 *
 * The test lives in src/chat/voice/__tests__/, so the hook is "../useSpeechRecognition".
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { useSpeechRecognition, type UseSpeechRecognitionOpts } from "../useSpeechRecognition"

// ── Fake SpeechRecognition ───────────────────────────────────────────────────
//
// Records every constructed recognizer so a test can grab the latest instance,
// then fire its handlers to drive hook state.

interface FakeRecognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onstart: ((ev: Event) => unknown) | null
  onerror: ((ev: { error: string; message?: string }) => unknown) | null
  onresult: ((ev: { resultIndex: number; results: ArrayLike<unknown> }) => unknown) | null
  onend: ((ev: Event) => unknown) | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
}

let recognizers: FakeRecognition[] = []
let startThrows = false

function installSpeechRecognition(): void {
  const ctor = vi.fn(function (this: FakeRecognition) {
    this.lang = ""
    this.continuous = false
    this.interimResults = false
    this.maxAlternatives = 0
    this.onstart = null
    this.onerror = null
    this.onresult = null
    this.onend = null
    this.start = vi.fn(() => {
      if (startThrows) throw new Error("recognition already started")
    })
    this.stop = vi.fn()
    this.abort = vi.fn()
    recognizers.push(this)
  })
  vi.stubGlobal("SpeechRecognition", ctor)
}

function latestRecognizer(): FakeRecognition {
  if (recognizers.length === 0) throw new Error("no SpeechRecognition was constructed")
  return recognizers[recognizers.length - 1]
}

/** Build a results array shaped like the Web Speech API's SpeechRecognitionResultList. */
function resultList(
  items: Array<{ transcript: string; isFinal: boolean; confidence?: number; empty?: boolean }>,
) {
  const arr = items.map((it) =>
    it.empty
      ? ({ isFinal: it.isFinal } as unknown) // no index-0 → exercises the `?? ""` fallback
      : { isFinal: it.isFinal, 0: { transcript: it.transcript, confidence: it.confidence ?? 0.9 } },
  )
  return arr as unknown as ArrayLike<{ isFinal: boolean; 0: { transcript: string; confidence: number } }>
}

// ── Fake MediaRecorder ───────────────────────────────────────────────────────

interface FakeRecorder {
  stream: { getTracks: () => Array<{ stop: ReturnType<typeof vi.fn> }> }
  mimeType: string
  state: string
  ondataavailable: ((e: { data: { size: number } }) => void) | null
  onstop: (() => void | Promise<void>) | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
}

let recorders: FakeRecorder[] = []

function installMediaRecorder(): void {
  const ctor = vi.fn(function (this: FakeRecorder, stream: FakeRecorder["stream"]) {
    this.stream = stream
    this.mimeType = "audio/webm"
    this.state = "recording"
    this.ondataavailable = null
    this.onstop = null
    this.start = vi.fn()
    this.stop = vi.fn(() => {
      this.state = "inactive"
    })
    recorders.push(this)
  }) as unknown as typeof MediaRecorder & { isTypeSupported: (t: string) => boolean }
  ;(ctor as unknown as { isTypeSupported: (t: string) => boolean }).isTypeSupported = () => true
  vi.stubGlobal("MediaRecorder", ctor)
}

function latestRecorder(): FakeRecorder {
  if (recorders.length === 0) throw new Error("no MediaRecorder was constructed")
  return recorders[recorders.length - 1]
}

// ── navigator.mediaDevices.getUserMedia ──────────────────────────────────────

let trackStops: Array<ReturnType<typeof vi.fn>> = []

function fakeStream() {
  const stop = vi.fn()
  trackStops.push(stop)
  return { getTracks: () => [{ stop }] }
}

function installGetUserMedia(behavior: "resolve" | "reject", rejectErr?: unknown): void {
  const getUserMedia = vi.fn(async () => {
    if (behavior === "reject") throw rejectErr ?? new Error("Permission denied")
    return fakeStream()
  })
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  })
}

// ── Blob.arrayBuffer (jsdom Blob lacks it in some versions) ───────────────────

function ensureBlobArrayBuffer(): void {
  if (typeof Blob.prototype.arrayBuffer !== "function") {
    Blob.prototype.arrayBuffer = async function arrayBuffer() {
      return new ArrayBuffer(8)
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function makeOpts(over: Partial<UseSpeechRecognitionOpts> = {}): {
  opts: UseSpeechRecognitionOpts
  onResult: ReturnType<typeof vi.fn>
  onFinal: ReturnType<typeof vi.fn>
} {
  const onResult = vi.fn()
  const onFinal = vi.fn()
  return {
    opts: { language: "en-US", onResult, onFinal, ...over },
    onResult,
    onFinal,
  }
}

beforeEach(() => {
  recognizers = []
  recorders = []
  trackStops = []
  startThrows = false
  ensureBlobArrayBuffer()
  // Default: no SR / no MediaRecorder / no mediaDevices unless a test installs them.
  vi.unstubAllGlobals()
  // navigator.mediaDevices may have been defined; remove it for a clean slate.
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined })
  globalThis.fetch = vi.fn(async () => {
    throw new Error("fetch not mocked in this test")
  }) as unknown as typeof globalThis.fetch
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── capability detection ─────────────────────────────────────────────────────

describe("useSpeechRecognition - capability detection", () => {
  it("detects 'native' when SpeechRecognition exists", () => {
    installSpeechRecognition()
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(result.current.capability).toBe("native")
  })

  it("detects 'native' via the webkit-prefixed constructor", () => {
    vi.stubGlobal("webkitSpeechRecognition", vi.fn())
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(result.current.capability).toBe("native")
  })

  it("detects 'fallback' when only MediaRecorder + getUserMedia exist", () => {
    installMediaRecorder()
    installGetUserMedia("resolve")
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(result.current.capability).toBe("fallback")
  })

  it("detects 'unsupported' when nothing is available", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(result.current.capability).toBe("unsupported")
    // Initial state is clean.
    expect(result.current.listening).toBe(false)
    expect(result.current.interim).toBe("")
    expect(result.current.error).toBe(null)
    expect(result.current.transcribing).toBe(false)
  })
})

// ── unsupported branch ───────────────────────────────────────────────────────

describe("useSpeechRecognition - unsupported", () => {
  it("setting start surfaces the unsupported message and never constructs a recognizer", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))

    act(() => {
      result.current.start()
    })
    expect(result.current.error).toMatch(/not supported in this browser/i)
    expect(result.current.listening).toBe(false)
    expect(recognizers).toHaveLength(0)
  })

  it("stop is a no-op when unsupported", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(() => act(() => result.current.stop())).not.toThrow()
  })
})

// ── native path ──────────────────────────────────────────────────────────────

describe("useSpeechRecognition - native", () => {
  beforeEach(() => {
    installSpeechRecognition()
  })

  it("configures the recognizer and flips listening=true via onstart", () => {
    const { opts } = makeOpts({ language: "fr-FR" })
    const { result } = renderHook(() => useSpeechRecognition(opts))

    act(() => result.current.start())
    const r = latestRecognizer()
    expect(r.lang).toBe("fr-FR")
    expect(r.continuous).toBe(true)
    expect(r.interimResults).toBe(true)
    expect(r.maxAlternatives).toBe(1)
    expect(r.start).toHaveBeenCalledTimes(1)
    expect(result.current.listening).toBe(false)

    act(() => r.onstart?.(new Event("start")))
    expect(result.current.listening).toBe(true)
  })

  it("defaults the language to en-US when opts.language is empty", () => {
    const { opts } = makeOpts({ language: "" })
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    expect(latestRecognizer().lang).toBe("en-US")
  })

  it("accumulates final results, emits interim, and ignores missing transcripts", () => {
    const { opts, onResult } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => r.onstart?.(new Event("start")))

    // Final + interim in one event.
    act(() => {
      r.onresult?.({
        resultIndex: 0,
        results: resultList([
          { transcript: "hello", isFinal: true },
          { transcript: "wor", isFinal: false },
        ]),
      })
    })
    expect(result.current.interim).toBe("wor")
    // final result emitted, then interim result emitted.
    expect(onResult).toHaveBeenCalledWith({ text: "hello", isFinal: true })
    expect(onResult).toHaveBeenCalledWith({ text: "wor", isFinal: false })

    // A second final result with a missing index-0 entry → "" fallback, trimmed.
    act(() => {
      r.onresult?.({
        resultIndex: 0,
        results: resultList([{ transcript: "world", isFinal: true }, { transcript: "", isFinal: true, empty: true }]),
      })
    })
    expect(result.current.interim).toBe("")
    // finalText is accumulated: "hello" + " " + "world" then empty appends nothing.
    expect(onResult).toHaveBeenCalledWith({ text: "hello world", isFinal: true })
  })

  it("does not call onResult for an empty interim string", () => {
    const { opts, onResult } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => {
      r.onresult?.({ resultIndex: 0, results: resultList([{ transcript: "done", isFinal: true }]) })
    })
    // Exactly one onResult (the final), none for the empty interim.
    expect(onResult).toHaveBeenCalledTimes(1)
    expect(result.current.interim).toBe("")
  })

  it("on clean end, reports the trimmed final transcript via onFinal and clears state", () => {
    const { opts, onFinal } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => r.onstart?.(new Event("start")))
    act(() => {
      r.onresult?.({ resultIndex: 0, results: resultList([{ transcript: "ship it", isFinal: true }]) })
    })

    act(() => r.onend?.(new Event("end")))
    expect(result.current.listening).toBe(false)
    expect(result.current.interim).toBe("")
    expect(onFinal).toHaveBeenCalledWith("ship it")
  })

  it("does not call onFinal when the transcript is empty at end", () => {
    const { opts, onFinal } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => r.onend?.(new Event("end")))
    expect(onFinal).not.toHaveBeenCalled()
    expect(result.current.listening).toBe(false)
  })

  it("maps recognition errors to friendly messages and stops listening", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => r.onstart?.(new Event("start")))

    act(() => r.onerror?.({ error: "not-allowed" }))
    expect(result.current.error).toMatch(/Microphone permission denied/i)
    expect(result.current.listening).toBe(false)
  })

  it("stop() calls recognizer.stop and swallows a throwing stop", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    r.stop.mockImplementationOnce(() => {
      throw new Error("cannot stop")
    })
    expect(() => act(() => result.current.stop())).not.toThrow()
    expect(r.stop).toHaveBeenCalled()
  })

  it("stop() before any start is a no-op (no recognizer ref yet)", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(() => act(() => result.current.stop())).not.toThrow()
    expect(recognizers).toHaveLength(0)
  })

  it("surfaces an error when start() throws and resets listening", () => {
    startThrows = true
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    expect(result.current.error).toMatch(/already started/i)
    expect(result.current.listening).toBe(false)
  })

  it("guards against starting twice while already listening", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    act(() => latestRecognizer().onstart?.(new Event("start")))
    expect(result.current.listening).toBe(true)

    act(() => result.current.start())
    // No second recognizer constructed.
    expect(recognizers).toHaveLength(1)
  })

  it("reset clears interim and error", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    act(() => r.onerror?.({ error: "no-speech" }))
    expect(result.current.error).toMatch(/No speech detected/i)

    act(() => result.current.reset())
    expect(result.current.error).toBe(null)
    expect(result.current.interim).toBe("")
  })

  it("aborts the recognizer on unmount", () => {
    const { opts } = makeOpts()
    const { result, unmount } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    const r = latestRecognizer()
    unmount()
    expect(r.abort).toHaveBeenCalledTimes(1)
  })

  it("swallows a throwing abort during unmount cleanup", () => {
    const { opts } = makeOpts()
    const { result, unmount } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    latestRecognizer().abort.mockImplementationOnce(() => {
      throw new Error("abort failed")
    })
    expect(() => unmount()).not.toThrow()
  })

  it("errors when the constructor disappears between mount and start", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    // Remove the constructor so startNative's getSRConstructor() returns null.
    vi.stubGlobal("SpeechRecognition", undefined)
    act(() => result.current.start())
    expect(result.current.error).toMatch(/Speech recognition unavailable/i)
  })
})

// ── fallback path (MediaRecorder + transcribe) ───────────────────────────────

describe("useSpeechRecognition - fallback transcribe", () => {
  beforeEach(() => {
    installMediaRecorder()
    installGetUserMedia("resolve")
  })

  function jsonResponse(body: unknown, ok = true, status = 200) {
    return {
      ok,
      status,
      json: vi.fn(async () => body),
    } as unknown as Response
  }

  it("starts recording, sets listening, and POSTs the blob on a successful transcribe", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ text: "transcribed words" }))
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts, onResult, onFinal } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))

    await act(async () => {
      await result.current.start()
    })
    expect(result.current.listening).toBe(true)
    const mr = latestRecorder()
    expect(mr.start).toHaveBeenCalledTimes(1)

    // Feed a chunk, then stop → onstop fires the transcribe POST.
    act(() => mr.ondataavailable?.({ data: { size: 10 } }))
    // Zero-size chunk is ignored.
    act(() => mr.ondataavailable?.({ data: { size: 0 } }))

    act(() => result.current.stop())
    expect(mr.stop).toHaveBeenCalledTimes(1)

    await act(async () => {
      await mr.onstop?.()
    })

    expect(fetchMock).toHaveBeenCalledWith(
      "/v1/voice/transcribe",
      expect.objectContaining({ method: "POST", credentials: "include" }),
    )
    const callArgs = fetchMock.mock.calls[0][1] as RequestInit & { headers: Record<string, string> }
    expect(callArgs.headers["X-Language"]).toBe("en-US")
    expect(onResult).toHaveBeenCalledWith({ text: "transcribed words", isFinal: true })
    expect(onFinal).toHaveBeenCalledWith("transcribed words")
    expect(result.current.transcribing).toBe(false)
    expect(result.current.listening).toBe(false)
    // Tracks were stopped during onstop cleanup.
    expect(trackStops[0]).toHaveBeenCalled()
  })

  it("skips the fetch entirely when the recorded blob is empty", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ text: "nope" }))
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    // No chunks pushed → Blob size is 0.
    await act(async () => {
      await mr.onstop?.()
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.current.listening).toBe(false)
  })

  it("surfaces a structured {error,hint} payload from a 200 response", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "Transcription not configured", hint: "set OPENAI_API_KEY" }),
    )
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    expect(result.current.error).toBe("Transcription not configured - set OPENAI_API_KEY")
    expect(result.current.transcribing).toBe(false)
  })

  it("throws a friendly error (with hint) when the server responds non-OK", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "Bad audio", hint: "use webm" }, false, 422),
    )
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    expect(result.current.error).toBe("Bad audio - use webm")
  })

  it("falls back to an HTTP-status error when a non-OK response has no JSON body", async () => {
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: false,
          status: 500,
          json: vi.fn(async () => {
            throw new Error("not json")
          }),
        }) as unknown as Response,
    )
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    expect(result.current.error).toBe("HTTP 500")
  })

  it("catches a thrown fetch (network failure) and surfaces its message", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("connection refused")
    })
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    expect(result.current.error).toBe("connection refused")
    expect(result.current.transcribing).toBe(false)
    expect(result.current.listening).toBe(false)
  })

  it("ignores a missing-text / missing-error payload without setting an error", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}))
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts, onFinal } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    expect(result.current.error).toBe(null)
    expect(onFinal).not.toHaveBeenCalled()
  })

  it("uses the recorder mimeType for the Content-Type and blob type", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ text: "ok" }))
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    mr.mimeType = "audio/ogg"
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    await act(async () => {
      await mr.onstop?.()
    })
    const headers = (fetchMock.mock.calls[0][1] as RequestInit & { headers: Record<string, string> }).headers
    expect(headers["Content-Type"]).toBe("audio/ogg")
  })

  it("maps a getUserMedia rejection to the permission-denied friendly error", async () => {
    installGetUserMedia("reject", new Error("user blocked mic"))
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    expect(result.current.error).toMatch(/Microphone permission denied/i)
    expect(result.current.listening).toBe(false)
    expect(recorders).toHaveLength(0)
  })

  it("handles a non-Error getUserMedia rejection", async () => {
    installGetUserMedia("reject", "string failure")
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    expect(result.current.error).toMatch(/Microphone permission denied/i)
  })

  it("stop() is a no-op when the recorder is already inactive", async () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    mr.state = "inactive"
    act(() => result.current.stop())
    expect(mr.stop).not.toHaveBeenCalled()
  })

  it("stop() is a no-op when no recorder exists yet", () => {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    expect(() => act(() => result.current.stop())).not.toThrow()
    expect(recorders).toHaveLength(0)
  })

  it("does not start a second recording while transcribing is in flight", async () => {
    // A pending fetch keeps transcribing=true so the start() guard trips.
    let resolveFetch: (v: Response) => void = () => {}
    const fetchMock = vi.fn(
      () => new Promise<Response>((res) => { resolveFetch = res }),
    )
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch

    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    act(() => mr.ondataavailable?.({ data: { size: 5 } }))
    // Fire onstop but do not await - fetch is pending → transcribing flips true.
    let onstopPromise: Promise<unknown> | void
    act(() => {
      onstopPromise = mr.onstop?.()
    })
    await waitFor(() => expect(result.current.transcribing).toBe(true))

    // start() while transcribing → guarded, no new recorder.
    act(() => result.current.start())
    expect(recorders).toHaveLength(1)

    // Resolve the in-flight fetch to flush state.
    await act(async () => {
      resolveFetch(jsonResponse({ text: "late" }))
      await onstopPromise
    })
    expect(result.current.transcribing).toBe(false)
  })

  it("stops a live recorder on unmount", async () => {
    const { opts } = makeOpts()
    const { result, unmount } = renderHook(() => useSpeechRecognition(opts))
    await act(async () => {
      await result.current.start()
    })
    const mr = latestRecorder()
    unmount()
    expect(mr.stop).toHaveBeenCalled()
    // Stream tracks stopped during unmount cleanup.
    expect(trackStops[0]).toHaveBeenCalled()
  })
})

// ── friendlyError coverage via the native onerror handler ────────────────────

describe("useSpeechRecognition - friendlyError mapping", () => {
  beforeEach(() => {
    installSpeechRecognition()
  })

  function errorFor(code: string, message?: string): string {
    const { opts } = makeOpts()
    const { result } = renderHook(() => useSpeechRecognition(opts))
    act(() => result.current.start())
    act(() => latestRecognizer().onerror?.({ error: code, message }))
    return result.current.error ?? ""
  }

  it("maps service-not-allowed to the permission message", () => {
    expect(errorFor("service-not-allowed")).toMatch(/Microphone permission denied/i)
  })

  it("maps audio-capture to 'No microphone detected.'", () => {
    expect(errorFor("audio-capture")).toBe("No microphone detected.")
  })

  it("maps network to the connection message", () => {
    expect(errorFor("network")).toMatch(/Network error during recognition/i)
  })

  it("maps aborted to the canceled message", () => {
    expect(errorFor("aborted")).toBe("Recording was canceled.")
  })

  it("formats an unknown code with its message when one is present", () => {
    expect(errorFor("weird-code", "boom")).toBe("weird-code: boom")
  })

  it("formats an unknown code without a message", () => {
    expect(errorFor("weird-code")).toBe("Recognition error: weird-code")
  })
})
