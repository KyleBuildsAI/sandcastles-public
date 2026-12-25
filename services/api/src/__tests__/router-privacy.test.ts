/**
 * Router-level Private Mode tests. Mocks the db layer so resolveModel runs
 * against an in-memory model registry without Postgres.
 *
 * Run from services/api with:  npm run test:workstation
 * (the same npm script picks up everything under dist/__tests__)
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const enabledModels = [
  { name: "claude-sonnet", provider: "anthropic", litellm_model: "claude-sonnet", tier: "balanced",
    capabilities: ["chat"], input_cost_per_million: 3, output_cost_per_million: 15, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "claude-haiku-4-5", provider: "anthropic", litellm_model: "claude-haiku-4-5", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 1, output_cost_per_million: 5, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "local-lfm2-1.2b", provider: "lm_studio", litellm_model: "local-lfm2-1.2b", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 4096,
    fallback: null, enabled: true, requires_workstation: true, privacy_tier: "local" },
  { name: "local-qwen3-coder-30b", provider: "lm_studio", litellm_model: "local-qwen3-coder-30b", tier: "balanced",
    capabilities: ["chat"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: true, privacy_tier: "local" },
];

const dbState = { models: enabledModels };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT name, provider, litellm_model")) return { rows: dbState.models };
      if (sql.includes("FROM routing_rules")) return { rows: [] };
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});
mock.module("../lib/experiments/engine.js", {
  namedExports: { checkExperiment: async () => null },
});

const stamp = Date.now();
const router = await import(`../lib/router.js?t=${stamp}`);

test("Private Mode pins resolution to a local model when no rules match", async () => {
  const r = await router.resolveModel({ assistantTier: "balanced", privacy: "required" });
  assert.equal(r.privacyTier, "local", `expected local, got ${r.privacyTier}`);
  assert.equal(r.requiresWorkstation, true);
});

test("Private Mode rejects a non-local model override", async () => {
  await assert.rejects(
    router.resolveModel({ modelOverride: "claude-haiku-4-5", privacy: "required" }),
    /Private Mode: model override 'claude-haiku-4-5' is not a local model/
  );
});

test("Private Mode honors a local model override", async () => {
  const r = await router.resolveModel({ modelOverride: "local-lfm2-1.2b", privacy: "required" });
  assert.equal(r.modelName, "local-lfm2-1.2b");
  assert.equal(r.privacyTier, "local");
});

test("Private Mode fails if no local model is enabled", async () => {
  dbState.models = enabledModels.filter((m) => m.privacy_tier === "cloud");
  // Bust the router cache: refreshCache only re-fetches every 5min, so we
  // re-import to force a fresh cache.
  const fresh = await import(`../lib/router.js?t=${Date.now()}`);
  await assert.rejects(
    fresh.resolveModel({ assistantTier: "balanced", privacy: "required" }),
    /Private Mode: no local model is enabled in the registry/
  );
  // Restore for any later tests.
  dbState.models = enabledModels;
});

test("Non-Private (privacy=preferred) still allows cloud fallback", async () => {
  const fresh = await import(`../lib/router.js?t=${Date.now()}`);
  const r = await fresh.resolveModel({ assistantTier: "balanced", privacy: "preferred" });
  // No special filtering - should pick whatever matches the tier first.
  assert.ok(r.modelName.length > 0);
});

test("No privacy flag → router behavior unchanged", async () => {
  const fresh = await import(`../lib/router.js?t=${Date.now()}`);
  const r = await fresh.resolveModel({ modelOverride: "claude-haiku-4-5" });
  assert.equal(r.modelName, "claude-haiku-4-5");
  assert.equal(r.privacyTier, "cloud");
});
