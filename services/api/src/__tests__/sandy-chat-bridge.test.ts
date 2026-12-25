/**
 * Sandy chat-bridge - Behaviors 1, 2, 3, 5, 6 (server helper).
 *
 * Mocks chatCompletion, resolveModel, executeTool, emit-visual
 * validator, persona, narrate, logger. Never hits LiteLLM / DB.
 *
 * chatCompletion mock routes by the system-prompt content:
 *   - CLASSIFY_SYSTEM   → returns {"intent": <queued intent>}
 *   - VISUAL suffix + tools → drives the smart tool loop
 *   - otherwise         → plain fast-model reply
 *
 * Latency-guard test: SANDY_SMART_TIMEOUT_MS is forced to 200ms BEFORE
 * import so the race resolves quickly.
 */
import { test, mock, beforeEach } from "node:test"
import assert from "node:assert/strict"

process.env.SANDY_SMART_TIMEOUT_MS = "200"
process.env.SANDY_SMART_ENABLED = "1"
process.env.SANDY_DEEP_TASK_ENABLED = "1"
process.env.SANDY_ROUTER_ENABLED = "1"

// ── Mocks ──────────────────────────────────────────────────────────
let nextIntent = "chat"
let chatCalls: Array<{ messages: Array<{ role: string; content: string | null }>; model?: string; options?: Record<string, unknown> }> = []
// When set, the smart tool-loop call (opts.tools present) uses this to
// drive onToolCall + the final reply. Default: emit a valid visual.
let smartBehavior: "emit_ok" | "hang" | "no_visual" | "tool_delegate" = "emit_ok"
// When set, the classifier returns raw non-JSON to exercise the
// tolerant parse fallback.
let classifierRaw: string | null = null

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string | null }>,
      model?: string,
      options?: { tools?: unknown[]; onToolCall?: (n: string, a: Record<string, unknown>) => Promise<string>; maxTokens?: number },
    ) => {
      chatCalls.push({ messages, model, options })
      const sys = String(messages[0]?.content ?? "")
      // Classifier call.
      if (sys.includes("You classify a user's voice utterance")) {
        const content = classifierRaw !== null ? classifierRaw : JSON.stringify({ intent: nextIntent })
        return { content, model: "gemini-3.5-flash", input_tokens: 10, output_tokens: 5, cost_usd: 0.0001 }
      }
      // Smart tool-loop call (tools present).
      if (options?.tools && options.tools.length > 0 && options.onToolCall) {
        if (smartBehavior === "hang") {
          // Never settle within the 200ms race window.
          await new Promise((r) => setTimeout(r, 1500))
          return { content: "late", model: "claude-sonnet-4-6", input_tokens: 1, output_tokens: 1, cost_usd: 0 }
        }
        if (smartBehavior === "emit_ok") {
          await options.onToolCall("emit_visual", { format: "svg", content: "<svg/>" })
        }
        if (smartBehavior === "tool_delegate") {
          // Exercise the executeTool delegation branch (non-emit tools).
          await options.onToolCall("web_search", { query: "x" })
          await options.onToolCall("emit_visual", { format: "html", content: "<div>x</div>" })
        }
        // smartBehavior === "no_visual": never calls emit_visual.
        return { content: "Here is your chart.", model: "claude-sonnet-4-6", input_tokens: 50, output_tokens: 20, cost_usd: 0.04 }
      }
      // Plain fast-model reply.
      return { content: "The capital of France is Paris.", model: "gemini-3.5-flash", input_tokens: 12, output_tokens: 8, cost_usd: 0.0002 }
    },
  },
})

mock.module("../lib/router.js", {
  namedExports: {
    resolveModel: async (ctx: { modelOverride?: string }) => ({
      litellmModel: ctx.modelOverride ?? "gemini-3.5-flash",
      modelName: ctx.modelOverride ?? "gemini-3.5-flash",
      reason: "mock-route",
      fallbackChain: [],
      provider: "mock",
    }),
  },
})

mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } })
mock.module("../lib/voice/persona.js", { namedExports: { getSandyPersona: () => "You are Sandy." } })

let validateBehavior: "ok" | "fail" = "ok"
mock.module("../lib/tools/emit-visual.js", {
  namedExports: {
    validateVisualArtifact: (args: { format?: string; content?: string }) =>
      validateBehavior === "ok"
        ? { success: true, result: "ok", artifact: { format: args.format, content: args.content } }
        : { success: false, result: "parse_error: bad" },
  },
})

let executeToolThrows = false
mock.module("../lib/tools/registry.js", {
  namedExports: {
    TOOL_DEFINITIONS: {
      emit_visual: { type: "function", function: { name: "emit_visual", description: "", parameters: {} } },
      web_search: { type: "function", function: { name: "web_search", description: "", parameters: {} } },
      image_search: { type: "function", function: { name: "image_search", description: "", parameters: {} } },
      image_generate: { type: "function", function: { name: "image_generate", description: "", parameters: {} } },
    },
    executeTool: async () => {
      if (executeToolThrows) throw new Error("tool blew up")
      return { success: true, result: "tool-ran" }
    },
  },
})

let statusQueryMatch = false
mock.module("../lib/voice/narrate.js", {
  namedExports: {
    isStatusQuery: () => statusQueryMatch,
    statusSnapshotForVoice: async () => "You have 1 task running.",
  },
})

const { voiceTurnToFastModel, buildVisualForRealtime } = await import("../lib/voice/chat-bridge.js")

beforeEach(() => {
  chatCalls = []
  nextIntent = "chat"
  smartBehavior = "emit_ok"
  validateBehavior = "ok"
  statusQueryMatch = false
  classifierRaw = null
  executeToolThrows = false
})

// ── Behavior 1: classifyIntent → 4 intents (observed via .intent) ───

test("chat intent → plain fast-model reply", async () => {
  nextIntent = "chat"
  const r = await voiceTurnToFastModel("what's the capital of France")
  assert.equal(r.intent, "chat")
  assert.match(r.reply, /Paris/)
})

test("clarify_needed is classified but falls through to plain chat", async () => {
  nextIntent = "clarify_needed"
  const r = await voiceTurnToFastModel("help me with that")
  assert.equal(r.intent, "clarify_needed")
  assert.ok(r.reply.length > 0)
})

test("classifier call uses a token budget >= 200 (no truncation)", async () => {
  nextIntent = "chat"
  await voiceTurnToFastModel("hello")
  const classifyCall = chatCalls.find((c) => String(c.messages[0]?.content).includes("You classify"))
  assert.ok(classifyCall, "expected a classifier call")
  assert.ok((classifyCall!.options?.maxTokens as number) >= 200, "classifier maxTokens must be >= 200")
})

// ── Behavior 5: deep_task ack ──────────────────────────────────────

test("deep_task returns an immediate ack + taskRequest, no main LLM call", async () => {
  nextIntent = "deep_task"
  const r = await voiceTurnToFastModel("research the best EV batteries and write a summary")
  assert.equal(r.intent, "deep_task")
  assert.ok(r.taskRequest, "must carry a taskRequest marker")
  assert.equal(r.taskRequest?.taskMessage, "research the best EV batteries and write a summary")
  assert.equal(r.costUsd, 0, "ack path must not cost anything beyond classify")
  // Only the classifier call should have happened - no main/smart call.
  const nonClassify = chatCalls.filter((c) => !String(c.messages[0]?.content).includes("You classify"))
  assert.equal(nonClassify.length, 0)
})

// ── Behavior 3: visual_assist escalation + fallback ────────────────

test("visual_assist escalates to smart model + returns validated visual", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "emit_ok"
  const r = await voiceTurnToFastModel("draw a bar chart of apples 10 oranges 4")
  assert.equal(r.intent, "visual_assist")
  assert.equal(r.modelUsed, "claude-sonnet-4-6")
  assert.ok(r.visual, "smart loop must return a visual")
  assert.equal(r.visual?.format, "svg")
  assert.match(r.routingReason, /smart-escalation/)
})

test("visual_assist latency-guard timeout falls back to fast model", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "hang"  // smart call won't settle within 200ms
  const r = await voiceTurnToFastModel("draw something elaborate")
  // Fell back to the fast-model path - model is the fast one, not smart.
  assert.equal(r.modelUsed, "gemini-3.5-flash")
  assert.ok(!/smart-escalation/.test(r.routingReason), "must NOT be the smart-escalation route")
})

// ── Behavior 2: priorMessages threading ────────────────────────────

test("priorMessages are threaded between system and current user", async () => {
  nextIntent = "chat"
  const prior = [
    { role: "user" as const, content: "draw apples 10" },
    { role: "assistant" as const, content: "Here's the chart." },
  ]
  await voiceTurnToFastModel("now add oranges 4", { priorMessages: prior })
  const mainCall = chatCalls.find((c) => !String(c.messages[0]?.content).includes("You classify"))
  assert.ok(mainCall)
  const msgs = mainCall!.messages
  // [system, ...prior, currentUser]
  assert.equal(msgs[0].role, "system")
  assert.equal(msgs[1].content, "draw apples 10")
  assert.equal(msgs[2].content, "Here's the chart.")
  assert.equal(msgs[msgs.length - 1].content, "now add oranges 4")
})

// ── Behavior 8: status-on-demand short-circuit ─────────────────────

test("status query short-circuits without classifier or LLM", async () => {
  statusQueryMatch = true
  const r = await voiceTurnToFastModel("what are you working on")
  assert.match(r.reply, /1 task running/)
  assert.equal(r.modelUsed, "sandy-status-snapshot")
  assert.equal(chatCalls.length, 0, "no LLM calls on the status path")
})

// ── Behavior 6: buildVisualForRealtime ─────────────────────────────

test("buildVisualForRealtime returns visual on visual_assist", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "emit_ok"
  const r = await buildVisualForRealtime("show me a chart of x", [])
  assert.equal(r.intent, "visual_assist")
  assert.ok(r.visual)
  assert.equal(r.visual?.format, "svg")
})

test("buildVisualForRealtime returns null visual on plain chat (no smart spin-up)", async () => {
  nextIntent = "chat"
  const r = await buildVisualForRealtime("how are you", [])
  assert.equal(r.intent, "chat")
  assert.equal(r.visual, null)
  // Only the classifier ran; no smart tool loop.
  const toolCall = chatCalls.find((c) => c.options?.tools)
  assert.equal(toolCall, undefined)
})

test("buildVisualForRealtime throws on smart timeout (caller catches)", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "hang"
  await assert.rejects(() => buildVisualForRealtime("draw something", []), /timeout/i)
})

// ── Branch coverage: classifier fallback + tool delegation + no-visual ─

test("classifier with non-JSON output falls back to chat intent", async () => {
  classifierRaw = "I think this is a chat message, no JSON here"
  const r = await voiceTurnToFastModel("hello there")
  // Tolerant parse → no intent extracted → defaults to chat.
  assert.equal(r.intent, "chat")
})

test("classifier with fenced JSON is still parsed", async () => {
  classifierRaw = '```json\n{"intent":"visual_assist"}\n```'
  smartBehavior = "emit_ok"
  const r = await voiceTurnToFastModel("draw a chart")
  assert.equal(r.intent, "visual_assist")
})

test("smart loop delegates non-emit tools to executeTool", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "tool_delegate"
  const r = await voiceTurnToFastModel("find and chart something")
  assert.equal(r.intent, "visual_assist")
  assert.ok(r.visual, "still produced a visual after the web_search delegation")
  assert.equal(r.visual?.format, "html")
})

test("visual_assist where model never calls emit_visual returns no visual", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "no_visual"
  const r = await voiceTurnToFastModel("draw nothing in particular")
  assert.equal(r.intent, "visual_assist")
  assert.equal(r.visual, undefined)
  // Spoken reply still comes back from the smart model.
  assert.match(r.reply, /chart/i)
})

test("classifier malformed-but-regex-matchable JSON uses the regex fallback", async () => {
  // Trailing comma → JSON.parse throws; the /\"intent\"\s*:\s*\"([^\"]+)\"/
  // regex still extracts visual_assist.
  classifierRaw = '{"intent": "visual_assist", }'
  smartBehavior = "emit_ok"
  const r = await voiceTurnToFastModel("draw a chart")
  assert.equal(r.intent, "visual_assist")
})

test("smart-loop tool delegation error is swallowed (turn still completes)", async () => {
  nextIntent = "visual_assist"
  smartBehavior = "tool_delegate"
  executeToolThrows = true   // web_search delegation throws
  const r = await voiceTurnToFastModel("find and chart something")
  // emit_visual still ran after the failed web_search → visual present.
  assert.equal(r.intent, "visual_assist")
  assert.ok(r.visual)
})
