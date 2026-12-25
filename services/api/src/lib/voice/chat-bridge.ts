/**
 * In-process bridge from a finalized user transcript to the
 * existing chat completion path (`chatCompletion` in lib/llm.ts).
 *
 * Why in-process not HTTP-self-call: the voice gateway lives in the
 * same Node process as /v1/chat. Re-entering Express via HTTP would
 * require a JWT round trip, double-parse the body, and add 5-15 ms of
 * loopback overhead per turn. Calling `chatCompletion` directly gives
 * us the same model resolver, the same LiteLLM hop, and the same
 * observability log entries that the /v1/chat handler uses for its
 * actual LLM call at routes/chat.ts:664 - minus the persistence and
 * assistants-routing logic that the voice scratch loop intentionally
 * skips (per the goal: voice turns are short, stateless utterances).
 *
 * Sandy Piece A/B (router + visual canvas): when SANDY_ROUTER_ENABLED
 * is on (default), every turn first runs `classifyIntent(userText)`
 * against a cheap model (gemini-3.5-flash). The intent gates the
 * shape of the main chat call: a `visual_assist` turn asks the model
 * to return BOTH a short spoken reply AND a self-contained visual
 * artifact (HTML / markdown / SVG), which the pipeline route ships
 * out to the client. `chat` is today's behavior. `clarify_needed` /
 * `deep_task` are classified but currently fall through to plain
 * chat (TODO(brain) for Pieces C / deep-task).
 */
import { chatCompletion } from "../llm.js"
import { resolveModel, type RoutingContext } from "../router.js"
import { logEvent } from "../observability/logger.js"
import { getSandyPersona } from "./persona.js"
// Smart-Sandy Phase 1 - tools + escalation surface. The fast-path
// classifier still gates whether to escalate; on visual_assist (and
// later deep_task / clarify_needed) we call a stronger model with
// the existing chatCompletion tool-loop.
import { TOOL_DEFINITIONS, executeTool, type ToolContext } from "../tools/registry.js"
import { validateVisualArtifact } from "../tools/emit-visual.js"
import { imageSearch, type ImageHit } from "../tools/image-search.js"
// Live narration - status-on-demand helper for "what are you working on?"
import { isStatusQuery, statusSnapshotForVoice } from "./narrate.js"

// LLMMessage is not exported from llm.ts; mirror its shape here.
type LLMMessage = {
  role: "user" | "assistant" | "system" | "tool"
  content: string | null
}

export type SandyIntent = "chat" | "visual_assist" | "clarify_needed" | "deep_task"

export type SandyVisualFormat = "html" | "markdown" | "svg"

export interface SandyVisual {
  format: SandyVisualFormat
  content: string
}

export interface VoiceTurnResult {
  reply: string
  modelUsed: string
  litellmModel: string
  routingReason: string
  latencyMs: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  /** Router-decided intent (always present when SANDY_ROUTER_ENABLED). */
  intent?: SandyIntent
  /** Self-contained visual artifact, only on `visual_assist` turns. */
  visual?: SandyVisual
  /** The model that handled the visual_assist turn + how long it took
   *  (smart-loop / fast-path round trip). Surfaced to the client for
   *  the Debug HUD line + the artifact-panel caption. */
  visualModelUsed?: string
  visualLatencyMs?: number
  /** Deep-task hand-off marker (Piece E Phase 2). Present only when
   *  intent==="deep_task" AND SANDY_DEEP_TASK_ENABLED. The route
   *  reads `taskMessage` and kicks off the orchestrator. */
  taskRequest?: { taskMessage: string }
}

// Router env-gate. Default ON. Set SANDY_ROUTER_ENABLED=0 to fall
// back to today's behavior exactly.
const ROUTER_ENABLED = (process.env.SANDY_ROUTER_ENABLED ?? "1") !== "0"
const CLASSIFY_MODEL = (process.env.SANDY_INTENT_MODEL || "").trim() || "gemini-3.5-flash"

// Smart-Sandy Phase 1 env-gates.
// SANDY_SMART_ENABLED=0 disables escalation entirely (turns visual_assist
// back into the legacy fast-model inline-JSON path).
// SANDY_VOICE_SMART_MODEL pins the smart model; default "claude-sonnet"
// matches the registered name in model_registry (litellm_model
// "claude-sonnet-4-6"). The router will use modelOverride to pick it.
const SMART_ENABLED = (process.env.SANDY_SMART_ENABLED ?? "1") !== "0"
const SMART_MODEL_NAME = (process.env.SANDY_VOICE_SMART_MODEL || "").trim() || "claude-sonnet"
// Hard ceiling for the smart-tool-loop call (in ms). If the smart
// model + tool rounds don't settle within this window, the bridge
// falls back to the existing fast-model path so a turn NEVER hangs.
// Default 30 s: claude-sonnet-4-6 with a 1500-token cap and a single
// tool round commonly lands in 18-25 s; 20 s was too tight and the
// race tripped a fallback even when the smart call would have settled
// a few hundred ms later. 30 s keeps the operator-perceived "Working
// on it…" window in the same ballpark as a chat-app reply, with the
// fast fallback still catching genuine stalls.
const SMART_TIMEOUT_MS = Number(process.env.SANDY_SMART_TIMEOUT_MS) > 0
  ? Number(process.env.SANDY_SMART_TIMEOUT_MS)
  : 30_000

// ─── Visual-model selector (client override) ─────────────────────────
// The dashboard "Visual model" selector sends one of these verified,
// tool-capable, enabled model_registry names. Anything else (or unset)
// falls back to SMART_MODEL_NAME (env default). The allowlist keeps the
// client from injecting an arbitrary model string into the router.
//   claude-haiku      → fast (default)   {text,code,function_calling}
//   gemini-3.5-flash  → fast             {chat,tools,vision}
//   claude-sonnet     → quality          {…,function_calling,vision}
//   chatjimmy-nano    → experimental keyless fast tier (text only, no tools;
//                       degrades to claude-haiku on the proxy's empty-200)
const SMART_MODEL_ALLOWED = new Set(["claude-haiku", "gemini-3.5-flash", "claude-sonnet", "chatjimmy-nano"])
function resolveSmartModel(override?: string | null): string {
  const o = (override || "").trim()
  return o && SMART_MODEL_ALLOWED.has(o) ? o : SMART_MODEL_NAME
}

// ─── One-voice rule (Piece one-voice-visuals) ───────────────────────
// The Web-Speech spoken-activity narration ("Searching the web…",
// "Putting the visual together…") was REMOVED - it produced a jarring
// SECOND voice over the active voice (ElevenLabs / Pocket / realtime).
// Exactly ONE voice speaks for a visual request: the active voice's
// brief ack (see the suffixes below). The HUD's visual_layer status
// still shows on-screen progress. Deep-task status narration is kept
// (overlap-gated client-side on the active voice's speaking state).

/** Options carried into the smart tool loop: model override (allow-
 *  listed), conversation scope + whether to speak activity lines. */
interface SmartTurnOpts {
  smartModel?: string
  conversationId?: string | null
  narrateActivity?: boolean
  /** On-screen progress: called with a short human label as each tool
   *  call starts ("Finding photos…"). Drives the client thinking bar
   *  via visual_layer frames. Never spoken (one-voice rule). */
  onActivity?: (detail: string) => void
  /** Realtime-only perf: the realtime gateways discard the smart
   *  loop's spoken ack (the live voice speaks for itself), so stop
   *  the tool loop as soon as a valid artifact is captured instead of
   *  paying one more model round for prose nobody hears. NEVER set on
   *  the pipeline path - there `spoken` IS the TTS reply. */
  stopAfterVisual?: boolean
  /** Intelligence level for the smart turn: maps to authentic model
   *  reasoning (reasoning_effort / Claude thinking budgets) and scales
   *  the output cap. The fast path is untouched - latency stays king
   *  there; this only deepens the smart/visual loop. */
  effort?: "low" | "medium" | "high" | "max"
}

// Piece E Phase 2 - deep_task → orchestrator hand-off. Default ON.
// When the classifier returns intent=deep_task and this is enabled,
// we DO NOT call any chat / smart loop. We return a short spoken ack
// to the operator (`reply`) and tag the result with `intent:"deep_task"`
// + a `taskRequest` marker so voice-pipeline.ts kicks off the
// orchestrator task. The classification cost is the only LLM hit on
// this path; everything after is plumbing.
const DEEP_TASK_ENABLED = (process.env.SANDY_DEEP_TASK_ENABLED ?? "1") !== "0"

// Varied acknowledgement pool - picked at random so the operator
// doesn't hear the same phrase every long-running ask.
const DEEP_TASK_ACKS: ReadonlyArray<string> = [
  "On it, I'll let you know when it's done.",
  "Working on that - give me a moment and I'll ping you back.",
  "Got it, I'll come back to you with the results.",
  "Sure, I'll dig into that and let you know what I find.",
  "Starting on that now - I'll surface the result when ready.",
]
function pickDeepTaskAck(): string {
  return DEEP_TASK_ACKS[Math.floor(Math.random() * DEEP_TASK_ACKS.length)]
}

const CLASSIFY_SYSTEM = `You classify a user's voice utterance into ONE of four intents for Sandy, a voice assistant.

Output STRICT JSON only, on a single line, no markdown fences, no prose:
{"intent": "chat" | "visual_assist" | "clarify_needed" | "deep_task"}

Definitions:
- "visual_assist" → the answer is meaningfully better as a VISUAL artifact (diagram, chart, table, comparison, code, layout, map, timeline, math). Default to visual_assist whenever the user says "show", "draw", "diagram", "chart", "graph", "plot", "table", "compare X vs Y", "what does X look like", "render", "visualize", "display", "outline", "list". ALSO visual_assist: WEB / CURRENT-INFO LOOKUPS ("search the web for", "look up", "what's the latest", "news about", "current price/weather of") - the background layer runs the web search and shows the findings.
- "deep_task" → multi-step orchestration (planning, multi-tool, long-running): "build", "set up", "automate", "research and write", "schedule a project", "make me an app/game/widget". ALSO deep_task: any request to CREATE / MAKE / GENERATE a VIDEO, animation, clip, or movie - video generation is a long (1-3 minute) async job the orchestrator runs, NOT a quick side-panel visual. (A still IMAGE stays visual_assist; only moving VIDEO is deep_task.)
- "clarify_needed" → genuinely ambiguous AND a short choice would change the answer.
- "chat" → conversational reply, greetings, factual Q&A, opinions, anything else.

Examples (input → output JSON):
"How are you?"                                              → {"intent":"chat"}
"What's the capital of France?"                             → {"intent":"chat"}
"Show me a bar chart of apples vs oranges"                  → {"intent":"visual_assist"}
"Draw a diagram of the OSI model"                           → {"intent":"visual_assist"}
"Compare React and Vue in a table"                          → {"intent":"visual_assist"}
"Plot sin(x) from 0 to 2pi"                                 → {"intent":"visual_assist"}
"What does a quadratic equation look like?"                 → {"intent":"visual_assist"}
"Render the SVG of a triangle"                              → {"intent":"visual_assist"}
"Search the web for the latest SpaceX launch news"          → {"intent":"visual_assist"}
"What's the current price of Bitcoin?"                      → {"intent":"visual_assist"}
"Set up a daily backup job that emails me the result"       → {"intent":"deep_task"}
"Research the top 5 EV batteries and write me a summary"    → {"intent":"deep_task"}
"Build me an Atari-style game"                              → {"intent":"deep_task"}
"Make me a video of a sunset over the ocean"               → {"intent":"deep_task"}
"Show me a video of a rocket launch"                        → {"intent":"deep_task"}
"Animate a logo spinning"                                   → {"intent":"deep_task"}
"Help me with that"                                         → {"intent":"clarify_needed"}

Return ONLY the JSON object.`

interface ClassifyResult {
  intent: SandyIntent
  classifyMs: number
  classifyModel: string
}

// Local keyword fast-path (perf): utterances with unambiguous visual
// verbs skip the classify LLM round entirely - measured 1.0-2.5 s of
// dead air per turn on gemini-3.5-flash. The patterns mirror the
// CLASSIFY_SYSTEM guidance ("Default to visual_assist whenever the
// user says show / draw / chart / photo of …"). Anything unmatched
// falls through to the LLM classifier, so this can only ADD visual
// turns the prompt already mandates, never remove one. "draw up" /
// "sketch out" are excluded - idiomatic planning phrases that lean
// deep_task, which the LLM should arbitrate.
const VISUAL_FAST_PATTERNS =
  /\b(show (?:me|us)|draw(?! up)|sketch(?! out)|diagram|chart|graph|plot|visuali[sz]e|render|photos? of|pictures? of|images? of|what does .{1,80} look like|search the web|look (?:that |this |it )?up|latest news|news (?:about|on)|current (?:price|weather|score))\b/i

// A VIDEO / animation request is a long async generation (video_generate,
// 1-3 min) - it belongs on the deep_task/orchestrator path, NOT the quick
// visual_assist side-panel path. So a mention of video/animation vetoes the
// visual fast-path even when it also says "show me" / "render", letting the
// LLM classifier route it to deep_task.
const VIDEO_PATTERNS = /\b(video|animation|animate|animated|clip|movie|film|footage)\b/i

function fastClassifyVisual(userText: string): boolean {
  if (VIDEO_PATTERNS.test(userText)) return false
  return VISUAL_FAST_PATTERNS.test(userText)
}

async function classifyIntent(userText: string): Promise<ClassifyResult> {
  const t0 = Date.now()
  if (fastClassifyVisual(userText)) {
    logEvent("info", "voice", "sandy-intent classified", {
      metadata: { intent: "visual_assist", classifyMs: 0, classifyModel: "keyword-fast-path", chars: userText.length, raw: "(keyword fast-path)" },
    })
    return { intent: "visual_assist", classifyMs: Date.now() - t0, classifyModel: "keyword-fast-path" }
  }
  // Resolve the classify model through the router so we get the
  // operator's preferred LiteLLM mapping; falls back to whatever the
  // router thinks is fast+local-friendly for context:"voice".
  const ctx: RoutingContext = {
    context: "voice",
    inputTokenEstimate: Math.ceil(userText.length / 4) + 80,
    capabilities: ["chat"],
    modelOverride: CLASSIFY_MODEL,
  }
  const routed = await resolveModel(ctx)
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: CLASSIFY_SYSTEM },
        { role: "user", content: userText.slice(0, 800) },
      ],
      routed.litellmModel,
      // maxTokens 200 (was 40). gemini-3.5-flash's internal thinking
      // tokens count against the cap; 40 truncated to '{"' before any
      // real output landed. 200 is safe headroom for the JSON object.
      { temperature: 0, maxTokens: 200, costContext: "voice" },
    )
    const raw = (resp.content || "").trim()
    // Try JSON.parse first (most reliable); fall back to a permissive
    // regex if the model wrapped the JSON in markdown fences or prose.
    let intentRaw = ""
    try {
      const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
      const firstBrace = stripped.indexOf("{")
      const lastBrace = stripped.lastIndexOf("}")
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        const parsed = JSON.parse(stripped.slice(firstBrace, lastBrace + 1)) as { intent?: unknown }
        if (typeof parsed.intent === "string") intentRaw = parsed.intent
      }
    } catch { /* fall through to regex */ }
    if (!intentRaw) {
      const match = raw.match(/"intent"\s*:\s*"([^"]+)"/)
      if (match) intentRaw = match[1]
    }
    const valid: SandyIntent[] = ["chat", "visual_assist", "clarify_needed", "deep_task"]
    const intent = (valid as readonly string[]).includes(intentRaw) ? (intentRaw as SandyIntent) : "chat"
    const classifyMs = Date.now() - t0
    logEvent("info", "voice", "sandy-intent classified", {
      metadata: {
        intent,
        classifyMs,
        classifyModel: resp.model,
        chars: userText.length,
        // Truncated raw response so we can see what the classifier
        // actually emitted when intent==chat-fallback misbehaves.
        raw: raw.slice(0, 120),
      },
    })
    return { intent, classifyMs, classifyModel: resp.model }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logEvent("warn", "voice", `sandy-intent classify failed (falling back to chat): ${msg}`)
    return { intent: "chat", classifyMs: Date.now() - t0, classifyModel: routed.litellmModel }
  }
}

const VISUAL_ASSIST_SYSTEM_SUFFIX = `

VISUAL ASSIST MODE - this turn benefits from a visual artifact.

You MUST respond with strict JSON on a single line, no prose, no markdown fences, with EXACTLY this shape:

{"spoken":"<one or two short sentences for Sandy to speak aloud>","visual":{"format":"html"|"markdown"|"svg","content":"<self-contained markup>"}}

Rules:
- "spoken" is what Sandy says aloud: a BRIEF, varied hold/ready ACK - e.g. "Hold on a second", "One sec, building that", "Let me pull that up", "Here it is". ONE short sentence, plain spoken English, no formatting. NEVER say you can't display/show images - the panel renders the visual. Do NOT describe the artifact.
- "visual" carries the artifact the user will see:
  - format "html": a complete self-contained HTML fragment with inline CSS, NO external <script src=>, NO external <link rel=stylesheet>, NO network calls. SVG inside <svg>...</svg> is fine. Wrap in a <div> root.
  - format "markdown": GitHub-Flavored Markdown - tables, lists, code blocks, math via \`$...$\`. NO raw HTML.
  - format "svg": a complete <svg>...</svg> element with inline styling. NO external refs.
- Pick the simplest format that answers the request. Markdown is preferred for tables / lists / comparisons. SVG / HTML for diagrams / charts. HTML when you need layout + color blocks.
- The visual is self-contained: a viewer will render it in a sandboxed iframe with no network access.
- BACKGROUND (blend in): use a TRANSPARENT or near-black (#0a0a0a) background, NEVER white/light/opaque - the artifact is shown on a dark blended overlay. Use light text/strokes; for SVG don't draw a full-canvas white rect.
- Keep the total response under ~3000 characters.`

// ─── Smart-Sandy escalation (Piece E Phase 1) ────────────────────────
//
// System prompt for the smart model when intent is visual_assist.
// It instructs the model to: (1) speak a short reply, (2) call the
// emit_visual tool with the artifact, (3) retry on validator errors,
// (4) optionally use web_search / image_generate for reference URLs.
const SMART_VISUAL_SYSTEM_SUFFIX = `

VISUAL ASSIST MODE - voice turn that deserves a visual artifact.

You have these tools available:

- emit_visual({format: "html"|"markdown"|"svg", content}): Required.
  Emit a self-contained visual artifact. The wrapper validates and
  replies "ok" or a SPECIFIC error string (parse_error: ..., oversized,
  external_script, external_stylesheet, mixed_content). On error,
  FIX the issue and call emit_visual again - you have multiple rounds.
  Rules: no <script src=>, no <link rel=stylesheet>, no http:// refs
  (only https), inline CSS only, 64 KB cap, SVG must be well-formed.
  Use SVG for diagrams / charts, HTML for layouts / colored blocks,
  Markdown for tables / lists.
  BACKGROUND (blend in): the artifact is shown on a DARK, blended
  overlay - make its background TRANSPARENT (preferred) or a near-black
  dark color (#0a0a0a). NEVER use a white / light / opaque page or box.
  For SVG, do NOT draw a full-canvas white/opaque background rect - let
  it show through; use light strokes/text. For HTML, keep html/body
  background transparent and text light. Images: show the FULL image -
  width:100%; height:auto; NEVER fixed-height object-fit:cover crops.
  Round the corners (border-radius ~10px, overflow:hidden). Captions go
  in an absolutely-positioned overlay at the image bottom, hidden by
  default (opacity:0) and revealed on figure:hover via a CSS opacity
  transition - never as always-visible text under the image.

- web_search({query}): Optional. Find TEXT info (titles + snippets +
  https page URLs). Use for facts, definitions, current events, links
  to articles. Does NOT return image URLs.
  INFO LOOKUPS: when the ask is informational ("search the web for X",
  "latest news on X", "current price of X"), call web_search FIRST,
  then emit_visual a compact HTML summary card: 3-6 headline bullets
  with the key facts, each with its source link. The spoken reply
  stays a brief ack - the panel delivers the findings.

- image_search({query, count?}): Optional. Find REAL PHOTOGRAPHS on
  the web via SearXNG. Web image results are often OFF-TOPIC, so use this
  ONLY when the user needs an actual real-world photo of a SPECIFIC named
  thing (a real place/person/product/event) or explicitly says "find a
  real photo of" / "the actual photo of". Request count>=5, then embed the
  ONE result whose title/page_url most clearly matches the request. If NONE
  of the results clearly match the subject (or reason="no_https_results"),
  DO NOT embed a wrong image - fall back to image_generate instead. Cite
  page_url in your spoken reply when you use a real photo.

- image_generate({prompt, model:"auto", size:"1024x1024"}): Optional.
  CREATE a new image that reliably MATCHES the request. Persists to the
  files store and returns an https URL embeddable as <img src="...">.
  This is the DEFAULT for "an image of X", "show me a X", "a picture of a
  X" when X is a generic object, vehicle, animal, scene, or concept
  (e.g. "an image of a hot rod", "a picture of a mountain lake") - a
  generated image reliably shows exactly what was asked, whereas web search
  frequently returns unrelated pictures. Write a rich, specific prompt from
  the user's words (subject + key attributes + style) so the output matches
  what they described.

CHOOSING BETWEEN image_generate (DEFAULT) vs image_search:
  - "an image of a hot rod"                  → image_generate (reliable match)
  - "show me a picture of a mountain lake"   → image_generate
  - "draw me a red panda wearing a hat"      → image_generate (custom)
  - "make a logo for my coffee shop"         → image_generate (custom)
  - "find the actual photo of the Eiffel Tower" → image_search (specific real place)
  - "what does a pangolin look like"         → image_search (real specific animal)
  Rule of thumb: if a WEB search might return something unrelated, generate
  it instead so the result always matches the request.

Workflow for THIS turn:

1. Decide WHAT to draw. If you need facts or a reference image,
   call web_search / image_generate FIRST.
2. Call emit_visual EXACTLY ONCE per turn with the final artifact.
   If the validator returns an error, fix and retry within this
   same turn (you have rounds remaining).
3. After emit_visual returns "ok", finish your turn with a BRIEF,
   varied spoken ACKNOWLEDGEMENT - e.g. "Hold on a second", "One sec,
   building that", "Let me pull that up", "Here it is", "Got that for
   you". Plain spoken English; no markdown; no JSON wrapper. Do NOT
   describe or recite the artifact - the side panel shows it. NEVER say
   you can't display / show images or visuals; they DO render.

IMPORTANT: Your FINAL message (after the last tool round) is the spoken
reply - a brief hold/ready ack ONLY (one short sentence). NEVER a
refusal or an "I can't show/display images" disclaimer, and not a
description. The visual is delivered via the emit_visual tool; do NOT
inline SVG or HTML in your spoken text.`

// In-process toolset surfaced to Smart-Sandy. A narrow subset -
// emit_visual + web_search + image_generate. Other registry tools
// (file ops, calendar, email, postgres, etc.) are deferred to Phase 2
// when we wire deep_task → orchestrator.
function smartToolset() {
  const wanted = ["emit_visual", "web_search", "image_search", "image_generate"] as const
  return wanted
    .map((n) => TOOL_DEFINITIONS[n])
    .filter((d): d is NonNullable<typeof d> => Boolean(d))
}

interface SmartTurnResult {
  spoken: string
  visual: SandyVisual | null
  modelUsed: string
  litellmModel: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  toolCalls: { name: string; outcome: string }[]
}

/**
 * Run a smart-model tool-loop for a visual_assist turn.
 *
 * - Resolves SMART_MODEL_NAME via the router (modelOverride wins).
 * - Calls chatCompletion with the focused toolset + an onToolCall
 *   callback that:
 *     · handles emit_visual inline (validates + stashes the artifact)
 *     · delegates web_search / image_generate to executeTool with
 *       bypassPermissions (voice has no assistant identity)
 * - Returns { spoken, visual, …telemetry } when the model produces
 *   a no-tool final message.
 *
 * Throws on tool-loop overflow or smart-model failure - the caller
 * handles fallback to the fast-model path.
 */
async function runSmartVisualTurn(
  userText: string,
  systemContent: string,
  priorMessages: LLMMessage[] = [],
  smartOpts: SmartTurnOpts = {},
): Promise<SmartTurnResult> {
  const ctx: RoutingContext = {
    context: "voice",
    inputTokenEstimate: Math.ceil(userText.length / 4) + 400,
    capabilities: ["chat"],
    // Honor the client's allowlisted "Visual model" selection; else env.
    modelOverride: resolveSmartModel(smartOpts.smartModel),
  }
  const routed = await resolveModel(ctx)

  // Tool-execution context. The voice scratch has no assistant id;
  // bypassPermissions=true is the same gate the workflow executor
  // uses (the saved spec IS the user's authorization). workspaceDir
  // is /tmp because we don't actually use file_* tools in this set.
  const toolCtx: ToolContext = {
    assistantId: "sandy-voice",
    workspaceDir: "/tmp/sandy-voice",
    bypassPermissions: true,
  }

  // Captured emit_visual artifact. Populated by onToolCall when
  // emit_visual returns success.
  let capturedVisual: SandyVisual | null = null
  const toolCalls: { name: string; outcome: string }[] = []

  const activityLabels: Record<string, string> = {
    web_search: "Searching the web…",
    image_search: "Finding photos…",
    image_generate: "Generating an image…",
    emit_visual: "Composing the visual…",
  }

  const onToolCall = async (name: string, args: Record<string, unknown>): Promise<string> => {
    // (one-voice) No spoken-activity narration here - removed so only the
    // active voice's ack speaks. See the one-voice comment above.
    // On-screen progress detail for the client thinking bar.
    smartOpts.onActivity?.(activityLabels[name] ?? `Running ${name}…`)
    if (name === "emit_visual") {
      const v = validateVisualArtifact(args)
      const outcome = v.success ? "ok" : v.result
      toolCalls.push({ name, outcome })
      if (v.success && v.artifact) {
        // Last good artifact wins (multiple calls allowed for retries).
        capturedVisual = v.artifact as SandyVisual
      }
      return v.result
    }
    // Delegate to the generic registry executor.
    try {
      const r = await executeTool(name, args, toolCtx)
      toolCalls.push({ name, outcome: r.success ? "ok" : (r.error ?? r.result) })
      return r.result || r.error || ""
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toolCalls.push({ name, outcome: `error: ${msg}` })
      return `Error executing ${name}: ${msg}`
    }
  }

  // Memory: persona system → prior conversation turns → current user.
  const messages: LLMMessage[] = [
    { role: "system", content: systemContent },
    ...priorMessages,
    { role: "user", content: userText },
  ]

  // Intelligence levels: deeper effort gets authentic model reasoning AND a
  // bigger output cap (thinking tokens count against max_tokens on Claude).
  const effort = smartOpts.effort
  const smartMaxTokens = effort === "max" ? 16000 : effort === "high" ? 8000 : 4000
  const resp = await chatCompletion(messages, routed.litellmModel, {
    temperature: 0.4,
    // Base 4000, not 1500: emit_visual's artifact travels inside the
    // tool-call arguments, and 1500 truncated any diagram past ~1 KB
    // mid-JSON - the parse fell back to {}, the validator said
    // empty_content, and the model burned 2-3 blind ~8 s retries
    // before shrinking the artifact under the cap. 4000 tokens
    // (~16 KB) clears every artifact the prompt allows (~3 KB).
    maxTokens: smartMaxTokens,
    tools: smartToolset(),
    onToolCall,
    reasoningEffort: effort,
    // Realtime path only: once a valid artifact is captured, skip the
    // final prose round - its output is discarded there anyway.
    stopAfterToolCall: smartOpts.stopAfterVisual
      ? (name) => name === "emit_visual" && capturedVisual !== null
      : undefined,
    costContext: "voice_smart",
  })

  return {
    spoken: (resp.content || "").trim(),
    visual: capturedVisual,
    modelUsed: resp.model,
    litellmModel: routed.litellmModel,
    inputTokens: resp.input_tokens,
    outputTokens: resp.output_tokens,
    costUsd: resp.cost_usd,
    toolCalls,
  }
}

function extractVisualResult(raw: string): { spoken: string; visual: SandyVisual | null } {
  // Tolerate code fences, leading prose, trailing prose. Find the
  // first {...} JSON object and parse it.
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim()
  // Heuristic: find first { and matching last } at the outermost level.
  const firstBrace = stripped.indexOf("{")
  const lastBrace = stripped.lastIndexOf("}")
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return { spoken: raw.trim(), visual: null }
  }
  const jsonSlice = stripped.slice(firstBrace, lastBrace + 1)
  try {
    const parsed = JSON.parse(jsonSlice) as { spoken?: unknown; visual?: { format?: unknown; content?: unknown } }
    const spoken = typeof parsed.spoken === "string" ? parsed.spoken.trim() : ""
    const visualRaw = parsed.visual
    if (!visualRaw || typeof visualRaw !== "object") return { spoken: spoken || raw.trim(), visual: null }
    const format = visualRaw.format
    const content = visualRaw.content
    const validFormats: SandyVisualFormat[] = ["html", "markdown", "svg"]
    if (
      typeof format === "string" &&
      (validFormats as readonly string[]).includes(format) &&
      typeof content === "string" &&
      content.trim().length > 0
    ) {
      // Hard cap to defend the WS/HTTP frame size.
      const trimmedContent = content.slice(0, 64_000)
      return { spoken: spoken || raw.trim(), visual: { format: format as SandyVisualFormat, content: trimmedContent } }
    }
    return { spoken: spoken || raw.trim(), visual: null }
  } catch {
    return { spoken: raw.trim(), visual: null }
  }
}

// ─── Gallery fast-path (realtime perf) ───────────────────────────────
// For a plain "photos of X" ask, the smart loop spends two model
// rounds: one to decide on image_search, one to hand-write gallery
// HTML through tool-call tokens (~6-9 s on haiku). The layout is
// entirely mechanical, so this path calls image_search directly and
// templates the same dark-overlay gallery in code - zero model rounds.
// Conservative by construction:
//   - only fires on short "photo(s)/picture(s)/image(s)/pic(s) of
//     <subject>" utterances where the subject runs to the end,
//   - never when a creation verb (draw/generate/make/…) appears -
//     that is image_generate territory and needs the model's judgment,
//   - never when comparison/layout words appear (table/chart/compare),
//   - falls through to the smart loop on no/empty search results.
const GALLERY_CREATE_VERBS = /\b(draw|generate|make|create|paint|imagine|design|invent)\b/i
const GALLERY_LAYOUT_WORDS = /\b(compare|versus|vs|table|chart|diagram|graph)\b/i
const GALLERY_ASK = /\b(?:photos?|pictures?|images?|pics?)\s+of\s+(.{2,80})$/i

function extractGalleryQuery(userText: string): string | null {
  const text = userText.trim().replace(/[.!?\s]+$/, "")
  if (text.length > 100) return null // long asks tend to carry extra clauses
  if (GALLERY_CREATE_VERBS.test(text) || GALLERY_LAYOUT_WORDS.test(text)) return null
  const match = GALLERY_ASK.exec(text)
  if (!match) return null
  const subject = match[1].replace(/\b(please|thanks?)$/i, "").trim()
  return subject.length >= 2 ? subject : null
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

// Same visual language the smart model is prompted toward: transparent
// background, light text, rounded masonry cards - so fast-path
// galleries are indistinguishable from model-built ones in the panel.
// Images are NEVER cropped (full aspect ratio, no object-fit:cover);
// captions sit in a bottom overlay hidden until hover (pure CSS -
// the sandbox="" iframe allows no scripts).
function galleryHtml(subject: string, hits: ImageHit[]): string {
  const cells = hits.map((h) => `
    <figure>
      <img src="${escapeHtml(h.image_url)}" alt="${escapeHtml(h.title || subject)}" loading="lazy">
      <figcaption>${escapeHtml(h.title || subject)}</figcaption>
    </figure>`).join("")
  return `<div class="sandy-gallery">
  <style>
    .sandy-gallery { column-count: 2; column-gap: 10px; background: transparent; color: #e4e4e7; font-family: ui-sans-serif, system-ui, sans-serif; }
    .sandy-gallery figure { position: relative; margin: 0 0 10px; border-radius: 10px; overflow: hidden; break-inside: avoid; background: rgba(255,255,255,0.04); }
    .sandy-gallery img { width: 100%; height: auto; display: block; }
    .sandy-gallery figcaption { position: absolute; left: 0; right: 0; bottom: 0; padding: 18px 10px 8px; font-size: 11px; line-height: 1.35; color: #e4e4e7; background: linear-gradient(transparent, rgba(0,0,0,0.78)); opacity: 0; transition: opacity 160ms ease; }
    .sandy-gallery figure:hover figcaption { opacity: 1; }
  </style>
  ${cells}
</div>`
}

/**
 * Realtime-parallel visual layer (Piece RT-Visual).
 *
 * Realtime voices (Gemini Live, OpenAI Realtime) can't tool-call
 * mid-session, so they can't render visuals themselves. This wrapper
 * is fire-and-forget by the realtime gateways: classify the user
 * transcript; if visual_assist or deep_task, run the same smart
 * tool loop the pipeline path uses (Sonnet + emit_visual +
 * image_search + image_generate) and return the validated visual.
 * The realtime gateway pushes the result as a new WS frame.
 *
 * NEVER blocks audio. Returns null on chat / clarify_needed. Throws
 * on hard errors (caller catches + logs silently).
 */
export async function buildVisualForRealtime(
  userText: string,
  priorMessages: LLMMessage[] = [],
  rtOpts: SmartTurnOpts & {
    /** Progress hook for the gateway's visual_layer WS frames:
     *  fired with "building" once the classifier commits to a visual
     *  turn (so chat turns never show a build phase), then again with
     *  a detail label per tool call ("Finding photos…"). */
    onPhase?: (status: "building", detail?: string) => void
  } = {},
): Promise<{ intent: SandyIntent; visual: SandyVisual | null; modelUsed?: string; latencyMs: number; toolCalls?: string }> {
  const t0 = Date.now()
  const c = await classifyIntent(userText)
  // Only visual_assist triggers the smart loop. deep_task returns
  // immediately - the realtime gateway dispatches those to the
  // orchestrator (task tiles + narrated progress), which is the right
  // machinery for "build me X" asks; burning a smart-loop round on a
  // one-shot visual for them was both wrong and wasteful.
  if (c.intent !== "visual_assist") {
    return { intent: c.intent, visual: null, latencyMs: Date.now() - t0 }
  }
  if (!SMART_ENABLED) {
    return { intent: c.intent, visual: null, latencyMs: Date.now() - t0 }
  }
  // Gallery fast-path: plain "photos of X" asks skip the smart loop
  // entirely (see extractGalleryQuery above). Any miss falls through.
  if (c.intent === "visual_assist") {
    const galleryQuery = extractGalleryQuery(userText)
    if (galleryQuery) {
      rtOpts.onPhase?.("building", "Finding photos…")
      try {
        const search = await imageSearch({ query: galleryQuery, count: 4 })
        if (search.results && search.results.length > 0) {
          const v = validateVisualArtifact({ format: "html", content: galleryHtml(galleryQuery, search.results) })
          if (v.success && v.artifact) {
            logEvent("info", "voice", "realtime gallery fast-path", {
              metadata: { query: galleryQuery, hits: search.results.length, latency_ms: Date.now() - t0 },
            })
            return {
              intent: c.intent,
              visual: v.artifact as SandyVisual,
              modelUsed: "image-search-direct",
              latencyMs: Date.now() - t0,
              toolCalls: "image_search:ok | gallery-template:ok",
            }
          }
        }
        // No usable hits - the smart loop below can rephrase the
        // query or choose image_generate instead.
      } catch { /* fall through to the smart loop */ }
    }
  }
  rtOpts.onPhase?.("building")
  const persona = getSandyPersona()
  const systemContent = persona + SMART_VISUAL_SYSTEM_SUFFIX
  // (one-voice) No Web-Speech escalation narration - the realtime model
  // speaks its own brief ack; the parallel visual just renders.
  try {
    const smart = await Promise.race([
      runSmartVisualTurn(userText, systemContent, priorMessages, {
        ...rtOpts,
        stopAfterVisual: true,
        onActivity: (detail) => rtOpts.onPhase?.("building", detail),
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`realtime-visual-timeout: ${SMART_TIMEOUT_MS}ms exceeded`)), SMART_TIMEOUT_MS),
      ),
    ])
    return {
      intent: c.intent,
      visual: smart.visual ?? null,
      modelUsed: smart.modelUsed,
      latencyMs: Date.now() - t0,
      toolCalls: smart.toolCalls.map((t) => `${t.name}:${t.outcome.slice(0, 40)}`).join(" | "),
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logEvent("warn", "voice", `realtime parallel-visual failed (${msg})`, {
      metadata: { intent: c.intent, smart_model: SMART_MODEL_NAME, smart_error: msg },
    })
    throw err
  }
}

export async function voiceTurnToFastModel(
  userText: string,
  opts?: {
    systemInstruction?: string
    modelOverride?: string
    /**
     * Conversation memory (Piece F). When supplied, the most-recent
     * N {role, content} pairs from this conversation are prepended
     * AFTER the system persona and BEFORE the current user turn, so
     * the model has context for a follow-up like "and add tennis at
     * 2" referring to the prior bar chart. Pass [] (or omit) for a
     * fresh conversation.
     */
    priorMessages?: LLMMessage[]
    /** Visual-model override from the client "Visual model" selector
     *  (allowlisted in resolveSmartModel; else env default). */
    visualModel?: string
    /** Intelligence level for smart turns (Sandy menu). */
    effort?: "low" | "medium" | "high" | "max"
    /** Conversation id - scopes the spoken-activity narration frames. */
    conversationId?: string | null
    /** When true, Sandy speaks short activity lines during the smart
     *  tool loop via the Web-Speech narration side-channel. */
    narrateActivity?: boolean
  },
): Promise<VoiceTurnResult> {
  const t0 = Date.now()

  // ── Status-on-demand (Piece Live-Narrate) ───────────────────────
  // "What are you working on / status / are you done" - answered
  // locally from Postgres + BullMQ state without firing the
  // classifier or any LLM. The reply is a one-shot spoken summary.
  if (isStatusQuery(userText)) {
    const reply = await statusSnapshotForVoice()
    const latencyMs = Date.now() - t0
    logEvent("info", "voice", "voice-turn status-on-demand", {
      metadata: { latency_ms: latencyMs, reply_chars: reply.length },
    })
    return {
      reply,
      modelUsed: "sandy-status-snapshot",
      litellmModel: "(none)",
      routingReason: "status-on-demand: snapshot from Postgres",
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      intent: "chat",
    }
  }

  // ── Router preflight (env-gated). ────────────────────────────────
  let intent: SandyIntent = "chat"
  let classifyMs = 0
  if (ROUTER_ENABLED) {
    const c = await classifyIntent(userText)
    intent = c.intent
    classifyMs = c.classifyMs
  }
  // TODO(brain): wire clarify_needed (Piece C) + deep_task (Orchestrator
  // handoff). For this pass we classify them but still run plain chat.

  const persona = opts?.systemInstruction ?? getSandyPersona()

  // ── Deep-task hand-off (Piece E Phase 2) ────────────────────────
  // When the classifier returns deep_task and the env-gate is on, we
  // skip the chat / smart paths entirely. The reply is a short spoken
  // ack; the route reads `taskRequest.taskMessage` and kicks off the
  // orchestrator (`processPlan`). NEVER blocks on completion.
  if (intent === "deep_task" && DEEP_TASK_ENABLED) {
    const ack = pickDeepTaskAck()
    const latencyMs = Date.now() - t0
    logEvent("info", "voice", "voice-turn deep_task ack", {
      metadata: {
        intent,
        classify_ms: classifyMs,
        input_chars: userText.length,
        ack_chars: ack.length,
        latency_ms: latencyMs,
      },
    })
    return {
      reply: ack,
      modelUsed: "sandy-deep-task-ack",
      litellmModel: "(none)",
      routingReason: "deep-task: route hands off to orchestrator",
      latencyMs,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      intent,
      taskRequest: { taskMessage: userText },
    }
  }

  // ── Smart-Sandy escalation (Phase 1) ────────────────────────────
  // When intent === "visual_assist" AND SANDY_SMART_ENABLED:
  //   1. Resolve a strong tool-capable model via SANDY_VOICE_SMART_MODEL.
  //   2. Run chatCompletion with tools=[emit_visual, web_search,
  //      image_generate] and the existing onToolCall loop.
  //   3. Race against SANDY_SMART_TIMEOUT_MS (default 20 s) so a slow
  //      turn falls back to the fast path instead of hanging.
  //   4. On any timeout / error, fall through to the legacy fast-model
  //      JSON-extract path so the operator still gets a reply.
  if (intent === "visual_assist" && SMART_ENABLED) {
    const smartSystem = persona + SMART_VISUAL_SYSTEM_SUFFIX
    // (one-voice) No Web-Speech escalation narration - the active voice's
    // brief ack (the smart reply) is the only voice for a visual turn.
    try {
      const smart = await Promise.race([
        runSmartVisualTurn(userText, smartSystem, opts?.priorMessages ?? [], {
          smartModel: opts?.visualModel,
          effort: opts?.effort,
          conversationId: opts?.conversationId,
          narrateActivity: opts?.narrateActivity,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`smart-sandy-timeout: ${SMART_TIMEOUT_MS}ms exceeded`)), SMART_TIMEOUT_MS),
        ),
      ])
      const latencyMs = Date.now() - t0
      logEvent("info", "voice", "voice-turn smart round trip", {
        metadata: {
          model: smart.modelUsed,
          intent,
          visual_attached: Boolean(smart.visual),
          visual_format: smart.visual?.format,
          classify_ms: classifyMs,
          input_chars: userText.length,
          output_chars: smart.spoken.length,
          latency_ms: latencyMs,
          cost_usd: smart.costUsd,
          tool_calls: smart.toolCalls.map((t) => `${t.name}:${t.outcome.slice(0, 40)}`).join(" | "),
        },
      })
      return {
        reply: smart.spoken,
        modelUsed: smart.modelUsed,
        litellmModel: smart.litellmModel,
        routingReason: `smart-escalation (override=${resolveSmartModel(opts?.visualModel)})`,
        latencyMs,
        inputTokens: smart.inputTokens,
        outputTokens: smart.outputTokens,
        costUsd: smart.costUsd,
        intent,
        visual: smart.visual ?? undefined,
        // The smart model ran for this visual_assist turn - surface it
        // (+ latency) so the HUD confirms the SELECTED model was used.
        visualModelUsed: smart.modelUsed,
        visualLatencyMs: latencyMs,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // Fall through to fast-model path. The operator still gets a
      // spoken reply (and possibly a legacy inline-JSON visual if the
      // fast model happens to produce one).
      logEvent("warn", "voice", `smart-sandy escalation failed (${msg}) - falling back to fast model`, {
        metadata: { intent, smart_model: SMART_MODEL_NAME, smart_error: msg },
      })
    }
  }

  // ── Fast-model path (default + smart-failure fallback) ──────────
  const ctx: RoutingContext = {
    context: "voice",
    inputTokenEstimate: Math.ceil(userText.length / 4),
    capabilities: ["chat"],
    modelOverride: opts?.modelOverride ?? process.env.SANDY_VOICE_TEXT_MODEL ?? undefined,
  }
  const routed = await resolveModel(ctx)

  const systemContent = intent === "visual_assist"
    ? persona + VISUAL_ASSIST_SYSTEM_SUFFIX
    : persona

  // Visual_assist needs significant headroom: model emits JSON wrapper
  // + SVG/HTML body, AND gemini-3.5-flash internal "thinking" tokens
  // count against the cap. Empirically 2048 truncated at ~507 chars
  // mid-SVG-string and broke JSON.parse - see proof/sandy/router-canvas.md.
  const maxTokens = intent === "visual_assist" ? 6000 : 256

  // Memory: persona system → prior conversation turns → current user.
  const messages: LLMMessage[] = [
    { role: "system", content: systemContent },
    ...(opts?.priorMessages ?? []),
    { role: "user", content: userText },
  ]

  const resp = await chatCompletion(messages, routed.litellmModel, {
    temperature: intent === "visual_assist" ? 0.4 : 0.5,
    maxTokens,
    costContext: "voice",
  })

  // ── Visual extraction (visual_assist only). ──────────────────────
  let reply = resp.content
  let visual: SandyVisual | undefined
  if (intent === "visual_assist") {
    const split = extractVisualResult(resp.content)
    if (split.visual) {
      reply = split.spoken
      visual = split.visual
    } else {
      // Model failed to produce a parseable artifact - surface the
      // raw text as the spoken reply, log the miss. The dot/panel
      // simply doesn't render; no error to the user.
      logEvent("warn", "voice", "visual_assist returned no parseable artifact", {
        metadata: { model: resp.model, chars: resp.content.length, preview: resp.content.slice(0, 200) },
      })
    }
  }

  const latencyMs = Date.now() - t0
  logEvent("info", "voice", "voice-turn round trip", {
    metadata: {
      model: resp.model,
      intent,
      visual_attached: Boolean(visual),
      visual_format: visual?.format,
      classify_ms: classifyMs,
      input_chars: userText.length,
      output_chars: resp.content.length,
      latency_ms: latencyMs,
      cost_usd: resp.cost_usd,
    },
  })

  return {
    reply,
    modelUsed: resp.model,
    litellmModel: routed.litellmModel,
    routingReason: routed.reason,
    latencyMs,
    inputTokens: resp.input_tokens,
    outputTokens: resp.output_tokens,
    costUsd: resp.cost_usd,
    intent,
    visual,
    // Fast-path also produced a visual (legacy inline-JSON) - report it.
    visualModelUsed: visual ? resp.model : undefined,
    visualLatencyMs: visual ? latencyMs : undefined,
  }
}
