/**
 * useSandyVoice - client-side voice session against the gateway at
 * /v1/voice/live. Adapts (does NOT replace) the existing audio
 * stack: mic capture via getUserMedia + AudioWorklet (the same APIs
 * MeetingRecorder already uses), playback via Web Audio API.
 *
 * Wire protocol mirrors routes/voice-live.ts. Public hook surface:
 *
 *   const v = useSandyVoice()
 *   v.connect()                ← opens WS + mic, starts capture
 *   v.disconnect()             ← stops capture + closes WS
 *   v.state                    ← 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error'
 *   v.userText                 ← live user transcript
 *   v.assistantText            ← live assistant text
 *   v.lastRoundTrip            ← { model, latency_ms, cost_usd } | null
 *   v.error                    ← string | null
 *
 * Barge-in:
 *   While the assistant is speaking, mic-frame RMS > BARGE_THRESHOLD
 *   triggers (a) local playback cancellation, (b) a {type:"interrupt"}
 *   control frame so the server stops generating. This is the only
 *   place the hook DECIDES anything beyond pure plumbing; everything
 *   else just shovels frames.
 */
import { useCallback, useEffect, useRef, useState } from "react"

export type SandyVoiceState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "error"

export interface SandyRoundTrip {
  model: string
  latency_ms: number
  cost_usd: number
  input_tokens?: number
  output_tokens?: number
}

interface InternalRefs {
  ws: WebSocket | null
  ctx: AudioContext | null
  micStream: MediaStream | null
  micSource: MediaStreamAudioSourceNode | null
  micWorklet: AudioWorkletNode | null
  playbackQueue: Float32Array[]
  playbackTime: number
  speakingNow: boolean
  levels: { micRms: number; playbackLevel: number }
  telemetry: SandyTelemetry
}

export interface SandyLevels {
  micRms: number
  playbackLevel: number
}

export interface SandyTelemetry {
  wsState: "idle" | "connecting" | "open" | "closed"
  lastCloseCode: number | null
  lastCloseReason: string
  framesSentToServer: number
  framesReceivedFromServer: number
  totalAudioBytesReceived: number
  totalAudioBytesSent: number
  voiceModel: string | null
  lastError: string | null
  micCapturing: boolean
  // Sticky: set on getUserMedia/AudioContext open, NOT cleared on disconnect.
  micSampleRate: number | null
  micChannelCount: number | null
  audioContextSampleRate: number | null
  outgoingEncoding: string | null
  outgoingSampleRate: number | null
  // Sticky timing: set at connect start / ready / first frame.
  sessionStartedAtMs: number | null
  readyAtMs: number | null
  firstOutFrameAtMs: number | null
  firstInFrameAtMs: number | null
}

export interface SandyEvent {
  t: number      // ms since session start (or absolute if pre-session)
  ts: string     // ISO timestamp
  tag: string    // short event tag (UPPERCASE)
  detail?: string
}

const INPUT_SAMPLE_RATE = 16000  // Gemini Live input PCM rate
const OUTPUT_SAMPLE_RATE = 24000 // Gemini Live output PCM rate
const BARGE_RMS_THRESHOLD = 0.08

// AudioWorklet shipped inline. Captures mono float32 samples, downsamples
// to 16 kHz LINEAR16 PCM, and posts each ~20-100ms chunk back to main.
const WORKLET_SRC = `
class SandyMicWorklet extends AudioWorkletProcessor {
  constructor() {
    super()
    this._buf = []
    this._targetSr = ${INPUT_SAMPLE_RATE}
  }
  process(inputs) {
    const ch0 = inputs[0]?.[0]
    if (!ch0) return true
    // Downsample by integer ratio (most desktop browsers run at 48000)
    const ratio = sampleRate / this._targetSr
    const outLen = Math.floor(ch0.length / ratio)
    const out = new Int16Array(outLen)
    let rms = 0
    for (let i = 0; i < outLen; i++) {
      const sampleFloat = ch0[Math.floor(i * ratio)] || 0
      rms += sampleFloat * sampleFloat
      const v = Math.max(-1, Math.min(1, sampleFloat))
      out[i] = v < 0 ? v * 0x8000 : v * 0x7fff
    }
    rms = Math.sqrt(rms / outLen)
    this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer])
    return true
  }
}
registerProcessor('sandy-mic-worklet', SandyMicWorklet)
`

export interface UseSandyVoiceOpts {
  /** Active conversation_id to resume. Null = start fresh. */
  conversationId?: string | null
  /** Notified when the server confirms the conversation id on auth_ok. */
  onConversationId?: (cid: string) => void
  /** Fired when a deep-task is dispatched for this conversation. The
   *  realtime gateway sends a {type:"task_started"} frame (Piece
   *  voice-builds); the pipeline path reports it in the POST reply.
   *  The overlay renders an immediate task tile either way. */
  onTaskStarted?: (info: { task_id: string; summary: string; conversation_id: string }) => void
  /** Visual-model override (selector). Sent in the auth frame so the
   *  realtime parallel-visual smart loop uses the operator's choice. */
  visualModel?: string
  /** Intelligence level (Sandy menu) - authentic reasoning effort for
   *  smart/visual turns. Sent in the auth frame. */
  effort?: string
  /** Operator persona overrides (Sandy menu). Sent in the auth frame;
   *  a non-empty systemPrompt replaces the base persona server-side,
   *  concise appends the direct-answer directive. Applied at session
   *  open - changes take effect on the next connect. */
  systemPrompt?: string
  concise?: boolean
  /** Operator-selected voice (Sandy menu). Sent in the auth frame;
   *  server validates against the provider's voice allow-list. Empty =
   *  provider default. Applied at session open. */
  voice?: string
  /** Playback speed multiplier (0.5-2). Applied client-side to the output
   *  audio, so it takes effect live without reconnecting. */
  speed?: number
}

export function useSandyVoice(wsPath: string = "/v1/voice/live", opts: UseSandyVoiceOpts = {}) {
  // wsPath is stored in a ref so it's always read at connect-time
  // without forcing the connect callback to be re-created (which would
  // churn downstream effects and risk re-introducing the self-disconnect
  // bug from proof/p3/debug3.md).
  const wsPathRef = useRef(wsPath)
  useEffect(() => { wsPathRef.current = wsPath })
  // Piece F - conversation memory for realtime. Persistence ships;
  // in-session context injection is paused (see proof/sandy/conversation-memory.md).
  const conversationIdRef = useRef<string | null>(opts.conversationId ?? null)
  useEffect(() => { conversationIdRef.current = opts.conversationId ?? null }, [opts.conversationId])
  const onConversationIdRef = useRef(opts.onConversationId)
  useEffect(() => { onConversationIdRef.current = opts.onConversationId })
  const visualModelRef = useRef(opts.visualModel)
  useEffect(() => { visualModelRef.current = opts.visualModel })
  const effortRef = useRef(opts.effort)
  useEffect(() => { effortRef.current = opts.effort })
  const systemPromptRef = useRef(opts.systemPrompt)
  useEffect(() => { systemPromptRef.current = opts.systemPrompt })
  // Voice playback speed (0.5-2). Held in a ref so a slider change takes effect
  // on the next queued chunk without rebuilding playPcm / reconnecting.
  const speedRef = useRef(opts.speed ?? 1)
  useEffect(() => { speedRef.current = Math.min(2, Math.max(0.5, opts.speed ?? 1)) })
  const conciseRef = useRef(opts.concise)
  useEffect(() => { conciseRef.current = opts.concise })
  const voiceRef = useRef(opts.voice)
  useEffect(() => { voiceRef.current = opts.voice })
  const onTaskStartedRef = useRef(opts.onTaskStarted)
  useEffect(() => { onTaskStartedRef.current = opts.onTaskStarted })

  const [state, setState] = useState<SandyVoiceState>("idle")
  const [userText, setUserText] = useState("")
  const [assistantText, setAssistantText] = useState("")
  const [lastRoundTrip, setLastRoundTrip] = useState<SandyRoundTrip | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Dev-only thinking-status (Debug Mode panel). Server sends a single
  // {type:"thinking", source, exposed, text} frame at ready time; we
  // stash it for the HUD. Most realtime audio backends do not expose a
  // separable reasoning trace, so this is usually a "no thinking
  // exposed for this model" label rather than actual model reasoning.
  const [thinking, setThinking] = useState<{ exposed: boolean; text: string; source: string } | null>(null)
  // Piece RT-Visual - realtime parallel-visual layer state. Server
  // pushes {type:"visual", format, content, …} after running the
  // chat-bridge's smart tool loop in background. This hook mirrors
  // the pipeline hook's visual surface so SandyArtifactPanel can
  // render it without caring about which path produced it.
  const [visual, setVisual] = useState<{ format: "html" | "markdown" | "svg"; content: string } | null>(null)
  const [intent, setIntent] = useState<string | null>(null)
  // Debug surface: classifying → building → done / failed. Shown in
  // SandyDebugHUD so the operator can see the parallel layer working.
  const [visualLayerStatus, setVisualLayerStatus] = useState<{ status: "classifying" | "building" | "done" | "failed"; intent?: string; latency_ms?: number; error?: string; detail?: string } | null>(null)
  // Which smart model produced the parallel visual + its latency. Read
  // off the server's {type:"visual"} frame; shown in HUD + caption.
  const [visualMeta, setVisualMeta] = useState<{ model?: string; latencyMs?: number } | null>(null)

  const refs = useRef<InternalRefs>({
    ws: null,
    ctx: null,
    micStream: null,
    micSource: null,
    micWorklet: null,
    playbackQueue: [],
    playbackTime: 0,
    speakingNow: false,
    levels: { micRms: 0, playbackLevel: 0 },
    telemetry: {
      wsState: "idle",
      lastCloseCode: null,
      lastCloseReason: "",
      framesSentToServer: 0,
      framesReceivedFromServer: 0,
      totalAudioBytesReceived: 0,
      totalAudioBytesSent: 0,
      voiceModel: null,
      lastError: null,
      micCapturing: false,
      micSampleRate: null,
      micChannelCount: null,
      audioContextSampleRate: null,
      outgoingEncoding: null,
      outgoingSampleRate: null,
      sessionStartedAtMs: null,
      readyAtMs: null,
      firstOutFrameAtMs: null,
      firstInFrameAtMs: null,
    },
  })
  // Mute-mic (realtime). Client-side frame gate: while
  // `mutedRef.current` is true, the worklet's outgoing PCM frames are
  // dropped on the floor and the barge-in detector is skipped. The WS
  // stays open; the server has no idea - Sandy can still finish her
  // current reply. Mic track is also `enabled = false`'d so the
  // sample buffer holds zero (defense in depth + OS mic indicator).
  const mutedRef = useRef(false)
  // Persistent event log. RING buffer survives disconnect - operator
  // can read the last close even after a sub-second session ends.
  const eventsRef = useRef<SandyEvent[]>([])
  const sessionStartRef = useRef<number | null>(null)
  const EVENTS_MAX = 500
  const logEvt = useCallback((tag: string, detail?: string) => {
    const now = Date.now()
    const ts = new Date(now).toISOString()
    const t = sessionStartRef.current === null ? 0 : now - sessionStartRef.current
    const arr = eventsRef.current
    arr.push({ t, ts, tag, detail })
    if (arr.length > EVENTS_MAX) arr.shift()
  }, [])

  const stopPlayback = useCallback(() => {
    const r = refs.current
    r.playbackQueue = []
    r.playbackTime = 0
    r.speakingNow = false
  }, [])

  const disconnect = useCallback((source: string = "user-tap") => {
    const r = refs.current
    if (!r.ws && !r.micStream) {
      // Nothing to disconnect - short-circuit so we don't churn events
      // when React re-renders cause the cleanup-effect to fire while
      // the session has already ended.
      return
    }
    logEvt("DISCONNECT", `source=${source}`)
    try { r.micWorklet?.disconnect() } catch { /* fire-and-forget */ }
    try { r.micSource?.disconnect() } catch { /* fire-and-forget */ }
    r.micStream?.getTracks().forEach((t) => t.stop())
    try { r.ws?.close(1000, "client-disconnect") } catch { /* fire-and-forget */ }
    r.ctx?.close().catch(() => undefined)
    r.ws = null; r.ctx = null; r.micStream = null; r.micSource = null; r.micWorklet = null
    r.levels.micRms = 0
    r.levels.playbackLevel = 0
    // micCapturing flips false but the rest of telemetry (counts, last
    // close, sticky timing, mic/audio formats) STAYS SET so the HUD
    // remains diagnostic after a sub-second close.
    r.telemetry.micCapturing = false
    r.telemetry.wsState = "closed"
    // Reset mute so the NEXT session starts with mic capture armed.
    mutedRef.current = false
    stopPlayback()
    setState("idle")
  }, [logEvt, stopPlayback])

  const playPcm = useCallback((pcm: ArrayBuffer) => {
    const r = refs.current
    if (!r.ctx) return
    const view = new Int16Array(pcm)
    const f32 = new Float32Array(view.length)
    // Compute peak amplitude for this chunk while we decode it.
    let peak = 0
    for (let i = 0; i < view.length; i++) {
      const s = view[i] / 0x8000
      f32[i] = s
      const a = s < 0 ? -s : s
      if (a > peak) peak = a
    }
    r.levels.playbackLevel = Math.max(peak, r.levels.playbackLevel * 0.9)

    const buf = r.ctx.createBuffer(1, f32.length, OUTPUT_SAMPLE_RATE)
    buf.copyToChannel(f32, 0)
    const src = r.ctx.createBufferSource()
    src.buffer = buf
    // Playback speed (client-side): playbackRate stretches/compresses the
    // chunk; the scheduler must advance by the SHORTENED duration so chunks
    // stay gapless. Naive resample so pitch rises/falls with speed - fine for
    // the modest 0.5-2 range the slider offers.
    const speed = speedRef.current || 1
    src.playbackRate.value = speed
    src.connect(r.ctx.destination)
    const now = r.ctx.currentTime
    const startAt = Math.max(now, r.playbackTime)
    src.start(startAt)
    r.playbackTime = startAt + buf.duration / speed
    r.speakingNow = true
    setState("speaking")
    src.onended = () => {
      if (r.ctx && r.playbackTime <= r.ctx.currentTime + 0.05) {
        r.speakingNow = false
        r.levels.playbackLevel = 0
        setState((prev) => (prev === "error" ? prev : "listening"))
      }
    }
    // No `state` dep - functional setState above reads the live value
    // without rebuilding this callback, which would re-create `connect`
    // and trigger downstream cleanups → self-disconnect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const connect = useCallback(async (opts?: { model?: string }) => {
    if (refs.current.ws || refs.current.micStream) return
    sessionStartRef.current = Date.now()
    // Reset PER-SESSION counters but keep sticky last-close / last-error
    // visible until a NEW close/error overwrites them.
    refs.current.telemetry.framesSentToServer = 0
    refs.current.telemetry.framesReceivedFromServer = 0
    refs.current.telemetry.totalAudioBytesReceived = 0
    refs.current.telemetry.totalAudioBytesSent = 0
    refs.current.telemetry.sessionStartedAtMs = Date.now()
    refs.current.telemetry.readyAtMs = null
    refs.current.telemetry.firstOutFrameAtMs = null
    refs.current.telemetry.firstInFrameAtMs = null
    console.log("sandy: tap → connect()")
    logEvt("TAP", "circle pressed")
    logEvt("CONNECT_START")
    setState("connecting")
    setError(null)
    setThinking(null)
    setVisual(null)
    setIntent(null)
    setVisualLayerStatus(null)

    const r = refs.current

    // ============================================================
    // STEP 1 - getUserMedia FIRST, before any other async work.
    //
    // Chrome's user-activation rules require the gesture to be
    // ACTIVE when getUserMedia is called. If we await a WebSocket
    // round-trip (open → auth → server "ready") and then call
    // getUserMedia from inside the WS message handler, the gesture
    // is gone and the prompt either never appears or is rejected
    // with NotAllowedError. Mic-first preserves the gesture.
    // ============================================================
    let stream: MediaStream
    try {
      console.log("sandy: requesting mic")
      logEvt("GUM_REQUEST", "sampleRate=48000 channelCount=1")
      // Bug 1 (realtime echo): make sure ALL three browser-side
      // noise/echo helpers are explicitly on. Some Chrome versions
      // disable autoGainControl unless asked; without it the mic
      // gain stays high enough to pick up Sandy's own speaker
      // output and re-transcribe it as a phantom user turn.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: 48000,
          channelCount: 1,
          echoCancellation: { ideal: true },
          noiseSuppression: { ideal: true },
          autoGainControl: { ideal: true },
        },
      })
      // Inspect what we actually got back - browsers can constrain
      // less aggressively than asked. Log the real settings.
      const track = stream.getAudioTracks()[0]
      const settings = track?.getSettings?.() ?? {}
      const sr = typeof settings.sampleRate === "number" ? settings.sampleRate : null
      const ch = typeof settings.channelCount === "number" ? settings.channelCount : null
      r.telemetry.micSampleRate = sr
      r.telemetry.micChannelCount = ch
      console.log("sandy: mic granted (tracks=" + stream.getTracks().length + ")")
      logEvt("GUM_GRANTED", `tracks=${stream.getTracks().length} sampleRate=${sr ?? "?"} channels=${ch ?? "?"} deviceId=${settings.deviceId ? "set" : "default"}`)
      r.micStream = stream
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error("sandy: connect error (getUserMedia)", err)
      logEvt("GUM_DENIED", msg)
      r.telemetry.lastError = `mic: ${msg}`
      setError(`Mic denied: ${msg}`)
      setState("error")
      return
    }

    // ============================================================
    // STEP 2 - set up AudioContext + worklet (no gesture needed
    // once getUserMedia has resolved).
    // ============================================================
    try {
      const ctx = new AudioContext({ sampleRate: 48000 })
      r.ctx = ctx
      r.telemetry.audioContextSampleRate = ctx.sampleRate
      logEvt("AUDIO_CTX_OPEN", `sampleRate=${ctx.sampleRate} state=${ctx.state}`)
      // iOS Safari starts AudioContexts suspended: the tap gesture is
      // spent by the getUserMedia await above, and a suspended context
      // runs NO worklet processing - the mic looks granted but captures
      // pure silence. resume() is permitted here because mic capture is
      // already active, which keeps the page's audio session alive.
      if (ctx.state !== "running") {
        await ctx.resume().catch(() => undefined)
        logEvt("AUDIO_CTX_RESUME", `state=${ctx.state}`)
      }
      // iOS also suspends the context mid-session (Siri, calls, route
      // changes, brief backgrounding). Auto-resume while this session
      // still owns the context so capture recovers without a re-tap.
      ctx.onstatechange = () => {
        logEvt("AUDIO_CTX_STATE", ctx.state)
        if (ctx.state === "suspended" && r.ctx === ctx) {
          void ctx.resume().catch(() => undefined)
        }
      }
      const blob = new Blob([WORKLET_SRC], { type: "application/javascript" })
      const url = URL.createObjectURL(blob)
      await ctx.audioWorklet.addModule(url)
      URL.revokeObjectURL(url)
      logEvt("WORKLET_LOADED", "sandy-mic-worklet")

      const source = ctx.createMediaStreamSource(stream)
      const worklet = new AudioWorkletNode(ctx, "sandy-mic-worklet")
      worklet.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
        // Mute gate: drop frames + suppress barge-in entirely. The
        // mic level still updates to ~zero (track.enabled=false yields
        // silent samples) so the visualizer naturally flat-lines.
        if (mutedRef.current) return
        const scaled = Math.min(1, ev.data.rms * 2.5)
        r.levels.micRms = Math.max(scaled, r.levels.micRms * 0.85)
        if (r.speakingNow && ev.data.rms > BARGE_RMS_THRESHOLD) {
          stopPlayback()
          r.ws?.send(JSON.stringify({ type: "interrupt" }))
          logEvt("BARGE_IN", `rms=${ev.data.rms.toFixed(3)}`)
        }
        // Don't push frames to a WS that hasn't auth_ok'd yet; the
        // gateway will accept binary as PCM only after auth + Live
        // session open. Drop pre-ready frames silently.
        if (r.ws?.readyState === WebSocket.OPEN) {
          r.ws.send(ev.data.pcm)
          r.telemetry.framesSentToServer++
          r.telemetry.totalAudioBytesSent += ev.data.pcm.byteLength
          if (r.telemetry.firstOutFrameAtMs === null) {
            r.telemetry.firstOutFrameAtMs = Date.now()
            r.telemetry.outgoingEncoding = "LINEAR16"
            r.telemetry.outgoingSampleRate = 16000
            logEvt("FIRST_OUT_FRAME", `encoding=LINEAR16 sr=16000 bytes=${ev.data.pcm.byteLength}`)
          }
        }
      }
      source.connect(worklet)
      r.micSource = source
      r.micWorklet = worklet
      r.telemetry.micCapturing = true
      console.log("sandy: mic worklet wired")
      logEvt("MIC_PIPELINE_READY", "worklet wired to source")
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error("sandy: connect error (audio worklet)", err)
      logEvt("AUDIO_INIT_FAIL", msg)
      r.telemetry.lastError = `audio: ${msg}`
      setError(`Audio init failed: ${msg}`)
      setState("error")
      // Release mic on failure.
      r.micStream?.getTracks().forEach((t) => t.stop())
      r.micStream = null
      await r.ctx?.close().catch(() => undefined)
      r.ctx = null
      return
    }

    // ============================================================
    // STEP 3 - open the WS (mic is already capturing into the
    // worklet; frames get dropped until WS is OPEN, which is fine).
    // ============================================================
    try {
      // Token is OPTIONAL: with the login PIN disabled (Settings ->
      // Security), there is legitimately no token in storage and the
      // server gateways skip verification ("auth bypassed"). Hard-failing
      // here showed a bogus "Session expired" to a user who never has to
      // log in. If auth IS required server-side and the token is missing/
      // stale, the server replies with a proper auth-stage error and the
      // handler below redirects to login.
      const token = localStorage.getItem("sandcastles_token") ?? ""
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
      const wsUrl = `${protocol}//${window.location.host}${wsPathRef.current}`
      console.log("sandy: opening ws", wsUrl)
      logEvt("WS_CONNECTING", wsUrl)
      const ws = new WebSocket(wsUrl)
      ws.binaryType = "arraybuffer"
      r.ws = ws
      r.telemetry.wsState = "connecting"

      ws.onopen = () => {
        console.log("sandy: ws open → sending auth")
        r.telemetry.wsState = "open"
        logEvt("WS_OPEN")
        // The auth message carries the optional voice model so the
        // gateway can override SANDY_VOICE_MODEL for this session.
        // (Server validates against the known-good list; falls back
        // to env on invalid/missing.)
        const authMsg = {
          type: "auth",
          token,
          ...(opts?.model ? { model: opts.model } : {}),
          ...(conversationIdRef.current ? { conversation_id: conversationIdRef.current } : {}),
          ...(visualModelRef.current ? { visualModel: visualModelRef.current } : {}),
          ...(effortRef.current ? { effort: effortRef.current } : {}),
          // Operator persona overrides - applied at Live-session open.
          ...(systemPromptRef.current?.trim() ? { system_prompt: systemPromptRef.current.trim() } : {}),
          ...(conciseRef.current === true ? { concise: true } : {}),
          // Operator-selected voice - validated against the provider's
          // allow-list server-side; empty keeps the provider default.
          ...(voiceRef.current?.trim() ? { voice: voiceRef.current.trim() } : {}),
        }
        ws.send(JSON.stringify(authMsg))
        logEvt("AUTH_SENT", `model=${opts?.model ?? "(env default)"} cid=${conversationIdRef.current ?? "(new)"}`)
      }

      ws.onmessage = (ev) => {
        if (typeof ev.data !== "string") {
          const bytes = (ev.data as ArrayBuffer).byteLength
          r.telemetry.framesReceivedFromServer++
          r.telemetry.totalAudioBytesReceived += bytes
          if (r.telemetry.firstInFrameAtMs === null) {
            r.telemetry.firstInFrameAtMs = Date.now()
            logEvt("FIRST_IN_FRAME", `bytes=${bytes}`)
          }
          if (r.telemetry.framesReceivedFromServer % 25 === 0) {
            logEvt("IN_FRAMES", `count=${r.telemetry.framesReceivedFromServer} totalBytes=${r.telemetry.totalAudioBytesReceived}`)
          }
          playPcm(ev.data as ArrayBuffer)
          return
        }
        let msg: Record<string, unknown>
        try { msg = JSON.parse(ev.data) as Record<string, unknown> } catch { return }
        switch (msg.type) {
          case "auth_ok":
            console.log("sandy: auth_ok")
            logEvt("AUTH_OK")
            // Piece F - server echoes the (possibly newly-minted)
            // conversation id. Persist into our ref + notify the
            // overlay so the next session-open / history-refresh has
            // it. May be null if the server hasn't seen a finalized
            // user transcript yet - overlay handles null fine.
            if (typeof msg.conversation_id === "string") {
              conversationIdRef.current = msg.conversation_id
              onConversationIdRef.current?.(msg.conversation_id)
            }
            return
          case "ready": {
            console.log("sandy: ready (live session up)")
            if (typeof msg.voiceModel === "string") r.telemetry.voiceModel = msg.voiceModel
            r.telemetry.readyAtMs = Date.now()
            const ttr = r.telemetry.sessionStartedAtMs ? r.telemetry.readyAtMs - r.telemetry.sessionStartedAtMs : 0
            logEvt("READY", `model=${msg.voiceModel ?? "?"} time-to-ready=${ttr}ms`)
            setState("listening")
            return
          }
          case "user_transcript": {
            // ONE bubble per utterance. OpenAI delivers the whole utterance
            // only on `final` (no deltas); Gemini streams deltas then a `final`
            // with empty text. Both: ensure the full utterance is in userText,
            // then clear it on the next task so the overlay flushes it to a
            // single completed turn. (The old code discarded OpenAI's final
            // text and never reset on Gemini's empty final - so utterances
            // merged into one bubble.)
            const uText = typeof msg.text === "string" ? msg.text : ""
            if (msg.final) {
              logEvt("USER_TX", JSON.stringify(uText) + " final")
              if (uText) setUserText(uText)
              setTimeout(() => setUserText(""), 0)
              setState("thinking")
            } else if (uText) {
              logEvt("USER_TX", JSON.stringify(uText))
              setUserText((p) => p + uText)
            }
            return
          }
          case "assistant_text": {
            const aText = typeof msg.text === "string" ? msg.text : ""
            if (msg.final) {
              if (aText) { logEvt("ASSIST_TX", JSON.stringify(aText) + " final"); setAssistantText(aText) }
              setTimeout(() => setAssistantText(""), 0)
            } else if (aText) {
              logEvt("ASSIST_TX", JSON.stringify(aText))
              setAssistantText((p) => p + aText)
            }
            return
          }
          case "round_trip":
            logEvt("ROUND_TRIP", `model=${msg.model} latency=${msg.latency_ms}ms cost=${msg.cost_usd}`)
            setLastRoundTrip({
              model: String(msg.model ?? ""),
              latency_ms: Number(msg.latency_ms ?? 0),
              cost_usd: Number(msg.cost_usd ?? 0),
              input_tokens: typeof msg.input_tokens === "number" ? msg.input_tokens : undefined,
              output_tokens: typeof msg.output_tokens === "number" ? msg.output_tokens : undefined,
            })
            return
          case "thinking": {
            const exposed = msg.exposed === true
            const text = typeof msg.text === "string" ? msg.text : ""
            const source = typeof msg.source === "string" ? msg.source : "?"
            logEvt("THINKING", `source=${source} exposed=${exposed} text=${text.slice(0, 80)}`)
            setThinking({ exposed, text, source })
            return
          }
          // ── Piece RT-Visual frames ──────────────────────────────
          case "visual": {
            const fmt = typeof msg.format === "string" ? msg.format : ""
            const content = typeof msg.content === "string" ? msg.content : ""
            if ((fmt === "html" || fmt === "markdown" || fmt === "svg") && content.length > 0) {
              logEvt("RT_VISUAL", `format=${fmt} bytes=${content.length} intent=${msg.intent ?? "?"} model=${msg.model ?? "?"} latency=${msg.latency_ms ?? "?"}ms`)
              setVisual({ format: fmt, content })
              if (typeof msg.intent === "string") setIntent(msg.intent)
              setVisualMeta({
                model: typeof msg.model === "string" ? msg.model : undefined,
                latencyMs: typeof msg.latency_ms === "number" ? msg.latency_ms : undefined,
              })
            }
            return
          }
          case "visual_layer": {
            const status = typeof msg.status === "string" ? msg.status : ""
            if (status === "classifying" || status === "building" || status === "done" || status === "failed") {
              logEvt("RT_VISUAL_LAYER", `status=${status}${msg.intent ? " intent=" + msg.intent : ""}${msg.latency_ms ? " " + msg.latency_ms + "ms" : ""}${msg.error ? " err=" + String(msg.error).slice(0, 60) : ""}`)
              setVisualLayerStatus({
                status,
                intent: typeof msg.intent === "string" ? msg.intent : undefined,
                latency_ms: typeof msg.latency_ms === "number" ? msg.latency_ms : undefined,
                error: typeof msg.error === "string" ? msg.error : undefined,
                // Per-tool progress label ("Finding photos…") for the
                // thinking bar; sent on "building" frames only.
                detail: typeof msg.detail === "string" ? msg.detail : undefined,
              })
            }
            return
          }
          case "task_started": {
            // Piece voice-builds - the gateway dispatched a deep-task
            // (orchestrator) for this turn. Surface an immediate tile.
            const taskId = typeof msg.task_id === "string" ? msg.task_id : ""
            if (taskId) {
              logEvt("TASK_STARTED", taskId)
              onTaskStartedRef.current?.({
                task_id: taskId,
                summary: typeof msg.summary === "string" ? msg.summary : "",
                conversation_id: typeof msg.conversation_id === "string" ? msg.conversation_id : "",
              })
            }
            return
          }
          case "interrupted":
            logEvt("INTERRUPTED", `source=${typeof msg.source === "string" ? msg.source : "?"}`)
            stopPlayback()
            setState("listening")
            return
          case "live_closed": {
            const reason = typeof msg.reason === "string" ? msg.reason : "upstream closed"
            console.warn("sandy: gemini live_closed", reason)
            logEvt("LIVE_CLOSED", reason)
            r.telemetry.lastCloseReason = reason
            r.telemetry.lastError = reason
            setError(`Voice service closed: ${reason}`)
            setState("error")
            return
          }
          case "error": {
            // Server now sends { type:"error", stage, reason } with
            // a categorized stage tag. Map well-known reasons to
            // operator-friendly text; fall back to the raw reason
            // (or legacy `message` field) otherwise.
            const stage = typeof msg.stage === "string" ? msg.stage : ""
            const reason = typeof msg.reason === "string"
              ? msg.reason
              : typeof msg.message === "string" ? msg.message : "voice error"
            console.error("sandy: server error", { stage, reason })
            let display: string
            if (stage === "auth" && reason === "token-expired") {
              display = "Session expired, please re-login"
            } else if (stage === "auth" && reason === "token-invalid") {
              display = "Auth rejected, please re-login"
            } else if (stage === "auth" && reason === "missing-token") {
              display = "Session expired, please re-login"
            } else if (stage === "gemini-open" || stage === "gemini") {
              display = `Voice service unavailable: ${reason}`
            } else if (stage) {
              display = `Voice ${stage}: ${reason}`
            } else {
              display = reason
            }
            logEvt("SERVER_ERROR", `stage=${stage} reason=${reason}`)
            r.telemetry.lastError = `${stage}: ${reason}`
            setError(display)
            setState("error")
            // Auth failures are a dead-end here (the voice WS is the
            // strictest token check in the app) - do what apiFetch does on
            // 401: clear the stale token and send the user to log in,
            // instead of leaving them stuck at an error they can't fix.
            if (stage === "auth" && /token-expired|token-invalid|missing-token/.test(reason)) {
              try { localStorage.removeItem("sandcastles_token") } catch { /* ignore */ }
              setTimeout(() => { window.location.href = "/login" }, 1200)
            }
            return
          }
        }
      }

      ws.onerror = (ev) => {
        console.error("sandy: connect error (ws)", ev)
        logEvt("WS_ERROR", "see browser console for Event object")
        r.telemetry.lastError = "ws error"
        setError((prev) => prev ?? "WS error (see browser console)")
        setState((prev) => (prev === "error" ? prev : "error"))
      }
      ws.onclose = (ev) => {
        console.log("sandy: ws closed", ev.code, ev.reason)
        logEvt("WS_CLOSE", `code=${ev.code} reason=${ev.reason || "(none)"} clean=${ev.wasClean}`)
        r.telemetry.wsState = "closed"
        r.telemetry.lastCloseCode = ev.code
        if (ev.reason) r.telemetry.lastCloseReason = ev.reason
        setState((prev) => (prev === "error" ? prev : "idle"))
      }
    } catch (err) {
      console.error("sandy: connect error (ws open)", err)
      logEvt("WS_OPEN_FAIL", err instanceof Error ? err.message : String(err))
      setError(err instanceof Error ? err.message : String(err))
      setState("error")
    }
    // `state` is intentionally OMITTED. The only reads happen inside
    // setState functional updaters (setState(prev => …)) which see
    // the latest value without needing a dep. Including `state` here
    // would rebuild `connect` on every state transition, making the
    // hook's return object a new reference and triggering downstream
    // effect cleanups that called disconnect() - the self-disconnect
    // bug from proof/p3/debug2.md.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logEvt, playPcm, stopPlayback])

  /**
   * Hold-to-finish (realtime) - INTENTIONALLY a no-op this iteration.
   *
   * Why not wired:
   * - Gemini Live SDK exposes activity detection only inside the
   *   session-open `config:` payload (`realtimeInputConfig
   *   .automaticActivityDetection.disabled`). The Live API does not
   *   accept a runtime toggle; flipping requires `session.close()` +
   *   `live.connect({...new config...})`, which adds 500-1500 ms of
   *   latency every time the operator enters hold. That defeats the
   *   gesture.
   * - OpenAI Realtime DOES support runtime `session.update {
   *   turn_detection: null }`, but the GA gateway already carries
   *   responseInFlight / cancel-guard state (proof/sandy/realtime-bugs.md)
   *   and adding a hold-state machine alongside risks regressing the
   *   working barge-in path.
   *
   * The flag is still recorded in the event log so the operator can
   * see the gesture being received on realtime sessions; the model
   * keeps using its server-side VAD as normal. See
   * proof/sandy/hold-to-finish.md for the full pause rationale.
   */
  const setHolding = useCallback((holding: boolean) => {
    logEvt(holding ? "HOLD_START_REALTIME_NOOP" : "HOLD_END_REALTIME_NOOP",
           "realtime hold is not wired this iteration")
  }, [logEvt])

  /**
   * Mute-mic (realtime). Pure client-side frame gate - no server
   * change. The worklet keeps running (we'd have to tear down the
   * AudioContext to actually stop it) but its outgoing PCM messages
   * are dropped in the onmessage handler when `mutedRef.current` is
   * true. We also disable the mic track so the analyser tap reads
   * zero RMS and the OS mic indicator goes dark.
   */
  const setMuted = useCallback((muted: boolean) => {
    const r = refs.current
    if (muted === mutedRef.current) return
    mutedRef.current = muted
    if (muted) {
      logEvt("MUTE")
      try {
        r.micStream?.getAudioTracks().forEach((t) => { t.enabled = false })
      } catch { /* fire-and-forget */ }
      r.telemetry.micCapturing = false
      r.levels.micRms = 0
      return
    }
    logEvt("UNMUTE")
    try {
      r.micStream?.getAudioTracks().forEach((t) => { t.enabled = true })
    } catch { /* fire-and-forget */ }
    r.telemetry.micCapturing = true
  }, [logEvt])

  // Inject a text turn into the live session - used by "Test greeting"
  // to confirm OUTPUT + playback without involving the mic.
  const sendText = useCallback((text: string) => {
    const r = refs.current
    if (r.ws?.readyState !== WebSocket.OPEN) {
      logEvt("SEND_TEXT_SKIP", "ws not open")
      return
    }
    r.ws.send(JSON.stringify({ type: "text", text }))
    logEvt("SEND_TEXT", JSON.stringify(text))
  }, [logEvt])

  // NOTE: NO useEffect cleanup calls disconnect(). The previous
  // `useEffect(() => () => voice.disconnect(), [voice])` fired on
  // every render because `voice` is a fresh object reference each
  // time the hook runs - that was the self-disconnect bug. The
  // overlay now calls disconnect explicitly from the close handlers
  // (X, Exit, Escape, second tap). When the overlay unmounts the
  // ws/mediastream are GC'd; the browser closes the WS for us. Not
  // perfect, but safe and free of dependency-churn teardown.

  // Visualizer escape hatch: a ref to the live levels so the SVG can
  // animate at 60 fps without re-rendering the React tree. Type-narrow
  // for consumers - they only ever read .current.{micRms,playbackLevel}.
  const levelsRef = refs as unknown as { readonly current: { levels: SandyLevels } }
  // Same for the telemetry counters consumed by the Debug HUD. Update
  // on the hot path; read on a setInterval poll so the HUD ticks ~4×/s
  // without React rendering at audio rate.
  const telemetryRef = refs as unknown as { readonly current: { telemetry: SandyTelemetry } }

  return {
    state,
    userText,
    assistantText,
    lastRoundTrip,
    error,
    /** Dev-only thinking-status payload for the Debug HUD. Set once at
     *  ready time by the server (or cleared on reconnect). When
     *  `exposed:false`, contains a label like "no separable thinking
     *  exposed for <model>" - rendered instead of pretending. */
    thinking,
    /** Sandy router (Piece A) - realtime paths don't run the router
     *  this iteration, so always null. Kept on the return surface so
     *  the dispatcher (useSandyProvider) hands a consistent shape to
     *  the overlay regardless of which underlying hook is active. */
    /** Piece RT-Visual: server-pushed intent (visual_assist / deep_task)
     *  when the parallel layer fires. null on chat / clarify_needed. */
    intent,
    /** Piece RT-Visual: server-pushed artifact from the parallel
     *  visual layer. Same shape as the pipeline hook so the overlay's
     *  SandyArtifactPanel renders both without branching. */
    visual,
    /** Which smart model produced this visual + its latency (HUD + caption). */
    visualMeta,
    /** Dismiss the parallel-visual artifact (matches pipeline shape). */
    clearVisual: () => { setVisual(null); setIntent(null); setVisualMeta(null) },
    /** Piece RT-Visual debug surface: classifying / building / done /
     *  failed. Shown in SandyDebugHUD. */
    visualLayerStatus,
    connect,
    disconnect,
    sendText,
    /** Hold-to-finish (realtime: no-op log; see setHolding comment). */
    setHolding,
    /** Mute-mic (realtime: client frame-gate; WS stays open). */
    setMuted,
    /** Live audio levels for visuals - read inside requestAnimationFrame. */
    levelsRef,
    /** Live telemetry counters for the Debug HUD - poll ~4×/s. */
    telemetryRef,
    /** Persistent event log - survives disconnect so a <1 s session
     *  can still be diagnosed from the frozen on-screen log. */
    eventsRef,
  }
}
