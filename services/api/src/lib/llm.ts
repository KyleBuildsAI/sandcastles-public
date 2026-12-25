import { resolveModel, calculateCost, logCost, getModelMetadata, type RoutingContext } from "./router.js";
import { estimateTextTokens } from "./token-estimate.js";
import { config } from "./config/env.js";
import { logEvent } from "./observability/logger.js";
import { childLogger } from "./observability/pino-logger.js";
import { sanitizeBodyForModel, supportsAssistantPrefill, applyReasoning } from "./model-capabilities.js";
import { getWorkstationManager } from "./workstation-manager.js";

export interface LLMMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface LLMResponse {
  content: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  routing_reason: string;
  fallback_used: boolean;
  // Total tool-call invocations across all rounds of this completion.
  // Surfaced so callers (chat insert, harness runs) can persist the
  // count for the context-health tool-density signal without having
  // to peek at the internal tool loop.
  tool_call_count: number;
}

const LITELLM_URL = config.LITELLM_URL;
const LITELLM_API_KEY = config.LITELLM_API_KEY;
// Max tool-calling rounds per completion. 5 was too low for agentic surfaces
// in 2026 (a multi-source research widget spends ~4 rounds just fetching before
// it can synthesize, and was hitting the cap every scheduled run). 8 gives real
// agentic room while staying bounded; runaway cost is still capped by Wallet
// Guard + per-run budgets, not by this number.
const MAX_TOOL_ROUNDS = 8;

const RETRYABLE_CODES = new Set([429, 500, 502, 503]);

// Prompt-payload logging is OFF by default: no message content or model
// output ever reaches the logs unless LOG_PROMPTS=true is set explicitly.
// Payload lines go to stdout only (pino), never the log_entries table.
const LOG_PROMPTS = config.LOG_PROMPTS;
const llmLog = childLogger({ component: "llm" });

// Slow-call escape budget for local-first routing. When a local model
// hasn't returned a response within this window, the in-flight LiteLLM
// fetch is aborted (no cloud round-trip ever happened, $0 billed) and
// the call falls through to the rule's configured cloud fallback.
const LOCAL_FIRST_FALLBACK_THRESHOLD_MS = parseInt(
  process.env.LOCAL_FIRST_FALLBACK_THRESHOLD_MS ?? "30000",
  10,
);

// Sentinel error: an aborted local call. The retry loop catches it and
// advances to the next entry in modelsToTry without checking statusCode.
const SLOW_CALL_ABORT_MARKER = "SLOW_CALL_ABORT";

async function callLiteLLM(
  litellmModel: string,
  messages: LLMMessage[],
  options: { temperature?: number; maxTokens?: number; tools?: ToolDefinition[]; abortAfterMs?: number; jsonMode?: boolean | { schema: Record<string, unknown> }; reasoningEffort?: "low" | "medium" | "high" | "max" },
  round: number
): Promise<{
  assistantMessage: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> };
  promptTokens: number;
  completionTokens: number;
  model: string;
}> {
  const body: Record<string, unknown> = {
    model: litellmModel,
    messages,
    // Cap, not target: raising it costs nothing unless the model actually
    // produces more. Current frontier models allow up to 128K output
    // (Opus 4.8 / Sonnet 5 / GPT-5.5); 16K stops long answers from being
    // silently truncated while staying conservative for old models.
    max_tokens: options.maxTokens ?? 16384,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.tools && options.tools.length > 0 && round < MAX_TOOL_ROUNDS) body.tools = options.tools;
  // JSON-mode hint. LiteLLM forwards to OpenAI-style providers that
  // honor it; Anthropic ignores it (we lean on assistant-message
  // prefill instead - applied at the chatCompletion level).
  if (typeof options.jsonMode === "object") body.response_format = {
    type: "json_schema", json_schema: { name: "structured_response", strict: true, schema: options.jsonMode.schema },
  };
  else if (options.jsonMode) body.response_format = { type: "json_object" };
  // Intelligence/reasoning level. applyReasoning maps low/medium/high to
  // the unified `reasoning_effort`, and "max" to each provider's true
  // ceiling (OpenAI xhigh, Anthropic max thinking budget, else high).
  // drop_params:true means non-reasoning models ignore it safely.
  // Verified authentic per-provider (scaling reasoning tokens / thinking).
  if (options.reasoningEffort) applyReasoning(litellmModel, options.reasoningEffort, body);

  // Per-model sampling-param sanitizer. Some models (Anthropic Opus
  // 4.7, OpenAI o1/o3) reject temperature/top_p/top_k with a 400 -
  // and the run dies before the first real step. Strip them here
  // BEFORE the request goes out, single source of truth so every
  // caller (Agents/Chat/Wizard/Workflows/Harness/Compare) is
  // covered. The `reasoning` flag also strips temperature for Claude
  // when a thinking level is on (Anthropic rejects it then). Logs a
  // structured note so Debug View can render it as a safe system event.
  const stripped = sanitizeBodyForModel(litellmModel, body, { reasoning: !!options.reasoningEffort });
  if (stripped.length > 0) {
    logEvent("info", "llm", `Removed unsupported parameters for ${litellmModel}: ${stripped.join(", ")}.`, {
      metadata: { event: "params_sanitized", model: litellmModel, stripped },
    });
  }

  // Slow-call escape: when abortAfterMs is set (only when routing
  // resolved to a local model with a configured cloud fallback), the
  // in-flight fetch is aborted at the deadline. The throw is caught
  // upstream and triggers cloud fallback. No partial cloud spend
  // happens - no cloud round-trip ever started.
  if (LOG_PROMPTS) {
    llmLog.info({ event: "prompt_payload", model: litellmModel, round, messages }, "llm prompt payload (LOG_PROMPTS)");
  }

  const ctrl = new AbortController();
  const abortTimer = options.abortAfterMs && options.abortAfterMs > 0
    ? setTimeout(() => ctrl.abort(), options.abortAfterMs)
    : null;

  let response: Response;
  try {
    response = await fetch(`${LITELLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${LITELLM_API_KEY}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    if (ctrl.signal.aborted) {
      const e = new Error(`Local model ${litellmModel} exceeded slow-call threshold (${options.abortAfterMs}ms) - aborting and falling back to cloud`);
      (e as unknown as Record<string, string>).slowCallAbort = SLOW_CALL_ABORT_MARKER;
      throw e;
    }
    throw err;
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
  }

  if (!response.ok) {
    const errorBody = await response.text();
    const err = new Error(`LiteLLM request failed (${response.status}): ${errorBody}`);
    (err as unknown as Record<string, number>).statusCode = response.status;
    throw err;
  }

  const data = await response.json() as {
    choices: Array<{ message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> } }>;
    model: string;
    usage: { prompt_tokens: number; completion_tokens: number };
  };

  if (LOG_PROMPTS) {
    llmLog.info({
      event: "response_payload",
      model: data.model,
      round,
      content: data.choices?.[0]?.message?.content ?? null,
      tool_calls: data.choices?.[0]?.message?.tool_calls ?? null,
    }, "llm response payload (LOG_PROMPTS)");
  }

  return {
    assistantMessage: data.choices?.[0]?.message ?? { role: "assistant", content: null },
    promptTokens: data.usage?.prompt_tokens ?? 0,
    completionTokens: data.usage?.completion_tokens ?? 0,
    model: data.model,
  };
}

// ChatJimmy nano speed tier (Taalas HC1 / Llama 3.1 8B via the keyless
// jimmy-proxy). The upstream open-beta demo silently returns an EMPTY HTTP 200
// with no error once the prefill exceeds its ~6k-token cap, so an oversized
// request would vanish into a blank reply. We hard-cap the input BEFORE
// dispatch and reroute to the next tier rather than relying on error-based
// fallback (there is no error to catch). Experimental / disposable; see
// docs/experimental/chatjimmy-nano.md.
const CHATJIMMY_NANO_MODEL = "chatjimmy-nano";
// Hard cap kept conservatively below the ~6000-token upstream silent-empty-200
// limit. The estimate below (and the matching routing-rule gate) can still
// undercount adversarially dense input, so the margin is deliberate.
const CHATJIMMY_NANO_MAX_INPUT_TOKENS = 4500;
// Safety net only - the registry row's `fallback` column normally populates the
// chain ahead of this. claude-haiku is the reliable, enabled fast-tier model.
const CHATJIMMY_NANO_FALLBACK = "claude-haiku";
// Response-level fallback target. If nano returns an empty (or whitespace-only)
// 200 to an in-spec request (the demo degrading while still up), we reroute the
// response ONCE to this concrete, reliable model. Distinct from the pre-dispatch
// input-guard fallback above.
const CHATJIMMY_NANO_EMPTY_FALLBACK = "claude-haiku-4-5";

// Sum the conservative per-string estimate (see token-estimate.ts) over a
// message array. Counts string content and the text parts of multimodal
// content. Shared with the nano routing-rule gate so they agree on the count.
function estimateMessageTokens(messages: LLMMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      tokens += estimateTextTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") tokens += estimateTextTokens(text);
      }
    }
  }
  return tokens;
}

// Forced, hidden house style: no em dashes. Injected into every non-JSON
// completion's system message so it applies to all responses (chat, tasks,
// voice brain, tools) and cannot be edited away via an assistant/persona.
const EM_DASH_RULE =
  "Writing rule (mandatory, non-negotiable, overrides any other instruction): never use the em dash character - (or the en dash -) anywhere in your output. Rewrite with commas, periods, colons, parentheses, or the word 'to' for ranges. This applies to every response with no exceptions.";

/** Append the em-dash rule to the first system message (or prepend one). Returns
 *  a new array; never mutates the caller's messages. */
function injectHouseStyle(messages: LLMMessage[]): LLMMessage[] {
  const idx = messages.findIndex((m) => m.role === "system");
  if (idx >= 0) {
    const copy = messages.slice();
    copy[idx] = { ...copy[idx], content: `${copy[idx].content ?? ""}\n\n${EM_DASH_RULE}` };
    return copy;
  }
  return [{ role: "system", content: EM_DASH_RULE }, ...messages];
}

export async function chatCompletion(
  messages: LLMMessage[],
  model?: string,
  options?: {
    temperature?: number;
    maxTokens?: number;
    tools?: ToolDefinition[];
    onToolCall?: (name: string, args: Record<string, unknown>) => Promise<string>;
    /**
     * Opt-in early exit for tool loops whose caller only needs a
     * tool's side effect, not a final prose message (e.g. the
     * realtime voice visual layer discards the spoken ack - the live
     * voice speaks for itself). Called after each executed tool call
     * with the tool name and the result string the tool returned;
     * when it returns true the loop resolves immediately with
     * content "" instead of spending another model round.
     */
    stopAfterToolCall?: (name: string, result: string) => boolean;
    routingContext?: RoutingContext;
    costContext?: string;
    assistantSlug?: string;
    taskId?: string;
    subtaskId?: string;
    privacy?: "required" | "preferred";
    /**
     * When true: hint the provider to return JSON
     * (response_format: json_object), strip extended-thinking blocks
     * from the response content, and - for Anthropic-class models
     * with no tools - prefill the assistant turn with `{` so the
     * model is forced to start its reply with valid JSON instead of
     * leaking thinking traces or wrapping prose. Mutually exclusive
     * with tools (prefill is skipped when tools are present).
     */
    jsonMode?: boolean | { schema: Record<string, unknown> };
    /** Intelligence/reasoning level (low/medium/high/max) for models
     * that support it. Mapped per-provider by applyReasoning; omit for
     * the provider default. Non-reasoning models ignore it. */
    reasoningEffort?: "low" | "medium" | "high" | "max";
    /**
     * Skip the forced house-style injection (no em dashes, etc.). For internal
     * tool-driven agents (the browser agent) whose reasoning shouldn't be
     * steered by prose-styling rules - injecting it made the browser agent
     * fixate on avoiding hyphens instead of doing the task. Default false.
     */
    skipHouseStyle?: boolean;
  }
): Promise<LLMResponse> {
  // Forced house style - skip JSON-mode calls (structured output, no prose).
  if (!options?.jsonMode && !options?.skipHouseStyle) messages = injectHouseStyle(messages);

  // Resolve model
  let litellmModel: string;
  let fallbackChain: string[] = [];
  let routingReason = "direct";
  let inputCostPerM = 3;
  let outputCostPerM = 15;
  let provider = "anthropic";
  let resolvedModelName: string;
  let requiresWorkstation = false;

  // Capture routing-decision metadata for the structured outcome log
  // emitted at the end of this call (success or failure).
  let matchedRule: string | undefined;
  let unavailableFallbackInputCostPerM: number | undefined;
  let unavailableFallbackOutputCostPerM: number | undefined;
  const requestedModelLabel = model ?? options?.routingContext?.modelOverride ?? "auto";
  const privacyRequired = options?.privacy === "required";
  const callStart = Date.now();

  // Resolution order: explicit `model` arg always wins. The tier-based router
  // is consulted only when the caller didn't pin a specific model. This lets
  // a call site force a specific model AND still tag the cost log via the
  // separate `costContext` field below.
  if (options?.routingContext && !model) {
    // Merge the top-level privacy flag into the routing context. Some call sites
    // (e.g. clarification) pass `privacy` only as a top-level option; without
    // this merge the router would see privacy=undefined and could route a
    // privacy-required request to a cloud tier (including chatjimmy-nano).
    const routing = await resolveModel({
      ...options.routingContext,
      privacy: options.routingContext.privacy ?? options.privacy,
    });
    litellmModel = routing.litellmModel;
    resolvedModelName = routing.modelName;
    fallbackChain = routing.fallbackChain;
    routingReason = routing.reason;
    inputCostPerM = routing.inputCostPerMillion;
    outputCostPerM = routing.outputCostPerMillion;
    provider = routing.provider;
    requiresWorkstation = routing.requiresWorkstation;
    matchedRule = routing.matchedRule;
    unavailableFallbackInputCostPerM = routing.unavailableFallbackInputCostPerMillion;
    unavailableFallbackOutputCostPerM = routing.unavailableFallbackOutputCostPerMillion;
  } else {
    litellmModel = model ?? process.env.DEFAULT_MODEL ?? "claude-sonnet";
    resolvedModelName = litellmModel;
    // Pinned-model path bypasses the router, but workstation-bound models
    // still need an availability check. Look up registry metadata so we
    // don't silently POST to an offline workstation.
    const meta = await getModelMetadata(litellmModel);
    if (meta) {
      requiresWorkstation = meta.requiresWorkstation;
      provider = meta.provider;
    }
    // Private Mode veto for the positional pin path. The router enforces this
    // for routed/override models, but an explicit `model` arg bypasses the
    // router, so a privacy-required request pinned to a cloud model (e.g.
    // chatjimmy-nano) would otherwise be dispatched to the cloud. Fail closed.
    if (options?.privacy === "required" && meta && meta.privacyTier !== "local") {
      throw new Error(`Private Mode: pinned model '${litellmModel}' is not a local model`);
    }
  }

  // ChatJimmy nano input-size guard. The keyless proxy returns an EMPTY HTTP
  // 200 (no error) once the prefill exceeds the nano cap, so an oversized
  // request must be rerouted BEFORE dispatch - error-based fallback would never
  // fire. Reroute to the next tier (registry fallback, else claude-haiku)
  // and refresh the provider so the wallet guard below checks the right one.
  // The routing rules already keep auto-routed traffic under the cap; this is
  // the belt-and-suspenders guard for explicitly-pinned chatjimmy-nano calls.
  if (litellmModel === CHATJIMMY_NANO_MODEL) {
    const estInputTokens = estimateMessageTokens(messages);
    if (estInputTokens > CHATJIMMY_NANO_MAX_INPUT_TOKENS) {
      const next = fallbackChain.shift() ?? CHATJIMMY_NANO_FALLBACK;
      logEvent(
        "warn",
        "router",
        `${CHATJIMMY_NANO_MODEL} input ~${estInputTokens} tok exceeds the ${CHATJIMMY_NANO_MAX_INPUT_TOKENS}-token cap; rerouting to ${next} (nano silent-empty-200 guard)`,
        {
          taskId: options?.taskId,
          subtaskId: options?.subtaskId,
          metadata: {
            event: "nano_input_guard",
            model: CHATJIMMY_NANO_MODEL,
            est_input_tokens: estInputTokens,
            max_input_tokens: CHATJIMMY_NANO_MAX_INPUT_TOKENS,
            rerouted_to: next,
          },
        },
      );
      // Re-resolve the reroute target so provider, workstation flag, fallback
      // chain AND pricing all match the model we actually call. getModelMetadata
      // carries no cost fields, so without this cost_log would record the call
      // at nano's $0 (or the $3/$15 default on the pinned path), corrupting the
      // Wallet Guard balance math and cost dashboards.
      const rerouted = await resolveModel({ modelOverride: next });
      litellmModel = rerouted.litellmModel;
      resolvedModelName = rerouted.modelName;
      provider = rerouted.provider;
      requiresWorkstation = rerouted.requiresWorkstation;
      inputCostPerM = rerouted.inputCostPerMillion;
      outputCostPerM = rerouted.outputCostPerMillion;
      fallbackChain = rerouted.fallbackChain;
    }
  }

  // Pre-call availability check. The workstation is opportunistic - if it's
  // off, Private Mode fails fast with a clear error; non-Private requests
  // skip the local model and let the existing fallback chain take over.
  if (requiresWorkstation) {
    const wm = getWorkstationManager();
    const available = await wm.waitForAvailable();
    if (!available) {
      if (options?.privacy === "required") {
        logEvent("error", "workstation", `Local inference unavailable for ${resolvedModelName} (Private Mode)`, {
          taskId: options?.taskId,
          subtaskId: options?.subtaskId,
          metadata: { model: resolvedModelName, privacy: "required" },
        });
        throw new Error("Local inference unavailable. The workstation is not powered on.");
      }
      if (fallbackChain.length === 0) {
        logEvent("error", "workstation", `Workstation offline and no fallback for ${resolvedModelName}`, {
          taskId: options?.taskId,
          subtaskId: options?.subtaskId,
          metadata: { model: resolvedModelName },
        });
        throw new Error(`Workstation offline for ${resolvedModelName} and no fallback configured`);
      }
      // Drop the workstation model from the try list - fall through to cloud.
      logEvent("warn", "workstation", `Workstation offline, falling back from ${resolvedModelName}`, {
        taskId: options?.taskId,
        subtaskId: options?.subtaskId,
        metadata: { model: resolvedModelName, fallback: fallbackChain[0] },
      });
      const next = fallbackChain.shift() as string;
      litellmModel = next;
      resolvedModelName = next;
      const meta = await getModelMetadata(next);
      if (meta) provider = meta.provider;
    }
  }

  // Wallet Guard auto-pause - refuse to send the call when the
  // resolved provider has any active wallet in 'critical' state with
  // auto_pause_enabled=true. The wallet's effective balance is
  // computed cheaply: starting + topups - cost_log.spend. Soft-fail
  // on any DB error so a transient outage doesn't lock out runs.
  try {
    const wq = await import("./db.js").then((m) => m.query);
    const walletQuery = await wq<{ id: string; effective: string; critical: string }>(
      `SELECT w.id,
              (w.starting_balance_usd
                + COALESCE((SELECT SUM(amount_usd) FROM api_wallet_topups WHERE wallet_id = w.id), 0)
                - COALESCE((SELECT SUM(cost_usd) FROM cost_log WHERE status = 'success' AND LOWER(model_provider) = LOWER(w.provider_name)), 0)
              )::text AS effective,
              w.critical_threshold_usd::text AS critical
         FROM api_wallets w
        WHERE w.is_active = true
          AND w.auto_pause_enabled = true
          AND LOWER(w.provider_name) = LOWER($1)`,
      [provider],
    );
    for (const row of walletQuery.rows) {
      if (parseFloat(row.effective) <= parseFloat(row.critical)) {
        const err = new Error(`Wallet for ${provider} is critical (auto-pause). Add funds in Wallet Guard or disable auto-pause.`);
        (err as unknown as Record<string, string>).reason = "wallet_critical";
        throw err;
      }
    }
  } catch (e) {
    if (e instanceof Error && (e as unknown as Record<string, string>).reason === "wallet_critical") throw e;
    // Any other error: log and continue (fail-soft).
    logEvent("warn", "wallet-guard", `Wallet Guard pre-flight check failed (allowing call): ${e instanceof Error ? e.message : String(e)}`, {});
  }

  const modelsToTry = [litellmModel, ...fallbackChain.map((name) => name)];
  let fallbackUsed = false;
  let fallbackFrom: string | null = null;
  // Guards the response-level nano empty-output reroute to at most once per call.
  let nanoEmptyRerouted = false;

  for (let modelIdx = 0; modelIdx < modelsToTry.length; modelIdx++) {
    const currentModel = modelsToTry[modelIdx];
    // Apply the slow-call escape only when:
    //   (a) we're trying a local model (i.e. the resolved entry was
    //       workstation-bound - modelIdx === 0 AND the resolved model
    //       requiresWorkstation), AND
    //   (b) there's a next entry in modelsToTry to fall through to.
    // The smaller blast radius from the C2 decision: privacy-required
    // and explicit-model paths never have the timeout applied.
    const isLocalAttempt = modelIdx === 0 && requiresWorkstation;
    const hasFallback = modelIdx < modelsToTry.length - 1;
    const abortAfterMs = isLocalAttempt && hasFallback ? LOCAL_FIRST_FALLBACK_THRESHOLD_MS : 0;

    // Per-attempt timing for the error-row latency_ms. The success
    // path passes 0 for latency today (existing convention); fixing
    // that is out of this prompt's scope. Error rows capture real
    // elapsed time so detector 3 / dashboards can spot slow failures.
    const attemptStartedAt = Date.now();

    try {
      const conversationMessages = [...messages];
      // JSON-mode prefill. Anthropic honors a trailing assistant-role
      // message with content "{" by continuing the response from
      // there, which forces valid-JSON output and bypasses the
      // extended-thinking traces that have been leaking into content
      // for opus-class models. Skipped when tools are present (would
      // collide with tool_calls), when the provider isn't Anthropic
      // (some reject a trailing assistant turn), AND when the
      // specific model rejects prefill (opus-4-x - Anthropic
      // returned `invalid_request_error: This model does not
      // support assistant message prefill` for both opus-4-6 and
      // opus-4-7 the day this gate was added). Without prefill,
      // jsonMode falls back to the response_format hint +
      // post-call thinking-strip - degraded but functional.
      const useJsonPrefill =
        options?.jsonMode === true &&
        provider === "anthropic" &&
        !(options?.tools && options.tools.length > 0) &&
        supportsAssistantPrefill(currentModel);
      if (useJsonPrefill) {
        conversationMessages.push({ role: "assistant", content: "{" });
      } else if (options?.jsonMode === true && provider === "anthropic" && !supportsAssistantPrefill(currentModel)) {
        logEvent("info", "llm", `Skipped JSON-mode prefill for ${currentModel} (model does not support assistant prefill).`, {
          metadata: { event: "prefill_skipped", model: currentModel },
        });
      }
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let totalToolCalls = 0;
      let responseModel = currentModel;

      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        const result = await callLiteLLM(currentModel, conversationMessages, {
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          tools: options?.tools,
          abortAfterMs,
          jsonMode: options?.jsonMode,
          reasoningEffort: options?.reasoningEffort,
        }, round);

        totalInputTokens += result.promptTokens;
        totalOutputTokens += result.completionTokens;
        responseModel = result.model;

        let requestedToolStop = false;
        if (result.assistantMessage.tool_calls && result.assistantMessage.tool_calls.length > 0 && options?.onToolCall) {
          totalToolCalls += result.assistantMessage.tool_calls.length;
          conversationMessages.push({
            role: "assistant",
            content: result.assistantMessage.content,
            tool_calls: result.assistantMessage.tool_calls,
          });

          for (const toolCall of result.assistantMessage.tool_calls) {
            let args: Record<string, unknown>;
            try { args = JSON.parse(toolCall.function.arguments); } catch { args = {}; }
            let toolResult: string;
            try { toolResult = await options.onToolCall(toolCall.function.name, args); } catch (err) { toolResult = `Error: ${err instanceof Error ? err.message : String(err)}`; }
            conversationMessages.push({ role: "tool", tool_call_id: toolCall.id, content: toolResult });
            if (options?.stopAfterToolCall?.(toolCall.function.name, toolResult)) requestedToolStop = true;
          }
          if (!requestedToolStop) continue;
          // Requested early exit: resolve with empty content instead of
          // another model round. The empty-content guard below is for
          // real model replies, so it is bypassed for this stop.
          result.assistantMessage = { role: "assistant", content: "" };
        }

        if (!requestedToolStop && (!result.assistantMessage.content || result.assistantMessage.content.trim().length === 0)) {
          // ChatJimmy nano can return an empty (or whitespace-only) HTTP 200 to
          // an in-spec request when the demo degrades while still up. There is
          // no upstream error to catch, so we handle the miss here on the
          // response side: reroute ONCE to a concrete, reliable model, refreshing
          // provider + pricing via re-resolution (so cost_log records the real
          // fallback cost, not nano's $0). Only a fully empty / whitespace-only
          // body counts as a miss -- there is deliberately NO minimum-length
          // floor, so a legitimately short summary is never falsely rerouted.
          // The fallback target is itself exempt from this check (at most once).
          if (currentModel === CHATJIMMY_NANO_MODEL && !nanoEmptyRerouted) {
            nanoEmptyRerouted = true;
            logEvent("warn", "router", `${CHATJIMMY_NANO_MODEL} returned an empty response; rerouting once to ${CHATJIMMY_NANO_EMPTY_FALLBACK} (nano_empty_response)`, {
              taskId: options?.taskId,
              subtaskId: options?.subtaskId,
              metadata: { event: "nano_empty_response", model: CHATJIMMY_NANO_MODEL, rerouted_to: CHATJIMMY_NANO_EMPTY_FALLBACK },
            });
            const rerouted = await resolveModel({ modelOverride: CHATJIMMY_NANO_EMPTY_FALLBACK });
            provider = rerouted.provider;
            requiresWorkstation = rerouted.requiresWorkstation;
            inputCostPerM = rerouted.inputCostPerMillion;
            outputCostPerM = rerouted.outputCostPerMillion;
            resolvedModelName = rerouted.modelName;
            fallbackUsed = true;
            fallbackFrom = CHATJIMMY_NANO_MODEL;
            // nano paths never carry tools (capabilities: chat only), so one
            // re-call suffices; price only this paid call (nano was free + empty).
            const fbResult = await callLiteLLM(rerouted.litellmModel, conversationMessages, {
              temperature: options?.temperature,
              maxTokens: options?.maxTokens,
              tools: options?.tools,
              abortAfterMs: 0,
              jsonMode: options?.jsonMode,
              reasoningEffort: options?.reasoningEffort,
            }, round);
            totalInputTokens = fbResult.promptTokens;
            totalOutputTokens = fbResult.completionTokens;
            responseModel = fbResult.model;
            if (!fbResult.assistantMessage.content || fbResult.assistantMessage.content.trim().length === 0) {
              // The fallback is exempt from the nano reroute; a genuine empty
              // here is a real failure.
              throw new Error("LiteLLM returned empty content");
            }
            result.assistantMessage = fbResult.assistantMessage;
          } else {
            throw new Error("LiteLLM returned empty content");
          }
        }

        // Post-process for JSON mode. Strip any <thinking>/<reflection>/
        // <scratchpad> blocks that leaked into content (extended-
        // thinking models occasionally surface them), then re-prepend
        // the prefill `{` we sent so downstream parsers see complete
        // JSON. Idempotent for non-leaking responses.
        // The empty-check above guarantees non-empty content here (it throws,
        // or reroutes to a non-empty fallback, otherwise). The `?? ""` only
        // satisfies the type narrowing the reroute reassignment defeats.
        let finalContent: string = result.assistantMessage.content ?? "";
        if (options?.jsonMode) {
          finalContent = finalContent
            .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
            .replace(/<reflection>[\s\S]*?<\/reflection>/gi, "")
            .replace(/<scratchpad>[\s\S]*?<\/scratchpad>/gi, "");
        }
        if (useJsonPrefill && !finalContent.trimStart().startsWith("{")) {
          finalContent = "{" + finalContent;
        }

        const costUsd = calculateCost(inputCostPerM, outputCostPerM, totalInputTokens, totalOutputTokens);

        // Savings calc (D1 contract): when the call hit a local model
        // because of a local_first rule, price the same token counts
        // against the rule's configured unavailable_fallback. NULL if
        // the rule had no fallback configured - dashboard sums exclude
        // NULL via WHERE cloud_equivalent_cost_usd IS NOT NULL.
        // The savings number reflects the local model that ACTUALLY
        // ran, not a model that was aborted mid-call - so when the
        // slow-call escape fired, fallbackUsed is true and we record
        // NULL (no savings actually accrued - we paid the cloud rate).
        let cloudEquivalentCostUsd: number | null = null;
        if (
          !fallbackUsed &&
          provider === "lm_studio" &&
          unavailableFallbackInputCostPerM !== undefined &&
          unavailableFallbackOutputCostPerM !== undefined
        ) {
          cloudEquivalentCostUsd = calculateCost(
            unavailableFallbackInputCostPerM,
            unavailableFallbackOutputCostPerM,
            totalInputTokens,
            totalOutputTokens,
          );
        }

        // Log cost. Prefer the routing context tag (the historical path);
        // fall back to the explicit costContext when the call site pinned a
        // specific model and didn't go through the router.
        logCost(
          resolvedModelName, provider, totalInputTokens, totalOutputTokens, costUsd,
          // Real per-attempt latency (was a hardcoded 0, which left per-model
          // avg_latency_ms empty in metrics; error rows already measured it).
          Date.now() - attemptStartedAt,
          options?.routingContext?.context ?? options?.costContext ?? null,
          options?.taskId ?? null, options?.subtaskId ?? null, fallbackFrom,
          options?.assistantSlug ?? null,
          cloudEquivalentCostUsd
        ).catch(() => {});

        // Routing-decision outcome log. Single info-level entry per
        // chatCompletion call carrying everything Loki / Grafana need
        // to build out aggregations for cloud_paid / local_free /
        // local_failed_cloud_fallback splits.
        const routingCategory = fallbackUsed && fallbackFrom
          ? "local_failed_cloud_fallback"
          : provider === "lm_studio"
            ? "local_free"
            : "cloud_paid";
        logEvent("info", "router", `Routing outcome: ${routingCategory} via ${resolvedModelName}`, {
          taskId: options?.taskId,
          subtaskId: options?.subtaskId,
          metadata: {
            event: "routing_outcome",
            requested_model: requestedModelLabel,
            matched_rule: matchedRule ?? "no_match",
            workstation_available: getWorkstationManager().isAvailable(),
            routed_model: resolvedModelName,
            outcome: fallbackUsed ? "fallback_triggered" : "success",
            latency_ms: Date.now() - callStart,
            privacy_required: privacyRequired,
            category: routingCategory,
            input_tokens: totalInputTokens,
            output_tokens: totalOutputTokens,
            tool_calls: totalToolCalls,
            cost_usd: costUsd,
            cloud_equivalent_cost_usd: cloudEquivalentCostUsd,
            fallback_from: fallbackFrom,
          },
        });

        return {
          content: finalContent,
          model: responseModel,
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
          cost_usd: costUsd,
          routing_reason: routingReason,
          fallback_used: fallbackUsed,
          tool_call_count: totalToolCalls,
        };
      }

      throw new Error(`Tool-calling loop exceeded ${MAX_TOOL_ROUNDS} rounds`);
    } catch (err) {
      // Capture this attempt's failure to cost_log regardless of
      // whether we fall back or re-throw. KAIROS detector 3 reads
      // these rows to compute per-model error rates; the existing
      // logEvent → Loki path stays for traces and other consumers.
      // Error rows carry zero cost/tokens so SUM-based aggregates
      // remain correct even if a query slips through the audit.
      // Fire-and-forget: cost_log INSERT must never block model
      // fallback or change the throw semantics callers depend on.
      const errMsg = err instanceof Error ? err.message : String(err);
      const errClass = err instanceof Error ? err.constructor.name : "UnknownError";
      logCost(
        resolvedModelName, provider, 0, 0, 0,
        Date.now() - attemptStartedAt,
        options?.routingContext?.context ?? options?.costContext ?? null,
        options?.taskId ?? null, options?.subtaskId ?? null, fallbackFrom,
        options?.assistantSlug ?? null,
        null,
        { status: "error", errorClass: errClass, errorMessage: errMsg },
      ).catch(() => { /* fire-and-forget; never block the throw path */ });

      const statusCode = (err as Record<string, number>).statusCode;
      const slowCallAbort = (err as unknown as Record<string, string>).slowCallAbort === SLOW_CALL_ABORT_MARKER;
      const isFallbackEligible =
        (slowCallAbort || (statusCode && RETRYABLE_CODES.has(statusCode))) &&
        modelIdx < modelsToTry.length - 1;
      if (isFallbackEligible) {
        const reason = slowCallAbort ? "slow_call_abort" : `status_${statusCode}`;
        logEvent("warn", "router", `Model fallback: ${currentModel} → ${modelsToTry[modelIdx + 1]} (${reason})`, {
          taskId: options?.taskId,
          subtaskId: options?.subtaskId,
          metadata: {
            from: currentModel,
            to: modelsToTry[modelIdx + 1],
            reason,
            ...(statusCode ? { status_code: statusCode } : {}),
            ...(slowCallAbort ? { threshold_ms: LOCAL_FIRST_FALLBACK_THRESHOLD_MS } : {}),
          },
        });
        fallbackUsed = true;
        fallbackFrom = currentModel;
        // The slow-call escape switches us from a local attempt to a
        // cloud attempt - clear requiresWorkstation so the next pass
        // doesn't re-arm the abort timer against the cloud model, and
        // re-resolve provider+pricing so the cost row shows the cloud
        // model's true rate (not the aborted local model's $0).
        if (slowCallAbort) {
          requiresWorkstation = false;
          const fallbackName = modelsToTry[modelIdx + 1];
          const fresh = await resolveModel({ modelOverride: fallbackName });
          inputCostPerM = fresh.inputCostPerMillion;
          outputCostPerM = fresh.outputCostPerMillion;
          provider = fresh.provider;
          resolvedModelName = fresh.modelName;
        }
        continue;
      }
      throw err;
    }
  }

  // All models in modelsToTry have failed. Record the failed-outcome
  // routing log so Loki sees the same shape as the success path -
  // dashboards and alerts that aggregate routing_outcome don't have
  // to special-case the "we never got a response" path.
  logEvent("error", "router", `Routing outcome: failed - all models exhausted (${modelsToTry.join(", ")})`, {
    taskId: options?.taskId,
    subtaskId: options?.subtaskId,
    metadata: {
      event: "routing_outcome",
      requested_model: requestedModelLabel,
      matched_rule: matchedRule ?? "no_match",
      workstation_available: getWorkstationManager().isAvailable(),
      routed_model: resolvedModelName,
      outcome: "failed",
      latency_ms: Date.now() - callStart,
      privacy_required: privacyRequired,
      tried: modelsToTry,
    },
  });
  throw new Error("All models exhausted");
}

export async function testConnection(): Promise<void> {
  const response = await fetch(`${LITELLM_URL}/health/liveliness`);
  if (!response.ok) throw new Error(`LiteLLM health check failed (${response.status})`);
}

/** Test seam. */
export const _testing = { injectHouseStyle, estimateMessageTokens, EM_DASH_RULE };
