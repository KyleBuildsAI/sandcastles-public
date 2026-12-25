/**
 * Local-first routing integration tests (Builder Prompt 3 of 5).
 *
 * Covers:
 *   1. prefer_local rule matches when WS up + privacy not required
 *   2. prefer_local rule SKIPS when WS down (falls through to next rule)
 *   3. prefer_local rule SKIPS when LOCAL_FIRST_ENABLED=false
 *   4. prefer_local rule SKIPS when privacy=required (sacred bypass)
 *   5. capabilities_required filter: ["code"] only fires for matching ctx
 *   6. unavailable_fallback model is spliced to front of fallback chain
 *   7. unavailable_fallback pricing is captured for the savings calc
 *   8. routing rule with dangling model fails validateRoutingRulesAtStartup
 *
 * Mocks workstation-manager so the test deterministically sets
 * isAvailable() and the db layer so resolveModel runs against an
 * in-memory registry. No Postgres, no LM Studio, no real router cache
 * staleness - every test gets a fresh router import via t=<ms>.
 *
 * Run from services/api with:  npm run test:local-first
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const models = [
  { name: "claude-sonnet", provider: "anthropic", litellm_model: "claude-sonnet", tier: "balanced",
    capabilities: ["chat"], input_cost_per_million: 3, output_cost_per_million: 15, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "claude-haiku", provider: "anthropic", litellm_model: "claude-haiku", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 0.8, output_cost_per_million: 4, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "local-qwen3-4b", provider: "lm_studio", litellm_model: "local-qwen3-4b", tier: "fast",
    capabilities: ["chat"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: true, privacy_tier: "local" },
  { name: "local-qwen3-coder-30b", provider: "lm_studio", litellm_model: "local-qwen3-coder-30b", tier: "balanced",
    capabilities: ["chat", "tools"], input_cost_per_million: 0, output_cost_per_million: 0, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: true, privacy_tier: "local" },
];

const localFirstFastRule = {
  name: "local-first-fast",
  priority: 20,
  condition: { prefer_local: true, assistant_tier: "fast", max_input_tokens: 4000 },
  action: { model: "local-qwen3-4b", unavailable_fallback: "claude-haiku", reason: "local-first: fast" },
  enabled: true,
};
const localFirstCoderRule = {
  name: "local-first-balanced-coder",
  priority: 25,
  condition: { prefer_local: true, assistant_tier: "balanced", capabilities_required: ["code"], max_input_tokens: 8000 },
  action: { model: "local-qwen3-coder-30b", unavailable_fallback: "claude-sonnet", reason: "local-first: coder" },
  enabled: true,
};
const defaultByTier = {
  name: "default-by-tier",
  priority: 1000,
  condition: { always: true },
  action: { use_assistant_tier: true, reason: "Default: tier" },
  enabled: true,
};

const dbState = {
  models,
  rules: [localFirstFastRule, localFirstCoderRule, defaultByTier],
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

mock.module("../lib/experiments/engine.js", {
  namedExports: { checkExperiment: async () => null },
});

let workstationAvailable = true;
mock.module("../lib/workstation-manager.js", {
  namedExports: {
    getWorkstationManager: () => ({
      isAvailable: () => workstationAvailable,
      getAvailability: () => (workstationAvailable ? "AVAILABLE" : "UNAVAILABLE"),
      getConfig: () => ({ workstation: { tailscale_ipv4: "100.0.0.1", lm_studio_port: 1234 }, lm_studio: { default_model: null, available_models: [] } }),
      waitForAvailable: async () => workstationAvailable,
      ping: async () => workstationAvailable,
      refreshAvailability: async () => (workstationAvailable ? "AVAILABLE" : "UNAVAILABLE"),
      on: () => {},
      emit: () => true,
    }),
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

async function freshRouter(): Promise<typeof import("../lib/router.js")> {
  return import(`../lib/router.js?t=${Date.now()}-${Math.random()}`);
}

test("prefer_local matches when workstation up + privacy not required (Gate 1)", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
  });
  assert.equal(r.modelName, "local-qwen3-4b");
  assert.equal(r.privacyTier, "local");
  assert.equal(r.matchedRule, "local-first-fast");
  assert.equal(r.unavailableFallback, "claude-haiku");
  // Per the doc note: routing local for cost reasons does NOT mean
  // privacy_tier='local'. The DB column tracks user intent, not
  // hardware path. The chat route writes 'cloud' for non-private
  // requests regardless of which model served them.
});

test("prefer_local SKIPS when workstation down - falls through to default-by-tier (Gate 3)", async () => {
  workstationAvailable = false;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
  });
  assert.notEqual(r.matchedRule, "local-first-fast", "local-first-fast must not match when WS down");
  assert.equal(r.requiresWorkstation, false);
  assert.equal(r.privacyTier, "cloud");
});

test("prefer_local SKIPS when LOCAL_FIRST_ENABLED=false (master switch)", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "false";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
  });
  assert.notEqual(r.matchedRule, "local-first-fast");
  assert.equal(r.privacyTier, "cloud");
  // Restore for later tests
  process.env.LOCAL_FIRST_ENABLED = "true";
});

test("prefer_local SKIPS when privacy=required (Gate 7 - Hard Rule 7)", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
    privacy: "required",
  });
  // privacy=required must NOT pass through local_first rules (those
  // are cost optimization, not privacy guarantee). It hits the
  // privacy-only path and resolves to a local model via the existing
  // localOnly logic.
  assert.equal(r.privacyTier, "local");
  assert.notEqual(r.matchedRule, "local-first-fast", "local-first rules must hard-skip privacy=required");
});

test("max_input_tokens cap respected - over-cap routes elsewhere (Gate 4)", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 5000, // > 4000 cap on local-first-fast
  });
  assert.notEqual(r.matchedRule, "local-first-fast");
});

test("capabilities_required filter only fires when ctx.capabilities matches", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";

  // Without code capability, balanced-coder rule must skip
  const noCode = await (await freshRouter()).resolveModel({
    assistantTier: "balanced",
    inputTokenEstimate: 1000,
    capabilities: [],
  });
  assert.notEqual(noCode.matchedRule, "local-first-balanced-coder");

  // With code capability, balanced-coder rule fires
  const withCode = await (await freshRouter()).resolveModel({
    assistantTier: "balanced",
    inputTokenEstimate: 1000,
    capabilities: ["code"],
  });
  assert.equal(withCode.matchedRule, "local-first-balanced-coder");
  assert.equal(withCode.modelName, "local-qwen3-coder-30b");
  assert.equal(withCode.unavailableFallback, "claude-sonnet");
});

test("unavailable_fallback model is spliced to the front of the fallback chain", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
  });
  assert.equal(r.fallbackChain[0], "claude-haiku");
});

test("unavailable_fallback pricing is captured for the savings calc (D1 contract)", async () => {
  workstationAvailable = true;
  process.env.LOCAL_FIRST_ENABLED = "true";
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast",
    inputTokenEstimate: 100,
  });
  assert.equal(r.unavailableFallbackInputCostPerMillion, 0.8);
  assert.equal(r.unavailableFallbackOutputCostPerMillion, 4);
});

test("validateRoutingRulesAtStartup throws on a dangling model reference (Gate 9)", async () => {
  workstationAvailable = true;
  // Inject a bad rule referencing a model NOT in the registry.
  dbState.rules = [
    {
      name: "broken-rule",
      priority: 5,
      condition: { always: true },
      action: { model: "this-model-does-not-exist", unavailable_fallback: "neither-does-this", reason: "test broken" },
      enabled: true,
    },
    defaultByTier,
  ] as typeof dbState.rules;
  const router = await freshRouter();
  await assert.rejects(
    router.validateRoutingRulesAtStartup(),
    /this-model-does-not-exist|neither-does-this/,
    "validation must throw when a rule's model or fallback is dangling",
  );
  // Restore for any later tests
  dbState.rules = [localFirstFastRule, localFirstCoderRule, defaultByTier];
});

test("validateRoutingRulesAtStartup passes for the seeded local_first rules", async () => {
  workstationAvailable = true;
  dbState.rules = [localFirstFastRule, localFirstCoderRule, defaultByTier];
  const router = await freshRouter();
  await router.validateRoutingRulesAtStartup(); // should not throw
});
