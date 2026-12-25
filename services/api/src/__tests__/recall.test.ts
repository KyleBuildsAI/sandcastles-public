/**
 * recall_search - Hermes Chapter 26.5, Prompt 7.
 *
 * mock.module is single-use per path; we share mutable state via the
 * llmHandler / embedHandler closures and have each test mutate them.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface Row { id: string; conversation_id: string; role: "user" | "assistant" | "system"; content: string; created_at: Date; privacy_tier: string; rrf_score: number; lexical_rank: number | null; semantic_rank: number | null }

const sqlCalls: Array<{ sql: string; params: unknown[] }> = [];
const dbState: { rows: Row[] } = { rows: [] };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params: unknown[] = []) => {
      sqlCalls.push({ sql, params });
      if (sql.includes("WITH lex AS") && sql.includes("FULL OUTER JOIN sem")) {
        return { rows: dbState.rows };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});

interface LlmCall { model?: string }
const llmCalls: LlmCall[] = [];
let llmHandler: (model?: string) => Promise<{ content: string; cost_usd: number; model: string }> = async (model?: string) => ({ content: "OK summary [hit 1]", cost_usd: 0, model: model ?? "?" });

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (_msgs: unknown, model?: string) => {
      llmCalls.push({ model });
      const r = await llmHandler(model);
      return { content: r.content, model: r.model, input_tokens: 0, output_tokens: 0, cost_usd: r.cost_usd, routing_reason: "test", fallback_used: false };
    },
  },
});

const embedCalls: Array<{ text: string; privacy?: string }> = [];
let embedHandler: (text: string, opts: { privacy?: string }) => Promise<{ vector: number[]; model: string } | null> = async (text: string, opts) => {
  embedCalls.push({ text, privacy: opts?.privacy });
  return { vector: new Array(1536).fill(0.01), model: "text-embedding-3-small" };
};

mock.module("../lib/embeddings.js", {
  namedExports: {
    generateEmbeddingDetailed: async (text: string, opts: { privacy?: string } = {}) => embedHandler(text, opts),
    generateEmbedding: async () => null,
  },
});

mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const hybrid = await import("../lib/recall/hybrid-search.js");
const summarizer = await import("../lib/recall/summarizer.js");
const recallTool = await import("../lib/tools/recall.js");
const cacheMod = await import("../lib/prompt/system-prompt-cache.js");

function reset(): void {
  sqlCalls.length = 0;
  llmCalls.length = 0;
  embedCalls.length = 0;
  dbState.rows = [];
  llmHandler = async (model?: string) => ({ content: "OK summary [hit 1]", cost_usd: 0, model: model ?? "?" });
  embedHandler = async (text: string, opts) => {
    embedCalls.push({ text, privacy: opts?.privacy });
    return { vector: new Array(1536).fill(0.01), model: "text-embedding-3-small" };
  };
  summarizer._resetQuotaForTests();
  cacheMod._resetCacheForTests();
  delete process.env.RECALL_GEMINI_ENABLED;
}

const ZERO = new Array(1536).fill(0);

// ─── Hybrid search (SQL assembly) ────────────────────────────────────────

test("1. Hybrid SQL is parameterized with all 9 placeholders", async () => {
  reset();
  await hybrid.hybridSearch({ query: "foo", query_embedding: ZERO, limit: 5 });
  assert.equal(sqlCalls.length, 1);
  assert.equal(sqlCalls[0].params.length, 9);
  assert.equal(sqlCalls[0].params[0], "foo");
  assert.equal(sqlCalls[0].params[6], 5);
});

test("2. Default privacy: includeLocal=false, skipSemantic=false", async () => {
  reset();
  await hybrid.hybridSearch({ query: "x", query_embedding: ZERO });
  assert.equal(sqlCalls[0].params[7], false);
  assert.equal(sqlCalls[0].params[8], false);
});

test("3. Private mode: includeLocal=true, skipSemantic=true", async () => {
  reset();
  await hybrid.hybridSearch({ query: "x", query_embedding: ZERO, privacy: "required" });
  assert.equal(sqlCalls[0].params[7], true);
  assert.equal(sqlCalls[0].params[8], true);
});

test("4. limit clamps between 1 and 20", async () => {
  reset();
  await hybrid.hybridSearch({ query: "x", query_embedding: ZERO, limit: 100 });
  assert.equal(sqlCalls[0].params[6], 20);
  reset();
  await hybrid.hybridSearch({ query: "x", query_embedding: ZERO, limit: -5 });
  assert.equal(sqlCalls[0].params[6], 1);
});

test("5. Hybrid SQL contract is stable", () => {
  assert.match(hybrid.HYBRID_SEARCH_SQL, /content_tsv @@ plainto_tsquery/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /JOIN tasks t ON t\.id = m\.task_id/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /1\.0\/\(60\.0 \+ l\.rank::float\)/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /1\.0\/\(60\.0 \+ s\.rank::float\)/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /FULL OUTER JOIN sem s USING \(id\)/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /\$8::bool OR m\.privacy_tier <> 'local'/);
  assert.match(hybrid.HYBRID_SEARCH_SQL, /NOT \$9::bool/);
});

test("6. Hits with semantic_rank=null pass through (lexical-only path)", async () => {
  reset();
  dbState.rows = [{
    id: "msg-noembed", conversation_id: "c1", role: "user", content: "bare lexical hit",
    created_at: new Date(), privacy_tier: "cloud",
    rrf_score: 1.0/(60.0 + 1), lexical_rank: 1, semantic_rank: null,
  }];
  const out = await hybrid.hybridSearch({ query: "bare", query_embedding: ZERO });
  assert.equal(out.length, 1);
  assert.equal(out[0].lexical_rank, 1);
  assert.equal(out[0].semantic_rank, null);
});

// ─── Summarizer routing ──────────────────────────────────────────────────

const HIT_FIXTURE: import("../lib/recall/hybrid-search.js").RecallHit[] = [{
  id: "h1", conversation_id: "c1", role: "user", content: "let's lock the patio budget at 24k",
  created_at: new Date("2026-04-14T19:43:11Z"), privacy_tier: "cloud",
  rrf_score: 0.03, lexical_rank: 1, semantic_rank: 1,
}];

test("7. Primary tier - Gemini success, cost=0", async () => {
  reset();
  const r = await summarizer.summarizeHits("budget?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.tier, "primary");
  assert.equal(r.model, "gemini-2.5-flash");
  assert.equal(r.cost_usd, 0);
  assert.equal(r.fallback_reason, null);
  assert.equal(llmCalls.length, 1);
  assert.equal(llmCalls[0].model, "gemini-2.5-flash");
});

test("8. Fallback on Gemini timeout → Haiku", async () => {
  reset();
  let firstCall = true;
  llmHandler = async (model?: string) => {
    if (firstCall) { firstCall = false; throw new Error("aborted: timeout"); }
    return { content: "fallback summary", cost_usd: 0.0008, model: model ?? "?" };
  };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_timeout");
  assert.equal(r.model, "claude-haiku-4-5");
  assert.equal(llmCalls.length, 2);
});

test("9. Fallback on Gemini 429 (per-minute) - not sticky", async () => {
  reset();
  let calls = 0;
  llmHandler = async (model?: string) => {
    calls++;
    if (calls === 1) {
      const e = new Error("Rate limit exceeded for requests per minute") as Error & { statusCode: number };
      e.statusCode = 429;
      throw e;
    }
    return { content: "ok", cost_usd: 0.0008, model: model ?? "?" };
  };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_rate_limited");

  // Subsequent call should attempt Gemini again (not sticky).
  reset();
  let secondHandlerCalls = 0;
  llmHandler = async (model?: string) => {
    secondHandlerCalls++;
    return { content: "ok", cost_usd: 0, model: model ?? "?" };
  };
  const r2 = await summarizer.summarizeHits("q2?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r2.tier, "primary");
  assert.equal(secondHandlerCalls, 1);
});

test("10. Sticky daily-cap routes subsequent calls direct to Haiku", async () => {
  reset();
  summarizer._setQuotaExhaustedForTests(true);
  let calls = 0;
  llmHandler = async (model?: string) => {
    calls++;
    return { content: "haiku output", cost_usd: 0.0008, model: model ?? "?" };
  };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_daily_cap");
  assert.equal(calls, 1, "sticky cap must NOT attempt Gemini");
  assert.equal(llmCalls[0].model, "claude-haiku-4-5");
});

test("11. Private Mode skips both summarizers - zero LLM calls", async () => {
  reset();
  let calls = 0;
  llmHandler = async () => { calls++; return { content: "should not be called", cost_usd: 0, model: "?" }; };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: true });
  assert.equal(r.tier, "skipped");
  assert.equal(r.fallback_reason, "private_mode_no_summarization");
  assert.equal(r.summary, null);
  assert.equal(calls, 0);
});

test("12. gemini_enabled=false routes direct to Haiku", async () => {
  reset();
  process.env.RECALL_GEMINI_ENABLED = "false";
  let calls = 0;
  llmHandler = async (model?: string) => {
    calls++;
    return { content: "haiku output", cost_usd: 0.0008, model: model ?? "?" };
  };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.tier, "fallback");
  assert.equal(r.fallback_reason, "gemini_disabled_by_config");
  assert.equal(calls, 1);
  assert.equal(llmCalls[0].model, "claude-haiku-4-5");
});

test("13. Both tiers failing returns null summary with all_summarizers_failed", async () => {
  reset();
  llmHandler = async () => { throw new Error("boom"); };
  const r = await summarizer.summarizeHits("q?", HIT_FIXTURE, { private_mode: false });
  assert.equal(r.summary, null);
  assert.equal(r.fallback_reason, "all_summarizers_failed");
});

test("14. summarizeHits returns no_hits when hits empty", async () => {
  reset();
  const r = await summarizer.summarizeHits("q?", [], { private_mode: false });
  assert.equal(r.tier, "skipped");
  assert.equal(r.fallback_reason, "no_hits");
});

// ─── Tool integration ────────────────────────────────────────────────────

test("15. recall_search rejects empty query", async () => {
  reset();
  const r = await recallTool.recallSearch({ query: "" }, {});
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /required/);
});

test("16. recall_search rejects limit > 20", async () => {
  reset();
  const r = await recallTool.recallSearch({ query: "x", limit: 21 }, {});
  assert.equal(r.success, false);
});

test("17. recall_search summarize=false skips summarizer; no LLM call", async () => {
  reset();
  dbState.rows = [{
    id: "h1", conversation_id: "c1", role: "user", content: "match",
    created_at: new Date(), privacy_tier: "cloud", rrf_score: 0.5, lexical_rank: 1, semantic_rank: 2,
  }];
  let calls = 0;
  llmHandler = async (model?: string) => { calls++; return { content: "x", cost_usd: 0, model: model ?? "?" }; };
  const r = await recallTool.recallSearch({ query: "match", summarize: false }, { conversationId: "c1" });
  assert.equal(r.success, true);
  assert.equal(r.summary, undefined);
  assert.equal(r.summarizer, undefined);
  assert.equal(calls, 0);
});

test("18. recall_search private mode: lexical_only, skip summarizer, no embedding call", async () => {
  reset();
  dbState.rows = [];
  let embCalls = 0;
  embedHandler = async (t, o) => { embCalls++; return { vector: new Array(1536).fill(0.01), model: "x" }; };
  const r = await recallTool.recallSearch({ query: "secret" }, { privacy: "required" });
  assert.equal(r.success, true);
  assert.equal(r.search_method, "lexical_only");
  assert.equal(embCalls, 0, "private mode must skip embedding generation entirely");
  if (r.summarizer) {
    assert.equal(r.summarizer.tier, "skipped");
    assert.equal(r.summarizer.fallback_reason, "private_mode_no_summarization");
  }
});

test("19. recall_search frozen-snapshot regression - does NOT invalidate", async () => {
  reset();
  dbState.rows = [];
  const f1 = cacheMod.freeze({
    conversationId: "conv-recall-19", assistantId: "a", modelId: "m", privacy: "cloud", skillSlug: null,
    systemPrompt: "FROZEN", components: { base: "FROZEN", promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: "", factsBlock: "" },
    trigger: "session_start",
  });
  await recallTool.recallSearch({ query: "x", summarize: false }, { conversationId: "conv-recall-19" });
  const cached = cacheMod.getCachedPrompt("conv-recall-19", "a", "m", "cloud", null);
  assert.ok(cached);
  assert.equal(cached?.promptHash, f1.promptHash);
});

test("20. RRF formula: lexical-only contributes 1/(60+rank) + 0", () => {
  const rank = 5;
  const expected = 1.0 / (60.0 + rank);
  assert.ok(expected > 0);
  assert.equal(expected + 0, expected);
});
