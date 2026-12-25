/**
 * Recall summarizer tier-routing tests. Mocks chatCompletion so we
 * can drive primary success / primary failure → fallback / daily-cap
 * sticky / private-mode-shortcircuit / no-hits / config-disabled
 * paths without ever hitting LiteLLM.
 *
 * Mirrors the shared-mutable-handler pattern from prompt-cache.test.ts:
 * a top-level `state` object the mocked chatCompletion reads from on
 * each call, mutated by the test before each scenario.
 */
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

interface CallRecord {
  model: string;
  costContext: string;
}

interface State {
  calls: CallRecord[];
  // Per-model behavior. "ok" → returns a fixed content. "throw <code>" → throws an Error
  // whose message contains the code (so classifyError reads it as 'rate limit', 'quota', etc).
  // "throw_status:<n>" → throws an Error with .statusCode set.
  // "throw_timeout" → throws an Error with message "timeout".
  perModel: Record<string, "ok" | string>;
}

const state: State = { calls: [], perModel: {} };

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      _msgs: unknown[],
      model: string,
      opts: { costContext?: string },
    ) => {
      state.calls.push({ model, costContext: opts.costContext ?? "" });
      const behavior = state.perModel[model] ?? "ok";
      if (behavior === "ok") return { content: `summary from ${model}`, cost_usd: 0.001 };
      if (behavior === "throw_timeout") {
        const e = new Error("timeout");
        throw e;
      }
      if (behavior.startsWith("throw_status:")) {
        const n = parseInt(behavior.split(":")[1], 10);
        const e: Error & { statusCode?: number } = new Error("provider error");
        e.statusCode = n;
        throw e;
      }
      // "throw <substring>"
      throw new Error(behavior.replace(/^throw\s+/, ""));
    },
  },
});
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

const stamp = Date.now();
const mod = await import(`../lib/recall/summarizer.js?t=${stamp}`);
const {
  summarizeHits,
  _resetQuotaForTests,
  _setQuotaExhaustedForTests,
  _setQuotaLastResetPtDateForTests,
} = mod as {
  summarizeHits: (q: string, hits: unknown[], ctx: { private_mode: boolean }) => Promise<{
    summary: string | null;
    model: string;
    tier: "primary" | "fallback" | "skipped";
    cost_usd: number;
    fallback_reason: string | null;
    input_truncated: boolean;
  }>;
  _resetQuotaForTests: () => void;
  _setQuotaExhaustedForTests: (on: boolean) => void;
  _setQuotaLastResetPtDateForTests: (d: string) => void;
};

function hit(content: string, n = 0) {
  return {
    role: "user" as const,
    content,
    created_at: new Date(2025, 0, 1, n),
  };
}

beforeEach(() => {
  state.calls = [];
  state.perModel = {};
  _resetQuotaForTests();
  // Re-enable Gemini for every test (a previous test might have flipped it via env).
  process.env.RECALL_GEMINI_ENABLED = "true";
});

// ── Skip cases ────────────────────────────────────────────────────

test("(1) private_mode → skipped + reason 'private_mode_no_summarization', no model calls", async () => {
  const r = await summarizeHits("q", [hit("a")], { private_mode: true });
  assert.equal(r.tier, "skipped");
  assert.equal(r.fallback_reason, "private_mode_no_summarization");
  assert.equal(r.summary, null);
  assert.equal(state.calls.length, 0);
});

test("(2) empty hits → skipped + reason 'no_hits'", async () => {
  const r = await summarizeHits("q", [], { private_mode: false });
  assert.equal(r.tier, "skipped");
  assert.equal(r.fallback_reason, "no_hits");
  assert.equal(state.calls.length, 0);
});

// ── Primary success ───────────────────────────────────────────────

test("(3) hits + Gemini OK → primary tier, 1 call to gemini-2.5-flash", async () => {
  state.perModel = { "gemini-2.5-flash": "ok" };
  const r = await summarizeHits("q", [hit("answer")], { private_mode: false });
  assert.equal(r.tier, "primary");
  assert.equal(r.model, "gemini-2.5-flash");
  assert.equal(r.summary, "summary from gemini-2.5-flash");
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].costContext, "recall-summary-primary");
});

// ── Primary error → fallback ──────────────────────────────────────

test("(4) Gemini timeout → fallback to Haiku, reason='gemini_timeout'", async () => {
  state.perModel = { "gemini-2.5-flash": "throw_timeout", "claude-haiku-4-5": "ok" };
  const r = await summarizeHits("q", [hit("a")], { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.model, "claude-haiku-4-5");
  assert.equal(r.fallback_reason, "gemini_timeout");
  assert.equal(state.calls.length, 2);
  assert.equal(state.calls[0].model, "gemini-2.5-flash");
  assert.equal(state.calls[1].model, "claude-haiku-4-5");
});

test("(5) Gemini rate-limit (429) → fallback, reason='gemini_rate_limited'", async () => {
  state.perModel = { "gemini-2.5-flash": "throw_status:429", "claude-haiku-4-5": "ok" };
  const r = await summarizeHits("q", [hit("a")], { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_rate_limited");
});

test("(6) Gemini daily-cap message → fallback + sticky exhaustion", async () => {
  state.perModel = {
    "gemini-2.5-flash": "throw quota: free_tier_requests_per_day exhausted",
    "claude-haiku-4-5": "ok",
  };
  const r1 = await summarizeHits("q", [hit("a")], { private_mode: false });
  assert.equal(r1.fallback_reason, "gemini_daily_cap");
  // Subsequent calls go straight to Haiku, no Gemini retry
  state.calls = [];
  state.perModel = { "claude-haiku-4-5": "ok" };
  const r2 = await summarizeHits("q", [hit("b")], { private_mode: false });
  assert.equal(r2.tier, "fallback");
  assert.equal(r2.fallback_reason, "gemini_daily_cap");
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].model, "claude-haiku-4-5");
});

test("(7) generic Gemini error → fallback, reason='gemini_provider_error'", async () => {
  state.perModel = { "gemini-2.5-flash": "throw something broke", "claude-haiku-4-5": "ok" };
  const r = await summarizeHits("q", [hit("a")], { private_mode: false });
  assert.equal(r.fallback_reason, "gemini_provider_error");
  assert.equal(r.tier, "fallback");
});

// ── Both fail ─────────────────────────────────────────────────────

test("(8) Gemini fails AND Haiku fails → null summary, reason='all_summarizers_failed'", async () => {
  state.perModel = {
    "gemini-2.5-flash": "throw_timeout",
    "claude-haiku-4-5": "throw boom",
  };
  const r = await summarizeHits("q", [hit("a")], { private_mode: false });
  assert.equal(r.summary, null);
  assert.equal(r.fallback_reason, "all_summarizers_failed");
  assert.equal(r.tier, "fallback");
});

// ── Quota helpers ─────────────────────────────────────────────────

test("(9) _setQuotaExhaustedForTests(true) routes directly to Haiku", async () => {
  _setQuotaExhaustedForTests(true);
  state.perModel = { "claude-haiku-4-5": "ok" };
  const r = await summarizeHits("q", [hit("x")], { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_daily_cap");
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].model, "claude-haiku-4-5");
});

test("(10) date rollover lifts the sticky exhaustion (next call hits Gemini)", async () => {
  _setQuotaExhaustedForTests(true);
  // Force the stored PT date to something old so summarizeHits sees a new day
  _setQuotaLastResetPtDateForTests("1/1/2000");
  state.perModel = { "gemini-2.5-flash": "ok" };
  const r = await summarizeHits("q", [hit("x")], { private_mode: false });
  assert.equal(r.tier, "primary");
  assert.equal(state.calls[0].model, "gemini-2.5-flash");
});

// ── Config disable ────────────────────────────────────────────────

test("(11) RECALL_GEMINI_ENABLED=false → skip primary, reason='gemini_disabled_by_config'", async () => {
  process.env.RECALL_GEMINI_ENABLED = "false";
  state.perModel = { "claude-haiku-4-5": "ok" };
  const r = await summarizeHits("q", [hit("x")], { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_disabled_by_config");
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].model, "claude-haiku-4-5");
  process.env.RECALL_GEMINI_ENABLED = "true";
});

// ── Truncation flag ───────────────────────────────────────────────

test("(12) very large hits set input_truncated=true on the result", async () => {
  state.perModel = { "gemini-2.5-flash": "ok" };
  // 1 hit at ~10K chars → exceeds RECALL_MAX_INPUT_TOKENS (8000) on its own;
  // but buildHitsBlock processes hits in order and breaks on first overflow,
  // so we feed many medium-sized hits.
  const big = Array.from({ length: 50 }, (_, i) => hit("X".repeat(800), i));
  const r = await summarizeHits("q", big, { private_mode: false });
  assert.equal(r.input_truncated, true);
  assert.equal(r.tier, "primary");
});

test("(13) small hits keep input_truncated=false", async () => {
  state.perModel = { "gemini-2.5-flash": "ok" };
  const r = await summarizeHits("q", [hit("short"), hit("also short", 1)], { private_mode: false });
  assert.equal(r.input_truncated, false);
});
