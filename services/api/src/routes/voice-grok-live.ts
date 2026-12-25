/**
 * Sandy - xAI Grok Voice Agent gateway.
 *
 * Path: /v1/voice/grok-live  (WebSocket)
 *
 * DELIBERATE FORK of routes/voice-openai-live.ts. xAI's Grok Voice
 * Agent API is compatible with OpenAI's Realtime API specification
 * (same session.update shape, same event names, same PCM framing), so
 * this gateway is that one with three swaps:
 *   - upstream:  wss://api.x.ai/v1/realtime  (was api.openai.com)
 *   - key:       XAI_API_KEY                 (was OPENAI_API_KEY)
 *   - model/voice defaults: grok-voice-latest / eve
 * Kept as a copy rather than a shared factory on purpose: two OpenAI-
 * compatible gateways is under the rule-of-three, and forking leaves
 * the proven OpenAI path untouched. If a THIRD compatible provider is
 * added, extract the body into lib/voice/realtime-openai-compat.ts.
 *
 * Client protocol is identical to /v1/voice/live and
 * /v1/voice/openai-live so the dashboard's useSandyVoice hook talks to
 * all three the same way (auth → binary PCM16 → transcripts + audio).
 *
 * GATE CONTRACT: if XAI_API_KEY is unset at auth time we send
 * {type:"error", stage:"xai-key", reason:"XAI_API_KEY not set"} and
 * close WITHOUT attempting the upstream connect - builds and gates
 * cleanly without a key.
 *
 * TUNABLES (env, all optional): XAI_REALTIME_MODEL, XAI_REALTIME_VOICE
 * (eve|ara|rex|sal|leo), XAI_REALTIME_TRANSCRIBE_MODEL. The transcribe
 * model name is the one field most likely to need a tweak once tested
 * against the live API - it is env-overridable for exactly that reason.
 */
import { WebSocketServer, WebSocket, RawData } from "ws"
import type { Server } from "node:http"
import { verifyToken, isAuthEnabled, isAuthRequired } from "../lib/auth.js"
import { getRuntimeKey, hasRuntimeKey } from "../lib/voice/runtime-keys.js"
import { logEvent } from "../lib/observability/logger.js"
import { getSandyRealtimePersonaWith } from "../lib/voice/persona.js"
import { query } from "../lib/db.js"
import { insertMessage } from "../lib/messages.js"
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
    [seed, JSON.stringify({ source: "sandy-voice", provider: "grok-realtime" })],
  )
  state.conversationId = created.rows[0].id
  return state.conversationId
}

const DEFAULT_MODEL = (process.env.XAI_REALTIME_MODEL || "").trim() || "grok-voice-latest"
const ENABLED = (process.env.SANDY_VOICE_ENABLED ?? "0") === "1"
// Grok's five built-in voices: eve (energetic, default), ara (warm),
// rex (confident), sal (balanced neutral), leo (authoritative).
const DEFAULT_VOICE = (process.env.XAI_REALTIME_VOICE || "").trim() || "eve"
// Grok does its own STT; this model name mirrors the OpenAI-compat
// field and is env-tunable because xAI may name it differently.
const TRANSCRIBE_MODEL = (process.env.XAI_REALTIME_TRANSCRIBE_MODEL || "").trim() || "grok-voice-latest"

// Grok Voice is OpenAI-Realtime-compatible and (like OpenAI GA) expects
// >= 24 kHz input PCM. The shared client mic worklet emits 16 kHz, so
// we upsample per frame exactly as the OpenAI gateway does.
const GROK_INPUT_SAMPLE_RATE = 24000
const CLIENT_INPUT_SAMPLE_RATE = 16000

const ALLOWED_GROK_MODELS = new Set<string>([
  "grok-voice-latest",
  "grok-voice",
])

// Grok's five built-in voices. Client sends one in the auth frame; an
// unknown value falls back to DEFAULT_VOICE so a typo can't break TTS.
const ALLOWED_GROK_VOICES = new Set<string>(["eve", "ara", "rex", "sal", "leo", "gork"])

interface State {
  ws: WebSocket
  upstream: WebSocket | null
  authed: boolean
  closed: boolean
  voiceModel: string
  responseInFlight: boolean
  conversationId: string | null
  visualModel: string | null
  systemPrompt: string | null
  concise: boolean
  /** Operator-selected voice (Sandy menu), one of ALLOWED_GROK_VOICES;
   *  null = env/DEFAULT_VOICE. Applied at session open. */
  voice: string | null
  userBuf: string
  assistantBuf: string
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
 * Upsample int16 LINEAR16 PCM mono 16 kHz → 24 kHz via linear
 * interpolation (2 input samples → 3 output). Cheap, good enough for
 * voice, and identical to the OpenAI gateway's helper.
 */
function upsamplePcm16ToPcm24(buf: Buffer): Buffer {
  const evenBytes = buf.byteLength & ~1
  const inSamples = new Int16Array(buf.buffer, buf.byteOffset, evenBytes / 2)
  const inLen = inSamples.length
  if (inLen === 0) return Buffer.alloc(0)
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

export function mountGrokLiveWs(server: Server): WebSocketServer | null {
  if (!ENABLED) {
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      msg: "grok-live WS NOT mounted (SANDY_VOICE_ENABLED != 1)",
    }))
    return null
  }
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const myUpgradeHandler = (req: any, socket: import("node:net").Socket, head: Buffer): void => {
    try {
      const url = new URL((req as { url?: string }).url ?? "/", "http://localhost")
      if (url.pathname !== "/v1/voice/grok-live") return
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wss.handleUpgrade(req as any, socket, head, (ws) => {
        wss.emit("connection", ws, req)
      })
      // Neutralise the legacy /ws listener's abortHandshake(400) bytes
      // (same one-shot socket filter as the Gemini + OpenAI gateways).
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
    logEvent("info", "voice", `grokWS: connection opened sid=${sessionId} remote=${remote}`)

    const state: State = { ws, upstream: null, authed: false, closed: false, voiceModel: DEFAULT_MODEL, responseInFlight: false, conversationId: null, visualModel: null, systemPrompt: null, concise: false, voice: null, userBuf: "", assistantBuf: "" }

    const authTimer = setTimeout(() => {
      if (!state.authed && isAuthEnabled()) {
        logEvent("warn", "voice", `grokWS: auth timeout sid=${sessionId}`)
        sendErrorAndClose(state, "auth", "no auth message received within 5s", 4001, "Authentication timeout")
      }
    }, 5000)

    ws.on("message", async (raw: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (!state.authed || !state.upstream || state.upstream.readyState !== WebSocket.OPEN) return
        // 16 kHz client PCM → 24 kHz for the upstream (see helper).
        void CLIENT_INPUT_SAMPLE_RATE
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
      logEvent("info", "voice", `grokWS: msg sid=${sessionId} type=${String(msg.type ?? "?")}`)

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
          if (typeof msg.model === "string" && ALLOWED_GROK_MODELS.has(msg.model)) {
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
          if (typeof msg.voice === "string" && ALLOWED_GROK_VOICES.has(msg.voice)) {
            state.voice = msg.voice
          }
          if (typeof msg.conversation_id === "string" && UUID_REGEX.test(msg.conversation_id)) {
            const exists = await query<{ id: string }>(
              "SELECT id FROM conversations WHERE id = $1",
              [msg.conversation_id],
            )
            if (exists.rows.length > 0) {
              state.conversationId = exists.rows[0].id
              logEvent("info", "voice", `grokWS: resume conv sid=${sessionId} cid=${state.conversationId}`)
            }
          }
          state.authed = true
          send(state.ws, { type: "auth_ok", conversation_id: state.conversationId })

          // GATE: no key → tell client cleanly and close. No upstream.
          if (!hasRuntimeKey("XAI_API_KEY")) {
            logEvent("warn", "voice", `grokWS: gate sid=${sessionId} - XAI_API_KEY not set`)
            sendErrorAndClose(state, "xai-key", "XAI_API_KEY not set", 1011, "xai-key-missing")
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
      logEvent("info", "voice", `grokWS: close sid=${sessionId} code=${code} reason=${reason}`)
      clearTimeout(authTimer)
      state.closed = true
      try { state.upstream?.close() } catch { /* fire-and-forget */ }
    })
    ws.on("error", (e) => {
      logEvent("warn", "voice", `grokWS: ws error sid=${sessionId}: ${e.message}`)
    })
  })

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    msg: "grok-live WS mounted at /v1/voice/grok-live",
    model: DEFAULT_MODEL,
  }))
  return wss
}

async function openUpstream(state: State, sessionId: string): Promise<void> {
  const key = getRuntimeKey("XAI_API_KEY")
  if (!key) {
    sendErrorAndClose(state, "xai-key", "XAI_API_KEY not set", 1011, "xai-key-missing")
    return
  }
  const url = `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(state.voiceModel)}`
  logEvent("info", "voice", `grokWS: opening upstream sid=${sessionId} model=${state.voiceModel}`)
  const upstream = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${key}`,
    },
    perMessageDeflate: false,
  })
  state.upstream = upstream

  upstream.on("open", () => {
    logEvent("info", "voice", `grokWS: upstream open sid=${sessionId}`)
    // OpenAI-Realtime-compatible session.update. Same shape the OpenAI
    // gateway sends; only the voice + transcribe model names differ.
    upstream.send(JSON.stringify({
      type: "session.update",
      session: {
        type: "realtime",
        model: state.voiceModel,
        output_modalities: ["audio"],
        instructions: getSandyRealtimePersonaWith({ customPrompt: state.systemPrompt, concise: state.concise }),
        audio: {
          input: {
            format: { type: "audio/pcm", rate: GROK_INPUT_SAMPLE_RATE },
            turn_detection: { type: "semantic_vad" },
            transcription: { model: TRANSCRIBE_MODEL },
          },
          output: {
            format: { type: "audio/pcm", rate: 24000 },
            voice: state.voice ?? DEFAULT_VOICE,
          },
        },
      },
    }))
    // Defer {type:"ready"} until session.updated confirms our config.
  })
  upstream.on("message", (raw: RawData) => {
    let evt: Record<string, unknown>
    try { evt = JSON.parse(raw.toString()) as Record<string, unknown> } catch { return }
    const t = String(evt.type ?? "")

    if (t === "session.created") {
      logEvent("info", "voice", `grokWS: session.created sid=${sessionId}`)
      return
    }
    if (t === "session.updated") {
      logEvent("info", "voice", `grokWS: session.updated sid=${sessionId}`)
      send(state.ws, { type: "session_updated", body: evt })
      send(state.ws, { type: "ready", voiceModel: state.voiceModel })
      send(state.ws, {
        type: "thinking",
        source: "grok-realtime",
        exposed: false,
        text: "no separable thinking exposed for grok-realtime - audio transcript is the spoken reply",
      })
      return
    }

    if (t === "response.output_audio.delta" && typeof evt.delta === "string") {
      const bytes = Buffer.from(evt.delta, "base64")
      if (state.ws.readyState === WebSocket.OPEN) state.ws.send(bytes)
      return
    }
    if (t === "response.output_audio_transcript.delta" && typeof evt.delta === "string") {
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
            logEvent("warn", "voice", `grokWS persist assistant failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
          }
        })()
      }
      return
    }

    if (t === "conversation.item.input_audio_transcription.completed" && typeof evt.transcript === "string") {
      const turnText = String(evt.transcript).trim()
      send(state.ws, { type: "user_transcript", text: evt.transcript, final: true })
      if (turnText) {
        void (async () => {
          try {
            const cid = await ensureConv(state, turnText)
            await insertMessage({ conversation_id: cid, role: "user", content: turnText })
          } catch (e) {
            logEvent("warn", "voice", `grokWS persist user failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
          }
        })()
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
              logEvent("warn", "voice", `grokWS status-on-demand failed: ${e instanceof Error ? e.message : String(e)}`)
            }
          })()
        }
        // Parallel-visual layer (mirror of the OpenAI/Gemini gateways).
        if (RT_VISUALS_ENABLED) {
          const cidForVisual = state.conversationId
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
                if (cidForVisual) {
                  void insertMessage({
                    conversation_id: cidForVisual,
                    role: "system",
                    content: JSON.stringify({ type: "visual", format: result.visual.format, content: result.visual.content, model: result.modelUsed }),
                  }).catch((e) => logEvent("warn", "voice", `grokWS persist visual failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`))
                }
                logEvent("info", "voice", `grokWS RT-visual delivered sid=${sessionId}`, {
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
              logEvent("warn", "voice", `grokWS RT-visual failed sid=${sessionId}: ${msg}`)
              send(state.ws, { type: "visual_layer", status: "failed", error: msg.slice(0, 200) })
            }
          })()
        }
      }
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
      if (/no active response found|Cancellation failed/i.test(reason)) {
        logEvent("info", "voice", `grokWS: benign cancel-mismatch sid=${sessionId} (swallowed)`)
        state.responseInFlight = false
        return
      }
      logEvent("warn", "voice", `grokWS: upstream error sid=${sessionId}: ${reason}`)
      send(state.ws, { type: "error", stage: "grok", reason })
      return
    }
  })
  upstream.on("close", (code, reasonBuf) => {
    const reason = reasonBuf?.toString() || ""
    logEvent("info", "voice", `grokWS: upstream closed sid=${sessionId} code=${code} reason=${reason}`)
    send(state.ws, { type: "live_closed", reason: reason || `upstream closed ${code}` })
    try { state.ws.close(1000, "upstream-closed") } catch { /* fire-and-forget */ }
  })
  upstream.on("error", (e) => {
    logEvent("warn", "voice", `grokWS: upstream error sid=${sessionId}: ${e.message}`)
    send(state.ws, { type: "error", stage: "grok", reason: e.message })
  })
}
