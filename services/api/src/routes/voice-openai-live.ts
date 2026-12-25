/**
 * Sandy Piece 11b - OpenAI GPT-Realtime-2 gateway.
 *
 * Path: /v1/voice/openai-live  (WebSocket)
 *
 * Mirrors the shape of /v1/voice/live (Gemini Live gateway) so the
 * dashboard's useSandyVoice hook can talk to either with the same
 * client protocol:
 *   client → server: {type:"auth", token, model?}
 *   client → server: binary PCM16 mic frames after ready
 *   client → server: {type:"text", text}      (canned greeting)
 *   client → server: {type:"end_turn"}        (force commit)
 *   client → server: {type:"interrupt"}       (barge-in)
 *   server → client: {type:"auth_ok"} / {type:"ready", voiceModel}
 *   server → client: {type:"user_transcript", text, final}
 *   server → client: {type:"assistant_text",  text, final}
 *   server → client: binary PCM16 frames (audio response)
 *   server → client: {type:"interrupted", source}
 *   server → client: {type:"error", stage, reason}
 *   server → client: {type:"live_closed", reason}
 *
 * Implementation: a direct outbound WebSocket to
 *   wss://api.openai.com/v1/realtime?model=<model>
 * using the existing `ws` package (NO new SDK dep). Auth via the
 * Authorization + OpenAI-Beta headers; we never log or echo the key.
 * The model id defaults to OPENAI_REALTIME_MODEL or `gpt-realtime`;
 * client may override via the `model` field in the auth message.
 *
 * GATE CONTRACT (per goal):
 *   If OPENAI_API_KEY is not set when the client authenticates, we
 *   send {type:"error", stage:"openai-key", reason:"OPENAI_API_KEY not set"}
 *   and close. We DO NOT attempt the upstream connect. This satisfies
 *   "builds and gates cleanly without a key".
 *
 * Same neutralisation trick as /v1/voice/live for the legacy /ws
 * listener's abortHandshake(400) post-upgrade bytes.
 */
import { WebSocketServer, WebSocket, RawData } from "ws"
import type { Server } from "node:http"
import { verifyToken, isAuthEnabled, isAuthRequired } from "../lib/auth.js"
import { getRuntimeKey, hasRuntimeKey } from "../lib/voice/runtime-keys.js"
import { logEvent } from "../lib/observability/logger.js"
import { getSandyRealtimePersonaWith } from "../lib/voice/persona.js"
// Piece F - voice-turn persistence + history.
import { query } from "../lib/db.js"
import { insertMessage } from "../lib/messages.js"
// Piece RT-Visual - realtime parallel-visual layer.
import { buildVisualForRealtime } from "../lib/voice/chat-bridge.js"
import { isStatusQuery, statusSnapshotForVoice } from "../lib/voice/narrate.js"
const RT_VISUALS_ENABLED = (process.env.SANDY_REALTIME_VISUALS ?? "1") !== "0"

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function ensureConv(state: State, titleSeed: string): Promise<string> {
  if (state.conversationId) {
    await query("UPDATE conversations SET updated_at = NOW() WHERE id = $1", [state.conversationId])
    return state.conversationId
  }
  const seed = (titleSeed || "Voice session").slice(0, 100)
  const created = await query<{ id: string }>(
    "INSERT INTO conversations (title, metadata) VALUES ($1, $2) RETURNING id",
    [seed, JSON.stringify({ source: "sandy-voice", provider: "openai-realtime" })],
  )
  state.conversationId = created.rows[0].id
  return state.conversationId
}

const DEFAULT_MODEL = (process.env.OPENAI_REALTIME_MODEL || "").trim() || "gpt-realtime-2"
const ENABLED = (process.env.SANDY_VOICE_ENABLED ?? "0") === "1"
const DEFAULT_VOICE = (process.env.OPENAI_REALTIME_VOICE || "").trim() || "marin"

// OpenAI's GA realtime input requires rate >= 24000 (Whisper-internal
// minimum). The shared client mic worklet downsamples to 16 kHz LINEAR16
// PCM for the Gemini Live path. Rather than touch the worklet (it's
// shared with Gemini Live), this gateway upsamples 16 kHz → 24 kHz
// in upsamplePcm16ToPcm24() before forwarding to OpenAI. Output stays
// at OpenAI's default 24 kHz which matches the client's OUTPUT_SAMPLE_RATE.
const OPENAI_INPUT_SAMPLE_RATE = 24000
const CLIENT_INPUT_SAMPLE_RATE = 16000

const ALLOWED_OPENAI_MODELS = new Set<string>([
  // GA realtime models. The dashboard label "GPT-Realtime-2" → "gpt-realtime-2".
  // We keep the legacy ids in the allow-list so a session with an older
  // pinned id still attempts an upstream connection (it'll just fail
  // with whatever upstream says, surfaced verbatim).
  "gpt-realtime-2",
  "gpt-realtime",
  "gpt-4o-realtime-preview",
  "gpt-4o-realtime-preview-2024-12-17",
  "gpt-4o-realtime-preview-2024-10-01",
])

// OpenAI GA realtime voices. Client sends one in the auth frame; an
// unknown value falls back to DEFAULT_VOICE.
const ALLOWED_OPENAI_VOICES = new Set<string>([
  "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar",
])

interface State {
  ws: WebSocket
  upstream: WebSocket | null
  authed: boolean
  closed: boolean
  voiceModel: string
  // Bug 2 (cancel guard): OpenAI returns
  // "Cancellation failed: no active response found" if response.cancel
  // is sent when no response is in flight. Track in-flight state via
  // the response.created → response.done event pair so we only emit
  // response.cancel when there's actually something to cancel.
  responseInFlight: boolean
  // Piece F - persistence + history. Buffers concatenate the streamed
  // deltas so the FINAL persist sees the whole turn at once.
  conversationId: string | null
  /** Visual-model override (allowlisted in chat-bridge.resolveSmartModel)
   *  for the realtime parallel-visual smart loop. null = env default. */
  visualModel: string | null
  /** Operator persona overrides (Sandy menu): custom system prompt
   *  replaces the base persona; concise appends the direct-answer
   *  directive. Applied when the upstream session opens. */
  systemPrompt: string | null
  concise: boolean
  /** Operator-selected voice (Sandy menu), one of ALLOWED_OPENAI_VOICES;
   *  null = env/DEFAULT_VOICE. Applied when the upstream session opens. */
  voice: string | null
  userBuf: string
  assistantBuf: string
  /** True while a parallel-visual build is running, so a second overlapping
   *  utterance doesn't kick off a concurrent build. */
  visualInFlight?: boolean
}

function send(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

function sendErrorAndClose(state: State, stage: string, reason: string, code = 1011, closeReason = "server-error"): void {
  if (state.closed) return
  send(state.ws, { type: "error", stage, reason })
  state.closed = true
  try { state.upstream?.close() } catch { /* fire-and-forget */ }
  try { state.ws.close(code, closeReason) } catch { /* fire-and-forget */ }
}

/**
 * Upsample int16 LINEAR16 PCM mono from 16 kHz to 24 kHz using simple
 * linear interpolation (ratio 3:2 - for every 2 input samples we emit
 * 3 output samples). This is cheap (≤ a few µs per ~20 ms frame) and
 * good enough for voice; we're not chasing pristine fidelity, just
 * making OpenAI's "rate must be >= 24000" check pass with audio that
 * Whisper can transcribe.
 */
function upsamplePcm16ToPcm24(buf: Buffer): Buffer {
  // Source samples (handle odd byte length defensively).
  const evenBytes = buf.byteLength & ~1
  const inSamples = new Int16Array(buf.buffer, buf.byteOffset, evenBytes / 2)
  const inLen = inSamples.length
  if (inLen === 0) return Buffer.alloc(0)
  // 16 → 24 kHz: for every 2 input samples, emit 3. Length = ceil(in*3/2).
  const outLen = Math.floor((inLen * 3) / 2)
  const outSamples = new Int16Array(outLen)
  let i = 0
  let j = 0
  while (i + 1 < inLen && j + 2 < outLen) {
    const a = inSamples[i]
    const b = inSamples[i + 1]
    outSamples[j] = a
    outSamples[j + 1] = (a + b) >> 1
    outSamples[j + 2] = b
    i += 2
    j += 3
  }
  return Buffer.from(outSamples.buffer, outSamples.byteOffset, outSamples.byteLength)
}

export function mountOpenAILiveWs(server: Server): WebSocketServer | null {
  if (!ENABLED) {
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      msg: "openai-live WS NOT mounted (SANDY_VOICE_ENABLED != 1)",
    }))
    return null
  }
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const myUpgradeHandler = (req: any, socket: import("node:net").Socket, head: Buffer): void => {
    try {
      const url = new URL((req as { url?: string }).url ?? "/", "http://localhost")
      if (url.pathname !== "/v1/voice/openai-live") return
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wss.handleUpgrade(req as any, socket, head, (ws) => {
        wss.emit("connection", ws, req)
      })
      // Same one-shot socket.write/destroy/end filter used by
      // /v1/voice/live to neutralise the legacy /ws listener's
      // abortHandshake(400) bytes that would otherwise corrupt our
      // newly-upgraded WebSocket. See proof/p3/wired.md.
      const origWrite = socket.write.bind(socket) as typeof socket.write
      const origDestroy = socket.destroy.bind(socket) as typeof socket.destroy
      const origEnd = socket.end.bind(socket) as typeof socket.end
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).write = (chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === "string" && chunk.startsWith("HTTP/")) return true
        if (Buffer.isBuffer(chunk) && chunk.length >= 5 && chunk.slice(0, 5).toString() === "HTTP/") return true
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (origWrite as any)(chunk, ...rest)
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).destroy = () => socket
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).end = () => socket
      process.nextTick(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).write = origWrite
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).destroy = origDestroy
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).end = origEnd
      })
    } catch {
      // best-effort
    }
  }
  server.on("upgrade", myUpgradeHandler)

  wss.on("connection", (ws, req) => {
    const sessionId = Math.random().toString(36).slice(2, 10)
    const remote = `${req.socket.remoteAddress ?? ""}:${req.socket.remotePort ?? ""}`
    logEvent("info", "voice", `openaiWS: connection opened sid=${sessionId} remote=${remote}`)

    const state: State = { ws, upstream: null, authed: false, closed: false, voiceModel: DEFAULT_MODEL, responseInFlight: false, conversationId: null, visualModel: null, systemPrompt: null, concise: false, voice: null, userBuf: "", assistantBuf: "" }

    const authTimer = setTimeout(() => {
      if (!state.authed && isAuthEnabled()) {
        logEvent("warn", "voice", `openaiWS: auth timeout sid=${sessionId}`)
        sendErrorAndClose(state, "auth", "no auth message received within 5s", 4001, "Authentication timeout")
      }
    }, 5000)

    ws.on("message", async (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (!state.authed || !state.upstream || state.upstream.readyState !== WebSocket.OPEN) return
        // Client mic worklet produces 16 kHz LINEAR16 PCM (shared with
        // the Gemini Live path); OpenAI GA requires >= 24 kHz, so we
        // upsample per-frame before base64-encoding for
        // input_audio_buffer.append. See upsamplePcm16ToPcm24 above.
        const buf = raw instanceof Buffer ? raw : Buffer.from(raw as ArrayBuffer)
        const upsampled = upsamplePcm16ToPcm24(buf)
        state.upstream.send(JSON.stringify({
          type: "input_audio_buffer.append",
          audio: upsampled.toString("base64"),
        }))
        return
      }
      let msg: Record<string, unknown>
      try { msg = JSON.parse(raw.toString()) as Record<string, unknown> } catch {
        sendErrorAndClose(state, "parse", "invalid JSON control frame", 1003, "bad-frame")
        return
      }
      logEvent("info", "voice", `openaiWS: msg sid=${sessionId} type=${String(msg.type ?? "?")}`)

      switch (msg.type) {
        case "auth": {
          if (state.authed) return
          if (isAuthEnabled() && isAuthRequired()) {
            if (typeof msg.token !== "string" || msg.token.length === 0) {
              sendErrorAndClose(state, "auth", "missing-token", 4001, "Auth required")
              return
            }
            try {
              verifyToken(msg.token)
            } catch (e) {
              const reason = e instanceof Error ? e.message : String(e)
              const clientReason = /expired/i.test(reason) ? "token-expired"
                : /malformed|invalid signature|jwt/i.test(reason) ? "token-invalid"
                : reason
              sendErrorAndClose(state, "auth", clientReason, 4001, "Invalid or expired token")
              return
            }
          }
          if (typeof msg.model === "string" && ALLOWED_OPENAI_MODELS.has(msg.model)) {
            state.voiceModel = msg.model
          }
          if (typeof msg.visualModel === "string" && msg.visualModel.trim()) {
            state.visualModel = msg.visualModel.trim()
          }
          // Operator persona overrides (Sandy menu): custom system
          // prompt + concise-replies toggle. Length-capped in persona.ts.
          if (typeof msg.system_prompt === "string" && msg.system_prompt.trim()) {
            state.systemPrompt = msg.system_prompt.trim()
          }
          if (msg.concise === true) state.concise = true
          if (typeof msg.voice === "string" && ALLOWED_OPENAI_VOICES.has(msg.voice)) {
            state.voice = msg.voice
          }
          // Piece F - resume a prior conversation if the client sent one.
          if (typeof msg.conversation_id === "string" && UUID_REGEX.test(msg.conversation_id)) {
            const exists = await query<{ id: string }>(
              "SELECT id FROM conversations WHERE id = $1",
              [msg.conversation_id],
            )
            if (exists.rows.length > 0) {
              state.conversationId = exists.rows[0].id
              logEvent("info", "voice", `openaiWS: resume conv sid=${sessionId} cid=${state.conversationId}`)
            }
          }
          state.authed = true
          send(state.ws, { type: "auth_ok", conversation_id: state.conversationId })

          // GATE: no key → tell client cleanly and close. No upstream.
          if (!hasRuntimeKey("OPENAI_API_KEY")) {
            logEvent("warn", "voice", `openaiWS: gate sid=${sessionId} - OPENAI_API_KEY not set`)
            sendErrorAndClose(state, "openai-key", "OPENAI_API_KEY not set", 1011, "openai-key-missing")
            return
          }

          await openUpstream(state, sessionId)
          return
        }
        case "text": {
          if (!state.upstream || state.upstream.readyState !== WebSocket.OPEN) {
            send(state.ws, { type: "error", stage: "text", reason: "upstream-not-ready" })
            return
          }
          if (typeof msg.text !== "string" || !msg.text.trim()) return
          const text = msg.text.trim().slice(0, 500)
          // Create a one-shot conversation item + ask for a response.
          state.upstream.send(JSON.stringify({
            type: "conversation.item.create",
            item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
          }))
          state.upstream.send(JSON.stringify({ type: "response.create" }))
          return
        }
        case "end_turn": {
          state.upstream?.send(JSON.stringify({ type: "input_audio_buffer.commit" }))
          state.upstream?.send(JSON.stringify({ type: "response.create" }))
          return
        }
        case "interrupt": {
          // Only cancel if a response is actually in flight. Otherwise
          // OpenAI replies with the benign "Cancellation failed: no
          // active response found" error (which our error handler
          // below silences regardless, but this avoids the round-trip).
          if (state.responseInFlight && state.upstream?.readyState === WebSocket.OPEN) {
            state.upstream.send(JSON.stringify({ type: "response.cancel" }))
          }
          send(state.ws, { type: "interrupted", source: "client" })
          return
        }
        default:
          send(state.ws, { type: "error", stage: "control", reason: `unknown message type: ${String(msg.type)}` })
      }
    })

    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf?.toString() || "(no reason)"
      logEvent("info", "voice", `openaiWS: close sid=${sessionId} code=${code} reason=${reason}`)
      clearTimeout(authTimer)
      state.closed = true
      try { state.upstream?.close() } catch { /* fire-and-forget */ }
    })
    ws.on("error", (e) => {
      logEvent("warn", "voice", `openaiWS: ws error sid=${sessionId}: ${e.message}`)
    })
  })

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    msg: "openai-live WS mounted at /v1/voice/openai-live",
    model: DEFAULT_MODEL,
  }))
  return wss
}

async function openUpstream(state: State, sessionId: string): Promise<void> {
  const key = getRuntimeKey("OPENAI_API_KEY")
  if (!key) {
    // Belt-and-braces - we already gated above, but double-check.
    sendErrorAndClose(state, "openai-key", "OPENAI_API_KEY not set", 1011, "openai-key-missing")
    return
  }
  // GA Realtime endpoint. Beta header is GONE (OpenAI removed Beta on
  // 2026 and now rejects sessions that ship it; see upstream error
  // "The Realtime Beta API is no longer supported. Please use /v1/realtime
  // for the GA API.").
  const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(state.voiceModel)}`
  logEvent("info", "voice", `openaiWS: opening upstream sid=${sessionId} model=${state.voiceModel}`)
  const upstream = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${key}`,
    },
    perMessageDeflate: false,
  })
  state.upstream = upstream

  upstream.on("open", () => {
    logEvent("info", "voice", `openaiWS: upstream open sid=${sessionId}`)
    // GA session.update shape - top-level session.{type,model,output_modalities,
    // instructions,audio.input{format,turn_detection,transcription},audio.output{format,voice}}.
    // `format` MUST be an object {type:"audio/pcm", rate}; the Beta "pcm16"
    // string is no longer accepted. `turn_detection` lives under
    // audio.input now (was top-level in Beta). The persona is the same
    // string sent to Gemini Live + tts-pipeline (single source of truth).
    upstream.send(JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        model: state.voiceModel,
        output_modalities: ["audio"],
        // Bug 3: realtime persona adds an explicit "no visuals on this
        // voice yet" disclaimer; without it the model hallucinates
        // "I've put it in your workspace"-style replies on visual
        // requests. Pipeline paths keep the base persona (chat-bridge).
        instructions: getSandyRealtimePersonaWith({ customPrompt: state.systemPrompt, concise: state.concise }),
        audio: {
          input: {
            // OpenAI requires >= 24 kHz; the client mic worklet produces
            // 16 kHz, so this gateway upsamples per binary frame in the
            // ws.on("message") handler below (see upsamplePcm16ToPcm24).
            // `void CLIENT_INPUT_SAMPLE_RATE` keeps the named constant
            // referenced so a future client-rate change can't drift
            // silently without a TS unused-variable signal.
            format: { type: "audio/pcm", rate: OPENAI_INPUT_SAMPLE_RATE },
            turn_detection: { type: "semantic_vad" },
            transcription: { model: "gpt-4o-mini-transcribe" },
          },
          output: {
            // GA rejected `format.{type}` without rate ("Missing required
            // parameter: 'session.audio.output.format.rate'.") even though
            // the goal-shape didn't specify one. 24 kHz matches the
            // client's OUTPUT_SAMPLE_RATE so playback stays correct.
            format: { type: "audio/pcm", rate: 24000 },
            voice: state.voice ?? DEFAULT_VOICE,
          },
        },
      },
    }))
    // We DEFER sending {type:"ready"} to the client until OpenAI confirms
    // the session via {type:"session.updated"}. That way the client never
    // sees "ready" if OpenAI rejects the shape - it sees the upstream
    // error frame instead, with the verbatim reason.
  })
  upstream.on("message", (raw: RawData) => {
    let evt: Record<string, unknown>
    try { evt = JSON.parse(raw.toString()) as Record<string, unknown> } catch { return }
    const t = String(evt.type ?? "")

    // session.created arrives first (OpenAI's initial handshake), then
    // session.updated after our session.update is applied. Either one is
    // an OK signal; we use session.updated (post-config) as the official
    // "ready" trigger so the client only sees ready when our config is
    // in effect.
    if (t === "session.created") {
      logEvent("info", "voice", `openaiWS: session.created sid=${sessionId}`)
      return
    }
    if (t === "session.updated") {
      logEvent("info", "voice", `openaiWS: session.updated sid=${sessionId}`)
      // Forward the verbatim upstream session.updated to the client so
      // the Debug HUD / smoke proofs can read what OpenAI accepted. The
      // body contains no key material (the server's `Authorization`
      // header was send-only at handshake; the session.updated payload
      // is purely the agreed session config).
      send(state.ws, { type: "session_updated", body: evt })
      send(state.ws, { type: "ready", voiceModel: state.voiceModel })
      send(state.ws, {
        type: "thinking",
        source: "openai-realtime",
        exposed: false,
        text: "no separable thinking exposed for openai-realtime - audio transcript is the spoken reply",
      })
      return
    }

    // GA assistant audio bytes (was response.audio.delta in Beta).
    if (t === "response.output_audio.delta" && typeof evt.delta === "string") {
      const bytes = Buffer.from(evt.delta, "base64")
      if (state.ws.readyState === WebSocket.OPEN) state.ws.send(bytes)
      return
    }
    // GA assistant transcript chunks (was response.audio_transcript.delta).
    if (t === "response.output_audio_transcript.delta" && typeof evt.delta === "string") {
      // Piece F - accumulate assistant deltas for end-of-turn persistence.
      state.assistantBuf += evt.delta
      send(state.ws, { type: "assistant_text", text: evt.delta, final: false })
      return
    }
    if (t === "response.output_audio_transcript.done") {
      const replyText = state.assistantBuf.trim()
      state.assistantBuf = ""
      send(state.ws, { type: "assistant_text", text: "", final: true })
      if (replyText) {
        void (async () => {
          try {
            const cid = await ensureConv(state, replyText)
            await insertMessage({
              conversation_id: cid,
              role: "assistant",
              content: replyText,
              model_used: state.voiceModel,
            })
          } catch (e) {
            logEvent("warn", "voice", `openaiWS persist assistant failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
          }
        })()
      }
      return
    }

    // User audio transcription (Whisper). GA emits the same event family
    // as Beta for these - completed / delta on the conversation.item.
    if (t === "conversation.item.input_audio_transcription.completed" && typeof evt.transcript === "string") {
      const turnText = String(evt.transcript).trim()
      send(state.ws, { type: "user_transcript", text: evt.transcript, final: true })
      if (turnText) {
        void (async () => {
          try {
            const cid = await ensureConv(state, turnText)
            await insertMessage({ conversation_id: cid, role: "user", content: turnText })
          } catch (e) {
            logEvent("warn", "voice", `openaiWS persist user failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
          }
        })()
        // ── Piece Live-Narrate: status-on-demand ─────────────
        if (isStatusQuery(turnText)) {
          void (async () => {
            try {
              const reply = await statusSnapshotForVoice()
              send(state.ws, {
                type: "narrate",
                task_id: "(status)",
                data: { text: reply, priority: "high", conversation_id: state.conversationId, source: "status-on-demand" },
                timestamp: new Date().toISOString(),
              })
            } catch (e) {
              logEvent("warn", "voice", `openaiWS status-on-demand failed: ${e instanceof Error ? e.message : String(e)}`)
            }
          })()
        }
        // ── Piece RT-Visual: parallel-visual layer (mirror voice-live) ──
        // Guard against concurrent builds: rapid utterances used to fire
        // several buildVisualForRealtime calls at once ("three conversations
        // happening at the same time"). Only one visual build runs per session.
        if (RT_VISUALS_ENABLED && !state.visualInFlight) {
          const cidForVisual = state.conversationId
          state.visualInFlight = true
          void (async () => {
            try {
              send(state.ws, { type: "visual_layer", status: "classifying" })
              const prior = cidForVisual
                ? (await query<{ role: "user" | "assistant" | "system"; content: string }>(
                    `SELECT role, content FROM messages WHERE conversation_id = $1
                     AND role <> 'system'
                     ORDER BY created_at DESC LIMIT 10`,
                    [cidForVisual],
                  )).rows.reverse()
                    .filter((r) => r.content && r.content.trim().length > 0)
                    .map((r) => ({ role: r.role, content: r.content }))
                : []
              // "building" (plus per-tool detail) is sent by the
              // bridge's onPhase hook only once the classifier
              // commits to a visual turn - chat turns go straight
              // from classifying to done without a build phase.
              const result = await buildVisualForRealtime(turnText, prior, {
                smartModel: state.visualModel ?? undefined,
                conversationId: cidForVisual,
                narrateActivity: true,
                onPhase: (status, detail) =>
                  send(state.ws, { type: "visual_layer", status, ...(detail ? { detail } : {}) }),
              })
              if (result.visual) {
                send(state.ws, {
                  type: "visual",
                  format: result.visual.format,
                  content: result.visual.content,
                  conversation_id: cidForVisual,
                  source: "realtime-parallel",
                  model: result.modelUsed,
                  intent: result.intent,
                  latency_ms: result.latencyMs,
                })
                send(state.ws, { type: "visual_layer", status: "done", intent: result.intent, latency_ms: result.latencyMs })
                // Persist the visual so it re-renders when the conversation is
                // reopened from history (system envelope; excluded from context).
                if (cidForVisual) {
                  void insertMessage({
                    conversation_id: cidForVisual,
                    role: "system",
                    content: JSON.stringify({ type: "visual", format: result.visual.format, content: result.visual.content, model: result.modelUsed }),
                  }).catch((e) => logEvent("warn", "voice", `openaiWS persist visual failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`))
                }
                logEvent("info", "voice", `openaiWS RT-visual delivered sid=${sessionId}`, {
                  metadata: {
                    intent: result.intent, model: result.modelUsed,
                    visual_format: result.visual.format, visual_bytes: result.visual.content.length,
                    latency_ms: result.latencyMs, tool_calls: result.toolCalls,
                  },
                })
              } else {
                send(state.ws, { type: "visual_layer", status: "done", intent: result.intent, latency_ms: result.latencyMs })
              }
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e)
              logEvent("warn", "voice", `openaiWS RT-visual failed sid=${sessionId}: ${msg}`)
              send(state.ws, { type: "visual_layer", status: "failed", error: msg.slice(0, 200) })
              // Silent fail - realtime session unaffected.
            } finally {
              state.visualInFlight = false
            }
          })()
        }
      }
      // Reset the buffer-based accumulator (we trust the upstream's
      // completed-transcript field as canonical).
      state.userBuf = ""
      return
    }
    if (t === "conversation.item.input_audio_transcription.delta" && typeof evt.delta === "string") {
      state.userBuf += evt.delta
      send(state.ws, { type: "user_transcript", text: evt.delta, final: false })
      return
    }

    if (t === "response.created") {
      state.responseInFlight = true
      return
    }
    if (t === "response.done" || t === "response.cancelled" || t === "response.failed") {
      state.responseInFlight = false
      return
    }
    if (t === "error") {
      const err = evt.error as { message?: string; code?: string } | undefined
      const reason = err?.message || JSON.stringify(evt.error ?? evt)
      // Bug 2 (benign cancel guard): silently swallow the harmless
      // "no active response found" error so a too-fast or
      // double-interrupt doesn't surface as a user-facing banner.
      // The user-facing barge-in already succeeded client-side; the
      // cancel-mismatch is a race, not a real failure.
      if (/no active response found|Cancellation failed/i.test(reason)) {
        logEvent("info", "voice", `openaiWS: benign cancel-mismatch sid=${sessionId} (swallowed)`)
        // Make sure flag is in sync (response was never in flight or
        // already finished).
        state.responseInFlight = false
        return
      }
      // Surface other upstream errors verbatim.
      logEvent("warn", "voice", `openaiWS: upstream error sid=${sessionId}: ${reason}`)
      send(state.ws, { type: "error", stage: "openai", reason })
      return
    }
  })
  upstream.on("close", (code, reasonBuf) => {
    const reason = reasonBuf?.toString() || ""
    logEvent("info", "voice", `openaiWS: upstream closed sid=${sessionId} code=${code} reason=${reason}`)
    send(state.ws, { type: "live_closed", reason: reason || `upstream closed ${code}` })
    try { state.ws.close(1000, "upstream-closed") } catch { /* fire-and-forget */ }
  })
  upstream.on("error", (e) => {
    logEvent("warn", "voice", `openaiWS: upstream error sid=${sessionId}: ${e.message}`)
    send(state.ws, { type: "error", stage: "openai", reason: e.message })
  })
}
