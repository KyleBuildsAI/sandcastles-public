/**
 * Sandy voice gateway - server-side WebSocket endpoint.
 *
 * Path: /v1/voice/live
 * Wire protocol:
 *   client → server:
 *     - first JSON frame:  { type: "auth", token: "<jwt>" }
 *     - JSON frame:        { type: "config", model?: string, systemInstruction?: string }
 *     - binary frames:     LINEAR16 PCM mono 16 kHz mic chunks
 *     - JSON frame:        { type: "end_turn" }            ← end-of-utterance marker
 *     - JSON frame:        { type: "interrupt" }           ← barge-in from client side
 *   server → client:
 *     - JSON: { type: "ready" }                            ← after auth + Live session opened
 *     - JSON: { type: "user_transcript", text, final }
 *     - JSON: { type: "assistant_text",  text, final, model? }
 *     - binary frames: LINEAR16 PCM mono 24 kHz TTS chunks
 *     - JSON: { type: "interrupted" }                      ← barge-in from server side
 *     - JSON: { type: "round_trip", model, latencyMs, cost_usd }
 *     - JSON: { type: "error", message, hint? }
 *
 * Architecture:
 *   - Gemini Live owns STT + TTS only (responseModalities=["TEXT","AUDIO"]).
 *   - Whenever the user finalizes a turn, the gateway calls the EXISTING
 *     chat path via `voiceTurnToFastModel(text)` (in-process) to get the
 *     authoritative assistant reply, then pushes that reply back into
 *     the Live session as a model turn so it gets TTS-streamed to the
 *     client. This honors the goal's "route through the existing chat
 *     path" while still letting Gemini Live carry the audio.
 *
 *   - Barge-in: when the client detects mic activity during playback it
 *     sends {type:"interrupt"} and the server forwards an empty
 *     end-of-turn marker to the Live session, which cancels current
 *     synthesis (the Live API emits serverContent.interrupted=true; we
 *     also relay that back as a server→client interrupted message).
 */
import { WebSocketServer, WebSocket, RawData } from "ws"
import type { Server } from "node:http"
import { verifyToken, isAuthEnabled, isAuthRequired } from "../lib/auth.js"
import { GeminiLiveSession } from "../lib/voice/gemini-live-client.js"
import { getSandyRealtimePersonaWith } from "../lib/voice/persona.js"
import { voiceTurnToFastModel, buildVisualForRealtime } from "../lib/voice/chat-bridge.js"
import { isStatusQuery, statusSnapshotForVoice } from "../lib/voice/narrate.js"
import { logEvent } from "../lib/observability/logger.js"
// Piece F - voice-turn persistence + history.
import { query } from "../lib/db.js"
import { insertMessage } from "../lib/messages.js"
import { broadcastEvent } from "../lib/websocket.js"
import { processPlan } from "./tasks.js"

// Piece RT-Visual - realtime parallel-visual layer kill switch.
// Default ON. Set SANDY_REALTIME_VISUALS=0 to disable the
// classify→smart→push-frame pipeline if it ever interferes with
// realtime session stability.
const RT_VISUALS_ENABLED = (process.env.SANDY_REALTIME_VISUALS ?? "1") !== "0"

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Lazily resolve / create the conversation row for the current
 * realtime session. The client may pass `conversation_id` in the
 * auth message to RESUME a prior conversation; otherwise we mint a
 * fresh row the FIRST time a finalized user transcript arrives so
 * the history rail doesn't show empty "Connected, said nothing"
 * shells.
 */
async function ensureConversation(state: SessionState, titleSeed: string, provider: string): Promise<string> {
  if (state.conversationId) {
    await query("UPDATE conversations SET updated_at = NOW() WHERE id = $1", [state.conversationId])
    return state.conversationId
  }
  const seed = (titleSeed || "Voice session").slice(0, 100)
  const created = await query<{ id: string }>(
    "INSERT INTO conversations (title, metadata) VALUES ($1, $2) RETURNING id",
    [seed, JSON.stringify({ source: "sandy-voice", provider })],
  )
  state.conversationId = created.rows[0].id
  return state.conversationId
}

// Use `||` (not `??`) so the env-default `${SANDY_VOICE_MODEL:-}` -
// which resolves to the empty string when unset - falls through to the
// SDK default instead of being passed to Gemini Live as `model=""`
// (which the SDK rejects with "model is required and must be a string").
const DEFAULT_VOICE_MODEL = (process.env.SANDY_VOICE_MODEL || "").trim() || "gemini-2.5-flash-native-audio-preview-12-2025"

// Legacy chat-bridge injection. Default OFF since native-audio Live
// models produce their own audio replies (and injecting a "model"
// turn during native-audio generation triggers the "Request contains
// an invalid argument" close - see proof/sandy/realtime-leak-fix.md).
// Set SANDY_LIVE_INJECT_CHAT_REPLY=1 only when running an older live
// model that needs an external reply (e.g. gemini-3.1-flash-live-preview).
const LIVE_INJECT_CHAT_REPLY = (process.env.SANDY_LIVE_INJECT_CHAT_REPLY ?? "0") === "1"

// Per-key allow-list of bidiGenerateContent models discovered in
// proof/p3/live-models.md. Used to validate a client-supplied
// `model` override; anything else silently falls back to the env
// default so a typo can't kill the session.
const ALLOWED_VOICE_MODELS = new Set<string>([
  "gemini-2.5-flash-native-audio-latest",
  "gemini-2.5-flash-native-audio-preview-09-2025",
  "gemini-2.5-flash-native-audio-preview-12-2025",
  "gemini-3.1-flash-live-preview",
])
// Gemini Live prebuilt voices. Client sends one in the auth frame; an
// unknown value is ignored so the model keeps its default voice.
const ALLOWED_GEMINI_VOICES = new Set<string>([
  "Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr",
])
const ENABLED = (process.env.SANDY_VOICE_ENABLED ?? "0") === "1"

interface SessionState {
  ws: WebSocket
  live: GeminiLiveSession | null
  authed: boolean
  closed: boolean
  /** Buffered user transcript fragments since the last turn-complete. */
  userBuf: string
  /** Buffered assistant text fragments since the last turn-complete. */
  assistantBuf: string
  /** Chat-bridge call in flight (we never start a second one). */
  inFlight: Promise<void> | null
  /** SANDY_VOICE_MODEL override per-session, if the client supplied one. */
  voiceModel: string
  /** Piece F - conversation_id for persistence + history. Resolved
   *  on auth (client supplied OR we create a fresh row at first
   *  finalized user transcript). */
  conversationId: string | null
  /** Visual-model override (allowlisted in chat-bridge.resolveSmartModel)
   *  for the realtime parallel-visual smart loop. null = env default. */
  visualModel: string | null
  /** Intelligence level for smart turns - authentic reasoning effort.
   *  null = provider default (fast). */
  effort: "low" | "medium" | "high" | "max" | null
  /** Operator persona overrides (Sandy menu): custom system prompt
   *  replaces the base persona; concise appends the direct-answer
   *  directive. Applied at Live-session open. */
  systemPrompt: string | null
  concise: boolean
  /** Operator-selected prebuilt voice (Sandy menu), one of
   *  ALLOWED_GEMINI_VOICES; null = model default. */
  voice: string | null
}

function send(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg))
  }
}

/**
 * Native-audio Gemini Live sometimes emits its chain-of-thought as a
 * leading markdown-bold paragraph block ("**Identifying the
 * Interlocutor**\n\nI've established that...") before the actual reply
 * text. The persona forbids this but isn't 100% reliable. This splitter
 * is the belt-and-braces: paragraphs that start with `**...**` (and any
 * paragraph BEFORE the first non-bold one) are classified as thinking;
 * everything from the first non-bold paragraph onward is the reply.
 *
 * Returned strings are joined with the original double-newline boundary
 * so they round-trip without losing structure.
 */
function splitThinkingFromReply(chunk: string): { thinking: string; reply: string } {
  // Classify per-chunk. If ANY line in this chunk starts with a markdown
  // bold header (e.g. "**Identifying the Interlocutor**"), treat the
  // WHOLE chunk as thinking - the chain-of-thought paragraph following
  // the header is part of the same thinking emission. The model's
  // actual reply arrives in subsequent chunks (token-streamed), which
  // contain no `**` markers and pass through as reply unchanged.
  //
  // Risk: a mid-reply `**emphasis**` would also classify as thinking,
  // but the persona forbids markdown formatting in replies, so a
  // legitimate `**` should never appear in the reply stream.
  if (/^\s*\*\*[^*]+\*\*/m.test(chunk)) {
    return { thinking: chunk, reply: "" }
  }
  return { thinking: "", reply: chunk }
}

/**
 * Send a reason-bearing {type:"error", stage, reason} frame to the
 * client THEN close. Always use this for any server-initiated close -
 * never close without first telling the client why.
 */
function sendErrorAndClose(
  state: SessionState,
  stage: string,
  reason: string,
  code = 1011,
  closeReason = "server-error",
): void {
  if (state.closed) return
  send(state.ws, { type: "error", stage, reason })
  state.closed = true
  state.live?.close()
  try { state.ws.close(code, closeReason) } catch { /* fire-and-forget */ }
}

export function mountVoiceLiveWs(server: Server): WebSocketServer | null {
  if (!ENABLED) {
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      msg: "voice-live WS NOT mounted (SANDY_VOICE_ENABLED != 1)",
    }))
    return null
  }

  // noServer:true + manual upgrade routing.
  //
  // The legacy /ws WebSocketServer (lib/websocket.ts) already attaches
  // a `server.on('upgrade')` listener with `path: "/ws"`. The ws
  // library aborts any non-matching upgrade with HTTP 400 inside that
  // listener, which would reject every /v1/voice/live upgrade before
  // this WSS could claim it. With noServer:true we don't add a second
  // listener; instead we hook the server's upgrade event ourselves and
  // only call handleUpgrade when the path matches - paths we don't own
  // are left alone so the legacy /ws listener still serves /ws.
  const wss = new WebSocketServer({
    noServer: true,
    // perMessageDeflate's negotiation can trip Node ws-client smokes
    // with "Invalid WebSocket frame: RSV1 must be clear"; browsers
    // never hit this. Disabling here keeps both clients reliable -
    // this WS carries small JSON + raw PCM audio that does not
    // benefit from per-frame compression.
    perMessageDeflate: false,
  })

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const myUpgradeHandler = (req: any, socket: import("node:net").Socket, head: Buffer): void => {
    try {
      const url = new URL((req as { url?: string }).url ?? "/", "http://localhost")
      if (url.pathname !== "/v1/voice/live") return

      // Claim the socket: complete the WS handshake (writes 101).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wss.handleUpgrade(req as any, socket, head, (ws) => {
        wss.emit("connection", ws, req)
      })

      // The legacy /ws WebSocketServer (lib/websocket.ts) registered an
      // 'upgrade' listener that runs AFTER ours in the same dispatch.
      // Node snapshots its listener array at emit time, so removing
      // that listener now is a no-op for THIS event - Node will still
      // call it.
      //
      // What the /ws listener does for non-/ws paths is
      // `abortHandshake(socket, 400)`, which writes raw "HTTP/1.1 400
      // Bad Request\r\n…" bytes directly into the socket via
      // socket.write. We've already returned 101 and the socket is now
      // in WebSocket mode, so those 400 bytes get interleaved into the
      // client's first frame - Chrome silently treats them as a
      // malformed frame and closes (code 1006), giving us the
      // "errors instantly on open" symptom.
      //
      // Workaround: install one-shot filters on socket.write AND
      // socket.destroy AND socket.end for the rest of the synchronous
      // emit dispatch. abortHandshake() calls write(HTTP400) THEN
      // destroy(); both must be neutralised, otherwise the destroy
      // alone tears down our just-upgraded WebSocket. Real ws-library
      // outbound writes from the WebSocket instance pass through
      // unaffected (they go via socket._writev / internal Buffer paths
      // that don't begin with "HTTP/"; ws sends its own close frames
      // via the WebSocket's protocol layer, not socket.destroy).
      // Restore originals on process.nextTick, which runs after the
      // current synchronous emit dispatch completes.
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
      ;(socket as any).destroy = () => socket // suppress abortHandshake's destroy
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).end = () => socket     // suppress any half-close
      process.nextTick(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).write = origWrite
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).destroy = origDestroy
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).end = origEnd
      })
    } catch {
      // Best-effort: malformed URL → leave the socket alone.
    }
  }
  server.on("upgrade", myUpgradeHandler)

  wss.on("connection", (ws, req) => {
    const remote = (req.socket.remoteAddress ?? "") + ":" + (req.socket.remotePort ?? "")
    const sessionId = Math.random().toString(36).slice(2, 10)
    logEvent("info", "voice", `voiceWS: connection opened sid=${sessionId} remote=${remote}`)

    const state: SessionState = {
      ws,
      live: null,
      authed: false,
      closed: false,
      userBuf: "",
      assistantBuf: "",
      conversationId: null,
      inFlight: null,
      voiceModel: DEFAULT_VOICE_MODEL,
      visualModel: null,
      effort: null,
      systemPrompt: null,
      concise: false,
      voice: null,
    }

    const authTimer = setTimeout(() => {
      if (!state.authed && isAuthEnabled()) {
        logEvent("warn", "voice", `voiceWS: auth timeout sid=${sessionId} - no first message in 5s`)
        sendErrorAndClose(state, "auth", "no auth message received within 5s", 4001, "Authentication timeout")
      }
    }, 5000)

    const teardown = (reason: string) => {
      if (state.closed) return
      state.closed = true
      clearTimeout(authTimer)
      state.live?.close()
      try { ws.close(1000, reason) } catch { /* fire-and-forget */ }
    }

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (!isBinary) {
        try {
          const preview = JSON.parse(raw.toString()) as { type?: unknown }
          logEvent("info", "voice", `voiceWS: first/next message sid=${sessionId} type=${String(preview?.type ?? "unknown")}`)
        } catch {
          logEvent("warn", "voice", `voiceWS: non-JSON control frame sid=${sessionId}`)
        }
      }
      void handleMessage(state, raw, isBinary, sessionId).catch((err) => {
        const reason = err instanceof Error ? err.message : String(err)
        logEvent("warn", "voice", `voiceWS: handler error sid=${sessionId}: ${reason}`)
        sendErrorAndClose(state, "handler", reason, 1011, "handler-error")
      })
    })

    ws.on("close", (code, reasonBuf) => {
      const reason = reasonBuf?.toString() || "(no reason)"
      logEvent("info", "voice", `voiceWS: close sid=${sessionId} code=${code} reason=${reason}`)
      teardown("client-closed")
    })
    ws.on("error", (e) => {
      logEvent("warn", "voice", `voiceWS: ws error sid=${sessionId}: ${e.message}`)
      teardown(`ws-error: ${e.message}`)
    })
  })

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    msg: "voice-live WS mounted at /v1/voice/live",
    model: DEFAULT_VOICE_MODEL,
  }))
  return wss
}

async function handleMessage(state: SessionState, raw: RawData, isBinary: boolean, sessionId = ""): Promise<void> {
  // Binary frames are mic PCM after the session is up.
  if (isBinary) {
    if (!state.authed || !state.live) return
    const buf = raw instanceof Buffer ? raw : Buffer.from(raw as ArrayBuffer)
    state.live.sendAudio(buf)
    return
  }

  // JSON control messages.
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(raw.toString()) as Record<string, unknown>
  } catch {
    sendErrorAndClose(state, "parse", "invalid JSON control frame", 1003, "bad-frame")
    return
  }

  switch (msg.type) {
    case "auth": {
      if (state.authed) return
      if (isAuthEnabled() && isAuthRequired()) {
        if (typeof msg.token !== "string" || msg.token.length === 0) {
          logEvent("warn", "voice", `voiceWS: auth FAIL sid=${sessionId} - no token in message`)
          sendErrorAndClose(state, "auth", "missing-token", 4001, "Auth required")
          return
        }
        try {
          verifyToken(msg.token)
          logEvent("info", "voice", `voiceWS: auth OK sid=${sessionId}`)
        } catch (e) {
          const reason = e instanceof Error ? e.message : String(e)
          logEvent("warn", "voice", `voiceWS: auth FAIL sid=${sessionId} reason=${reason}`)
          const clientReason = /expired/i.test(reason)
            ? "token-expired"
            : /malformed|invalid signature|jwt/i.test(reason)
              ? "token-invalid"
              : reason
          sendErrorAndClose(state, "auth", clientReason, 4001, "Invalid or expired token")
          return
        }
      } else {
        logEvent("info", "voice", `voiceWS: auth bypassed sid=${sessionId} (server has auth disabled)`)
      }
      // Optional per-session model override from the client (must be
      // one of the 4 known-good Live ids we discovered in
      // proof/p3/live-models.md). Anything else → fall back to env
      // default so a typo can't kill the session.
      if (typeof msg.model === "string" && ALLOWED_VOICE_MODELS.has(msg.model)) {
        state.voiceModel = msg.model
        logEvent("info", "voice", `voiceWS: model override sid=${sessionId} model=${msg.model}`)
      }
      // Visual-model override for the parallel-visual smart loop
      // (validated/allowlisted server-side in chat-bridge).
      if (typeof msg.visualModel === "string" && msg.visualModel.trim()) {
        state.visualModel = msg.visualModel.trim()
      }
      // Intelligence level for smart turns (authentic model reasoning).
      if (msg.effort === "low" || msg.effort === "medium" || msg.effort === "high" || msg.effort === "max") {
        state.effort = msg.effort
        logEvent("info", "voice", `voiceWS: effort sid=${sessionId} level=${msg.effort}`)
      }
      // Operator persona overrides (Sandy menu): custom system prompt
      // + concise-replies toggle. Length-capped in persona.ts.
      if (typeof msg.system_prompt === "string" && msg.system_prompt.trim()) {
        state.systemPrompt = msg.system_prompt.trim()
        logEvent("info", "voice", `voiceWS: custom system prompt sid=${sessionId} chars=${state.systemPrompt.length}`)
      }
      if (msg.concise === true) state.concise = true
      if (typeof msg.voice === "string" && ALLOWED_GEMINI_VOICES.has(msg.voice)) {
        state.voice = msg.voice
      }
      // Piece F - resume a prior conversation if the client sent one
      // that exists. Garbage / non-existent ids are silently ignored
      // and a fresh row is minted on the first finalized transcript.
      if (typeof msg.conversation_id === "string" && UUID_REGEX.test(msg.conversation_id)) {
        const exists = await query<{ id: string }>(
          "SELECT id FROM conversations WHERE id = $1",
          [msg.conversation_id],
        )
        if (exists.rows.length > 0) {
          state.conversationId = exists.rows[0].id
          logEvent("info", "voice", `voiceWS: resume conv sid=${sessionId} cid=${state.conversationId}`)
        }
      }
      state.authed = true
      send(state.ws, { type: "auth_ok", conversation_id: state.conversationId })
      await openLiveSession(state, sessionId)
      return
    }
    case "text": {
      // Forward a one-shot text turn into the Live session - used by
      // the dashboard's "Test greeting" button to confirm output +
      // playback without involving the mic.
      if (!state.authed || !state.live) {
        send(state.ws, { type: "error", stage: "text", reason: "session-not-ready" })
        return
      }
      if (typeof msg.text !== "string" || !msg.text.trim()) {
        send(state.ws, { type: "error", stage: "text", reason: "missing-text" })
        return
      }
      const text = msg.text.trim().slice(0, 500)
      logEvent("info", "voice", `voiceWS: client text turn sid=${sessionId} len=${text.length}`)
      state.live.sendText(text, "user")
      return
    }

    case "config": {
      if (typeof msg.model === "string" && msg.model.trim()) {
        state.voiceModel = msg.model.trim()
      }
      // System instruction is applied at open time; if config arrives
      // post-open we just acknowledge - the live session keeps its
      // initial instructions for this turn.
      send(state.ws, { type: "config_ok", voiceModel: state.voiceModel })
      return
    }

    case "end_turn": {
      state.live?.endTurn()
      return
    }

    case "interrupt": {
      // Forward client-driven barge-in: end the input turn so the model
      // stops generating, and notify the client we did it (so any local
      // playback queue can drain). The Live session will also emit
      // serverContent.interrupted=true which we relay separately.
      state.live?.endTurn()
      send(state.ws, { type: "interrupted", source: "client" })
      return
    }

    default:
      send(state.ws, { type: "error", stage: "control", reason: `unknown message type: ${String(msg.type)}` })
  }
}

async function openLiveSession(state: SessionState, sessionId = ""): Promise<void> {
  logEvent("info", "voice", `voiceWS: opening Gemini Live sid=${sessionId} model=${state.voiceModel}`)
  try {
    state.live = new GeminiLiveSession({
      model: state.voiceModel,
      // Bug 3 (visual honesty): Gemini Live native-audio gets the
      // REALTIME persona - base Sandy persona + an explicit "you
      // cannot make visuals on this voice yet" suffix. Pipeline paths
      // keep using the base persona (chat-bridge), since the
      // visual_assist branch over there really does render artifacts.
      // Operator overrides (custom prompt / concise) replace or extend
      // the base persona; the realtime suffix always stays appended.
      systemInstruction: getSandyRealtimePersonaWith({ customPrompt: state.systemPrompt, concise: state.concise }),
      voiceName: state.voice ?? undefined,
      callbacks: {
        onUserTranscript: (text, isFinal) => {
          if (text) state.userBuf += text
          send(state.ws, { type: "user_transcript", text, final: isFinal })
          // Realtime-leak fix (proof/sandy/realtime-leak-fix.md):
          //
          // The legacy handleUserTurn() path here ran a SECOND chat
          // round-trip via voiceTurnToFastModel() and then injected
          // the reply back into the Live session as a role:"model"
          // turn. That made sense for the OLD live model
          // (gemini-3.1-flash-live-preview) which couldn't generate
          // audio replies on its own.
          //
          // The native-audio models (gemini-2.5-flash-native-audio-*)
          // produce their OWN audio + outputAudioTranscription end-to-end
          // - injecting a chat-bridge reply DUPLICATES the answer AND,
          // post-P14, also triggers a gemini-3.5-flash router round-trip
          // that visibly closes the Live session with "Request contains
          // an invalid argument" mid-conversation.
          //
          // The router (P14 A+B) is pipeline-only. Realtime paths must
          // NOT call voiceTurnToFastModel / classifyIntent. We default
          // to the correct native-audio behavior (do nothing here; let
          // the Live model reply itself) and only run the legacy
          // injection when the operator explicitly opts in via
          // SANDY_LIVE_INJECT_CHAT_REPLY=1 (e.g. when running the
          // non-native-audio live model).
          if (isFinal && state.userBuf.trim() && !state.inFlight && LIVE_INJECT_CHAT_REPLY) {
            state.inFlight = handleUserTurn(state).finally(() => {
              state.inFlight = null
            })
          } else if (isFinal && state.userBuf.trim()) {
            // Native-audio path: just clear the buffer; the Live
            // model is already producing its own reply.
            // Piece F - persist the user turn before clearing the
            // buffer (best-effort; fire-and-forget so a DB hiccup
            // doesn't stall the voice path).
            const turnText = state.userBuf.trim()
            state.userBuf = ""
            void (async () => {
              try {
                const cid = await ensureConversation(state, turnText, "gemini-live")
                await insertMessage({ conversation_id: cid, role: "user", content: turnText })
              } catch (e) {
                logEvent("warn", "voice", `voiceWS persist user failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
              }
            })()
            // ── Piece Live-Narrate: status-on-demand ─────────────
            // "What are you working on" answered locally + pushed as
            // a narrate frame so the Web Speech side channel speaks
            // it. NEVER injected into the Gemini upstream.
            if (turnText && isStatusQuery(turnText)) {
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
                  logEvent("warn", "voice", `voiceWS status-on-demand failed: ${e instanceof Error ? e.message : String(e)}`)
                }
              })()
            }
            // ── Piece RT-Visual: parallel-visual layer ───────────
            // Fire classify + (if visual_assist/deep_task) the smart
            // tool loop in background. On success, push a {type:"visual"}
            // WS frame down to the client. NEVER blocks audio. NEVER
            // sends anything to the live Gemini upstream.
            if (RT_VISUALS_ENABLED && turnText) {
              const cidForVisual = state.conversationId
              void (async () => {
                try {
                  send(state.ws, { type: "visual_layer", status: "classifying" })
                  // Load last 10 messages for context (mirror the
                  // pipeline path's window).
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
                    effort: state.effort ?? undefined,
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
                    // Persist the visual so it re-renders when the conversation
                    // is reopened from history. System envelope mirrors the
                    // task_started marker; excluded from LLM context above.
                    if (cidForVisual) {
                      void insertMessage({
                        conversation_id: cidForVisual,
                        role: "system",
                        content: JSON.stringify({ type: "visual", format: result.visual.format, content: result.visual.content, model: result.modelUsed }),
                      }).catch((e) => logEvent("warn", "voice", `voiceWS persist visual failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`))
                    }
                    logEvent("info", "voice", `voiceWS RT-visual delivered sid=${sessionId}`, {
                      metadata: {
                        intent: result.intent, model: result.modelUsed,
                        visual_format: result.visual.format, visual_bytes: result.visual.content.length,
                        latency_ms: result.latencyMs, tool_calls: result.toolCalls,
                      },
                    })
                  } else {
                    send(state.ws, { type: "visual_layer", status: "done", intent: result.intent, latency_ms: result.latencyMs })
                  }
                  // ── Deep-task hand-off (Piece voice-builds) ──────
                  // "Build me an Atari game" and friends: dispatch the
                  // orchestrator (full toolset: widget builder, code
                  // execution, web, files) exactly like the pipeline
                  // route does (voice-pipeline.ts). The Live voice has
                  // already spoken its ack (persona suffix); progress
                  // arrives as a task tile + narrated lifecycle
                  // updates. buildVisualForRealtime returns deep_task
                  // WITHOUT running the smart loop, so this costs one
                  // classify only.
                  if (result.intent === "deep_task") {
                    const cid = await ensureConversation(state, turnText, "gemini-live")
                    const created = await query<{ id: string }>(
                      "INSERT INTO tasks (status, input_message, is_orchestrated) VALUES ('planning', $1, true) RETURNING id",
                      [turnText],
                    )
                    const taskId = created.rows[0].id
                    await query(
                      `UPDATE messages SET task_id = $1
                       WHERE id = (
                         SELECT id FROM messages
                         WHERE conversation_id = $2 AND content = $3 AND task_id IS NULL
                         ORDER BY created_at DESC LIMIT 1
                       )`,
                      [taskId, cid, turnText],
                    )
                    await insertMessage({
                      conversation_id: cid,
                      role: "system",
                      content: JSON.stringify({
                        type: "task_started",
                        task_id: taskId,
                        summary: turnText.slice(0, 200),
                        source: "sandy_voice_realtime",
                      }),
                    })
                    broadcastEvent({
                      type: "task_update",
                      task_id: taskId,
                      data: { status: "planning", source: "sandy_voice_realtime", conversation_id: cid },
                      timestamp: new Date().toISOString(),
                    })
                    // Immediate tile on THIS voice session (the client
                    // wires it to the same onTaskStarted the pipeline
                    // path uses).
                    send(state.ws, { type: "task_started", task_id: taskId, summary: turnText.slice(0, 200), conversation_id: cid })
                    processPlan(taskId, turnText, cid).catch((err) => {
                      logEvent("warn", "voice", `voiceWS deep_task processPlan failed sid=${sessionId}: ${err instanceof Error ? err.message : String(err)}`, {
                        metadata: { task_id: taskId, conversation_id: cid },
                      })
                    })
                    logEvent("info", "voice", `voiceWS deep_task fired sid=${sessionId} task_id=${taskId}`, {
                      metadata: { task_id: taskId, conversation_id: cid, message_chars: turnText.length },
                    })
                  }
                } catch (e) {
                  const msg = e instanceof Error ? e.message : String(e)
                  logEvent("warn", "voice", `voiceWS RT-visual failed sid=${sessionId}: ${msg}`)
                  send(state.ws, { type: "visual_layer", status: "failed", error: msg.slice(0, 200) })
                  // Silent fail - realtime session unaffected.
                }
              })()
            }
          }
        },
        onAudioChunk: (pcm) => {
          if (state.ws.readyState === WebSocket.OPEN) {
            state.ws.send(pcm) // binary frame
          }
        },
        onAssistantText: (text, isFinal) => {
          // The native-audio Live model sometimes prepends a chain-of-
          // thought paragraph in markdown-bold (e.g. "**Identifying the
          // Interlocutor**\n\nI've established that...") before the
          // actual reply. The persona forbids this, but belt-and-braces:
          // strip any leading markdown-bold thinking paragraphs and
          // route them to the {type:"thinking"} frame so the
          // user-facing transcript stays clean. The reply paragraphs
          // (everything after the first non-bold one) go through as
          // assistant_text unchanged.
          if (text) {
            const split = splitThinkingFromReply(text)
            if (split.thinking) {
              send(state.ws, {
                type: "thinking",
                source: "gemini-live",
                exposed: true,
                text: split.thinking,
                final: false,
              })
            }
            if (split.reply) {
              state.assistantBuf += split.reply
              send(state.ws, { type: "assistant_text", text: split.reply, final: isFinal })
            } else if (isFinal) {
              send(state.ws, { type: "assistant_text", text: "", final: true })
            }
          } else {
            send(state.ws, { type: "assistant_text", text, final: isFinal })
          }
          if (isFinal) {
            // Piece F - persist assistant turn at finalize. Use the
            // accumulated assistantBuf as the canonical full reply.
            const replyText = state.assistantBuf.trim()
            state.assistantBuf = ""
            if (replyText) {
              void (async () => {
                try {
                  const cid = await ensureConversation(state, replyText, "gemini-live")
                  await insertMessage({
                    conversation_id: cid,
                    role: "assistant",
                    content: replyText,
                    model_used: state.voiceModel,
                  })
                } catch (e) {
                  logEvent("warn", "voice", `voiceWS persist assistant failed sid=${sessionId}: ${e instanceof Error ? e.message : String(e)}`)
                }
              })()
            }
          }
        },
        onInterrupted: () => {
          send(state.ws, { type: "interrupted", source: "server" })
        },
        onClose: (reason) => {
          logEvent("info", "voice", `voiceWS: Gemini Live closed sid=${sessionId} reason=${reason}`)
          send(state.ws, { type: "live_closed", reason })
        },
        onError: (err) => {
          logEvent("warn", "voice", `voiceWS: Gemini Live error sid=${sessionId}: ${err.message}`)
          // Async error from the upstream - surface the full text.
          send(state.ws, { type: "error", stage: "gemini", reason: err.message })
        },
      },
    })
    await state.live.open()
    logEvent("info", "voice", `voiceWS: Gemini Live ready sid=${sessionId} model=${state.voiceModel}`)
    send(state.ws, { type: "ready", voiceModel: state.voiceModel })
    // Dev-only thinking-status frame. Native-audio Gemini Live has NO
    // formal "reasoning summary" channel - the audio + outputAudioTranscription
    // ARE the model's spoken reply. The persona forbids narrating
    // reasoning; if the model leaks it anyway as markdown-bold paragraphs,
    // splitThinkingFromReply() above extracts those into separate
    // thinking frames as the turn streams in. So this initial label is
    // "none yet" rather than "no thinking exposed" - actual content may
    // arrive mid-turn.
    send(state.ws, {
      type: "thinking",
      source: "gemini-live",
      exposed: false,
      text: "no thinking yet - extracted from any markdown-bold leakage during the turn",
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logEvent("warn", "voice", `voiceWS: Gemini Live OPEN FAILED sid=${sessionId} model=${state.voiceModel}: ${msg}`)
    sendErrorAndClose(state, "gemini-open", msg, 1011, "live-open-failed")
    return
  }
}

async function handleUserTurn(state: SessionState): Promise<void> {
  const userText = state.userBuf.trim()
  state.userBuf = ""
  if (!userText) return

  try {
    const result = await voiceTurnToFastModel(userText)
    send(state.ws, {
      type: "round_trip",
      model: result.modelUsed,
      latency_ms: result.latencyMs,
      cost_usd: result.costUsd,
      input_tokens: result.inputTokens,
      output_tokens: result.outputTokens,
    })
    // Push the reply text into the Live session so it gets TTS'd back.
    state.live?.sendText(result.reply, "model")
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logEvent("warn", "voice", `chat-bridge failed: ${msg}`)
    send(state.ws, { type: "error", message: `chat-bridge: ${msg}` })
  }
}
