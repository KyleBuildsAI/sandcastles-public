/**
 * Tests for the agent JSON parser. Each case maps to a real failure
 * mode we've seen or want to defend against.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseLlmJson,
  stripThinkingBlocks,
  extractFirstBalancedObject,
  JsonParseError,
} from "../lib/agents/json-parse.js";

test("(1) plain JSON parses unchanged", () => {
  const out = parseLlmJson('{"goal":"x","items":[{"key":"a"}]}') as { goal: string };
  assert.equal(out.goal, "x");
});

test("(2) markdown-fenced JSON is stripped and parsed", () => {
  const text = '```json\n{"a":1}\n```';
  assert.deepEqual(parseLlmJson(text), { a: 1 });
});

test("(3) thinking-block leak: <thinking> prefix removed before parse", () => {
  const text = '<thinking>Let me think. The shape should be {"a": 1}.</thinking>{"a":1,"b":2}';
  assert.deepEqual(parseLlmJson(text), { a: 1, b: 2 });
});

test("(4) thinking-block with example JSON inside does NOT confuse extractor", () => {
  // The OLD greedy regex \{[\s\S]*\} would span from the `{"x":"bogus"}` example
  // inside <thinking> all the way to the closing `}` of the real JSON, producing
  // an invalid string with two top-level objects. The brace-balanced extractor
  // correctly extracts only the real object after the strip.
  const text =
    '<thinking>The JSON looks like {"x":"bogus"} based on training.</thinking>\n' +
    '{"goal":"real","items":[]}';
  const out = parseLlmJson(text) as { goal: string };
  assert.equal(out.goal, "real");
});

test("(5) extractor stops at matching brace, ignoring trailing prose", () => {
  const text = '{"a":1,"b":{"c":2}} and then some trailing prose that should be ignored';
  const balanced = extractFirstBalancedObject(text);
  assert.equal(balanced, '{"a":1,"b":{"c":2}}');
});

test("(6) extractor respects strings with embedded braces and escapes", () => {
  const text = '{"msg":"a } b { c","ok":true}';
  const balanced = extractFirstBalancedObject(text);
  assert.equal(balanced, text);
  assert.deepEqual(parseLlmJson(text), { msg: "a } b { c", ok: true });
});

test("(7) truncated JSON (missing closing brace) is repaired", () => {
  const text = '{"goal":"x","items":[{"key":"a"';
  // Repair closes the unterminated string + array + objects.
  const out = parseLlmJson(text) as { goal: string; items: Array<{ key: string }> };
  assert.equal(out.goal, "x");
  assert.equal(out.items[0].key, "a");
});

test("(8) failure throws JsonParseError with raw response slice in message", () => {
  const garbage = "this is not JSON at all, just words. " + "x".repeat(500);
  let caught: unknown = null;
  try { parseLlmJson(garbage); } catch (e) { caught = e; }
  assert.ok(caught instanceof JsonParseError, "expected JsonParseError");
  const err = caught as JsonParseError;
  assert.equal(err.rawResponse, garbage);
  assert.match(err.message, /Failed to parse JSON/);
  assert.match(err.message, /Raw response \(first 1500 chars\)/);
  // Slice should be present so a human reading the dashboard sees what happened.
  assert.ok(err.message.includes("this is not JSON at all"));
});

test("(9) stripThinkingBlocks handles all three tag variants", () => {
  const text =
    "before <thinking>a</thinking> mid <reflection>b</reflection> mid2 <scratchpad>c</scratchpad> after";
  assert.equal(stripThinkingBlocks(text), "before  mid  mid2  after");
});

test("(10) prefilled response (response begins with JSON immediately) parses", () => {
  // Simulates the post-prefill content the LLM produces after we sent assistant: '{'.
  // chatCompletion re-prepends the '{', so by the time parseLlmJson sees it,
  // content starts with '{' as if no prefill happened. Validates round-trip.
  const text = '{"plan":"go"}';
  assert.deepEqual(parseLlmJson(text), { plan: "go" });
});

test("(11) very long raw response is truncated in error message but rawResponse keeps full text", () => {
  const garbage = "x".repeat(4000);
  let caught: unknown = null;
  try { parseLlmJson(garbage); } catch (e) { caught = e; }
  const err = caught as JsonParseError;
  assert.equal(err.rawResponse.length, 4000);
  assert.ok(err.message.includes("[truncated]"));
});
