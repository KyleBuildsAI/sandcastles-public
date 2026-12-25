/**
 * Harness router-recommendation routing tests.
 *
 * Verifies that accepted router_recommendations only influence live
 * routing when:
 *   - HARNESS_ROUTER_RECOMMENDATIONS_ENABLED=true, AND
 *   - the caller passed a taskType on RoutingContext.
 *
 * Coverage:
 *   1. flag off → no behavior change (legacy default rule wins)
 *   2. flag on + matching accepted rec → winning_model selected
 *   3. flag on + staged rec → ignored (legacy rule wins)
 *   4. flag on + rejected rec → ignored
 *   5. flag on + accepted rec but winner unavailable → fallback_model
 *   6. flag on + budget mode + cheap_model → cheap_model selected
 *   7. flag on + db error in lookup → falls through to legacy routing
 *   8. flag on + matching rec but no taskType passed → no override
 *   9. legacy resolveModel call (no taskType, flag off) still passes
 *
 * Run from services/api with:  npm run test:harness-router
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
  { name: "gpt-5", provider: "openai", litellm_model: "gpt-5", tier: "balanced",
    capabilities: ["chat"], input_cost_per_million: 5, output_cost_per_million: 15, max_tokens: 8192,
    fallback: null, enabled: true, requires_workstation: false, privacy_tier: "cloud" },
  { name: "claude-opus-disabled", provider: "anthropic", litellm_model: "claude-opus", tier: "frontier",
    capabilities: ["chat"], input_cost_per_million: 15, output_cost_per_million: 75, max_tokens: 8192,
    fallback: null, enabled: false, requires_workstation: false, privacy_tier: "cloud" },
];

const defaultByTier = {
  name: "default-by-tier",
  priority: 1000,
  condition: { always: true },
  action: { use_assistant_tier: true, reason: "Default: tier" },
  enabled: true,
};

// Mutable rec rows the db mock will return.
type RecRow = {
  task_type: string; winning_model: string; fallback_model: string | null;
  cheap_model: string | null; proposed_rule: unknown; reason: string | null;
  decided_at: string | null; created_at: string; status: string;
};
let recRows: RecRow[] = [];
let dbThrowsOnRecQuery = false;

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT name, provider, litellm_model")) return { rows: models };
      if (sql.includes("FROM routing_rules")) return { rows: [defaultByTier] };
      if (sql.includes("FROM router_recommendations")) {
        if (dbThrowsOnRecQuery) throw new Error("simulated db outage");
        return { rows: recRows.filter((r) => r.status === "accepted") };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});

mock.module("../lib/experiments/engine.js", {
  namedExports: { checkExperiment: async () => null },
});

mock.module("../lib/workstation-manager.js", {
  namedExports: {
    getWorkstationManager: () => ({
      isAvailable: () => false,
      getAvailability: () => "UNAVAILABLE",
      getConfig: () => ({ workstation: {}, lm_studio: { default_model: null, available_models: [] } }),
      waitForAvailable: async () => false,
      ping: async () => false,
      refreshAvailability: async () => "UNAVAILABLE",
      on: () => {}, emit: () => true,
    }),
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

async function freshRouter(): Promise<typeof import("../lib/router.js")> {
  // The router cache is invalidated by a fresh module URL. The
  // recommendation lookup cache is module-scoped - explicitly bust
  // it via the helper since the static-imported instance stays the
  // same across freshly-URL'd router imports.
  const recsModule = await import("../lib/harness-recommendations.js");
  recsModule.clearHarnessRecommendationCache();
  return import(`../lib/router.js?t=${Date.now()}-${Math.random()}`);
}

function setRec(row: Partial<RecRow> & { task_type: string; winning_model: string; status: string }) {
  recRows = [{
    fallback_model: null, cheap_model: null, proposed_rule: {}, reason: null,
    decided_at: new Date().toISOString(), created_at: new Date().toISOString(),
    ...row,
  }];
}

// Test 1 ── flag OFF means the legacy rule still wins, even with an
// accepted recommendation in the table.
test("flag disabled: accepted recommendation is ignored, legacy default wins", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "false";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "accepted" });
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast", taskType: "code_help",
  });
  assert.equal(r.modelName, "claude-haiku", "fast tier default should win when flag off");
  assert.notEqual(r.matchedRule, "harness:code_help");
});

// Test 2 ── flag ON + matching accepted rec → winner selected.
test("flag enabled: accepted winning_model overrides default rule", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", fallback_model: "gpt-5", status: "accepted" });
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast", taskType: "code_help",
  });
  assert.equal(r.modelName, "claude-sonnet");
  assert.equal(r.matchedRule, "harness:code_help");
});

// Test 3 ── staged recommendations are filtered out by the SQL itself,
// so the db mock returns no rows. Result: legacy routing wins.
test("flag enabled: staged recommendation is ignored", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "staged" });
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast", taskType: "code_help",
  });
  assert.equal(r.modelName, "claude-haiku", "staged rec must not affect routing");
});

// Test 4 ── rejected recommendations also filtered.
test("flag enabled: rejected recommendation is ignored", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "rejected" });
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "fast", taskType: "code_help",
  });
  assert.equal(r.modelName, "claude-haiku");
});

// Test 5 ── winner is registered but disabled → fallback used.
test("flag enabled: fallback_model is used when winner is unavailable", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "vision_task", winning_model: "claude-opus-disabled", fallback_model: "gpt-5", status: "accepted" });
  const r = await (await freshRouter()).resolveModel({
    assistantTier: "balanced", taskType: "vision_task",
  });
  assert.equal(r.modelName, "gpt-5", "should fall back to gpt-5 since opus is disabled");
});

// Test 6 ── budget mode prefers cheap_model.
test("flag enabled: cheap_model is selected only under budgetMode", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", fallback_model: "gpt-5", cheap_model: "claude-haiku", status: "accepted" });

  // Budget off → winner.
  const router1 = await freshRouter();
  const noBudget = await router1.resolveModel({ assistantTier: "balanced", taskType: "code_help" });
  assert.equal(noBudget.modelName, "claude-sonnet");

  // Budget on → cheap.
  const router2 = await freshRouter();
  const budget = await router2.resolveModel({ assistantTier: "balanced", taskType: "code_help", budgetMode: true });
  assert.equal(budget.modelName, "claude-haiku");
});

// Test 7 ── DB outage during rec lookup → fall through to legacy
// routing, never throw.
test("flag enabled: database error falls back to normal routing", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "accepted" });
  dbThrowsOnRecQuery = true;
  try {
    const r = await (await freshRouter()).resolveModel({
      assistantTier: "fast", taskType: "code_help",
    });
    assert.equal(r.modelName, "claude-haiku", "should fall back to legacy default");
  } finally {
    dbThrowsOnRecQuery = false;
  }
});

// Test 8 ── flag on but caller didn't pass taskType. Even though a
// matching rec exists, recs only apply when both gates are satisfied.
test("flag enabled: missing taskType means no recommendation applies", async () => {
  process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED = "true";
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "accepted" });
  const r = await (await freshRouter()).resolveModel({ assistantTier: "fast" });
  assert.equal(r.modelName, "claude-haiku");
  assert.notEqual(r.matchedRule, "harness:code_help");
});

// Test 9 ── legacy call shape (no taskType, flag undefined entirely).
// Smoke test that nothing in the new path leaks side effects into
// callers that never opted in.
test("legacy: resolveModel without taskType + no flag set still routes by tier", async () => {
  delete process.env.HARNESS_ROUTER_RECOMMENDATIONS_ENABLED;
  setRec({ task_type: "code_help", winning_model: "claude-sonnet", status: "accepted" });
  const r = await (await freshRouter()).resolveModel({ assistantTier: "balanced" });
  assert.equal(r.modelName, "claude-sonnet"); // balanced tier default
  assert.equal(r.matchedRule, "default-by-tier");
});
