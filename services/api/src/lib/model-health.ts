/**
 * Per-model connection health check.
 *
 * Sends a minimal "hi" request to the LiteLLM gateway for one model
 * name and categorizes the response. Used by:
 *   - POST /v1/models/:name/health-check          (single model test)
 *   - POST /v1/models/health-check-all            (batch with concurrency)
 *   - validateModelForExecution() pre-run guard   (rejects known-broken)
 *
 * The payload is intentionally minimal - model + a single user
 * message + max_tokens=8 - so the test:
 *   * costs ~$0.0001 even on frontier models
 *   * never trips tools, vision, JSON mode, or other capability cliffs
 *   * runs through the same sanitizeBodyForModel() funnel as real
 *     calls, so Opus 4.7 / o1 / o3 don't fail on temperature
 *
 * Failure categorization (matches CHECK constraint in migration 065):
 *   invalid_model_name      LiteLLM doesn't know the model_name (most
 *                           common - auto-discovered OR rows with no
 *                           matching YAML entry, e.g. or-x-ai-grok-4-3)
 *   missing_api_key         Provider key env var is empty / missing
 *   authentication_failed   Provider rejected the API key (401)
 *   provider_unreachable    DNS / connect refused / network error
 *   rate_limited            429 from provider (transient - retry later)
 *   unsupported_parameter   400 mentioning a param the model rejects
 *                           (sanitizer should have caught it; if not,
 *                           the rule is missing from model-capabilities.ts)
 *   quota_or_billing_error  402 / billing-related 400
 *   timeout                 fetch timed out before response
 *   bad_litellm_mapping     LiteLLM returned 500 with a mapping error
 *   unknown_error           catch-all
 */

import { sanitizeBodyForModel } from "./model-capabilities.js";

export type HealthCategory =
  | "invalid_model_name"
  | "missing_api_key"
  | "authentication_failed"
  | "provider_unreachable"
  | "rate_limited"
  | "unsupported_parameter"
  | "quota_or_billing_error"
  | "timeout"
  | "bad_litellm_mapping"
  | "unknown_error";

export interface HealthResult {
  model: string;
  status: "working" | "failed";
  latency_ms: number;
  error_category: HealthCategory | null;
  error_message: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
}

const LITELLM_URL = process.env.LITELLM_URL ?? "http://localhost:4000";
const LITELLM_API_KEY = process.env.LITELLM_API_KEY ?? "";
const HEALTH_TIMEOUT_MS = 20_000;

/**
 * Categorize a LiteLLM error response. Tries the HTTP status code first,
 * then pattern-matches the body text - LiteLLM proxies provider errors
 * verbatim so phrases like "Invalid model name" or "x-api-key" leak
 * through and are reliable signals.
 */
export function categorizeError(status: number | null, bodyText: string): HealthCategory {
  const body = (bodyText || "").toLowerCase();

  // Pattern matches first - they're more specific than status codes
  // alone (a 400 can be invalid model OR unsupported param OR billing).
  if (body.includes("invalid model name") || body.includes("model not found") || body.includes("unknown model")) {
    return "invalid_model_name";
  }
  // Match both "api key" (provider human-readable) and "api_key" /
  // "api-key" / "_api_key" (env-var form like OPENAI_API_KEY). Combine
  // with a "missing-ness" cue so a successful key-rotation log doesn't
  // false-positive.
  if (/api[ _-]?key/i.test(body) && (body.includes("missing") || body.includes("not set") || body.includes("required") || body.includes("not provided"))) {
    return "missing_api_key";
  }
  if (body.includes("temperature is deprecated") || body.includes("not supported") || body.includes("unsupported parameter")) {
    return "unsupported_parameter";
  }
  if (body.includes("quota") || body.includes("billing") || body.includes("insufficient") || body.includes("payment")) {
    return "quota_or_billing_error";
  }
  if (body.includes("rate limit") || body.includes("rate_limit") || body.includes("too many requests")) {
    return "rate_limited";
  }
  if (body.includes("authentication") || body.includes("unauthorized") || body.includes("invalid api key") || body.includes("incorrect api key")) {
    return "authentication_failed";
  }
  if (body.includes("connection refused") || body.includes("getaddrinfo") || body.includes("econnrefused") || body.includes("network")) {
    return "provider_unreachable";
  }
  if (body.includes("timeout") || body.includes("timed out") || /exceeded \d+\s*ms/i.test(body)) {
    return "timeout";
  }

  // Fall back to status code
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 402) return "quota_or_billing_error";
  if (status === 404) return "invalid_model_name";
  if (status === 429) return "rate_limited";
  if (status && status >= 500) return "bad_litellm_mapping";
  if (status === 400) return "invalid_model_name";

  return "unknown_error";
}

/**
 * Test a single model with a minimal "hi" request. Returns a result
 * object - never throws (callers persist the row regardless of outcome).
 */
export async function testModelHealth(modelName: string): Promise<HealthResult> {
  const start = Date.now();
  const body: Record<string, unknown> = {
    model: modelName,
    messages: [{ role: "user", content: "hi" }],
    // 64 (not 8) so reasoning models (GPT-5 family, o1/o3, etc.)
    // have room to finish hidden reasoning AND emit a visible token.
    // At 8, gpt-5.5 burns the whole budget on reasoning_tokens and
    // returns content="", which the probe scores as empty-failure.
    max_tokens: 64,
    temperature: 0,
  };
  // Run through the same sanitizer real calls use so Opus 4.7 / o1 /
  // o3 don't fail on temperature.
  sanitizeBodyForModel(modelName, body);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS);

  try {
    const response = await fetch(`${LITELLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${LITELLM_API_KEY}`,
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const latency = Date.now() - start;

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      return {
        model: modelName,
        status: "failed",
        latency_ms: latency,
        error_category: categorizeError(response.status, errText),
        error_message: truncate(errText, 500),
        prompt_tokens: null,
        completion_tokens: null,
      };
    }

    const data = await response.json() as {
      choices?: Array<{ message?: {
        content?: string | null;
        // Reasoning-class models (DeepSeek-V4 Pro, Kimi K2.6, GLM 5.1,
        // MiMo, Laguna, etc.) often emit their answer through one of
        // these fields instead of `content` when the visible message
        // is short (e.g. "OK"). Treat any of them as a successful
        // response for health-check purposes.
        reasoning_content?: string | null;
        reasoning?: string | null;
      } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = data.choices?.[0]?.message;
    const content = msg?.content;
    const reasoning = msg?.reasoning_content ?? msg?.reasoning;
    const hasOutput =
      (typeof content === "string" && content.length > 0)
      || (typeof reasoning === "string" && reasoning.length > 0);
    if (!hasOutput) {
      return {
        model: modelName,
        status: "failed",
        latency_ms: latency,
        error_category: "unknown_error",
        error_message: "Provider returned empty content",
        prompt_tokens: data.usage?.prompt_tokens ?? null,
        completion_tokens: data.usage?.completion_tokens ?? null,
      };
    }

    return {
      model: modelName,
      status: "working",
      latency_ms: latency,
      error_category: null,
      error_message: null,
      prompt_tokens: data.usage?.prompt_tokens ?? null,
      completion_tokens: data.usage?.completion_tokens ?? null,
    };
  } catch (err) {
    const latency = Date.now() - start;
    if (ctrl.signal.aborted) {
      return {
        model: modelName,
        status: "failed",
        latency_ms: latency,
        error_category: "timeout",
        error_message: `Request exceeded ${HEALTH_TIMEOUT_MS}ms`,
        prompt_tokens: null,
        completion_tokens: null,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      model: modelName,
      status: "failed",
      latency_ms: latency,
      error_category: categorizeError(null, msg),
      error_message: truncate(msg, 500),
      prompt_tokens: null,
      completion_tokens: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run health checks across many models with a small concurrency cap so
 * we don't blast every provider's API at once. Default cap of 4 keeps
 * provider rate-limit risk low while still finishing 100+ models in
 * under a minute when most respond quickly.
 */
export async function testManyModels(
  modelNames: string[],
  opts: { concurrency?: number; onResult?: (r: HealthResult) => void } = {},
): Promise<HealthResult[]> {
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 10));
  const results: HealthResult[] = new Array(modelNames.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= modelNames.length) return;
      const r = await testModelHealth(modelNames[idx]);
      results[idx] = r;
      opts.onResult?.(r);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}
