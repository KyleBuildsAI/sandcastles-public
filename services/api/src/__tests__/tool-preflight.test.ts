/**
 * Tool preflight + safe-repair tests.
 *
 * Covers:
 *   1. web_search rejects empty / whitespace / null / undefined / non-string query
 *   2. web_search repairs query from plan item description when present
 *   3. web_search repairs query from goal when no plan item
 *   4. web_search pauses when goal/plan are too long for safe repair
 *   5. web_fetch refuses missing URL
 *   6. web_fetch refuses missing source it cannot derive
 *   7. web_fetch promotes source = search_result when URL came back from a prior web_search
 *   8. web_fetch promotes source = user_provided when URL came verbatim from the goal
 *   9. web_fetch refuses an explicitly invalid source value
 *  10. preflight passes through unknown tools
 *  11. action-loop fingerprint is identical for two same-shape failures (regression guard)
 *
 * Pure module - no mocks needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { preflightToolCall, buildPreflightContext } from "../lib/agents/tool-preflight.js";
import { actionSignature, errorClass } from "../lib/agents/loop-detector.js";

const emptyCtx = {
  goal: "",
  planItemDescription: null,
  searchResultUrls: new Set<string>(),
  userProvidedUrls: new Set<string>(),
};

test("(1a) web_search rejects empty string query", () => {
  const r = preflightToolCall("web_search", { query: "" }, emptyCtx);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, "missing_query");
    assert.match(r.userMessage, /clearer search query/);
  }
});
test("(1b) web_search rejects whitespace-only query", () => {
  const r = preflightToolCall("web_search", { query: "   " }, emptyCtx);
  assert.equal(r.ok, false);
});
test("(1c) web_search rejects null query", () => {
  const r = preflightToolCall("web_search", { query: null }, emptyCtx);
  assert.equal(r.ok, false);
});
test("(1d) web_search rejects undefined query (missing key)", () => {
  const r = preflightToolCall("web_search", {}, emptyCtx);
  assert.equal(r.ok, false);
});
test("(1e) web_search rejects non-string query", () => {
  const r = preflightToolCall("web_search", { query: 42 }, emptyCtx);
  assert.equal(r.ok, false);
});

test("(2) web_search repairs query from plan item description", () => {
  const r = preflightToolCall("web_search", { query: "" }, {
    ...emptyCtx,
    planItemDescription: "Find current pricing for Anthropic Claude API",
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args.query, "Find current pricing for Anthropic Claude API");
});

test("(3) web_search repairs query from goal when no plan item available", () => {
  const r = preflightToolCall("web_search", {}, {
    ...emptyCtx,
    goal: "Compare top 5 vector databases by latency",
  });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args.query, "Compare top 5 vector databases by latency");
});

test("(4) web_search pauses when fallback text is too long for a safe repair", () => {
  const longGoal = "x ".repeat(150).trim(); // 299 chars
  const r = preflightToolCall("web_search", {}, { ...emptyCtx, goal: longGoal });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "missing_query");
});

test("(5) web_fetch refuses missing url", () => {
  const r = preflightToolCall("web_fetch", { source: "search_result" }, emptyCtx);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "missing_url");
});

test("(6) web_fetch refuses missing source when not derivable from context", () => {
  const r = preflightToolCall("web_fetch", { url: "https://example.com/foo" }, emptyCtx);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, "missing_source");
    assert.match(r.userMessage, /could not verify where it came from/);
  }
});

test("(7) web_fetch sets source = search_result when URL came from prior web_search", () => {
  const url = "https://docs.anthropic.com/claude/reference/getting-started-with-the-api";
  const ctx = {
    ...emptyCtx,
    searchResultUrls: new Set([url]),
  };
  const r = preflightToolCall("web_fetch", { url }, ctx);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args.source, "search_result");
});

test("(8) web_fetch sets source = user_provided when URL appeared in the goal", () => {
  const url = "https://example.com";
  const ctx = {
    ...emptyCtx,
    userProvidedUrls: new Set([url]),
  };
  const r = preflightToolCall("web_fetch", { url }, ctx);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.args.source, "user_provided");
});

test("(9) web_fetch refuses an explicitly-invalid source string", () => {
  const r = preflightToolCall("web_fetch", { url: "https://example.com", source: "memory" }, emptyCtx);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, "invalid_source");
});

test("(10) unknown tools pass through preflight unchanged", () => {
  const args = { foo: "bar", n: 7 };
  const r = preflightToolCall("custom_unknown_tool", args, emptyCtx);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.args.foo, "bar");
    assert.equal(r.args.n, 7);
  }
});

test("(11) buildPreflightContext extracts URLs from prior web_search observations", () => {
  const steps = [
    { phase: "act", action: { tool: "web_search", args: { query: "cats" } } },
    {
      phase: "observe",
      observation:
        "web_search brave returned 2 results:\n\n1. Cats Wikipedia\n   https://en.wikipedia.org/wiki/Cat\n2. Other\n   https://example.com/cat (engine: brave)",
    },
  ];
  const ctx = buildPreflightContext({
    goal: "Tell me about https://example.com",
    planItemDescription: null,
    steps,
  });
  assert.ok(ctx.searchResultUrls.has("https://en.wikipedia.org/wiki/Cat"));
  assert.ok(ctx.searchResultUrls.has("https://example.com/cat"));
  assert.ok(ctx.userProvidedUrls.has("https://example.com"));
});

// ── Action-loop regression guard ────────────────────────────────────────
//
// Two failed web_search calls with identical empty-query shape and
// identical error class must produce identical signatures so the
// detector fires on the second occurrence. This test pins the
// fingerprint shape so a future refactor of normalizedArgShape can't
// silently regress the loop-stop behavior.

test("(12) two identical web_search empty-query failures produce identical action signatures", () => {
  const action = { type: "tool_call" as const, tool: "web_search", args: { query: "" } };
  const obsErr = "Error: web_search refused: 'query' must be a non-empty string.";
  const ec = errorClass(obsErr);
  const sig1 = actionSignature(action, ec);
  const sig2 = actionSignature(action, ec);
  assert.equal(sig1, sig2);
  assert.match(sig1, /web_search\|query=string\|err=/);
});

test("(13) identical web_fetch missing-source failures collapse to the same signature", () => {
  const action = { type: "tool_call" as const, tool: "web_fetch", args: { url: "https://example.com" } };
  const obsErr = "Error: web_fetch refused: a valid 'source' field is required.";
  const ec = errorClass(obsErr);
  const sig = actionSignature(action, ec);
  assert.match(sig, /web_fetch\|url=string\|err=/);
  assert.equal(sig, actionSignature(action, ec));
});
