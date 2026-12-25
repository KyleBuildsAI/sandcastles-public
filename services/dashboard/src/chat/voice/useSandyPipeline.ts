/**
 * useSandyPipeline - STT + chat + TTS pipeline for the non-realtime
 * providers (WebSpeech, ElevenLabs).
 *
 * Flow:
 *   1. Browser SpeechRecognition (webkit/native) captures the user's
 *      utterance and emits a final transcript.
 *   2. POST that transcript to /v1/voice/tts-pipeline with
 *      { transcript, provider, voiceId? }.
 *   3a. WebSpeech: server returns JSON { reply }; we speak reply via
 *       window.speechSynthesis (browser TTS, free).
 *   3b. ElevenLabs: server streams audio bytes (audio/mpeg) with the
 *       reply text in `X-Sandy-Reply-Text` header (base64'd); we play
 *       the audio with Audio() / createObjectURL.
 *
 * Public shape matches useSandyVoice so the overlay can swap hooks
 * cleanly based on provider:
 *   { state, userText, assistantText, error, connect, disconnect,
 *     sendText, levelsRef, telemetryRef, eventsRef }
 *
 * The hook reuses the SandyVoiceState / SandyLevels / SandyTelemetry /
 * SandyEvent types from useSandyVoice for HUD compatibility.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { SandyVoiceState, SandyLevels, SandyTelemetry, SandyEvent } from "./useSandyVoice"

export type PipelineProvider = "webspeech" | "elevenlabs"

interface InternalRefs {
  recognition: any | null // SpeechRecognition (vendor-prefixed)
  micStream: MediaStream | null
  micCtx: AudioContext | null
  micAnalyser: AnalyserNode | null
  micRaf: number | null
  audioEl: HTMLAudioElement | null
  abortCtrl: AbortController | null
  levels: { micRms: number; playbackLevel: number }
  telemetry: SandyTelemetry
}

const SR_INITIAL_TELEMETRY: SandyTelemetry = {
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
}

export interface UseSandyPipelineOpts {
  /** Active conversation_id to resume (and persist into). Null = start
   *  fresh; the server mints a new conversation row on first turn and
   *  returns the id in the response. */
  conversationId?: string | null
  /** Called whenever the server reports the conversation id (either
   *  echoing the resumed id or returning a newly-minted one). The
   *  overlay uses this to update its conversationId state. */
  onConversationId?: (cid: string) => void
  /** Called when the server reports a freshly-fired deep-task. The
   *  overlay appends an immediate "task_started" tile so the operator
   *  sees their request was kicked off (the WS task_complete frame
   *  fires minutes later when the orchestrator finishes). */
  onTaskStarted?: (info: { task_id: string; summary: string; conversation_id: string }) => void
  /** Visual-model override from the "Visual model" selector. */
  visualModel?: string
  /** Intelligence level (Sandy menu) for smart/visual turns. */
  effort?: string
  /** Operator persona overrides (Sandy menu). Sent with every tts
   *  POST; a non-empty systemPrompt replaces the base persona
   *  server-side, concise appends the direct-answer directive. */
  systemPrompt?: string
  concise?: boolean
  /** ElevenLabs voice ID (Sandy menu voice picker → custom ID). Sent
   *  with the tts POST; empty = server default voice. */
  voiceId?: string
}

export function useSandyPipeline(provider: PipelineProvider, opts: UseSandyPipelineOpts = {}) {
  const [state, setState] = useState<SandyVoiceState>("idle")
  const [userText, setUserText] = useState("")
  const [assistantText, setAssistantText] = useState("")
  const [error, setError] = useState<string | null>(null)
  // Dev-only thinking-status - see same comment in useSandyVoice. The
  // pipeline path doesn't expose model reasoning either, so this is a
  // labelled placeholder shown in Debug Mode.
  const [thinking, setThinking] = useState<{ exposed: boolean; text: string; source: string } | null>(null)
  // Sandy router (Piece A): the intent label the server-side classifier
  // assigned to this turn. Surfaced for the dev HUD; the operator-facing
  // panel only renders the `visual` below.
  const [intent, setIntent] = useState<string | null>(null)
  // Sandy canvas (Piece B): self-contained visual artifact returned
  // alongside the spoken reply on visual_assist turns. The overlay
  // renders this in a sandboxed iframe (HTML/SVG) or via react-markdown.
  const [visual, setVisual] = useState<{ format: "html" | "markdown" | "svg"; content: string } | null>(null)
  // Visual model + latency (Piece visual-model+activity) - which smart
  // model produced this turn's visual + how long it took. Shown in the
  // Debug HUD + as a small caption on the artifact panel.
  const [visualMeta, setVisualMeta] = useState<{ model?: string; latencyMs?: number } | null>(null)

  const refs = useRef<InternalRefs>({
    recognition: null,
    micStream: null,
    micCtx: null,
    micAnalyser: null,
    micRaf: null,
    audioEl: null,
    abortCtrl: null,
    levels: { micRms: 0, playbackLevel: 0 },
    telemetry: { ...SR_INITIAL_TELEMETRY, voiceModel: provider },
  })

  const eventsRef = useRef<SandyEvent[]>([])
  const sessionStartRef = useRef<number | null>(null)
  // Live snapshot of the active conversation id. Updated by the overlay
  // via opts.conversationId; the POST below sends it; the response
  // assigns it back via opts.onConversationId.
  const conversationIdRef = useRef<string | null>(opts.conversationId ?? null)
  useEffect(() => { conversationIdRef.current = opts.conversationId ?? null }, [opts.conversationId])
  const onConversationIdRef = useRef(opts.onConversationId)
  useEffect(() => { onConversationIdRef.current = opts.onConversationId })
  const onTaskStartedRef = useRef(opts.onTaskStarted)
  useEffect(() => { onTaskStartedRef.current = opts.onTaskStarted })
  const visualModelRef = useRef(opts.visualModel)
  useEffect(() => { visualModelRef.current = opts.visualModel })
  const effortRef = useRef(opts.effort)
  useEffect(() => { effortRef.current = opts.effort })
  const systemPromptRef = useRef(opts.systemPrompt)
  useEffect(() => { systemPromptRef.current = opts.systemPrompt })
  const conciseRef = useRef(opts.concise)
  useEffect(() => { conciseRef.current = opts.concise })
  const voiceIdRef = useRef(opts.voiceId)
  useEffect(() => { voiceIdRef.current = opts.voiceId })
  // Hold-to-finish (pipeline). While `holdingRef.current` is true, the
  // SpeechRecognition `onresult` handler accumulates final fragments
  // into `heldTextRef` instead of sending them to the brain. The most
  // recent interim chunk is kept in `lastInterimRef` so a release with
  // an in-flight utterance flushes the interim too.
  const holdingRef = useRef(false)
  const heldTextRef = useRef("")
  const lastInterimRef = useRef("")
  // Mute-mic. While `mutedRef.current` is true: SR is stopped, the
  // mic track is disabled (zero-samples) so the meter goes flat, and
  // `rec.onend` does NOT auto-restart. Unmute reverses all three.
  const mutedRef = useRef(false)
  // Self-echo guard. While TTS is playing (`speakingRef.current`),
  // speech recognition is stopped and its onend auto-restart is
  // suppressed - otherwise the mic captures Sandy's own spoken reply
  // (Pocket TTS / ElevenLabs play through the speakers) and transcribes
  // it as a fresh user turn, so Sandy answers herself in a loop. The
  // playback-end handlers clear the flag and restart recognition.
  const speakingRef = useRef(false)
  const logEvt = useCallback((tag: string, detail?: string) => {
    const now = Date.now()
    const t = sessionStartRef.current === null ? 0 : now - sessionStartRef.current
    const arr = eventsRef.current
    arr.push({ t, ts: new Date(now).toISOString(), tag, detail })
    if (arr.length > 500) arr.shift()
  }, [])

  const stopMicMeter = useCallback(() => {
    const r = refs.current
    if (r.micRaf !== null) { cancelAnimationFrame(r.micRaf); r.micRaf = null }
    try { r.micAnalyser?.disconnect() } catch { /* fire-and-forget */ }
    r.micAnalyser = null
    r.micCtx?.close().catch(() => undefined)
    r.micCtx = null
    r.micStream?.getTracks().forEach((t) => t.stop())
    r.micStream = null
    r.levels.micRms = 0
    r.telemetry.micCapturing = false
  }, [])

  const stopPlayback = useCallback(() => {
    const r = refs.current
    if (r.audioEl) {
      try { r.audioEl.pause() } catch { /* fire-and-forget */ }
      try { URL.revokeObjectURL(r.audioEl.src) } catch { /* fire-and-forget */ }
      r.audioEl = null
    }
    try { window.speechSynthesis.cancel() } catch { /* fire-and-forget */ }
    r.abortCtrl?.abort()
    r.abortCtrl = null
    r.levels.playbackLevel = 0
  }, [])

  const disconnect = useCallback((source = "user-tap") => {
    const r = refs.current
    if (!r.recognition && !r.micStream && !r.audioEl) return
    logEvt("DISCONNECT", `source=${source}`)
    try { r.recognition?.stop() } catch { /* fire-and-forget */ }
    r.recognition = null
    stopMicMeter()
    stopPlayback()
    setVisual(null)
    setIntent(null)
    // Reset mute + hold flags so the NEXT session starts unmuted and
    // not stuck in a stale hold state.
    mutedRef.current = false
    holdingRef.current = false
    heldTextRef.current = ""
    lastInterimRef.current = ""
    setState("idle")
  }, [logEvt, stopMicMeter, stopPlayback])

  const playReplyWebSpeech = useCallback((text: string) => {
    const r = refs.current
    setAssistantText(text)
    setState("speaking")
    // Self-echo guard: stop listening while we speak (see speakingRef).
    speakingRef.current = true
    try { r.recognition?.stop() } catch { /* fire-and-forget */ }
    r.telemetry.firstInFrameAtMs = Date.now()
    logEvt("WEBSPEECH_SPEAK", `len=${text.length}`)
    try { window.speechSynthesis.cancel() } catch { /* fire-and-forget */ }
    const u = new SpeechSynthesisUtterance(text)
    u.onend = () => {
      r.levels.playbackLevel = 0
      logEvt("WEBSPEECH_DONE")
      // Done speaking - clear the echo guard BEFORE restarting SR.
      speakingRef.current = false
      setState((prev) => (prev === "error" ? prev : "listening"))
      // Restart recognition for next turn (pipeline is conversational)
      // unless the operator is muted - they explicitly suppressed mic
      // capture and we should respect that until they unmute.
      if (!mutedRef.current) {
        try { r.recognition?.start() } catch { /* fire-and-forget */ }
      }
    }
    u.onerror = (e) => {
      const err = String(e.error ?? "?")
      logEvt("WEBSPEECH_ERR", err)
      // BENIGN LIFECYCLE - NOT a user-visible failure:
      //   "canceled"    fires when speechSynthesis.cancel() is called.
      //                 We call cancel() at the start of every
      //                 playReplyWebSpeech() (to clear any stale queue)
      //                 AND in stopPlayback() during disconnect.
      //   "interrupted" fires when another speak() call preempts this
      //                 utterance. Same cause - chain of replies.
      // Both surface a stale "webspeech: interrupted" banner that
      // confuses the operator. Suppress the error UI and let onend
      // handle state cleanup (which fires after onerror per spec).
      if (err === "canceled" || err === "interrupted") return
      // Real playback failure - clear the echo guard and resume
      // listening so the session isn't stuck deaf after the error.
      speakingRef.current = false
      if (!mutedRef.current) { try { r.recognition?.start() } catch { /* fire-and-forget */ } }
      setState("error")
      setError(`webspeech: ${err}`)
    }
    window.speechSynthesis.speak(u)
  }, [logEvt])

  const playReplyElevenLabs = useCallback(async (audioBlob: Blob, text: string) => {
    const r = refs.current
    setAssistantText(text)
    setState("speaking")
    // Self-echo guard: Pocket TTS + ElevenLabs play through the
    // speakers, so stop listening while we speak - otherwise the mic
    // transcribes Sandy's own reply as a new user turn (see speakingRef).
    speakingRef.current = true
    try { r.recognition?.stop() } catch { /* fire-and-forget */ }
    r.telemetry.firstInFrameAtMs = Date.now()
    r.telemetry.totalAudioBytesReceived += audioBlob.size
    logEvt("ELEVENLABS_AUDIO", `bytes=${audioBlob.size}`)
    const url = URL.createObjectURL(audioBlob)
    const audio = new Audio(url)
    r.audioEl = audio
    // Shared cleanup for BOTH the normal end and a playback error:
    // drop the echo guard, then resume listening (unless muted).
    const finishPlayback = () => {
      r.levels.playbackLevel = 0
      URL.revokeObjectURL(url)
      r.audioEl = null
      speakingRef.current = false
      if (!mutedRef.current) { try { r.recognition?.start() } catch { /* fire-and-forget */ } }
    }
    audio.onended = () => {
      logEvt("ELEVENLABS_DONE")
      finishPlayback()
      setState((prev) => (prev === "error" ? prev : "listening"))
    }
    audio.onerror = () => {
      logEvt("ELEVENLABS_PLAY_ERR")
      finishPlayback()
      setState("error"); setError("audio playback failed")
    }
    try { await audio.play() } catch (e) {
      finishPlayback()
      setError(`audio play blocked: ${e instanceof Error ? e.message : String(e)}`)
      setState("error")
    }
  }, [logEvt])

  const handleFinalTranscript = useCallback(async (transcript: string) => {
    const r = refs.current
    if (!transcript.trim()) return
    setUserText(transcript)
    setState("thinking")
    r.telemetry.framesSentToServer++
    r.telemetry.firstOutFrameAtMs = r.telemetry.firstOutFrameAtMs ?? Date.now()
    logEvt("USER_TX", JSON.stringify(transcript))
    const token = localStorage.getItem("sandcastles_token")
    r.abortCtrl = new AbortController()
    try {
      const resp = await fetch("/v1/voice/tts-pipeline", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          transcript,
          provider,
          // Piece F - conversation memory. Null on first turn of a new
          // session; the server mints a row and returns its id in the
          // response body / X-Sandy-Conversation-Id header. We feed the
          // id back into onConversationId so the overlay's state is
          // current for the NEXT turn.
          ...(conversationIdRef.current ? { conversation_id: conversationIdRef.current } : {}),
          // Visual-model override from the "Visual model" selector.
          ...(visualModelRef.current ? { visualModel: visualModelRef.current } : {}),
          ...(effortRef.current ? { effort: effortRef.current } : {}),
          // Operator persona overrides (Sandy menu).
          ...(systemPromptRef.current?.trim() ? { system_prompt: systemPromptRef.current.trim() } : {}),
          ...(conciseRef.current === true ? { concise: true } : {}),
          // ElevenLabs voice override (Sandy menu). Server falls back to
          // its default voice when absent; ignored by webspeech.
          ...(voiceIdRef.current?.trim() ? { voiceId: voiceIdRef.current.trim() } : {}),
        }),
        signal: r.abortCtrl.signal,
      })
      // Pick up the server's conversation id from the header so it's
      // visible for both JSON and streamed-audio response paths.
      const cidHdr = resp.headers.get("X-Sandy-Conversation-Id")
      if (cidHdr) {
        conversationIdRef.current = cidHdr
        onConversationIdRef.current?.(cidHdr)
      }
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}))
        const detail = typeof body.error === "string" ? body.error : `HTTP ${resp.status}`
        const hint = typeof body.hint === "string" ? ` - ${body.hint}` : ""
        if (typeof body.reply === "string") setAssistantText(body.reply)
        logEvt("PIPELINE_ERR", `${detail}${hint}`)
        setError(`${detail}${hint}`)
        setState("error")
        return
      }
      const ct = resp.headers.get("Content-Type") || ""
      // Deep-task task_id from the response header. Header works for
      // BOTH webspeech (JSON) and audio-stream pipelines; the JSON
      // body field below is read first so the typed value wins on
      // webspeech.
      const taskIdHdr = resp.headers.get("X-Sandy-Task-Id")
      if (ct.startsWith("application/json")) {
        const data = await resp.json() as {
          reply?: string; model?: string; latency_ms?: number
          thinking?: { exposed?: boolean; text?: string }
          intent?: string
          visual?: { format?: string; content?: string }
          visual_model?: string
          visual_latency_ms?: number
          task_id?: string | null
        }
        const newTaskId = data.task_id || taskIdHdr
        if (newTaskId && transcript && conversationIdRef.current) {
          logEvt("DEEP_TASK_STARTED", `task=${newTaskId}`)
          onTaskStartedRef.current?.({
            task_id: newTaskId,
            summary: transcript.slice(0, 200),
            conversation_id: conversationIdRef.current,
          })
        }
        if (data.model) r.telemetry.voiceModel = `${provider}+${data.model}`
        logEvt("PIPELINE_REPLY", `model=${data.model ?? "?"} latency=${data.latency_ms ?? "?"}ms intent=${data.intent ?? "?"}`)
        if (data.thinking && typeof data.thinking.text === "string") {
          setThinking({
            exposed: data.thinking.exposed === true,
            text: data.thinking.text,
            source: provider,
          })
        }
        // Sandy router (Piece A) + canvas (Piece B):
        if (data.intent) setIntent(data.intent)
        if (data.visual && data.visual.content && data.visual.format) {
          const f = data.visual.format
          if (f === "html" || f === "markdown" || f === "svg") {
            logEvt("VISUAL", `format=${f} bytes=${data.visual.content.length}`)
            setVisual({ format: f, content: data.visual.content })
          }
        } else {
          // Chat turn (no visual): make sure the prior visual clears so
          // a stale panel doesn't linger after a new chat-type request.
          setVisual(null)
        }
        setVisualMeta(data.visual_model ? { model: data.visual_model, latencyMs: data.visual_latency_ms } : null)
        if (provider === "webspeech" && data.reply) playReplyWebSpeech(data.reply)
      } else {
        // Audio-stream pipeline (elevenlabs, pocket-tts). Reply text
        // + intent + visual are surfaced via X-Sandy-* response headers.
        // Deep-task task_id comes through the same header path.
        if (taskIdHdr && transcript && conversationIdRef.current) {
          logEvt("DEEP_TASK_STARTED", `task=${taskIdHdr}`)
          onTaskStartedRef.current?.({
            task_id: taskIdHdr,
            summary: transcript.slice(0, 200),
            conversation_id: conversationIdRef.current,
          })
        }
        const replyB64 = resp.headers.get("X-Sandy-Reply-Text") ?? ""
        const model = resp.headers.get("X-Sandy-Chat-Model") ?? ""
        const replyText = replyB64 ? atob(replyB64) : ""
        if (model) r.telemetry.voiceModel = `${provider}+${model}`
        const thinkingB64 = resp.headers.get("X-Sandy-Thinking-Status") ?? ""
        if (thinkingB64) {
          try {
            setThinking({ exposed: false, text: atob(thinkingB64), source: provider })
          } catch { /* ignore malformed header */ }
        }
        const intentHdr = resp.headers.get("X-Sandy-Intent")
        if (intentHdr) setIntent(intentHdr)
        const vFmt = resp.headers.get("X-Sandy-Visual-Format")
        const vContentB64 = resp.headers.get("X-Sandy-Visual-Content")
        if (vFmt && vContentB64 && (vFmt === "html" || vFmt === "markdown" || vFmt === "svg")) {
          try {
            const content = atob(vContentB64)
            logEvt("VISUAL", `format=${vFmt} bytes=${content.length}`)
            setVisual({ format: vFmt, content })
          } catch { /* ignore malformed header */ }
        } else {
          setVisual(null)
        }
        const vModel = resp.headers.get("X-Sandy-Visual-Model")
        const vLatency = resp.headers.get("X-Sandy-Visual-Latency-Ms")
        setVisualMeta(vModel ? { model: vModel, latencyMs: vLatency ? Number(vLatency) : undefined } : null)
        const blob = await resp.blob()
        await playReplyElevenLabs(blob, replyText)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === "The user aborted a request.") return
      logEvt("PIPELINE_NET_ERR", msg)
      setError(msg)
      setState("error")
    } finally {
      r.abortCtrl = null
    }
  }, [logEvt, playReplyElevenLabs, playReplyWebSpeech, provider])

  const connect = useCallback(async () => {
    const r = refs.current
    if (r.recognition || r.micStream) return
    sessionStartRef.current = Date.now()
    r.telemetry = { ...SR_INITIAL_TELEMETRY, voiceModel: provider, sessionStartedAtMs: Date.now() }
    setError(null)
    logEvt("CONNECT_START", `provider=${provider}`)
    setState("connecting")

    // 1) Mic stream + analyser for the always-on input waveform.
    try {
      // Bug 1 (realtime echo): same explicit AEC/NS/AGC set as
      // useSandyVoice; mic feedback off speakers was being heard
      // as phantom user input on the pipeline path too (especially
      // on WebSpeech where the browser SR is very sensitive).
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: { ideal: true },
          noiseSuppression: { ideal: true },
          autoGainControl: { ideal: true },
        },
      })
      r.micStream = stream
      const settings = stream.getAudioTracks()[0]?.getSettings?.() ?? {}
      r.telemetry.micSampleRate = typeof settings.sampleRate === "number" ? settings.sampleRate : null
      r.telemetry.micChannelCount = typeof settings.channelCount === "number" ? settings.channelCount : null
      r.telemetry.micCapturing = true
      logEvt("GUM_GRANTED", `sr=${r.telemetry.micSampleRate ?? "?"} ch=${r.telemetry.micChannelCount ?? "?"}`)

      const ctx = new AudioContext()
      r.micCtx = ctx
      r.telemetry.audioContextSampleRate = ctx.sampleRate
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(analyser)
      r.micAnalyser = analyser
      const buf = new Uint8Array(analyser.fftSize)
      const tick = () => {
        const node = r.micAnalyser
        if (!node) return
        node.getByteTimeDomainData(buf)
        let sumSq = 0
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128
          sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / buf.length)
        r.levels.micRms = Math.max(rms * 2, r.levels.micRms * 0.85)
        r.micRaf = requestAnimationFrame(tick)
      }
      r.micRaf = requestAnimationFrame(tick)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logEvt("GUM_DENIED", msg)
      setError(`Mic denied: ${msg}`)
      setState("error")
      return
    }

    // 2) SpeechRecognition.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const SR: any = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SR) {
      const msg = "Browser SpeechRecognition unavailable (try Chrome on desktop)"
      logEvt("SR_UNAVAILABLE", msg)
      setError(msg); setState("error")
      stopMicMeter()
      return
    }
    const rec = new SR()
    rec.lang = "en-US"
    rec.continuous = false
    rec.interimResults = true
    rec.onstart = () => { logEvt("SR_START"); setState("listening") }
    rec.onresult = (ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => {
      let interim = ""
      let final = ""
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const t = ev.results[i][0].transcript
        if (ev.results[i].isFinal) final += t
        else interim += t
      }
      // ─── Hold-to-finish branch ──────────────────────────────────
      // While holding, do NOT auto-send. Accumulate final fragments
      // into the held buffer; show the combined held + interim as
      // live userText so the operator can watch their utterance
      // grow. Recognition naturally restarts after every isFinal
      // (see rec.onend → rec.start()), so a long pause-then-resume
      // doesn't drop audio - the buffer just keeps growing.
      if (holdingRef.current) {
        if (final) {
          const trimmed = final.trim()
          if (trimmed) {
            heldTextRef.current = heldTextRef.current
              ? heldTextRef.current + " " + trimmed
              : trimmed
            logEvt("SR_FINAL_HELD", JSON.stringify(trimmed))
          }
        }
        lastInterimRef.current = interim
        const combined = (heldTextRef.current + " " + interim).trim()
        if (combined) setUserText(combined)
        return
      }
      // ─── Auto-turn (default) ────────────────────────────────────
      if (interim) setUserText(interim)
      if (final) {
        logEvt("SR_FINAL", JSON.stringify(final))
        void handleFinalTranscript(final)
      }
    }
    rec.onerror = (e: { error?: string }) => {
      logEvt("SR_ERR", String(e.error ?? "?"))
      if (e.error !== "no-speech" && e.error !== "aborted") {
        setError(`STT: ${e.error}`)
        setState("error")
      }
    }
    rec.onend = () => {
      logEvt("SR_END")
      const cur = refs.current.recognition
      // Do NOT auto-restart while (a) muted - the operator suppressed
      // capture (setMuted(false) restarts it) - or (b) speaking - TTS
      // is playing and restarting here would let the mic capture
      // Sandy's own voice (self-echo). The playback-end handler
      // restarts SR once speakingRef clears.
      if (cur && refs.current.micStream && !mutedRef.current && !speakingRef.current) {
        // Auto-restart so the pipeline keeps listening for the next turn.
        try { cur.start() } catch { /* fire-and-forget */ }
      }
    }
    r.recognition = rec
    try {
      rec.start()
      r.telemetry.readyAtMs = Date.now()
      logEvt("READY", `provider=${provider} time-to-ready=${r.telemetry.readyAtMs - (r.telemetry.sessionStartedAtMs ?? r.telemetry.readyAtMs)}ms`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logEvt("SR_START_FAIL", msg)
      setError(msg); setState("error")
    }
  }, [handleFinalTranscript, logEvt, provider, stopMicMeter])

  const sendText = useCallback(async (text: string) => {
    logEvt("SEND_TEXT", JSON.stringify(text))
    await handleFinalTranscript(text)
  }, [handleFinalTranscript, logEvt])

  /**
   * Hold-to-finish API. Called from SandyOverlay when the operator
   * holds the circle past the 300 ms gesture threshold. Pure flag-flip
   * + flush; the heavy lifting is in rec.onresult above.
   *
   * Enter hold: zero the accumulator buffers, set the flag. From this
   * point onresult diverts finals into heldTextRef.
   *
   * Release hold: clear the flag, flush (heldTextRef + lastInterim)
   * into handleFinalTranscript, which speaks the assembled turn just
   * like a normal final would. If the buffer is empty (operator held
   * and released without speaking) we just clear the flag - no empty
   * POST to /v1/voice/tts-pipeline.
   */
  /**
   * Mute-mic (pipeline). Pause SpeechRecognition + disable the mic
   * track so the visualizer goes flat; session stays connected.
   * Unmute restarts SR and re-enables the track. Idempotent on both
   * sides.
   */
  const setMuted = useCallback((muted: boolean) => {
    const r = refs.current
    if (muted === mutedRef.current) return
    mutedRef.current = muted
    if (muted) {
      logEvt("MUTE")
      // 1) Stop SR - onend will see mutedRef.current === true and
      //    skip the auto-restart branch.
      try { r.recognition?.stop() } catch { /* fire-and-forget */ }
      // 2) Disable the mic track so the analyser tap reads zero and
      //    the OS-level mic indicator (where applicable) reflects mute.
      try {
        r.micStream?.getAudioTracks().forEach((t) => { t.enabled = false })
      } catch { /* fire-and-forget */ }
      r.telemetry.micCapturing = false
      r.levels.micRms = 0
      return
    }
    logEvt("UNMUTE")
    // 1) Re-enable the track.
    try {
      r.micStream?.getAudioTracks().forEach((t) => { t.enabled = true })
    } catch { /* fire-and-forget */ }
    r.telemetry.micCapturing = true
    // 2) Restart SR - UNLESS Sandy is mid-reply. Unmuting during
    //    playback must not start the mic (self-echo); the playback-end
    //    handler restarts SR when speakingRef clears.
    if (!speakingRef.current) {
      // It may already be stopped (onend would have run) or in some
      // browsers stop is async - try/catch swallows the
      // "InvalidStateError: already started" if a race happens.
      try { r.recognition?.start() } catch { /* fire-and-forget */ }
    }
  }, [logEvt])

  const setHolding = useCallback((holding: boolean) => {
    if (holding) {
      if (holdingRef.current) return
      holdingRef.current = true
      heldTextRef.current = ""
      lastInterimRef.current = ""
      logEvt("HOLD_START")
      return
    }
    if (!holdingRef.current) return
    holdingRef.current = false
    const flush = (heldTextRef.current + " " + lastInterimRef.current).trim()
    heldTextRef.current = ""
    lastInterimRef.current = ""
    logEvt("HOLD_END", `flush_len=${flush.length}`)
    if (flush) void handleFinalTranscript(flush)
  }, [handleFinalTranscript, logEvt])

  const levelsRef = refs as unknown as { readonly current: { levels: SandyLevels } }
  const telemetryRef = refs as unknown as { readonly current: { telemetry: SandyTelemetry } }

  // Helpers exposed so the overlay can dismiss the visual panel
  // without disconnecting (operator taps × on the artifact only).
  const clearVisual = useCallback(() => { setVisual(null); setVisualMeta(null) }, [])

  return {
    state,
    userText,
    assistantText,
    lastRoundTrip: null,
    error,
    thinking,
    intent,
    visual,
    /** Which smart model produced this visual + its latency (HUD + caption). */
    visualMeta,
    clearVisual,
    /** RT-Visual shape parity: pipeline never receives the parallel
     *  visual_layer status frames (it produces visuals synchronously
     *  in the POST response). Always null here so the overlay can
     *  read voice.visualLayerStatus across both backends. */
    visualLayerStatus: null as null,
    connect,
    disconnect,
    sendText,
    setHolding,
    setMuted,
    levelsRef,
    telemetryRef,
    eventsRef,
  }
}
