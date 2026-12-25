/**
 * Model capability sanitizer tests.
 *
 * Pure module - no mocks. Verifies that:
 *   - Anthropic Opus 4.7 has temperature/top_p/top_k stripped
 *   - OpenRouter mirror of Opus 4.7 ("or-anthropic-claude-opus-4-7") matches
 *   - OpenAI o1 / o3 also flagged
 *   - other models (Sonnet, Haiku, gpt-5) keep all sampling params
 *   - sanitizeBodyForModel is a no-op for unrestricted models
 *   - sanitizeBodyForModel mutates in place and returns stripped names
 *   - empty/null model name → empty set
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getUnsupportedSamplingParams,
  sanitizeBodyForModel,
} from "../lib/model-capabilities.js";

test("(1) Opus 4.7 strips temperature, top_p, top_k", () => {
  const set = getUnsupportedSamplingParams("claude-opus-4-7");
  assert.equal(set.has("temperature"), true);
  assert.equal(set.has("top_p"), true);
  assert.equal(set.has("top_k"), true);
});

test("(1b) Opus 4.7 with dot variant matches", () => {
  assert.equal(getUnsupportedSamplingParams("claude-opus-4.7").has("temperature"), true);
});

test("(1c) OpenRouter mirror of Opus 4.7 matches", () => {
  assert.equal(getUnsupportedSamplingParams("or-anthropic-claude-opus-4-7").has("temperature"), true);
  assert.equal(getUnsupportedSamplingParams("anthropic/claude-opus-4-7").has("temperature"), true);
});

test("(2) OpenAI o1 and o3 also strip sampling params", () => {
  assert.equal(getUnsupportedSamplingParams("o1").has("temperature"), true);
  assert.equal(getUnsupportedSamplingParams("o1-pro").has("temperature"), true);
  assert.equal(getUnsupportedSamplingParams("o3-mini").has("temperature"), true);
  assert.equal(getUnsupportedSamplingParams("openai/o1").has("temperature"), true);
});

test("(3) Sonnet, Haiku, gpt-5 keep all sampling params", () => {
  for (const m of ["claude-sonnet-4-5", "claude-haiku", "claude-opus-4-5", "gpt-5", "gpt-5-thinking", "gemini-2.5-pro", "deepseek-coder"]) {
    assert.equal(getUnsupportedSamplingParams(m).size, 0, `${m} should have no restrictions`);
  }
});

test("(3b) Bare claude-opus alias maps to Opus 4.7 → strips temperature", () => {
  // config/litellm/config.yaml: model_name: claude-opus → anthropic/claude-opus-4-7.
  // The Meta-Harness reporter uses this alias, so the sanitizer must catch it
  // or the request hits Anthropic with `temperature` and 400s.
  assert.equal(getUnsupportedSamplingParams("claude-opus").has("temperature"), true);
  assert.equal(getUnsupportedSamplingParams("claude-opus").has("top_p"), true);
  assert.equal(getUnsupportedSamplingParams("claude-opus").has("top_k"), true);
  // Provider-prefixed form (anthropic/claude-opus) also matches.
  assert.equal(getUnsupportedSamplingParams("anthropic/claude-opus").has("temperature"), true);
});

test("(3c) Bare claude-opus does NOT shadow versioned aliases (claude-opus-4-6)", () => {
  assert.equal(getUnsupportedSamplingParams("claude-opus-4-6").size, 0);
  assert.equal(getUnsupportedSamplingParams("claude-opus-4-5").size, 0);
});

test("(3d) sanitizeBodyForModel strips temperature for claude-opus alias", () => {
  const body: Record<string, unknown> = {
    model: "claude-opus",
    messages: [],
    temperature: 0.3,
    max_tokens: 2048,
  };
  const stripped = sanitizeBodyForModel("claude-opus", body);
  assert.deepEqual(stripped, ["temperature"]);
  assert.equal("temperature" in body, false);
  assert.equal(body.max_tokens, 2048);
});

test("(4) Opus 4 (non-7) does NOT match - pattern requires the .7", () => {
  assert.equal(getUnsupportedSamplingParams("claude-opus-4").size, 0);
  assert.equal(getUnsupportedSamplingParams("claude-opus-4-1").size, 0);
});

test("(5) sanitizeBodyForModel mutates body in place + returns stripped names", () => {
  const body: Record<string, unknown> = {
    model: "claude-opus-4-7",
    messages: [],
    max_tokens: 4096,
    temperature: 0.4,
    top_p: 0.9,
    top_k: 40,
    tools: [{ type: "function" }],
  };
  const stripped = sanitizeBodyForModel("claude-opus-4-7", body);
  assert.deepEqual(stripped.sort(), ["temperature", "top_k", "top_p"]);
  assert.equal("temperature" in body, false);
  assert.equal("top_p" in body, false);
  assert.equal("top_k" in body, false);
  // Other fields preserved.
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.tools, [{ type: "function" }]);
});

test("(6) sanitizeBodyForModel is a no-op for unrestricted models", () => {
  const body: Record<string, unknown> = { model: "claude-sonnet-4-5", temperature: 0.7, top_p: 0.95 };
  const stripped = sanitizeBodyForModel("claude-sonnet-4-5", body);
  assert.equal(stripped.length, 0);
  assert.equal(body.temperature, 0.7);
  assert.equal(body.top_p, 0.95);
});

test("(7) sanitizeBodyForModel only reports keys that were actually present", () => {
  // Body has temperature only - top_p / top_k weren't sent, so they
  // shouldn't appear in the stripped list even though they're forbidden.
  const body: Record<string, unknown> = { temperature: 0.3 };
  const stripped = sanitizeBodyForModel("claude-opus-4-7", body);
  assert.deepEqual(stripped, ["temperature"]);
});

test("(8) empty/null/undefined model name returns empty set safely", () => {
  assert.equal(getUnsupportedSamplingParams("").size, 0);
  assert.equal(getUnsupportedSamplingParams(null).size, 0);
  assert.equal(getUnsupportedSamplingParams(undefined).size, 0);
});

// ── supportsAssistantPrefill (added with the opus-4-x prefill 400 fix) ──
import { supportsAssistantPrefill } from "../lib/model-capabilities.js";

test("(9) supportsAssistantPrefill: opus-4-7 → false", () => {
  // Anthropic returned `invalid_request_error: This model does not
  // support assistant message prefill` for both opus-4-6 and -4-7
  // when lib/llm.ts pushed the JSON-mode `{` trailing turn.
  assert.equal(supportsAssistantPrefill("claude-opus-4-7"), false);
  assert.equal(supportsAssistantPrefill("claude-opus-4-6"), false);
  assert.equal(supportsAssistantPrefill("anthropic/claude-opus-4-7"), false);
  assert.equal(supportsAssistantPrefill("or-anthropic-claude-opus-4-7"), false);
});

test("(10) supportsAssistantPrefill: bare 'claude-opus' alias → false", () => {
  assert.equal(supportsAssistantPrefill("claude-opus"), false);
  assert.equal(supportsAssistantPrefill("anthropic/claude-opus"), false);
});

test("(11) supportsAssistantPrefill: sonnet/haiku/3.x → true (prefill supported)", () => {
  assert.equal(supportsAssistantPrefill("claude-sonnet-4-6"), true);
  assert.equal(supportsAssistantPrefill("claude-sonnet-4-5"), true);
  assert.equal(supportsAssistantPrefill("claude-haiku-4-5"), true);
  assert.equal(supportsAssistantPrefill("claude-3-5-sonnet"), true);
  assert.equal(supportsAssistantPrefill("claude-3-opus"), true, "claude-3-opus pre-dates the prefill restriction");
});

test("(12) supportsAssistantPrefill: empty/null/undefined → true (safe default)", () => {
  assert.equal(supportsAssistantPrefill(""), true);
  assert.equal(supportsAssistantPrefill(null), true);
  assert.equal(supportsAssistantPrefill(undefined), true);
});

test("(13) supportsAssistantPrefill: bare 'claude-opus' anchor doesn't shadow versioned ids", () => {
  // The bare-alias regex is anchored to ^...claude-opus$ specifically
  // so "claude-opus-4-6" still matches the opus-4-x rule and not the
  // bare-alias rule. (Both deny prefill, but the test guarantees the
  // matchers don't accidentally collide on future variants.)
  assert.equal(supportsAssistantPrefill("claude-opus-4-6"), false);
  assert.equal(supportsAssistantPrefill("claude-opus-extra"), true, "non-matching opus suffix → safe default true");
});
