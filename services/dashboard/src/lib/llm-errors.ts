/**
 * Parse LiteLLM / model-provider error strings into something a human
 * can actually read. The raw shape that lands in agent_runs.error is
 * usually nested:
 *
 *   LiteLLM request failed (400): {"error":{"message":"litellm.BadRequestError: AnthropicException - {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"This model does not support assistant message prefill. The conversation must end with a user message.\"},\"request_id\":\"...\"}. Received Model Group=claude-opus-4-7\nAvailable Model Group Fallbacks=None","type":null,"param":null,"code":"400"}}
 *
 * The previous UI dumped that string straight into a `<div>` - at
 * narrow widths it visually clipped to "{"error":{"message":"litellm"
 * which gave Alex no actionable signal three sessions in a row. This
 * parser pulls out the innermost provider-native message, classifies
 * common failure modes, and always preserves the full original text
 * for the collapsible technical details.
 */

export interface ParsedLlmError {
  /** Short human-readable title - "Agent failed: <one-line reason>". */
  title: string
  /** One-paragraph explanation, often with a hint at the fix. */
  body: string
  /** The deepest provider-native message we could extract, or null. */
  innerMessage: string | null
  /** The full original error string, untouched, for the details panel. */
  raw: string
}

/**
 * Walk a LiteLLM-style nested error envelope and return the deepest
 * provider message string we find. Returns null if the input isn't
 * recognizably JSON-wrapped.
 */
function extractInnerMessage(raw: string): string | null {
  // Strip the "LiteLLM request failed (NNN): " prefix if present.
  const stripped = raw.replace(/^LiteLLM request failed \(\d+\):\s*/i, "")
  let candidate: string = stripped
  // Walk up to 4 layers of JSON nesting. Anthropic-via-LiteLLM
  // typically sits at depth 2 (`error.message` → inner JSON →
  // `error.message` again).
  for (let depth = 0; depth < 4; depth++) {
    const trimmed = candidate.trim()
    if (!trimmed.startsWith("{")) break
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const inner = (obj.error as Record<string, unknown> | undefined) ?? obj
      const msg = inner?.message
      if (typeof msg === "string" && msg.length > 0) {
        candidate = msg
        continue
      }
      break
    } catch {
      // Not valid JSON. Try to find an embedded `"message":"..."` so
      // we still surface something useful even if the whole envelope
      // doesn't parse.
      const m = trimmed.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/)
      if (m && m[1]) {
        candidate = m[1].replace(/\\"/g, '"').replace(/\\n/g, "\n")
      }
      break
    }
  }
  // Some Anthropic messages still contain a nested AnthropicException
  // string of the form `AnthropicException - {"type":"error",...}`.
  // One more pass to peel that.
  const ae = candidate.match(/AnthropicException\s*-\s*(\{.*\})/s)
  if (ae && ae[1]) {
    try {
      const obj = JSON.parse(ae[1]) as Record<string, unknown>
      const inner = obj.error as Record<string, unknown> | undefined
      const msg = inner?.message
      if (typeof msg === "string" && msg.length > 0) candidate = msg
    } catch { /* keep candidate */ }
  }
  return candidate === stripped ? null : candidate
}

export function parseLlmError(error: unknown): ParsedLlmError {
  const raw = error instanceof Error ? error.message
    : typeof error === "string" ? error
    : error == null ? ""
    : JSON.stringify(error)

  if (!raw) {
    return { title: "Agent run failed", body: "No error message was recorded.", innerMessage: null, raw }
  }

  const inner = extractInnerMessage(raw)
  const probe = (inner ?? raw).toLowerCase()

  // Classification - order matters; specific before generic.
  if (probe.includes("does not support assistant message prefill") || probe.includes("must end with a user message")) {
    return {
      title: "Model rejected JSON-mode prefill",
      body: "This model (likely Anthropic Opus 4.x) doesn't accept the assistant-message prefill the planner uses to force valid JSON. The capability gate at lib/model-capabilities.ts should now skip prefill for this model - please retry. If it persists, the model isn't yet on the prefill deny-list.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("temperature") && (probe.includes("deprecated") || probe.includes("not supported"))) {
    return {
      title: "Model rejected a sampling parameter",
      body: "The selected model rejected `temperature` (or `top_p` / `top_k`). The compatibility sanitizer should strip these - please retry. If it persists, this model needs to be added to FORBIDDEN_SAMPLING in lib/model-capabilities.ts.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("invalid model") || probe.includes("model not found") || probe.includes("invalid model name passed")) {
    return {
      title: "Unknown model",
      body: "LiteLLM doesn't recognize the model id this run requested. Open Models to enable a working one or fix the agent's default.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("rate limit") || probe.includes("429") || probe.includes("rate_limit")) {
    return {
      title: "Provider rate-limited",
      body: "The model provider is throttling requests. Try again in a minute, or switch to a different model for this run.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("timeout") || probe.includes("timed out")) {
    return {
      title: "Model request timed out",
      body: "The model took too long to respond. Try again, or pick a faster model.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("failed to parse json")) {
    return {
      title: "Couldn't parse the model's reply",
      body: "The planner expected JSON but got something else. The error includes the first 1500 chars of the raw model output - open technical details to inspect.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("semantic_loop") || probe.includes("escalation exhausted")) {
    return {
      title: "Agent stuck in semantic loop",
      body: "The agent's reasoning stayed too similar across multiple steps without producing new evidence (tool calls, scratchpad updates). Escalation chain (nudge → steer → model swap) ran out before a break.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("parse_loop")) {
    return {
      title: "Agent stuck on JSON parse failures",
      body: "Three consecutive think replies failed to parse as JSON. Check the raw response sample in technical details - usually a model-specific output-format issue.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("action_loop") || probe.includes("chain_loop")) {
    return {
      title: "Agent stuck retrying the same action",
      body: "The agent called the same tool with the same shape and got the same error twice - a loop the runner blocks before it burns the budget.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("workstation") && probe.includes("unavailable")) {
    return {
      title: "Local workstation unavailable",
      body: "Private Mode required a local model but the workstation isn't powered on. Either wake it or drop Private Mode for this run.",
      innerMessage: inner, raw,
    }
  }
  if (probe.includes("400") || probe.includes("bad request")) {
    return {
      title: "Provider rejected the request",
      body: inner ?? "The model provider returned a 400. Open technical details to see the exact reason.",
      innerMessage: inner, raw,
    }
  }
  // Generic fallback. Always surface the inner message in the body so
  // the user sees something useful even when classification missed.
  return {
    title: "Agent run failed",
    body: inner ?? "Open technical details to see the full error.",
    innerMessage: inner, raw,
  }
}
