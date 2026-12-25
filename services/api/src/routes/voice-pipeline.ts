/**
 * Sandy Piece 11 - TTS-pipeline provider route.
 *
 * POST /v1/voice/tts-pipeline
 *   body: { transcript: string, provider: "webspeech" | "elevenlabs", voiceId?: string }
 *
 * For `webspeech`: returns JSON { reply, provider:"webspeech", model } so the
 *   browser can speak via window.speechSynthesis (zero new deps, free).
 *
 * For `elevenlabs`: streams TTS audio bytes (Content-Type: audio/mpeg) so
 *   the browser can play() them as soon as they arrive. Requires
 *   ELEVENLABS_API_KEY in the runtime key store (POST /v1/voice/config
 *   sets it).
 *
 * Also: POST /v1/voice/config - runtime in-memory key store for dev.
 *   body: { elevenlabs_api_key?: string }
 *   Returns: { elevenlabs: boolean }   (key-present status only; never the value)
 *
 * Also: GET /v1/voice/providers - readable config of the 3 known providers
 *   for the dashboard's selector (id, type, distinctive, key-set flag).
 *
 * All routes are mounted at app.use(voicePipelineRoutes).
 * NO Orchestrator / routing / model_registry / /ws / auth changes.
 */
import express from "express"
import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js"
import { voiceTurnToFastModel } from "../lib/voice/chat-bridge.js"
import { getSandyPersonaWith } from "../lib/voice/persona.js"
import { getRuntimeKey, hasRuntimeKey, setRuntimeKey } from "../lib/voice/runtime-keys.js"
import { logEvent } from "../lib/observability/logger.js"
// Piece F - voice turns become real persisted conversations.
import { query } from "../lib/db.js"
import { insertMessage } from "../lib/messages.js"
// Piece E Phase 2 - deep-task hand-off to the existing orchestrator.
// processPlan is already exported from routes/tasks.ts; we re-use it
// in-process so the same planning / BullMQ subtask path runs.
import { processPlan } from "./tasks.js"
import { broadcastEvent } from "../lib/websocket.js"

// Per-conversation prior-context window. Last N user/assistant pairs
// are prepended to the chat-bridge call so a follow-up like "and add
// tennis at 2" remembers the chart we just drew.
const VOICE_CONTEXT_WINDOW = Number(process.env.SANDY_VOICE_CONTEXT_WINDOW) > 0
  ? Number(process.env.SANDY_VOICE_CONTEXT_WINDOW)
  : 10
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const router = express.Router()

const DEFAULT_EL_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || "21m00Tcm4TlvDq8ikWAM" // ElevenLabs stock voice; set your own in ELEVENLABS_VOICE_ID
const DEFAULT_EL_MODEL = "eleven_flash_v2_5"      // low-latency English-only flash model

// Self-hosted Pocket TTS endpoint. Set SANDY_POCKET_TTS_ENDPOINT to wherever
// yours runs; the default is port 8890 on the Docker host.
const POCKET_ENDPOINT = (process.env.SANDY_POCKET_TTS_ENDPOINT || "").trim()
  || "http://host.docker.internal:8890"

// 10 s health cache so we don't hammer the workstation every paint.
interface CachedHealth { healthy: boolean; reason: string; checkedAt: number }
const HEALTH_TTL_MS = 10_000
const healthCache: Record<string, CachedHealth> = {}

async function probeEndpoint(name: string, url: string): Promise<CachedHealth> {
  const cached = healthCache[name]
  const now = Date.now()
  if (cached && now - cached.checkedAt < HEALTH_TTL_MS) return cached
  const result: CachedHealth = await new Promise((resolve) => {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 2000)
    // Pocket TTS exposes /health (not /healthz); we keep the call shape
    // generic enough that future providers with /healthz still work.
    fetch(url + "/health", { signal: ctrl.signal })
      .then(async (r) => {
        clearTimeout(t)
        if (!r.ok) {
          resolve({ healthy: false, reason: `endpoint http ${r.status}`, checkedAt: now })
          return
        }
        resolve({ healthy: true, reason: `endpoint up @ ${url}`, checkedAt: now })
      })
      .catch((e: unknown) => {
        clearTimeout(t)
        const m = e instanceof Error ? e.message : String(e)
        resolve({
          healthy: false,
          reason: `workstation unreachable: ${m.slice(0, 80)}`,
          checkedAt: now,
        })
      })
  })
  healthCache[name] = result
  return result
}

router.get("/v1/voice/providers", async (_req, res) => {
  // Probe workstation TTS endpoints in parallel; cached 10 s.
  const pocket = await probeEndpoint("pocket-tts", POCKET_ENDPOINT)
  const pocketHealthy = pocket.healthy
  const pocketReason = pocket.reason
  // Flat MODEL list. Each row reports a `healthy` boolean + `reason`
  // so the dashboard can render a green/red dot without leaking key
  // values. Backend env wins over the runtime-paste store
  // (getRuntimeKey checks process.env after the in-memory map).
  const googleKey = hasRuntimeKey("GOOGLE_API_KEY")
  const elevenKey = hasRuntimeKey("ELEVENLABS_API_KEY")
  const openaiKey = hasRuntimeKey("OPENAI_API_KEY")
  const xaiKey = hasRuntimeKey("XAI_API_KEY")
  res.json({
    providers: [
      {
        id: "gemini-live",
        label: "Gemini Live",
        modelId: "gemini-2.5-flash-native-audio-preview-12-2025",
        type: "realtime",
        backend: "gemini-live",
        distinctive: "med",
        cost_tier: "paid",
        latency_tier: "lowest",
        healthy: googleKey,
        reason: googleKey ? "GOOGLE_API_KEY set" : "GOOGLE_API_KEY not set",
        keySet: googleKey,
      },
      {
        id: "openai-realtime",
        label: "OpenAI GPT-Realtime-2",
        modelId: "gpt-realtime-2",
        type: "realtime",
        backend: "openai-live",
        distinctive: "med",
        cost_tier: "paid",
        latency_tier: "low",
        healthy: openaiKey,
        reason: openaiKey ? "OPENAI_API_KEY set" : "OPENAI_API_KEY not set",
        keySet: openaiKey,
      },
      {
        id: "grok-realtime",
        label: "Grok Voice",
        modelId: "grok-voice-latest",
        type: "realtime",
        backend: "grok-live",
        distinctive: "high",
        cost_tier: "paid",
        latency_tier: "lowest",
        healthy: xaiKey,
        reason: xaiKey ? "XAI_API_KEY set" : "XAI_API_KEY not set",
        keySet: xaiKey,
      },
      {
        id: "elevenlabs",
        label: "ElevenLabs",
        modelId: DEFAULT_EL_MODEL,
        type: "pipeline",
        backend: "elevenlabs",
        distinctive: "high",
        cost_tier: "paid",
        latency_tier: "low",
        healthy: elevenKey,
        reason: elevenKey ? "ELEVENLABS_API_KEY set" : "ELEVENLABS_API_KEY not set",
        keySet: elevenKey,
        defaults: { voiceId: DEFAULT_EL_VOICE_ID, model: DEFAULT_EL_MODEL },
      },
      {
        id: "pocket-tts",
        label: "Pocket TTS (workstation)",
        modelId: "kyutai/tts-1.6b-en_fr",
        type: "pipeline",
        backend: "workstation-pocket",
        distinctive: "high",
        cost_tier: "free",
        latency_tier: "low",
        // Health is the result of a 2 s probe of the workstation
        // endpoint, cached for 10 s. Computed below.
        healthy: pocketHealthy,
        reason: pocketReason,
        keySet: true, // local-only; no key concept
        defaults: { endpoint: POCKET_ENDPOINT },
      },
      {
        id: "webspeech",
        label: "Browser Web Speech",
        modelId: "browser-native",
        type: "pipeline",
        backend: "webspeech",
        distinctive: "low",
        cost_tier: "free",
        latency_tier: "med",
        healthy: true,
        reason: "browser-native, always available",
        keySet: true,
      },
    ],
  })
})

// POST /v1/voice/config - disabled since P12-keys-backend. Keys come
// from container env only (/opt/sandcastles/.env → docker-compose
// passthrough → process.env). The endpoint is kept so any older
// dashboard build doesn't 404, but it never mutates state. The
// response is the current presence flags (so a stale dashboard can
// still render the dot correctly).
router.post("/v1/voice/config", express.json({ limit: "2kb" }), (req, res) => {
  const body = req.body as { elevenlabs_api_key?: unknown; openai_api_key?: unknown; clear?: unknown }
  // Log only the ATTEMPT (not the value) so we can see if a stale
  // dashboard is still trying to paste. Length is omitted on purpose:
  // a 51-char vs 52-char log entry is enough fingerprint to leak via
  // log diff; we report "attempted" only.
  const attempted: string[] = []
  if (typeof body.elevenlabs_api_key === "string" && body.elevenlabs_api_key.trim()) attempted.push("ELEVENLABS_API_KEY")
  if (typeof body.openai_api_key === "string" && body.openai_api_key.trim()) attempted.push("OPENAI_API_KEY")
  if (body.clear === "elevenlabs") attempted.push("clear:ELEVENLABS_API_KEY")
  if (body.clear === "openai") attempted.push("clear:OPENAI_API_KEY")
  if (attempted.length > 0) {
    logEvent("warn", "voice", "POST /v1/voice/config received key-mutation attempt; ignored (env-only since P12-keys-backend)", {
      metadata: { attempted },
    })
  }
  res.json({
    elevenlabs: hasRuntimeKey("ELEVENLABS_API_KEY"),
    openai: hasRuntimeKey("OPENAI_API_KEY"),
    source: "env",
    note: "keys are sourced from container env only; this endpoint no longer mutates",
  })
})

router.post("/v1/voice/tts-pipeline", express.json({ limit: "16kb" }), async (req, res) => {
  const body = req.body as { transcript?: unknown; provider?: unknown; voiceId?: unknown; conversation_id?: unknown; visualModel?: unknown }
  const transcript = typeof body.transcript === "string" ? body.transcript.trim().slice(0, 2000) : ""
  const provider = typeof body.provider === "string" ? body.provider : "webspeech"
  if (!transcript) {
    res.status(400).json({ error: "transcript required" })
    return
  }

  // ── Piece F - conversation memory ───────────────────────────────
  // 1. Resolve conversation_id: client may supply (active conv) or
  //    omit (start fresh). Validate UUID shape; ignore garbage.
  // 2. Create a new conversations row when needed (title seeded from
  //    the first user transcript, capped at 100 chars to match the
  //    /v1/tasks shape in routes/tasks.ts).
  // 3. Load the last N {role, content} pairs as priorMessages.
  // 4. Pass priorMessages into the chat-bridge.
  // 5. Persist BOTH the user transcript and assistant reply.
  // 6. Return conversation_id to the client (JSON + header) so the
  //    next turn can resume.
  let conversationId: string | null = null
  const incomingId = typeof body.conversation_id === "string" ? body.conversation_id : null
  if (incomingId && UUID_REGEX.test(incomingId)) {
    const exists = await query<{ id: string }>(
      "SELECT id FROM conversations WHERE id = $1",
      [incomingId],
    )
    if (exists.rows.length > 0) conversationId = exists.rows[0].id
  }
  if (!conversationId) {
    const titleSeed = transcript.slice(0, 100)
    const created = await query<{ id: string }>(
      "INSERT INTO conversations (title, metadata) VALUES ($1, $2) RETURNING id",
      [titleSeed, JSON.stringify({ source: "sandy-voice", provider })],
    )
    conversationId = created.rows[0].id
    logEvent("info", "voice", "sandy-voice: new conversation created", {
      metadata: { conversation_id: conversationId, provider, title_chars: titleSeed.length },
    })
  } else {
    // Bump updated_at so the history rail sorts by recency.
    await query("UPDATE conversations SET updated_at = NOW() WHERE id = $1", [conversationId])
  }

  // Load prior context (oldest → newest), filtering empty rows.
  const priorRows = await query<{ role: "user" | "assistant" | "system"; content: string }>(
    `SELECT role, content FROM messages
     WHERE conversation_id = $1 AND role <> 'system'
     ORDER BY created_at DESC
     LIMIT $2`,
    [conversationId, VOICE_CONTEXT_WINDOW],
  )
  const priorMessages = priorRows.rows
    .reverse()
    .filter((r) => r.content && r.content.trim().length > 0)
    .map((r) => ({ role: r.role, content: r.content }))

  // Persist user transcript NOW (before chat call) so a chat-bridge
  // failure still leaves the history intact for the operator.
  try {
    await insertMessage({
      conversation_id: conversationId,
      role: "user",
      content: transcript,
    })
  } catch (e) {
    logEvent("warn", "voice", `tts-pipeline failed to insert user message: ${e instanceof Error ? e.message : String(e)}`)
    // Non-fatal - continue with the chat call.
  }

  // Run the SAME chat path used by Piece 2 voice-turn loop. Reuses
  // the existing model resolver + LiteLLM hop, so this never goes
  // near the Orchestrator / routing / model_registry edits.
  // Sandy router (Piece A): voiceTurnToFastModel may now return an
  // intent label + an optional self-contained visual artifact on
  // visual_assist turns. Both are passed through to the client.
  let reply: string
  let model: string
  let latencyMs: number
  let intent: string | undefined
  let visual: { format: string; content: string } | undefined
  let taskRequest: { taskMessage: string } | undefined
  let visualModelUsed: string | undefined
  let visualLatencyMs: number | undefined
  // Visual-model override from the client "Visual model" selector
  // (allowlisted server-side; falls back to the env default).
  const visualModel = typeof body.visualModel === "string" && body.visualModel.trim()
    ? body.visualModel.trim()
    : undefined
  // Intelligence level (Sandy menu) - deepens the smart/visual loop only.
  const effortRaw = (req.body as { effort?: unknown }).effort
  const effort = effortRaw === "low" || effortRaw === "medium" || effortRaw === "high" || effortRaw === "max"
    ? effortRaw
    : undefined
  // Operator persona overrides (Sandy menu): a custom system prompt
  // replaces the base persona; concise appends the direct-answer
  // directive. Composed via persona.ts (length-capped there); when
  // neither is set we pass undefined so the default path is untouched.
  const overrides = req.body as { system_prompt?: unknown; concise?: unknown }
  const customPrompt = typeof overrides.system_prompt === "string" && overrides.system_prompt.trim()
    ? overrides.system_prompt.trim()
    : undefined
  const concise = overrides.concise === true
  const systemInstruction = customPrompt || concise
    ? getSandyPersonaWith({ customPrompt, concise })
    : undefined
  try {
    const r = await voiceTurnToFastModel(transcript, {
      priorMessages,
      visualModel,
      effort,
      conversationId,
      narrateActivity: true,
      systemInstruction,
    })
    reply = r.reply
    model = r.modelUsed
    latencyMs = r.latencyMs
    intent = r.intent
    visual = r.visual
    taskRequest = r.taskRequest
    visualModelUsed = r.visualModelUsed
    visualLatencyMs = r.visualLatencyMs
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logEvent("warn", "voice", `tts-pipeline chat-bridge failed: ${msg}`)
    res.status(502).json({ error: "chat-bridge failed", detail: msg, conversation_id: conversationId })
    return
  }

  // Persist assistant reply (best-effort - log and continue on error
  // so the user still gets their audio/text response).
  try {
    await insertMessage({
      conversation_id: conversationId,
      role: "assistant",
      content: reply,
      model_used: model,
    })
  } catch (e) {
    logEvent("warn", "voice", `tts-pipeline failed to insert assistant message: ${e instanceof Error ? e.message : String(e)}`)
  }

  // Persist any generated visual so it re-renders when the conversation is
  // reopened from history (system envelope, mirrors task_started; excluded
  // from LLM context above).
  if (visual && visual.content) {
    try {
      await insertMessage({
        conversation_id: conversationId,
        role: "system",
        content: JSON.stringify({ type: "visual", format: visual.format, content: visual.content, model: visualModelUsed }),
      })
    } catch (e) {
      logEvent("warn", "voice", `tts-pipeline failed to insert visual: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── Deep-task hand-off (Piece E Phase 2) ─────────────────────────
  // chat-bridge returned a spoken ack; now we (1) create the tasks
  // row, (2) insert a role:"system" marker with the task_id so the
  // chat history shows a task tile, (3) kick off processPlan
  // fire-and-forget, (4) broadcast a task_started WS frame for any
  // listening dashboard, (5) include task_id in the response. The
  // voice turn NEVER waits for completion.
  let taskId: string | null = null
  if (intent === "deep_task" && taskRequest) {
    try {
      const created = await query<{ id: string }>(
        "INSERT INTO tasks (status, input_message, is_orchestrated) VALUES ('planning', $1, true) RETURNING id",
        [taskRequest.taskMessage],
      )
      taskId = created.rows[0].id
      // Link THIS conversation's most-recent user message to the task
      // so existing /v1/tasks/:id GET can find the conversation back-ref
      // (mirrors the linking POST /v1/tasks itself does).
      await query(
        `UPDATE messages SET task_id = $1
         WHERE id = (
           SELECT id FROM messages
           WHERE conversation_id = $2 AND content = $3 AND task_id IS NULL
           ORDER BY created_at DESC LIMIT 1
         )`,
        [taskId, conversationId, taskRequest.taskMessage],
      )
      // System-role marker - picked up by SandyOverlay and rendered
      // as a task tile (distinct styling from regular bubbles).
      // Content is a parseable JSON envelope so the client can read
      // type + task_id without a schema migration.
      await insertMessage({
        conversation_id: conversationId,
        role: "system",
        content: JSON.stringify({
          type: "task_started",
          task_id: taskId,
          summary: taskRequest.taskMessage.slice(0, 200),
          source: "sandy_voice",
          provider,
        }),
      })
      // Broadcast for any listening dashboard (mirrors what
      // routes/tasks.ts POST handler does).
      broadcastEvent({
        type: "task_update",
        task_id: taskId,
        data: { status: "planning", source: "sandy_voice", conversation_id: conversationId },
        timestamp: new Date().toISOString(),
      })
      // Fire-and-forget - same call shape as routes/tasks.ts POST.
      processPlan(taskId, taskRequest.taskMessage, conversationId).catch((err) => {
        logEvent("warn", "voice", `sandy-voice deep_task processPlan failed: ${err instanceof Error ? err.message : String(err)}`, {
          metadata: { task_id: taskId, conversation_id: conversationId },
        })
      })
      logEvent("info", "voice", `sandy-voice deep_task fired: task_id=${taskId}`, {
        metadata: { task_id: taskId, conversation_id: conversationId, message_chars: taskRequest.taskMessage.length },
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logEvent("warn", "voice", `sandy-voice deep_task creation failed: ${msg}`)
      // Don't fail the turn - Sandy already spoke the ack. The operator
      // can re-ask. Surface NO task_id in the response.
      taskId = null
    }
    if (taskId) res.setHeader("X-Sandy-Task-Id", taskId)
  }

  // Expose conversation_id on every code path: JSON body for webspeech,
  // header for the audio-stream pipelines.
  res.setHeader("X-Sandy-Conversation-Id", conversationId)

  // Visual model + latency (Piece visual-model+activity) - so the
  // dashboard HUD + artifact caption show which model produced the
  // visual and how long it took. Header path covers the audio-stream
  // (elevenlabs) pipeline; the webspeech JSON below carries the same.
  if (visualModelUsed) res.setHeader("X-Sandy-Visual-Model", visualModelUsed)
  if (typeof visualLatencyMs === "number") res.setHeader("X-Sandy-Visual-Latency-Ms", String(visualLatencyMs))

  if (provider === "webspeech") {
    res.json({
      provider: "webspeech",
      reply,
      model,
      latency_ms: latencyMs,
      conversation_id: conversationId,
      // Deep-task hand-off (Piece E Phase 2). Null on regular turns;
      // populated when intent=deep_task and the task was created.
      task_id: taskId,
      // Sandy router intent label (Piece A). Always present when the
      // router is enabled; absent when SANDY_ROUTER_ENABLED=0.
      intent,
      // Self-contained visual artifact for the Sandy canvas (Piece B).
      // Only present on visual_assist turns where the model produced
      // a parseable JSON {spoken, visual}. The client renders this in
      // a sandboxed iframe (HTML/SVG) or via react-markdown.
      visual,
      // Visual model + latency for the HUD line + the artifact caption.
      visual_model: visualModelUsed,
      visual_latency_ms: visualLatencyMs,
      // Dev-only thinking-status surfaced via JSON so Debug Mode can
      // render a label instead of pretending there's a reasoning trace.
      thinking: {
        exposed: false,
        text: `no separable thinking exposed for tts-pipeline reply (model=${model}) - chat response only`,
      },
    })
    return
  }

  if (provider === "elevenlabs") {
    const key = getRuntimeKey("ELEVENLABS_API_KEY")
    if (!key) {
      res.status(409).json({
        error: "ELEVENLABS_API_KEY not set",
        hint: "Paste the key into Sandy menu → ElevenLabs key field, then retry.",
        reply, // still send the text so the UI can show what would have been spoken
      })
      return
    }
    const voiceId = typeof body.voiceId === "string" && body.voiceId.trim() ? body.voiceId.trim() : DEFAULT_EL_VOICE_ID
    try {
      const client = new ElevenLabsClient({ apiKey: key })
      const audioStream = await client.textToSpeech.stream(voiceId, {
        text: reply,
        modelId: DEFAULT_EL_MODEL,
        outputFormat: "mp3_22050_32",
      })
      res.setHeader("Content-Type", "audio/mpeg")
      res.setHeader("Cache-Control", "no-store")
      // Surface the model+latency+reply text as headers so the client
      // can render the transcript alongside the audio playback.
      res.setHeader("X-Sandy-Reply-Text", Buffer.from(reply, "utf8").toString("base64"))
      res.setHeader("X-Sandy-Chat-Model", model)
      res.setHeader("X-Sandy-Chat-Latency-Ms", String(latencyMs))
      res.setHeader("X-Sandy-Provider", "elevenlabs")
      if (intent) res.setHeader("X-Sandy-Intent", intent)
      if (visual) {
        // Visual artifact for the Sandy canvas (Piece B). Content is
        // base64'd because raw HTML/SVG/markdown contains chars
        // forbidden in HTTP header values (newlines, non-ASCII).
        res.setHeader("X-Sandy-Visual-Format", visual.format)
        res.setHeader("X-Sandy-Visual-Content", Buffer.from(visual.content, "utf8").toString("base64"))
      }
      // Dev-only thinking-status header; client base64-decodes for Debug HUD.
      res.setHeader("X-Sandy-Thinking-Status", Buffer.from(
        `no separable thinking exposed for elevenlabs pipeline (chat model=${model})`,
        "utf8",
      ).toString("base64"))
      res.status(200)
      // Pipe the SDK's web ReadableStream into the express response.
      const reader = (audioStream as ReadableStream<Uint8Array>).getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) res.write(Buffer.from(value))
        }
        res.end()
      } finally {
        try { reader.releaseLock() } catch { /* fire-and-forget */ }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logEvent("warn", "voice", `tts-pipeline elevenlabs failed: ${msg}`)
      if (!res.headersSent) {
        res.status(502).json({ error: "elevenlabs failed", detail: msg, reply })
      } else {
        res.end()
      }
    }
    return
  }

  if (provider === "pocket-tts") {
    try {
      const upstream = await fetch(POCKET_ENDPOINT + "/v1/audio/speech", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: reply, voice: "default", response_format: "wav" }),
      })
      if (!upstream.ok) {
        const t = await upstream.text().catch(() => "")
        res.status(502).json({ error: "pocket-tts failed", detail: `http ${upstream.status} ${t.slice(0, 200)}`, reply })
        return
      }
      const audio = Buffer.from(await upstream.arrayBuffer())
      res.setHeader("Content-Type", "audio/wav")
      res.setHeader("Cache-Control", "no-store")
      res.setHeader("X-Sandy-Reply-Text", Buffer.from(reply, "utf8").toString("base64"))
      res.setHeader("X-Sandy-Chat-Model", model)
      res.setHeader("X-Sandy-Chat-Latency-Ms", String(latencyMs))
      res.setHeader("X-Sandy-Provider", "pocket-tts")
      if (intent) res.setHeader("X-Sandy-Intent", intent)
      if (visual) {
        res.setHeader("X-Sandy-Visual-Format", visual.format)
        res.setHeader("X-Sandy-Visual-Content", Buffer.from(visual.content, "utf8").toString("base64"))
      }
      res.setHeader("X-Sandy-Thinking-Status", Buffer.from(
        `no separable thinking exposed for pocket-tts (model=kyutai/tts-1.6b-en_fr)`,
        "utf8",
      ).toString("base64"))
      res.status(200).send(audio)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      logEvent("warn", "voice", `tts-pipeline pocket-tts failed: ${msg}`)
      if (!res.headersSent) res.status(502).json({ error: "pocket-tts unreachable", detail: msg, reply })
    }
    return
  }

  res.status(400).json({ error: `unknown provider: ${provider}` })
})

export default router
