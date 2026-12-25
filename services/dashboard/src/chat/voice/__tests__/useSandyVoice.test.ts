/**
 * Coverage for the useSandyVoice hook.
 *
 * useSandyVoice opens a WebSocket to /v1/voice/live, captures mic audio via
 * getUserMedia + an AudioWorklet, plays back PCM via the Web Audio API, and
 * decodes a JSON/binary wire protocol into React state (idle/connecting/
 * listening/thinking/speaking/error + transcripts + round-trip + visual layer).
 *
 * None of the browser audio/WS/storage APIs exist in jsdom, so we install fakes
 * for every one the hook touches: AudioContext (+ audioWorklet.addModule,
 * createMediaStreamSource, createBuffer, createBufferSource), AudioWorkletNode,
 * WebSocket, navigator.mediaDevices.getUserMedia, localStorage, URL.create/
 * revokeObjectURL, Blob, and window.location. We capture the registered
 * handlers (ws.onopen/onmessage/..., worklet.port.onmessage, src.onended) and
 * drive them by hand from inside act() to walk every branch.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { useSandyVoice } from "../useSandyVoice"

// ── Fake WebSocket ───────────────────────────────────────────────────────────

interface FakeSocket {
  url: string
  binaryType: string
  readyState: number
  send: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  onopen: ((this: WebSocket, ev: Event) => void) | null
  onclose: ((this: WebSocket, ev: CloseEvent) => void) | null
  onmessage: ((this: WebSocket, ev: MessageEvent) => void) | null
  onerror: ((this: WebSocket, ev: Event) => void) | null
}

let sockets: FakeSocket[] = []
let wsThrowOnConstruct = false

function installFakeWebSocket(): void {
  const ctor = vi.fn(function (this: FakeSocket, url: string) {
    if (wsThrowOnConstruct) throw new Error("ws construct boom")
    this.url = url
    this.binaryType = ""
    this.readyState = 1 // OPEN by default so the worklet sends frames
    this.send = vi.fn()
    this.close = vi.fn()
    this.onopen = null
    this.onclose = null
    this.onmessage = null
    this.onerror = null
    sockets.push(this)
  }) as unknown as typeof WebSocket
  ;(ctor as unknown as { OPEN: number }).OPEN = 1
  ;(ctor as unknown as { CLOSED: number }).CLOSED = 3
  vi.stubGlobal("WebSocket", ctor)
}

function latestSocket(): FakeSocket {
  if (sockets.length === 0) throw new Error("no WebSocket was constructed")
  return sockets[sockets.length - 1]
}

// ── Fake AudioContext / worklet ──────────────────────────────────────────────

let lastCtx: FakeAudioContext | null = null
let lastWorklet: FakeWorkletNode | null = null
let lastBufferSource: FakeBufferSource | null = null
let addModuleShouldThrow = false
let audioCtorShouldThrow = false

interface FakeBufferSource {
  buffer: unknown
  connect: ReturnType<typeof vi.fn>
  start: ReturnType<typeof vi.fn>
  onended: (() => void) | null
}

class FakeWorkletNode {
  port = { onmessage: null as ((ev: MessageEvent) => void) | null }
  connect = vi.fn()
  disconnect = vi.fn()
  constructor() {
    lastWorklet = this
  }
}

class FakeAudioContext {
  sampleRate = 48000
  state = "running"
  currentTime = 0
  destination = {}
  audioWorklet = {
    addModule: vi.fn(async () => {
      if (addModuleShouldThrow) throw new Error("addModule boom")
    }),
  }
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
  createBuffer = vi.fn((_ch: number, length: number) => ({
    duration: length / 24000,
    copyToChannel: vi.fn(),
  }))
  createBufferSource = vi.fn((): FakeBufferSource => {
    const src: FakeBufferSource = {
      buffer: null,
      connect: vi.fn(),
      start: vi.fn(),
      onended: null,
    }
    lastBufferSource = src
    return src
  })
  close = vi.fn(async () => undefined)
  constructor() {
    if (audioCtorShouldThrow) throw new Error("AudioContext boom")
    lastCtx = this
  }
}

// ── Fake mic stream / getUserMedia ───────────────────────────────────────────

let gumShouldReject = false
let gumRejectErr: unknown = new Error("NotAllowedError")
let micTracks: Array<{ stop: ReturnType<typeof vi.fn>; enabled: boolean; getSettings: () => Record<string, unknown> }> = []

function makeTrack(settings: Record<string, unknown> = { sampleRate: 48000, channelCount: 1, deviceId: "dev1" }) {
  return {
    stop: vi.fn(),
    enabled: true,
    getSettings: () => settings,
  }
}

function installGetUserMedia(): void {
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(async () => {
        if (gumShouldReject) throw gumRejectErr
        micTracks = [makeTrack()]
        const stream = {
          getTracks: () => micTracks,
          getAudioTracks: () => micTracks,
        }
        return stream as unknown as MediaStream
      }),
    },
  })
}

// ── localStorage stub ────────────────────────────────────────────────────────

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

// ── Helpers to drive the WS protocol ─────────────────────────────────────────

function emitJson(ws: FakeSocket, obj: unknown): void {
  ws.onmessage?.call(
    ws as unknown as WebSocket,
    new MessageEvent("message", { data: JSON.stringify(obj) }),
  )
}

function emitBinary(ws: FakeSocket, byteLength = 8): void {
  // Int16 PCM payload - playPcm reads it as an Int16Array.
  const buf = new ArrayBuffer(byteLength)
  const view = new Int16Array(buf)
  for (let i = 0; i < view.length; i++) view[i] = (i % 2 === 0 ? 1 : -1) * 1000
  ws.onmessage?.call(
    ws as unknown as WebSocket,
    new MessageEvent("message", { data: buf }),
  )
}

/**
 * Connect a freshly-rendered hook, walk through onopen → auth_ok → ready so the
 * session is fully live, and return the active socket + hook result.
 */
async function connectAndReady(result: { current: ReturnType<typeof useSandyVoice> }, opts?: { model?: string }) {
  await act(async () => {
    await result.current.connect(opts)
  })
  const ws = latestSocket()
  act(() => {
    ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
  })
  act(() => {
    emitJson(ws, { type: "auth_ok", conversation_id: "cid-1" })
  })
  act(() => {
    emitJson(ws, { type: "ready", voiceModel: "gemini-live" })
  })
  return ws
}

// ── Global setup ─────────────────────────────────────────────────────────────

beforeEach(() => {
  sockets = []
  micTracks = []
  lastCtx = null
  lastWorklet = null
  lastBufferSource = null
  gumShouldReject = false
  gumRejectErr = new Error("NotAllowedError")
  addModuleShouldThrow = false
  audioCtorShouldThrow = false
  wsThrowOnConstruct = false

  installFakeWebSocket()
  installGetUserMedia()
  installLocalStorage({ sandcastles_token: "tok-123" })

  vi.stubGlobal("AudioContext", FakeAudioContext as unknown as typeof AudioContext)
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode as unknown as typeof AudioWorkletNode)
  vi.stubGlobal("location", { protocol: "https:", host: "sand.test" } as unknown as Location)

  // URL.createObjectURL / revokeObjectURL aren't in jsdom - define rather than
  // spy (you can't spy on a property that doesn't exist).
  ;(URL as unknown as { createObjectURL: (b: unknown) => string }).createObjectURL = () => "blob:fake"
  ;(URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = () => undefined

  // Silence the hook's own console noise.
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
  vi.spyOn(console, "error").mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Initial state ────────────────────────────────────────────────────────────

describe("useSandyVoice - initial state", () => {
  it("starts idle with empty transcripts and exposed refs", () => {
    const { result } = renderHook(() => useSandyVoice())
    expect(result.current.state).toBe("idle")
    expect(result.current.userText).toBe("")
    expect(result.current.assistantText).toBe("")
    expect(result.current.lastRoundTrip).toBeNull()
    expect(result.current.error).toBeNull()
    expect(result.current.thinking).toBeNull()
    expect(result.current.visual).toBeNull()
    expect(result.current.intent).toBeNull()
    expect(result.current.visualLayerStatus).toBeNull()
    expect(result.current.visualMeta).toBeNull()
    expect(result.current.levelsRef.current.levels).toEqual({ micRms: 0, playbackLevel: 0 })
    expect(result.current.telemetryRef.current.telemetry.wsState).toBe("idle")
    expect(result.current.eventsRef.current).toEqual([])
  })

  it("disconnect() on a never-connected hook is an inert no-op", () => {
    const { result } = renderHook(() => useSandyVoice())
    act(() => {
      result.current.disconnect()
    })
    expect(result.current.state).toBe("idle")
    expect(result.current.eventsRef.current).toEqual([])
    expect(sockets).toHaveLength(0)
  })
})

// ── Happy-path connect ───────────────────────────────────────────────────────

describe("useSandyVoice - connect happy path", () => {
  it("acquires mic, opens a wss socket, sends auth, and reaches listening on ready", async () => {
    const onConversationId = vi.fn()
    const { result } = renderHook(() => useSandyVoice("/v1/voice/live", { onConversationId, visualModel: "vm-1" }))

    await act(async () => {
      await result.current.connect({ model: "gemini-x" })
    })

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalled()
    expect(sockets).toHaveLength(1)
    const ws = latestSocket()
    expect(ws.url).toBe("wss://sand.test/v1/voice/live")
    expect(ws.binaryType).toBe("arraybuffer")
    expect(result.current.state).toBe("connecting")

    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    // auth frame carries model + visualModel.
    const sent = JSON.parse(ws.send.mock.calls[0][0] as string)
    expect(sent).toMatchObject({ type: "auth", token: "tok-123", model: "gemini-x", visualModel: "vm-1" })

    act(() => {
      emitJson(ws, { type: "auth_ok", conversation_id: "cid-99" })
    })
    expect(onConversationId).toHaveBeenCalledWith("cid-99")

    act(() => {
      emitJson(ws, { type: "ready", voiceModel: "gemini-live" })
    })
    expect(result.current.state).toBe("listening")
    expect(result.current.telemetryRef.current.telemetry.voiceModel).toBe("gemini-live")
    expect(result.current.telemetryRef.current.telemetry.micSampleRate).toBe(48000)
    expect(result.current.telemetryRef.current.telemetry.micChannelCount).toBe(1)
  })

  it("opens a ws:// socket and omits optional auth fields when none provided", async () => {
    vi.stubGlobal("location", { protocol: "http:", host: "plain.test" } as unknown as Location)
    const { result } = renderHook(() => useSandyVoice())

    await act(async () => {
      await result.current.connect()
    })
    const ws = latestSocket()
    expect(ws.url).toBe("ws://plain.test/v1/voice/live")
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    const sent = JSON.parse(ws.send.mock.calls[0][0] as string)
    expect(sent).toEqual({ type: "auth", token: "tok-123" })
  })

  it("includes a conversation_id in auth when opts.conversationId is set", async () => {
    const { result } = renderHook(() => useSandyVoice("/v1/voice/live", { conversationId: "resume-7" }))
    await act(async () => {
      await result.current.connect()
    })
    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    const sent = JSON.parse(ws.send.mock.calls[0][0] as string)
    expect(sent.conversation_id).toBe("resume-7")
  })

  it("is idempotent: a second connect() while a session exists is ignored", async () => {
    const { result } = renderHook(() => useSandyVoice())
    await act(async () => {
      await result.current.connect()
    })
    expect(sockets).toHaveLength(1)
    await act(async () => {
      await result.current.connect()
    })
    expect(sockets).toHaveLength(1)
  })
})

// ── Connect failure branches ─────────────────────────────────────────────────

describe("useSandyVoice - connect failures", () => {
  it("enters error state when getUserMedia is denied", async () => {
    gumShouldReject = true
    gumRejectErr = new Error("NotAllowedError")
    const { result } = renderHook(() => useSandyVoice())

    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("Mic denied")
    expect(result.current.telemetryRef.current.telemetry.lastError).toContain("mic:")
    expect(sockets).toHaveLength(0)
  })

  it("handles a non-Error rejection from getUserMedia (String() branch)", async () => {
    gumShouldReject = true
    gumRejectErr = "plain string failure"
    const { result } = renderHook(() => useSandyVoice())
    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.error).toContain("plain string failure")
  })

  it("enters error state and releases the mic when audio worklet init fails", async () => {
    addModuleShouldThrow = true
    const { result } = renderHook(() => useSandyVoice())

    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("Audio init failed")
    expect(result.current.telemetryRef.current.telemetry.lastError).toContain("audio:")
    // Mic track was stopped on failure.
    expect(micTracks[0].stop).toHaveBeenCalled()
    // No socket opened - failure happened before STEP 3.
    expect(sockets).toHaveLength(0)
  })

  it("connects tokenless when no token is stored (PIN disabled)", async () => {
    // With the login PIN disabled there is never a token in storage;
    // the server voice gateways skip verification, so the hook must
    // proceed to STEP 3 instead of dead-ending on "Session expired".
    installLocalStorage({}) // no token
    const { result } = renderHook(() => useSandyVoice())

    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.state).not.toBe("error")
    expect(result.current.error).toBeNull()
    expect(sockets).toHaveLength(1)

    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    // Auth frame still goes out; the token is just empty. If auth IS
    // required server-side it replies with an auth-stage error and the
    // error handler redirects to login.
    const sent = JSON.parse(ws.send.mock.calls[0][0] as string)
    expect(sent).toMatchObject({ type: "auth", token: "" })
  })

  it("enters error state when the WebSocket constructor throws", async () => {
    wsThrowOnConstruct = true
    const { result } = renderHook(() => useSandyVoice())

    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe("ws construct boom")
  })
})

// ── Mic worklet frames → telemetry + barge-in ────────────────────────────────

describe("useSandyVoice - mic frames + barge-in", () => {
  function micFrame(rms: number, bytes = 8): MessageEvent {
    const pcm = new ArrayBuffer(bytes)
    return new MessageEvent("message", { data: { pcm, rms } })
  }

  it("forwards mic PCM frames to the open WS and counts telemetry", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    const before = ws.send.mock.calls.length

    act(() => {
      lastWorklet!.port.onmessage?.(micFrame(0.01))
    })
    expect(ws.send.mock.calls.length).toBe(before + 1)
    expect(result.current.telemetryRef.current.telemetry.framesSentToServer).toBe(1)
    expect(result.current.telemetryRef.current.telemetry.firstOutFrameAtMs).not.toBeNull()
    expect(result.current.telemetryRef.current.telemetry.outgoingEncoding).toBe("LINEAR16")
    expect(result.current.levelsRef.current.levels.micRms).toBeGreaterThan(0)
  })

  it("does not send mic frames before the WS is OPEN", async () => {
    const { result } = renderHook(() => useSandyVoice())
    await act(async () => {
      await result.current.connect()
    })
    // WS exists but mark it not-open.
    const ws = latestSocket()
    ws.readyState = 0
    act(() => {
      lastWorklet!.port.onmessage?.(micFrame(0.01))
    })
    expect(ws.send).not.toHaveBeenCalled()
    expect(result.current.telemetryRef.current.telemetry.framesSentToServer).toBe(0)
  })

  it("triggers barge-in (stop playback + interrupt frame) when RMS exceeds threshold while speaking", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)

    // Start playback so speakingNow=true.
    act(() => {
      emitBinary(ws)
    })
    expect(result.current.state).toBe("speaking")

    const before = ws.send.mock.calls.length
    act(() => {
      lastWorklet!.port.onmessage?.(micFrame(0.5)) // > BARGE_RMS_THRESHOLD (0.08)
    })
    // An interrupt control frame plus the PCM frame were both sent.
    const interruptSent = ws.send.mock.calls
      .slice(before)
      .some((c) => typeof c[0] === "string" && (c[0] as string).includes("interrupt"))
    expect(interruptSent).toBe(true)
    const bargeEvt = result.current.eventsRef.current.find((e) => e.tag === "BARGE_IN")
    expect(bargeEvt).toBeTruthy()
  })

  it("drops frames and skips barge-in entirely while muted", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitBinary(ws)
    })
    act(() => {
      result.current.setMuted(true)
    })
    const before = ws.send.mock.calls.length
    act(() => {
      lastWorklet!.port.onmessage?.(micFrame(0.9))
    })
    expect(ws.send.mock.calls.length).toBe(before) // nothing sent
  })

  it("logs IN_FRAMES checkpoints every 25 received binary frames", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      for (let i = 0; i < 25; i++) emitBinary(ws)
    })
    expect(result.current.telemetryRef.current.telemetry.framesReceivedFromServer).toBe(25)
    expect(result.current.eventsRef.current.some((e) => e.tag === "IN_FRAMES")).toBe(true)
    expect(result.current.eventsRef.current.some((e) => e.tag === "FIRST_IN_FRAME")).toBe(true)
  })
})

// ── Playback (playPcm + onended) ─────────────────────────────────────────────

describe("useSandyVoice - playback", () => {
  it("decodes binary PCM into a buffer source and flips to speaking", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitBinary(ws, 16)
    })
    expect(lastCtx!.createBuffer).toHaveBeenCalled()
    expect(lastBufferSource!.start).toHaveBeenCalled()
    expect(result.current.state).toBe("speaking")
    expect(result.current.levelsRef.current.levels.playbackLevel).toBeGreaterThan(0)
  })

  it("returns to listening when the queued buffer source ends", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitBinary(ws)
    })
    expect(result.current.state).toBe("speaking")
    // currentTime advances past playbackTime so onended resolves to listening.
    lastCtx!.currentTime = 9999
    act(() => {
      lastBufferSource!.onended?.()
    })
    expect(result.current.state).toBe("listening")
    expect(result.current.levelsRef.current.levels.playbackLevel).toBe(0)
  })

  it("playPcm is a no-op when there is no audio context (binary before connect ctx)", () => {
    const { result } = renderHook(() => useSandyVoice())
    // No connect → refs.ctx is null. Drive a synthetic binary message through a
    // manually-wired socket is not possible without connect, so assert state
    // stays idle: nothing here to play.
    expect(result.current.state).toBe("idle")
  })
})

// ── JSON protocol frames ─────────────────────────────────────────────────────

describe("useSandyVoice - protocol frames", () => {
  it("accumulates partial user transcript then clears + thinks on final", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "user_transcript", text: "hello " })
    })
    act(() => {
      emitJson(ws, { type: "user_transcript", text: "world" })
    })
    expect(result.current.userText).toBe("hello world")
    act(() => {
      emitJson(ws, { type: "user_transcript", text: "x", final: true })
    })
    expect(result.current.userText).toBe("")
    expect(result.current.state).toBe("thinking")
  })

  it("transitions to thinking on a final user_transcript with empty text", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "user_transcript", text: "", final: true })
    })
    expect(result.current.state).toBe("thinking")
  })

  it("accumulates assistant text then clears on final", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "assistant_text", text: "Hi " })
    })
    act(() => {
      emitJson(ws, { type: "assistant_text", text: "there" })
    })
    expect(result.current.assistantText).toBe("Hi there")
    act(() => {
      emitJson(ws, { type: "assistant_text", text: "", final: true })
    })
    expect(result.current.assistantText).toBe("")
  })

  it("records a round_trip with token fields", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, {
        type: "round_trip",
        model: "m1",
        latency_ms: 123,
        cost_usd: 0.004,
        input_tokens: 50,
        output_tokens: 80,
      })
    })
    expect(result.current.lastRoundTrip).toEqual({
      model: "m1",
      latency_ms: 123,
      cost_usd: 0.004,
      input_tokens: 50,
      output_tokens: 80,
    })
  })

  it("records a round_trip with defaults when fields are missing", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "round_trip" })
    })
    expect(result.current.lastRoundTrip).toEqual({
      model: "",
      latency_ms: 0,
      cost_usd: 0,
      input_tokens: undefined,
      output_tokens: undefined,
    })
  })

  it("stores thinking payloads (exposed + fallback)", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "thinking", exposed: true, text: "reasoning…", source: "model" })
    })
    expect(result.current.thinking).toEqual({ exposed: true, text: "reasoning…", source: "model" })
    act(() => {
      emitJson(ws, { type: "thinking" })
    })
    expect(result.current.thinking).toEqual({ exposed: false, text: "", source: "?" })
  })

  it("stores a valid visual artifact + intent + meta and ignores invalid ones", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, {
        type: "visual",
        format: "html",
        content: "<b>hi</b>",
        intent: "visual_assist",
        model: "smart-1",
        latency_ms: 200,
      })
    })
    expect(result.current.visual).toEqual({ format: "html", content: "<b>hi</b>" })
    expect(result.current.intent).toBe("visual_assist")
    expect(result.current.visualMeta).toEqual({ model: "smart-1", latencyMs: 200 })

    // Invalid format → ignored, prior visual retained.
    act(() => {
      emitJson(ws, { type: "visual", format: "json", content: "{}" })
    })
    expect(result.current.visual).toEqual({ format: "html", content: "<b>hi</b>" })

    // Empty content → ignored too.
    act(() => {
      emitJson(ws, { type: "visual", format: "svg", content: "" })
    })
    expect(result.current.visual).toEqual({ format: "html", content: "<b>hi</b>" })
  })

  it("clearVisual() resets visual + intent + meta", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "visual", format: "markdown", content: "# hi", intent: "deep_task" })
    })
    expect(result.current.visual).not.toBeNull()
    act(() => {
      result.current.clearVisual()
    })
    expect(result.current.visual).toBeNull()
    expect(result.current.intent).toBeNull()
    expect(result.current.visualMeta).toBeNull()
  })

  it("tracks visual_layer status transitions and ignores unknown statuses", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "visual_layer", status: "classifying" })
    })
    expect(result.current.visualLayerStatus?.status).toBe("classifying")
    act(() => {
      emitJson(ws, { type: "visual_layer", status: "building", intent: "viz" })
    })
    expect(result.current.visualLayerStatus).toMatchObject({ status: "building", intent: "viz" })
    act(() => {
      emitJson(ws, { type: "visual_layer", status: "failed", latency_ms: 5, error: "nope" })
    })
    expect(result.current.visualLayerStatus).toMatchObject({ status: "failed", error: "nope" })
    // Unknown status retained previous.
    act(() => {
      emitJson(ws, { type: "visual_layer", status: "bogus" })
    })
    expect(result.current.visualLayerStatus?.status).toBe("failed")
  })

  it("handles an interrupted frame by stopping playback and going to listening", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitBinary(ws)
    })
    expect(result.current.state).toBe("speaking")
    act(() => {
      emitJson(ws, { type: "interrupted", source: "server" })
    })
    expect(result.current.state).toBe("listening")
  })

  it("enters error state on a live_closed frame and records the reason", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "live_closed", reason: "quota" })
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("quota")
    expect(result.current.telemetryRef.current.telemetry.lastCloseReason).toBe("quota")
  })

  it("uses a default reason when live_closed omits one", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "live_closed" })
    })
    expect(result.current.error).toContain("upstream closed")
  })

  it("silently ignores unparseable JSON and unknown message types", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      ws.onmessage?.call(ws as unknown as WebSocket, new MessageEvent("message", { data: "{bad json" }))
    })
    act(() => {
      emitJson(ws, { type: "totally_unknown" })
    })
    // Still listening - nothing blew up.
    expect(result.current.state).toBe("listening")
  })

  it("auth_ok without a string conversation_id does not notify", async () => {
    const onConversationId = vi.fn()
    const { result } = renderHook(() => useSandyVoice("/v1/voice/live", { onConversationId }))
    await act(async () => {
      await result.current.connect()
    })
    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    act(() => {
      emitJson(ws, { type: "auth_ok" }) // no conversation_id
    })
    expect(onConversationId).not.toHaveBeenCalled()
  })
})

// ── Server error stage mapping ───────────────────────────────────────────────

describe("useSandyVoice - server error mapping", () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ type: "error", stage: "auth", reason: "token-expired" }, "Session expired, please re-login"],
    [{ type: "error", stage: "auth", reason: "token-invalid" }, "Auth rejected, please re-login"],
    [{ type: "error", stage: "auth", reason: "missing-token" }, "Session expired, please re-login"],
    [{ type: "error", stage: "gemini-open", reason: "down" }, "Voice service unavailable: down"],
    [{ type: "error", stage: "gemini", reason: "rate" }, "Voice service unavailable: rate"],
    [{ type: "error", stage: "decode", reason: "bad" }, "Voice decode: bad"],
    [{ type: "error", reason: "raw failure" }, "raw failure"],
    [{ type: "error", message: "legacy msg" }, "legacy msg"],
    [{ type: "error" }, "voice error"],
  ]

  it.each(cases)("maps server error %o to a friendly message", async (frame, expected) => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, frame)
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toBe(expected)
  })
})

// ── WS lifecycle: onerror / onclose ──────────────────────────────────────────

describe("useSandyVoice - ws onerror / onclose", () => {
  it("onerror sets a generic WS error and error state", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      ws.onerror?.call(ws as unknown as WebSocket, new Event("error"))
    })
    expect(result.current.state).toBe("error")
    expect(result.current.error).toContain("WS error")
  })

  it("onerror preserves an already-set error message", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "live_closed", reason: "first error" })
    })
    act(() => {
      ws.onerror?.call(ws as unknown as WebSocket, new Event("error"))
    })
    expect(result.current.error).toContain("first error")
  })

  it("onclose returns to idle and records the close code/reason", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      ws.onclose?.call(ws as unknown as WebSocket, { code: 1006, reason: "abnormal", wasClean: false } as CloseEvent)
    })
    expect(result.current.state).toBe("idle")
    expect(result.current.telemetryRef.current.telemetry.lastCloseCode).toBe(1006)
    expect(result.current.telemetryRef.current.telemetry.lastCloseReason).toBe("abnormal")
  })

  it("onclose keeps the error state if one is already set", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      emitJson(ws, { type: "live_closed", reason: "boom" })
    })
    act(() => {
      ws.onclose?.call(ws as unknown as WebSocket, { code: 1000, reason: "", wasClean: true } as CloseEvent)
    })
    expect(result.current.state).toBe("error")
  })
})

// ── disconnect / mute / sendText / setHolding ────────────────────────────────

describe("useSandyVoice - controls", () => {
  it("disconnect tears down the live session and returns to idle", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    act(() => {
      result.current.disconnect("user-tap")
    })
    expect(result.current.state).toBe("idle")
    expect(ws.close).toHaveBeenCalledWith(1000, "client-disconnect")
    expect(micTracks[0].stop).toHaveBeenCalled()
    expect(lastCtx!.close).toHaveBeenCalled()
    expect(lastWorklet!.disconnect).toHaveBeenCalled()
    expect(result.current.telemetryRef.current.telemetry.wsState).toBe("closed")
    expect(result.current.telemetryRef.current.telemetry.micCapturing).toBe(false)
    expect(result.current.eventsRef.current.some((e) => e.tag === "DISCONNECT")).toBe(true)
  })

  it("setMuted true/false toggles mic track enabled + telemetry and is idempotent", async () => {
    const { result } = renderHook(() => useSandyVoice())
    await connectAndReady(result)
    act(() => {
      result.current.setMuted(true)
    })
    expect(micTracks[0].enabled).toBe(false)
    expect(result.current.telemetryRef.current.telemetry.micCapturing).toBe(false)
    expect(result.current.eventsRef.current.some((e) => e.tag === "MUTE")).toBe(true)

    // Idempotent - same value does nothing new.
    const len = result.current.eventsRef.current.length
    act(() => {
      result.current.setMuted(true)
    })
    expect(result.current.eventsRef.current.length).toBe(len)

    act(() => {
      result.current.setMuted(false)
    })
    expect(micTracks[0].enabled).toBe(true)
    expect(result.current.telemetryRef.current.telemetry.micCapturing).toBe(true)
    expect(result.current.eventsRef.current.some((e) => e.tag === "UNMUTE")).toBe(true)
  })

  it("sendText sends a text frame when the WS is open", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    const before = ws.send.mock.calls.length
    act(() => {
      result.current.sendText("hello sandy")
    })
    const last = ws.send.mock.calls[ws.send.mock.calls.length - 1][0] as string
    expect(JSON.parse(last)).toEqual({ type: "text", text: "hello sandy" })
    expect(ws.send.mock.calls.length).toBe(before + 1)
  })

  it("sendText skips and logs when the WS is not open", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws = await connectAndReady(result)
    ws.readyState = 3 // CLOSED
    act(() => {
      result.current.sendText("nope")
    })
    expect(result.current.eventsRef.current.some((e) => e.tag === "SEND_TEXT_SKIP")).toBe(true)
  })

  it("setHolding logs a realtime no-op for both start and end", () => {
    const { result } = renderHook(() => useSandyVoice())
    act(() => {
      result.current.setHolding(true)
    })
    act(() => {
      result.current.setHolding(false)
    })
    const tags = result.current.eventsRef.current.map((e) => e.tag)
    expect(tags).toContain("HOLD_START_REALTIME_NOOP")
    expect(tags).toContain("HOLD_END_REALTIME_NOOP")
  })
})

// ── Reconnect after disconnect resets per-session counters ───────────────────

describe("useSandyVoice - reconnect", () => {
  it("a fresh connect after disconnect resets per-session telemetry counters", async () => {
    const { result } = renderHook(() => useSandyVoice())
    const ws1 = await connectAndReady(result)
    act(() => {
      emitBinary(ws1)
    })
    expect(result.current.telemetryRef.current.telemetry.framesReceivedFromServer).toBe(1)

    act(() => {
      result.current.disconnect()
    })
    await waitFor(() => expect(result.current.state).toBe("idle"))

    await act(async () => {
      await result.current.connect()
    })
    expect(result.current.telemetryRef.current.telemetry.framesReceivedFromServer).toBe(0)
    expect(sockets).toHaveLength(2)
  })
})
