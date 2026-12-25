/**
 * ChatJimmy nano tier: routing + size-guard regression tests.
 *
 * The nano upstream returns a SILENT empty HTTP 200 above ~6000 tokens (no
 * error to catch), so the only protection is the input-size estimate + the
 * routing/exclusion rules. A regression that widened the cap, loosened the
 * estimate, or dropped the EXPLICIT_ONLY exclusion would silently re-open the
 * drop path with nothing else failing, hence these tests.
 *
 * Covers:
 *   - estimateTextTokens biases high for CJK / non-ASCII (the undercount fix)
 *   - nano is selected for a small, no-tool fast context (summarization)
 *   - an oversized input is NOT routed to nano (falls through to the fast tier)
 *   - privacy=required never resolves to nano (summarization AND clarification)
 *   - nano is never the generic fast-tier default (EXPLICIT_ONLY_MODELS)
 *   - an accepted harness recommendation naming nano is rejected
 *
 * Run from services/api with:  npm run test:chatjimmy-nano
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { estimateTextTokens } from "../lib/token-estimate.js";

// ── estimateTextTokens (pure) ──────────────────────────────────────────────

test("estimateTextTokens counts ASCII at ~4 chars/token", () => {
  assert.equal(estimateTextTokens("a".repeat(8)), 2);
  assert.equal(estimateTextTokens(""), 0);
});

test("estimateTextTokens counts non-ASCII (CJK) at ~1 token/char, biasing high", () => {
  // 5 CJK codepoints. A naive chars/4 would estimate 2; we estimate 5 so a
  // dense non-Latin payload cannot slip under the cap.
  assert.equal(estimateTextTokens("こんにちは"), 5);
  assert.equal(estimateTextTokens("abcd語"), 2); // ceil(4/4) + 1
});

test("estimateTextTokens gates a large CJK payload that chars/4 would let through", () => {
  const cjk = "語".repeat(5000); // naive chars/4 = 1250 (< 4500); real ≈ 5000
  const est = estimateTextTokens(cjk);
  assert.equal(est, 5000);
  assert.ok(est > 4500, "5000-char CJK must estimate over the 4500 nano cap");
});

// ── resolveModel routing (mocked registry, no Postgres) ────────────────────

const models = [
  // chatjimmy-nano deliberately FIRST so findByTier ordering would pick it
  // unless EXPLICIT_ONLY_MODELS excludes it.
  { name: "chatjimmy-nano", provider: "chatjimmy", litellm_model: "chatjimmy-nano", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 2048,
    fallback: "claude-haiku", enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "claude-haiku", provider: "anthropic", litellm_model: "claude-haiku", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 1, output_cost_per_million: 5, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "claude-haiku-4-5", provider: "anthropic", litellm_model: "claude-haiku-4-5", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 1, output_cost_per_million: 5, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "local-qwen3-4b", provider: "lm_studio", litellm_model: "local-qwen3-4b", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: true, privacy_tier: "local" },
];

const localFirstFast = {
  name: "local-first-fast", priority: 20,
  condition: { prefer_local: true, assistant_tier: "fast", max_input_tokens: 4000 },
  action: { model: "local-qwen3-4b", unavailable_fallback: "claude-haiku", reason: "local-first: fast" },
  enabled: true,
};
const nanoRule = (ctx: string) => ({
  name: `nano-${ctx}`, priority: 40,
  condition: { context: ctx, max_input_tokens: 4500 },
  action: { model: "chatjimmy-nano", unavailable_fallback: "claude-haiku", reason: `nano: ${ctx}` },
  enabled: true,
});
const defaultByTier = {
  name: "default-by-tier", priority: 1000,
  condition: { always: true }, action: { use_assistant_tier: true, reason: "Default: tier" }, enabled: true,
};

const dbState = {
  models,
  rules: [localFirstFast, nanoRule("summarization"), nanoRule("clarification"), nanoRule("pattern-description"), defaultByTier],
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT name, provider, litellm_model")) return { rows: dbState.models };
      if (sql.includes("FROM routing_rules")) return { rows: dbState.rules };
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});

mock.module("../lib/experiments/engine.js", { namedExports: { checkExperiment: async () => null } });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

let workstationAvailable = false; // nano only routes when local-first cannot
mock.module("../lib/workstation-manager.js", {
  namedExports: {
    getWorkstationManager: () => ({
      isAvailable: () => workstationAvailable,
      getAvailability: () => (workstationAvailable ? "AVAILABLE" : "UNAVAILABLE"),
      waitForAvailable: async () => workstationAvailable,
      ping: async () => workstationAvailable,
      refreshAvailability: async () => (workstationAvailable ? "AVAILABLE" : "UNAVAILABLE"),
      on: () => {}, emit: () => true,
    }),
  },
});

let harnessEnabled = false;
let harnessRec: { winning_model: string; fallback_model: string | null; cheap_model: string | null } | null = null;
mock.module("../lib/harness-recommendations.js", {
  namedExports: {
    isHarnessRouterEnabled: () => harnessEnabled,
    getAcceptedRecommendation: async () => ({ rec: harnessRec }),
  },
});

async function freshRouter(): Promise<typeof import("../lib/router.js")> {
  return import(`../lib/router.js?t=${Date.now()}-${Math.random()}`);
}

// ── chatCompletion + canary dependencies (Telegram, BullMQ queue, fetch) ────
// Telegram: capture alert text instead of sending.
const telegramSends: string[] = [];
mock.module("../lib/telegram-notify.js", {
  namedExports: { sendTelegramNotification: async (text: string) => { telegramSends.push(text); } },
});
// BullMQ queue: the canary module imports taskQueue at load; stub it so no Redis
// connection is attempted during the test run.
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: { add: async () => ({}), getRepeatableJobs: async () => [], removeRepeatableByKey: async () => {} },
    connection: {},
    createWorker: () => ({ on: () => {} }),
  },
});
// fetch: routed by the `model` in the request body. "__THROW__" / "__HTTP500__"
// force failures; any other string becomes the completion content.
let fetchResponses: Record<string, string | null> = {};
let fetchCalls: string[] = [];
globalThis.fetch = (async (_url: string | URL, init?: { body?: string }) => {
  const body = JSON.parse(init?.body ?? "{}") as { model?: string };
  const model = body.model ?? "?";
  fetchCalls.push(model);
  const r = model in fetchResponses ? fetchResponses[model] : "DEFAULT";
  if (r === "__THROW__") throw new Error("network down");
  if (r === "__HTTP500__") return new Response("err", { status: 500 });
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: r } }], model, usage: { prompt_tokens: 10, completion_tokens: 5 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as typeof fetch;

test("small summarization routes to chatjimmy-nano", async () => {
  workstationAvailable = false;
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", context: "summarization", inputTokenEstimate: 1000 });
  assert.equal(r.modelName, "chatjimmy-nano");
});

test("oversized summarization does NOT route to nano (falls through to fast tier)", async () => {
  workstationAvailable = false;
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", context: "summarization", inputTokenEstimate: 9000 });
  assert.notEqual(r.modelName, "chatjimmy-nano");
  assert.equal(r.modelName, "claude-haiku");
});

test("privacy=required summarization never resolves to cloud nano", async () => {
  workstationAvailable = false;
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", context: "summarization", inputTokenEstimate: 1000, privacy: "required" });
  assert.notEqual(r.modelName, "chatjimmy-nano");
  assert.equal(r.privacyTier, "local");
});

test("privacy=required clarification never resolves to cloud nano", async () => {
  workstationAvailable = false;
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", context: "clarification", inputTokenEstimate: 1000, privacy: "required" });
  assert.notEqual(r.modelName, "chatjimmy-nano");
  assert.equal(r.privacyTier, "local");
});

test("nano is never the generic fast-tier default (EXPLICIT_ONLY_MODELS)", async () => {
  workstationAvailable = false;
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", inputTokenEstimate: 100 });
  assert.notEqual(r.modelName, "chatjimmy-nano");
  assert.equal(r.modelName, "claude-haiku");
});

test("an accepted harness recommendation naming nano is rejected", async () => {
  // No nano-matching context, so the only way nano could be chosen is the
  // harness candidate loop, which the EXPLICIT_ONLY exclusion must block.
  workstationAvailable = false;
  harnessEnabled = true;
  harnessRec = { winning_model: "chatjimmy-nano", fallback_model: null, cheap_model: null };
  try {
    const r = await (await freshRouter()).resolveModel({ assistantTier: "fast", inputTokenEstimate: 1000, taskType: "chat" });
    assert.notEqual(r.modelName, "chatjimmy-nano");
    assert.equal(r.modelName, "claude-haiku");
  } finally {
    harnessEnabled = false;
    harnessRec = null;
  }
});

// ── D1: response-level empty-output reroute (chatCompletion) ────────────────

test("an empty nano response reroutes to claude-haiku-4-5 and returns non-empty", async () => {
  workstationAvailable = false;
  fetchCalls = [];
  fetchResponses = { "chatjimmy-nano": "", "claude-haiku-4-5": "FALLBACK_OK" };
  const { chatCompletion } = await import("../lib/llm.js");
  const res = await chatCompletion(
    [{ role: "user", content: "summarize this conversation" }],
    undefined,
    { routingContext: { assistantTier: "fast", context: "summarization", inputTokenEstimate: 100 } },
  );
  assert.equal(res.content, "FALLBACK_OK");
  assert.equal(res.model, "claude-haiku-4-5");
  assert.deepEqual(fetchCalls, ["chatjimmy-nano", "claude-haiku-4-5"]);
});

test("a valid short nano summary is NOT rerouted (no false positive)", async () => {
  workstationAvailable = false;
  fetchCalls = [];
  fetchResponses = { "chatjimmy-nano": "User asked about X.", "claude-haiku-4-5": "SHOULD_NOT_BE_USED" };
  const { chatCompletion } = await import("../lib/llm.js");
  const res = await chatCompletion(
    [{ role: "user", content: "summarize this conversation" }],
    undefined,
    { routingContext: { assistantTier: "fast", context: "summarization", inputTokenEstimate: 100 } },
  );
  assert.equal(res.content, "User asked about X.");
  assert.equal(res.model, "chatjimmy-nano");
  assert.deepEqual(fetchCalls, ["chatjimmy-nano"]);
});

test("nano empty reroute happens at most once (no loop) when the fallback is also empty", async () => {
  workstationAvailable = false;
  fetchCalls = [];
  fetchResponses = { "chatjimmy-nano": "", "claude-haiku-4-5": "   " };
  const { chatCompletion } = await import("../lib/llm.js");
  await assert.rejects(
    chatCompletion(
      [{ role: "user", content: "summarize this conversation" }],
      undefined,
      { routingContext: { assistantTier: "fast", context: "summarization", inputTokenEstimate: 100 } },
    ),
    /empty content/,
  );
  // nano once + the single reroute to claude-haiku-4-5 = exactly two calls.
  assert.deepEqual(fetchCalls, ["chatjimmy-nano", "claude-haiku-4-5"]);
});

// ── D2: Telegram health canary (transition-only alerts) ─────────────────────

test("canary alerts once on down, dedupes while down, and alerts on recovery", async () => {
  const canary = await import("../lib/chatjimmy-canary.js");
  canary._resetCanaryState();
  telegramSends.length = 0;

  // healthy start: no alert
  fetchResponses = { "llama3.1-8B": "pong" };
  let r = await canary.runChatjimmyCanary();
  assert.equal(r.status, "up");
  assert.equal(r.alerted, false);
  assert.equal(telegramSends.length, 0);

  // goes down (empty response): one alert
  fetchResponses = { "llama3.1-8B": "" };
  r = await canary.runChatjimmyCanary();
  assert.equal(r.status, "down");
  assert.equal(r.alerted, true);
  assert.equal(telegramSends.length, 1);

  // still down: dedupe, no new alert
  r = await canary.runChatjimmyCanary();
  assert.equal(r.alerted, false);
  assert.equal(telegramSends.length, 1);

  // recovers: one recovery alert
  fetchResponses = { "llama3.1-8B": "pong" };
  r = await canary.runChatjimmyCanary();
  assert.equal(r.status, "up");
  assert.equal(r.alerted, true);
  assert.equal(telegramSends.length, 2);
});

test("canary treats an HTTP error and a network error as down", async () => {
  const canary = await import("../lib/chatjimmy-canary.js");
  canary._resetCanaryState();
  telegramSends.length = 0;

  fetchResponses = { "llama3.1-8B": "__HTTP500__" };
  let r = await canary.runChatjimmyCanary();
  assert.equal(r.status, "down");
  assert.equal(r.alerted, true);

  // already down -> network error stays down, no duplicate alert
  fetchResponses = { "llama3.1-8B": "__THROW__" };
  r = await canary.runChatjimmyCanary();
  assert.equal(r.status, "down");
  assert.equal(r.alerted, false);
  assert.equal(telegramSends.length, 1);
});
