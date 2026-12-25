/**
 * OpenRouter catalog refresher tests (services/api/src/lib/openrouter-refresh.ts).
 *
 * Library module - no Express router. We mock every I/O dependency BEFORE
 * the dynamic import (queue.js instantiates `new Queue()` at module load, so
 * it MUST be mocked or bullmq tries to open a Redis connection), then import
 * a fresh module instance per test via a cache-busting query suffix (same
 * technique as wallets-routes.test.ts's startApp). We then call each exported
 * function with crafted inputs and assert return shapes + mocked side-effects.
 *
 * Exercised exports:
 *   fetchOpenRouterCatalog  - fetch ok / !ok / missing data[]
 *   runCatalogRefresh       - staging, dedupe paths, capability inference,
 *                             price sync (+ swallowed price-sync failure),
 *                             snapshot + log side-effects
 *   scheduleOpenRouterRefresh - delay computation, delayed-job pruning,
 *                             getDelayed throwing (swallowed), explicit delay
 *
 * The pure helpers (inferCapabilities, inferTier, perMillion, proposedName,
 * upstreamSlug, epochToDateString, getNextTwiceWeeklySlot) are kept REAL and
 * driven through runCatalogRefresh / scheduleOpenRouterRefresh for free
 * coverage.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ── DB fake ──────────────────────────────────────────────────────────────
interface RegistryRow {
  name: string;
  litellm_model: string;
  provider: string;
  input_cost_per_million: string;
  output_cost_per_million: string;
}
interface PendingRow {
  proposed_name: string;
  upstream_id: string;
  proposed_release_date: string | null;
  capabilities: string[];
}
interface DbCall {
  sql: string;
  params: unknown[];
}

interface DbState {
  registry: RegistryRow[];
  pending: PendingRow[];
  inserts: DbCall[];
  updates: DbCall[];
  priceHistory: DbCall[];
  snapshots: DbCall[];
  logInserts: DbCall[];
  throwOnUpdate: boolean;
}

const db: DbState = {
  registry: [],
  pending: [],
  inserts: [],
  updates: [],
  priceHistory: [],
  snapshots: [],
  logInserts: [],
  throwOnUpdate: false,
};

function reset(): void {
  db.registry = [];
  db.pending = [];
  db.inserts = [];
  db.updates = [];
  db.priceHistory = [];
  db.snapshots = [];
  db.logInserts = [];
  db.throwOnUpdate = false;
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, " ").trim();

      // logger.ts INSERT INTO log_entries - capture, return empty.
      if (s.startsWith("INSERT INTO log_entries")) {
        db.logInserts.push({ sql: s, params });
        return { rows: [] };
      }

      // model_registry SELECT - two distinct shapes.
      if (s.startsWith("SELECT name, litellm_model, provider FROM model_registry")) {
        return {
          rows: db.registry.map((r) => ({
            name: r.name,
            litellm_model: r.litellm_model,
            provider: r.provider,
          })),
        };
      }
      if (
        s.startsWith("SELECT name, provider, litellm_model, input_cost_per_million") &&
        s.includes("FROM model_registry")
      ) {
        // Mirror the WHERE clause: provider in the direct set AND name = litellm_model.
        const direct = new Set(["anthropic", "openai", "gemini", "google", "deepseek"]);
        return {
          rows: db.registry.filter(
            (r) => direct.has(r.provider) && r.name === r.litellm_model,
          ),
        };
      }

      if (s.startsWith("SELECT proposed_name, upstream_id, proposed_release_date, capabilities FROM pending_models")) {
        return { rows: db.pending.map((p) => ({ ...p })) };
      }

      if (s.startsWith("INSERT INTO pending_models")) {
        db.inserts.push({ sql: s, params });
        return { rows: [] };
      }

      if (s.startsWith("UPDATE model_registry")) {
        if (db.throwOnUpdate) throw new Error("boom update");
        db.updates.push({ sql: s, params });
        return { rows: [] };
      }

      if (s.startsWith("INSERT INTO model_price_history")) {
        db.priceHistory.push({ sql: s, params });
        return { rows: [] };
      }

      if (s.startsWith("INSERT INTO openrouter_catalog_snapshot")) {
        db.snapshots.push({ sql: s, params });
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
});

// ── queue.js fake (module-load-time `new Queue()` lives here) ──────────────
interface FakeJob {
  name: string;
  remove: ReturnType<typeof mock.fn>;
}
interface QueueState {
  added: Array<{ name: string; data: unknown; opts: unknown }>;
  delayed: FakeJob[];
  getDelayedThrows: boolean;
}
const q: QueueState = { added: [], delayed: [], getDelayedThrows: false };

function resetQueue(): void {
  q.added = [];
  q.delayed = [];
  q.getDelayedThrows = false;
}

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      getDelayed: async (_start: number, _end: number) => {
        if (q.getDelayedThrows) throw new Error("getDelayed boom");
        return q.delayed;
      },
      add: async (name: string, data: unknown, opts: unknown) => {
        q.added.push({ name, data, opts });
        return { id: `job-${q.added.length}`, name };
      },
    },
  },
});

// ── observability/logger.js fake - count calls, still hit db so the
//    logger->db path stays realistic (logger is real otherwise). We mock it
//    to avoid console noise AND to assert it was invoked. ───────────────────
const logCalls: Array<{ level: string; component: string; message: string; options?: unknown }> = [];
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string, options?: unknown): Promise<void> => {
      logCalls.push({ level, component, message, options });
      return Promise.resolve();
    },
  },
});

// ── fresh-module loader (cache-bust suffix, copied from wallets-routes) ─────
type RefreshModule = typeof import("../lib/openrouter-refresh.js");
async function loadModule(): Promise<RefreshModule> {
  return import(`../lib/openrouter-refresh.js?t=${Date.now()}-${Math.random()}`) as Promise<RefreshModule>;
}

interface OpenRouterModel {
  id: string;
  name?: string;
  created?: number;
  context_length?: number;
  pricing?: Record<string, string>;
  top_provider?: { max_completion_tokens?: number };
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
  };
  supported_parameters?: string[];
}

function setFetch(impl: (url: string, init?: unknown) => Promise<unknown>): ReturnType<typeof mock.fn> {
  const fn = mock.fn(impl);
  (globalThis as unknown as { fetch: unknown }).fetch = fn;
  return fn;
}

function okResponse(body: unknown): { ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> } {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// ════════════════════════════════════════════════════════════════════════
// fetchOpenRouterCatalog
// ════════════════════════════════════════════════════════════════════════
test("fetchOpenRouterCatalog - success returns data[] and sends UA header", async () => {
  reset();
  resetQueue();
  const data: OpenRouterModel[] = [{ id: "anthropic/claude-opus-4.7" }];
  const f = setFetch(async () => okResponse({ data }));
  const mod = await loadModule();

  const out = await mod.fetchOpenRouterCatalog();
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "anthropic/claude-opus-4.7");
  assert.equal(f.mock.calls.length, 1);
  const callArgs = f.mock.calls[0].arguments as [string, { headers: Record<string, string> }];
  assert.equal(callArgs[0], "https://openrouter.ai/api/v1/models");
  assert.match(callArgs[1].headers["User-Agent"], /sandcastles-catalog-refresh/);
});

test("fetchOpenRouterCatalog - !ok throws with HTTP status", async () => {
  reset();
  setFetch(async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "" }));
  const mod = await loadModule();
  await assert.rejects(() => mod.fetchOpenRouterCatalog(), /OpenRouter catalog HTTP 503/);
});

test("fetchOpenRouterCatalog - non-array data throws", async () => {
  reset();
  setFetch(async () => okResponse({ data: { not: "an array" } }));
  const mod = await loadModule();
  await assert.rejects(() => mod.fetchOpenRouterCatalog(), /missing data\[\] array/);
});

// ════════════════════════════════════════════════════════════════════════
// runCatalogRefresh - staging + capability inference
// ════════════════════════════════════════════════════════════════════════
test("runCatalogRefresh - stages an allowed-brand model and records snapshot + log", async () => {
  reset();
  resetQueue();
  logCalls.length = 0;
  const models: OpenRouterModel[] = [
    {
      id: "anthropic/claude-opus-4.7",
      name: "Claude Opus 4.7",
      created: 1_700_000_000,
      context_length: 250_000,
      pricing: { prompt: "0.000015", completion: "0.000075", input_cache_read: "0.0000015" },
      top_provider: { max_completion_tokens: 16000 },
      architecture: { modality: "text+image->text", input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["tools", "stream", "reasoning", "response_format"],
    },
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();

  assert.equal(summary.model_count, 1);
  assert.equal(summary.staged_count, 1);
  assert.equal(summary.skipped_count, 0);
  assert.deepEqual(summary.staged, ["or-anthropic-claude-opus-4-7"]);

  // One INSERT into pending_models.
  assert.equal(db.inserts.length, 1);
  const p = db.inserts[0].params;
  // params: [id, name, tier, inputCost, outputCost, ctx, maxTok, name, capabilities, metadata, releaseDate]
  assert.equal(p[0], "anthropic/claude-opus-4.7");
  assert.equal(p[1], "or-anthropic-claude-opus-4-7");
  assert.equal(p[2], "frontier"); // output $75/M ≥ 5
  assert.equal(p[5], 250_000);    // ctx
  assert.equal(p[6], 16000);      // maxTok
  const caps = p[8] as string[];
  assert.ok(caps.includes("vision"), "image modality → vision");
  assert.ok(caps.includes("function_calling"), "tools param → function_calling");
  assert.ok(caps.includes("reasoning"));
  assert.ok(caps.includes("streaming"));
  assert.ok(caps.includes("structured_output"));
  assert.ok(caps.includes("prompt_caching"), "input_cache_read > 0");
  assert.ok(caps.includes("long_context"), "ctx ≥ 200k");
  assert.ok(caps.includes("deep_analysis"), "frontier tier");
  assert.ok(caps.includes("_hydrated_v2"), "hydration tag appended");
  // release date derived from epoch seconds.
  assert.equal(p[10], new Date(1_700_000_000 * 1000).toISOString().slice(0, 10));

  // Snapshot audit row written.
  assert.equal(db.snapshots.length, 1);
  const sp = db.snapshots[0].params;
  assert.equal(sp[1], 1); // model_count
  assert.equal(sp[2], 1); // staged_count
  assert.equal(sp[3], 0); // skipped_count

  // Summary log emitted.
  assert.ok(logCalls.some((l) => l.component === "openrouter_refresh" && /catalog refresh/.test(l.message)));
});

test("runCatalogRefresh - skips non-allowed brand, malformed id, and id without slash", async () => {
  reset();
  resetQueue();
  const models: OpenRouterModel[] = [
    { id: "randomvendor/some-model" },           // brand not allowed → skip
    { id: "no-slash-id" },                       // no "/" → skip
    { id: 123 as unknown as string },            // non-string id → skip
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.staged_count, 0);
  assert.equal(summary.skipped_count, 3);
  assert.equal(db.inserts.length, 0);
});

test("runCatalogRefresh - dedupe: registry name collision, direct-API upstream, and hydrated pending all skip", async () => {
  reset();
  resetQueue();
  // (a) registry already has the or-<slug> name.
  db.registry.push({
    name: "or-openai-gpt-5",
    litellm_model: "or-openai-gpt-5",
    provider: "openrouter",
    input_cost_per_million: "0",
    output_cost_per_million: "0",
  });
  // (b) a direct-API row whose litellm_model equals an upstream slug.
  db.registry.push({
    name: "claude-opus-4-7",
    litellm_model: "claude-opus-4-7",
    provider: "anthropic",
    input_cost_per_million: "15",
    output_cost_per_million: "75",
  });
  // (c) a fully-hydrated pending row (has release date + hydration tag).
  db.pending.push({
    proposed_name: "or-google-gemini-3-pro",
    upstream_id: "google/gemini-3-pro",
    proposed_release_date: "2026-01-01",
    capabilities: ["text", "_hydrated_v2"],
  });

  const models: OpenRouterModel[] = [
    { id: "openai/gpt-5" },              // (a) registry name collision
    { id: "anthropic/claude-opus-4-7" }, // (b) upstream slug is a direct row's litellm_model
    { id: "google/gemini-3-pro" },       // (c) already hydrated-pending
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.staged_count, 0, "all three dedupe paths skip");
  assert.equal(summary.skipped_count, 3);
  assert.equal(db.inserts.length, 0);
});

test("runCatalogRefresh - non-hydrated pending row does NOT block (falls through to upsert)", async () => {
  reset();
  resetQueue();
  // Pending row WITHOUT the hydration tag → isHydrated() false → not skipped.
  db.pending.push({
    proposed_name: "or-deepseek-deepseek-chat",
    upstream_id: "deepseek/deepseek-chat",
    proposed_release_date: null,
    capabilities: ["text"],
  });
  const models: OpenRouterModel[] = [
    { id: "deepseek/deepseek-chat", pricing: { prompt: "0.0000002", completion: "0.0000002" } },
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.staged_count, 1, "non-hydrated pending row re-staged via ON CONFLICT upsert");
  assert.equal(db.inserts.length, 1);
});

test("runCatalogRefresh - tier + capability edges: cheap coder/embedding/web-search/image-gen model", async () => {
  reset();
  resetQueue();
  const models: OpenRouterModel[] = [
    {
      // qwen coder, cheap → fast tier; coder keyword; audio/video modality.
      id: "qwen/qwen-coder-embedding",
      name: "Qwen Coder",
      pricing: { prompt: "0", completion: "0" },
      context_length: 32000,
      architecture: {
        modality: "text+audio+video->text",
        input_modalities: ["text", "audio", "video"],
        output_modalities: ["image", "text"],
      },
      supported_parameters: ["json_mode", "logprobs", "include_reasoning"],
    },
    {
      // perplexity not allowed-brand? perplexity is NOT in ALLOWED_BRANDS,
      // so use a meta-llama model with web_search pricing instead to hit
      // the web_search pricing branch and balanced tier.
      id: "meta-llama/llama-4-online",
      name: "Llama 4 Online",
      pricing: { prompt: "0.000002", completion: "0.000002", web_search: "0.005" },
      context_length: 128000,
    },
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.staged_count, 2);

  const qwen = db.inserts.find((i) => i.params[0] === "qwen/qwen-coder-embedding");
  assert.ok(qwen);
  assert.equal(qwen.params[2], "fast"); // free + small ctx → fast
  const qcaps = qwen.params[8] as string[];
  assert.ok(qcaps.includes("code"), "coder keyword → code");
  assert.ok(qcaps.includes("audio"));
  assert.ok(qcaps.includes("video"));
  assert.ok(qcaps.includes("image_generation"), "output_modalities image");
  assert.ok(qcaps.includes("multimodal"));
  assert.ok(qcaps.includes("json_mode"));
  assert.ok(qcaps.includes("logprobs"));
  assert.ok(qcaps.includes("reasoning"), "include_reasoning param");
  assert.ok(qcaps.includes("embeddings"), "embedding keyword");

  const llama = db.inserts.find((i) => i.params[0] === "meta-llama/llama-4-online");
  assert.ok(llama);
  assert.equal(llama.params[2], "balanced"); // $2/M output → balanced (1..5)
  const lcaps = llama.params[8] as string[];
  assert.ok(lcaps.includes("web_search"), "web_search pricing > 0");
});

// ════════════════════════════════════════════════════════════════════════
// runCatalogRefresh - direct-API price sync
// ════════════════════════════════════════════════════════════════════════
test("runCatalogRefresh - price sync updates a changed direct-API row and writes history", async () => {
  reset();
  resetQueue();
  // Direct-API row: prev prices well below the new OR-derived prices.
  db.registry.push({
    name: "claude-opus-4-7",
    litellm_model: "claude-opus-4-7",
    provider: "anthropic",
    input_cost_per_million: "10",
    output_cost_per_million: "50",
  });
  const models: OpenRouterModel[] = [
    {
      // OR id "anthropic/claude-opus-4.7" normalizes to slug "claude-opus-4-7".
      id: "anthropic/claude-opus-4.7",
      // new prices: 15/M input, 75/M output → > 1% delta from 10/50.
      pricing: { prompt: "0.000015", completion: "0.000075" },
    },
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.price_updates, 1);
  assert.equal(summary.price_changes.length, 1);
  assert.equal(summary.price_changes[0].name, "claude-opus-4-7");
  assert.deepEqual(summary.price_changes[0].prev, [10, 50]);
  assert.deepEqual(summary.price_changes[0].next, [15, 75]);

  assert.equal(db.updates.length, 1);
  assert.equal(db.updates[0].params[0], 15); // new input
  assert.equal(db.updates[0].params[1], 75); // new output
  assert.equal(db.updates[0].params[2], "claude-opus-4-7");
  assert.equal(db.priceHistory.length, 1);
  // params: [model_name, prev_input, prev_output, new_input, new_output, upstream_id]
  // ('source' is a SQL literal, not a bind param) → upstream_id is at index 5.
  assert.equal(db.priceHistory[0].params[0], "claude-opus-4-7"); // model_name
  assert.equal(db.priceHistory[0].params[5], "anthropic/claude-opus-4.7"); // upstream_id
});

test("runCatalogRefresh - price sync skips sub-1% delta, zero-price, and unmatched rows", async () => {
  reset();
  resetQueue();
  // (a) tiny delta - within 1%.
  db.registry.push({
    name: "claude-opus-4-7",
    litellm_model: "claude-opus-4-7",
    provider: "anthropic",
    input_cost_per_million: "15",
    output_cost_per_million: "75",
  });
  // (b) OR reports $0/$0 for a paid model - skip as bad data.
  db.registry.push({
    name: "gpt-5",
    litellm_model: "gpt-5",
    provider: "openai",
    input_cost_per_million: "5",
    output_cost_per_million: "10",
  });
  // (c) no matching OR row.
  db.registry.push({
    name: "deepseek-chat",
    litellm_model: "deepseek-chat",
    provider: "deepseek",
    input_cost_per_million: "1",
    output_cost_per_million: "2",
  });
  const models: OpenRouterModel[] = [
    { id: "anthropic/claude-opus-4.7", pricing: { prompt: "0.000015", completion: "0.000075" } }, // matches (a) but no real delta
    { id: "openai/gpt-5", pricing: { prompt: "0", completion: "0" } },                            // matches (b), zero → skip
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.price_updates, 0);
  assert.equal(db.updates.length, 0);
  assert.equal(db.priceHistory.length, 0);
});

test("runCatalogRefresh - price sync failure is swallowed, refresh still succeeds + logs warn", async () => {
  reset();
  resetQueue();
  logCalls.length = 0;
  db.throwOnUpdate = true; // syncDirectApiPrices' UPDATE will throw.
  db.registry.push({
    name: "claude-opus-4-7",
    litellm_model: "claude-opus-4-7",
    provider: "anthropic",
    input_cost_per_million: "1",
    output_cost_per_million: "1",
  });
  const models: OpenRouterModel[] = [
    { id: "anthropic/claude-opus-4.7", pricing: { prompt: "0.000015", completion: "0.000075" } },
  ];
  setFetch(async () => okResponse({ data: models }));
  const mod = await loadModule();

  const summary = await mod.runCatalogRefresh();
  assert.equal(summary.price_updates, 0, "swallowed failure → updated 0");
  assert.ok(logCalls.some((l) => l.level === "warn" && /Price sync pass failed/.test(l.message)));
  // Snapshot still written despite price-sync failure.
  assert.equal(db.snapshots.length, 1);
});

test("runCatalogRefresh - fetch failure propagates (not swallowed at this layer)", async () => {
  reset();
  resetQueue();
  setFetch(async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "" }));
  const mod = await loadModule();
  await assert.rejects(() => mod.runCatalogRefresh(), /OpenRouter catalog HTTP 500/);
  assert.equal(db.snapshots.length, 0, "no snapshot when fetch fails");
});

// ════════════════════════════════════════════════════════════════════════
// scheduleOpenRouterRefresh
// ════════════════════════════════════════════════════════════════════════
test("scheduleOpenRouterRefresh - computes a future delay, prunes matching delayed jobs, adds new job", async () => {
  reset();
  resetQueue();
  logCalls.length = 0;
  // Two existing delayed jobs: one with our name (pruned), one other (kept).
  const ours: FakeJob = { name: "refresh-openrouter-catalog", remove: mock.fn(async () => {}) };
  const other: FakeJob = { name: "some-other-job", remove: mock.fn(async () => {}) };
  q.delayed = [ours, other];
  const mod = await loadModule();

  await mod.scheduleOpenRouterRefresh();

  // Only the same-name job got removed.
  assert.equal(ours.remove.mock.calls.length, 1);
  assert.equal(other.remove.mock.calls.length, 0);

  // A new delayed job was added with a positive delay.
  assert.equal(q.added.length, 1);
  assert.equal(q.added[0].name, "refresh-openrouter-catalog");
  const opts = q.added[0].opts as { delay: number };
  assert.ok(typeof opts.delay === "number" && opts.delay >= 0, "delay computed");
  assert.ok(opts.delay <= 8 * 24 * 60 * 60 * 1000, "delay within twice-weekly horizon");
  assert.ok(logCalls.some((l) => /scheduled in/.test(l.message)));
});

test("scheduleOpenRouterRefresh - explicit initialDelayMs is honored verbatim", async () => {
  reset();
  resetQueue();
  const mod = await loadModule();

  await mod.scheduleOpenRouterRefresh(0);
  assert.equal(q.added.length, 1);
  assert.equal((q.added[0].opts as { delay: number }).delay, 0);
});

test("scheduleOpenRouterRefresh - getDelayed throwing is swallowed, job still added", async () => {
  reset();
  resetQueue();
  q.getDelayedThrows = true;
  const mod = await loadModule();

  await mod.scheduleOpenRouterRefresh(5000);
  // Despite the prune step throwing, we still add.
  assert.equal(q.added.length, 1);
  assert.equal((q.added[0].opts as { delay: number }).delay, 5000);
});

test("scheduleOpenRouterRefresh - job.remove rejection inside prune loop is swallowed", async () => {
  reset();
  resetQueue();
  const ours: FakeJob = { name: "refresh-openrouter-catalog", remove: mock.fn(async () => { throw new Error("remove boom"); }) };
  q.delayed = [ours];
  const mod = await loadModule();

  // Must not reject even though remove() rejects.
  await mod.scheduleOpenRouterRefresh(1000);
  assert.equal(ours.remove.mock.calls.length, 1);
  assert.equal(q.added.length, 1);
});
