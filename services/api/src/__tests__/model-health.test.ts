/**
 * Model-health categorizer tests.
 *
 * Pure: only categorizeError is unit-tested here. testModelHealth() and
 * testManyModels() require a live LiteLLM gateway, so they're exercised
 * through the deploy smoke (chapter-30).
 *
 * Each case mirrors a real provider error string we've seen on the
 * platform - Anthropic deprecation messages, OpenRouter "Invalid model
 * name", missing-key errors, etc. Adding a new pattern means: copy the
 * provider's exact wording into a case here, write the expected
 * category, then implement it in lib/model-health.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { categorizeError, type HealthCategory } from "../lib/model-health.js";

const cases: Array<{ name: string; status: number | null; body: string; expected: HealthCategory }> = [
  // (1) The exact LiteLLM error from the user's report.
  {
    name: "(1) LiteLLM 400 'Invalid model name passed in'",
    status: 400,
    body: "{'error': '/chat/completions: Invalid model name passed in model=or-x-ai-grok-4-3'}",
    expected: "invalid_model_name",
  },
  // (2) Anthropic Opus 4.7 sampling-param deprecation.
  {
    name: "(2) Anthropic 'temperature is deprecated'",
    status: 400,
    body: "{'error': 'temperature is deprecated for this model'}",
    expected: "unsupported_parameter",
  },
  // (3) Missing API key - provider never reached.
  {
    name: "(3) Missing api key",
    status: 400,
    body: "OPENAI_API_KEY is required but not set",
    expected: "missing_api_key",
  },
  // (4) 401 from provider - bad key or expired.
  {
    name: "(4) Provider returns 401 with 'Invalid API key'",
    status: 401,
    body: "Invalid API key provided.",
    expected: "authentication_failed",
  },
  // (5) 429 rate limit.
  {
    name: "(5) 429 rate limit",
    status: 429,
    body: "Rate limit exceeded for requests per minute.",
    expected: "rate_limited",
  },
  // (6) 402 billing.
  {
    name: "(6) 402 billing/quota",
    status: 402,
    body: "Quota exceeded for this billing period",
    expected: "quota_or_billing_error",
  },
  // (7) 404 → unknown model.
  {
    name: "(7) 404 model not found",
    status: 404,
    body: "Model not found",
    expected: "invalid_model_name",
  },
  // (8) 500 → bad LiteLLM mapping (gateway-side problem).
  {
    name: "(8) LiteLLM 500",
    status: 500,
    body: "Internal server error",
    expected: "bad_litellm_mapping",
  },
  // (9) Network unreachable - no status, body is a Node error string.
  {
    name: "(9) ECONNREFUSED from fetch",
    status: null,
    body: "fetch failed: connect ECONNREFUSED 127.0.0.1:4000",
    expected: "provider_unreachable",
  },
  // (10) AbortController fired (timeout from caller).
  {
    name: "(10) Timeout marker",
    status: null,
    body: "Request exceeded 20000ms",
    expected: "timeout",
  },
  // (11) Empty body, no status - final fallback.
  {
    name: "(11) Empty body, no status",
    status: null,
    body: "",
    expected: "unknown_error",
  },
];

for (const c of cases) {
  test(c.name, () => {
    const got = categorizeError(c.status, c.body);
    assert.equal(got, c.expected);
  });
}
