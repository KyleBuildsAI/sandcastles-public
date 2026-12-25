/**
 * Testing foundation - cost math and token estimation.
 *
 * Pure-logic units, no DB, no network:
 *   - calculateCost (lib/router.ts): the single pricing formula every
 *     cost_log row and Wallet Guard balance is derived from
 *   - estimateTextTokens (lib/token-estimate.ts): conservative prefill
 *     estimate that gates the chatjimmy-nano input cap
 *   - _testing.estimateMessageTokens (lib/llm.ts): message-array sum used
 *     by the nano pre-dispatch guard
 *   - _testing.injectHouseStyle (lib/llm.ts): the forced no-em-dash rule
 *     appended to every non-JSON completion's system message
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { calculateCost } from "../lib/router.js";
import { estimateTextTokens } from "../lib/token-estimate.js";
import { _testing } from "../lib/llm.js";

const { injectHouseStyle, estimateMessageTokens, EM_DASH_RULE } = _testing;

// ── calculateCost ──────────────────────────────────────────────────────────

test("calculateCost: prices input and output tokens per million", () => {
  // 1000 in @ $3/M + 500 out @ $15/M = 0.003 + 0.0075 = 0.0105
  assert.equal(calculateCost(3, 15, 1000, 500), 0.0105);
});

test("calculateCost: zero tokens cost zero", () => {
  assert.equal(calculateCost(3, 15, 0, 0), 0);
});

test("calculateCost: free models cost zero regardless of volume", () => {
  assert.equal(calculateCost(0, 0, 1_000_000, 1_000_000), 0);
});

test("calculateCost: exactly one million tokens costs the per-million rate", () => {
  assert.equal(calculateCost(3, 15, 1_000_000, 0), 3);
  assert.equal(calculateCost(3, 15, 0, 1_000_000), 15);
});

test("calculateCost: error-row contract (0 tokens, 0 cost) holds", () => {
  // llm.ts logs failed attempts with zeroes so SUM-based aggregates stay
  // correct; the formula must return exactly 0 for that input.
  assert.equal(calculateCost(15, 75, 0, 0), 0);
});

// ── estimateTextTokens ─────────────────────────────────────────────────────

test("estimateTextTokens: ascii averages 4 chars per token, rounded up", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("abcde"), 2);
  assert.equal(estimateTextTokens("a".repeat(400)), 100);
});

test("estimateTextTokens: non-ascii counts one token per codepoint", () => {
  // 3 CJK chars = 3 tokens; deliberate over-count vs chars/4
  assert.equal(estimateTextTokens("日本語"), 3);
});

test("estimateTextTokens: mixed content sums both estimates", () => {
  // "ab" -> ceil(2/4)=1, plus one CJK char -> 1
  assert.equal(estimateTextTokens("ab日"), 2);
});

// ── estimateMessageTokens ──────────────────────────────────────────────────

test("estimateMessageTokens: sums string contents across messages", () => {
  const messages = [
    { role: "system" as const, content: "abcd" },     // 1
    { role: "user" as const, content: "abcdefgh" },   // 2
  ];
  assert.equal(estimateMessageTokens(messages), 3);
});

test("estimateMessageTokens: counts text parts of multimodal content, skips the rest", () => {
  const messages = [
    {
      role: "user" as const,
      // Multimodal shape: only .text parts are counted
      content: [
        { type: "text", text: "abcd" },
        { type: "image_url", image_url: { url: "data:image/png;base64,xxxx" } },
        { type: "text", text: "efgh" },
      ] as unknown as string,
    },
  ];
  assert.equal(estimateMessageTokens(messages), 2);
});

test("estimateMessageTokens: null content contributes zero", () => {
  const messages = [
    { role: "assistant" as const, content: null },
    { role: "user" as const, content: "abcd" },
  ];
  assert.equal(estimateMessageTokens(messages), 1);
});

// ── injectHouseStyle ───────────────────────────────────────────────────────

test("injectHouseStyle: appends the rule to an existing system message", () => {
  const messages = [
    { role: "system" as const, content: "You are a helpful assistant." },
    { role: "user" as const, content: "hi" },
  ];
  const out = injectHouseStyle(messages);
  assert.equal(out.length, 2);
  assert.equal(out[0].role, "system");
  assert.ok(out[0].content?.startsWith("You are a helpful assistant."));
  assert.ok(out[0].content?.includes(EM_DASH_RULE));
  assert.equal(out[1].content, "hi");
});

test("injectHouseStyle: prepends a system message when none exists", () => {
  const messages = [{ role: "user" as const, content: "hi" }];
  const out = injectHouseStyle(messages);
  assert.equal(out.length, 2);
  assert.equal(out[0].role, "system");
  assert.equal(out[0].content, EM_DASH_RULE);
  assert.equal(out[1].content, "hi");
});

test("injectHouseStyle: never mutates the caller's messages", () => {
  const original = { role: "system" as const, content: "base prompt" };
  const messages = [original, { role: "user" as const, content: "hi" }];
  const out = injectHouseStyle(messages);
  assert.equal(original.content, "base prompt");
  assert.notEqual(out[0], original);
  assert.equal(messages[0].content, "base prompt");
});

test("injectHouseStyle: targets the FIRST system message when several exist", () => {
  const messages = [
    { role: "user" as const, content: "hi" },
    { role: "system" as const, content: "first" },
    { role: "system" as const, content: "second" },
  ];
  const out = injectHouseStyle(messages);
  assert.ok(out[1].content?.includes(EM_DASH_RULE));
  assert.equal(out[2].content, "second");
});
