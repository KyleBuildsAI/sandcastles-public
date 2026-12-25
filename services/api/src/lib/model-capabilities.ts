/**
 * Per-model capability rules.
 *
 * Today the only rule we need is "which sampling parameters does
 * this model REJECT" - Anthropic's Opus 4.7 (the new "thinking"
 * model class) deprecated `temperature`, `top_p`, and `top_k`. The
 * adapter sees a 400 with the message "temperature is deprecated
 * for this model" and the run dies before the first real step.
 *
 * Single source of truth: every chatCompletion → callLiteLLM call
 * sanitizes its request body through `sanitizeBodyForModel` below.
 * Callers do not need to know which params are forbidden - they
 * just continue passing temperature like normal and the sanitizer
 * strips offending fields based on the resolved model name.
 *
 * The `unsupported_sampling_params` set is also exposed via the
 * model registry so the dashboard's per-model settings UI can hide
 * controls (instead of letting users tweak values that get
 * silently dropped).
 */

const FORBIDDEN_SAMPLING: ReadonlyArray<{ pattern: RegExp; params: string[] }> = [
  // Anthropic Claude Opus 4.7 and 4.8 - "thinking" models. They reject
  // sampling controls ("`temperature` is deprecated for this model").
  // Pattern matches the canonical id and any variant the registry might
  // use ("claude-opus-4-8", "claude-opus-4.8", "or-anthropic-claude-opus-4-8").
  { pattern: /(?:^|[-_/])claude[-_]?opus[-_]?4[-._]?[78]\b/i, params: ["temperature", "top_p", "top_k"] },
  // Claude Sonnet 5 and Fable 5 (the current generation) reject temperature
  // the same way - verified live 2026-07-12 (health check returned
  // "`temperature` is deprecated for this model").
  { pattern: /(?:^|[-_/])claude[-_]?sonnet[-_]?5\b/i, params: ["temperature", "top_p", "top_k"] },
  { pattern: /(?:^|[-_/])claude[-_]?fable[-_]?5\b/i, params: ["temperature", "top_p", "top_k"] },
  // Bare aliases - config/litellm/config.yaml maps claude-opus → opus-4-8
  // and claude-sonnet → sonnet-5. Anchored so they don't shadow versioned
  // aliases like claude-opus-4-6 (which still accepts temperature).
  { pattern: /^(?:[a-z0-9_-]+\/)?claude[-_]?opus$/i, params: ["temperature", "top_p", "top_k"] },
  { pattern: /^(?:[a-z0-9_-]+\/)?claude[-_]?sonnet$/i, params: ["temperature", "top_p", "top_k"] },
  // Future Anthropic "thinking" classes can be appended here as
  // they ship with the same restriction. OpenAI's o1/o3 models also
  // reject temperature - list them here too if/when we route through.
  { pattern: /(?:^|[-_/])(?:o1|o3)(?:[-_]|$)/i, params: ["temperature", "top_p", "top_k"] },
  // OpenAI GPT-5 family (gpt-5, gpt-5-mini, gpt-5.5, gpt-5.5-mini) reject
  // any non-default temperature with "Only the default (1) value is
  // supported." Pattern matches the bare model id and openai/* or
  // openrouter/openai/* prefixed variants.
  { pattern: /(?:^|[-_/])gpt[-_]?5(?:\.\d+)?\b/i, params: ["temperature", "top_p", "top_k"] },
];

/**
 * Models that reject Anthropic-style assistant-message prefill
 * ("conversation must end with a user message"). Opus 4.x is the
 * confirmed offender - both opus-4-6 and opus-4-7 returned
 * `invalid_request_error: This model does not support assistant
 * message prefill` when the JSON-mode prefill in lib/llm.ts pushed
 * a trailing `{ role: "assistant", content: "{" }`. Sonnet 4.x and
 * Haiku 4.x DO support prefill and are not listed here.
 *
 * The patterns mirror FORBIDDEN_SAMPLING above - anchored to catch
 * both canonical ids and OpenRouter / bare-alias variants.
 */
const NO_ASSISTANT_PREFILL: ReadonlyArray<RegExp> = [
  /(?:^|[-_/])claude[-_]?opus[-_]?4[-._]?[678]\b/i,
  /^(?:[a-z0-9_-]+\/)?claude[-_]?opus$/i,
  // Sonnet 5 (and the bare claude-sonnet alias that points at it) rejects
  // prefill the same way - verified live 2026-07-09: agent planner's
  // JSON-mode prefill got `This model does not support assistant message
  // prefill` and killed the run before step 1.
  /(?:^|[-_/])claude[-_]?sonnet[-_]?5\b/i,
  /^(?:[a-z0-9_-]+\/)?claude[-_]?sonnet$/i,
];

// Any Claude model (opus/sonnet/haiku, bare aliases, or OpenRouter
// mirrors). Used to decide reasoning behavior - every Claude model
// rejects temperature/top_p/top_k once extended thinking is engaged.
const CLAUDE_FAMILY = /(?:^|[-_/])claude[-_]/i;

export type ReasoningEffort = "low" | "medium" | "high" | "max";
const REASONING_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "max"]);

// OpenAI GPT-5 family. Its reasoning_effort scale is authoritative:
// none / low / medium / high / xhigh (per the API's own supported-values
// error). "xhigh" is a real tier ABOVE high - that's what "Max" uses.
const GPT5_FAMILY = /(?:^|[-_/])gpt[-_]?5(?:\.\d+)?\b/i;

// Claude models on ADAPTIVE thinking. Anthropic rejects the legacy
// thinking.type "enabled" + budget_tokens for these (400: use
// thinking.type.adaptive + output_config.effort): the Claude 5 family,
// Opus 4.8, and the bare claude-sonnet / claude-opus aliases that point
// at them in the LiteLLM config. The 4.6-and-earlier generation still
// takes the legacy syntax (verified against the live API), so this set
// is explicit rather than all of CLAUDE_FAMILY.
const ADAPTIVE_THINKING_CLAUDE = new RegExp(
  [
    "claude[-_/](?:sonnet|opus)$", // bare aliases -> latest production models
    "sonnet[-_]5",
    "opus[-_]4[-_.]8",
    "fable[-_]5",
    "claude[-_]5",
  ].join("|"),
  "i",
);

/**
 * Validate/normalize a caller-supplied reasoning effort. Returns the
 * value only when it's one of the supported levels; otherwise undefined
 * (meaning "no override - use the provider's default"). Single source of
 * truth so every surface (Chat now, others later) accepts the same set.
 */
export function normalizeReasoningEffort(x: unknown): ReasoningEffort | undefined {
  return typeof x === "string" && REASONING_EFFORTS.has(x) ? (x as ReasoningEffort) : undefined;
}

/**
 * True when turning on extended thinking for this model forces the
 * request to drop temperature/top_p/top_k. Anthropic's API rejects
 * those params whenever `thinking` is enabled - for ALL Claude models,
 * not just the always-thinking Opus 4.7 that FORBIDDEN_SAMPLING already
 * covers. OpenAI reasoning models already reject temperature
 * unconditionally (handled statically above); Gemini tolerates it.
 */
export function reasoningForbidsSampling(model: string | null | undefined): boolean {
  return !!model && CLAUDE_FAMILY.test(model);
}

/**
 * Apply an intelligence/reasoning level to an outgoing LiteLLM body,
 * mapping to each provider's true ceiling. low/medium/high pass straight
 * through as the unified `reasoning_effort`. "max" pushes past high where
 * the provider actually supports more:
 *   - OpenAI GPT-5.x  -> reasoning_effort "xhigh" (real tier above high)
 *   - Anthropic       -> a large explicit thinking budget (no named tier
 *                        above high; the model only spends what it needs,
 *                        and max_tokens must exceed the budget)
 *   - everything else -> "high" (Gemini/others cap there)
 * Single source of truth - callers just pass the level.
 */
export function applyReasoning(
  model: string,
  level: ReasoningEffort,
  body: Record<string, unknown>,
): void {
  // Adaptive-thinking Claude models take output_config.effort directly;
  // LiteLLM's unified reasoning_effort would be translated to the legacy
  // enabled+budget syntax and 400 against them. LiteLLM's validation
  // currently permits effort "max" only on Opus 4.6, so "max" clamps to
  // "high" here until it catches up.
  if (CLAUDE_FAMILY.test(model) && ADAPTIVE_THINKING_CLAUDE.test(model)) {
    body.thinking = { type: "adaptive" };
    body.output_config = { effort: level === "max" ? "high" : level };
    delete body.reasoning_effort;
    return;
  }
  if (level !== "max") {
    body.reasoning_effort = level;
    return;
  }
  if (GPT5_FAMILY.test(model)) {
    body.reasoning_effort = "xhigh";
  } else if (CLAUDE_FAMILY.test(model)) {
    // "Max" should feel like max. Opus 4.8 / Sonnet 5 allow up to 128K
    // output tokens, so a 48K thinking budget with 16K of response
    // headroom is comfortably inside the ceiling (was 32K + 4K, which
    // cramped both the thinking and the final answer).
    const budget = 48000;
    body.thinking = { type: "enabled", budget_tokens: budget };
    delete body.reasoning_effort;
    const cur = typeof body.max_tokens === "number" ? body.max_tokens : 16384;
    if (cur <= budget) body.max_tokens = budget + 16384;
  } else {
    body.reasoning_effort = "high";
  }
}

/**
 * Whether the model accepts a trailing `{ role: "assistant" }` turn
 * (Anthropic prefill pattern). Default true; explicit deny-list for
 * the models we've verified reject it. Used by lib/llm.ts to skip
 * the JSON-mode `{` prefill on opus-4-x - without this gate the
 * call returns 400 before the first step, which is exactly the
 * regression that ate two runs at 04:19 and 05:09 today.
 */
export function supportsAssistantPrefill(model: string | null | undefined): boolean {
  if (!model) return true;
  for (const pattern of NO_ASSISTANT_PREFILL) {
    if (pattern.test(model)) return false;
  }
  return true;
}

/** Returns the union of sampling-param names the given model rejects.
 *  Empty set when the model has no known restrictions. */
export function getUnsupportedSamplingParams(model: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!model) return out;
  for (const rule of FORBIDDEN_SAMPLING) {
    if (rule.pattern.test(model)) {
      for (const p of rule.params) out.add(p);
    }
  }
  return out;
}

/**
 * Strip unsupported sampling params from a request body in place.
 * Returns the names that were stripped so the caller can emit a
 * safe debug log. No-op for models with no restrictions.
 *
 * The function operates on the OpenAI-style request body
 * (temperature/top_p/top_k as top-level fields) - that's the shape
 * LiteLLM expects on the way in. LiteLLM translates to the
 * provider-native format on the way out.
 */
export function sanitizeBodyForModel(
  model: string,
  body: Record<string, unknown>,
  opts?: { reasoning?: boolean },
): string[] {
  const forbidden = getUnsupportedSamplingParams(model);
  // When a thinking level is engaged, Claude models reject sampling
  // controls even if they accept them normally (sonnet/haiku). Add the
  // strip dynamically so enabling reasoning never 400s the request.
  if (opts?.reasoning && reasoningForbidsSampling(model)) {
    for (const p of ["temperature", "top_p", "top_k"]) forbidden.add(p);
  }
  if (forbidden.size === 0) return [];
  const stripped: string[] = [];
  for (const key of forbidden) {
    if (key in body) {
      delete body[key];
      stripped.push(key);
    }
  }
  return stripped;
}
