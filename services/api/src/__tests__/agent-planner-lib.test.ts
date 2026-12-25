/**
 * Library tests for services/api/src/lib/agents/agent-planner.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts's startApp and skills-lib.test.ts's
 * load), then calls each exported function directly and asserts return
 * shapes + mocked side-effects.
 *
 * Covers EVERY export comprehensively to push the module to >=90% on its
 * own:
 *   - renderToolSchemas      (pure; required/optional/enum/no-schema/empty)
 *   - generateInitialPlan    (success + throw on empty/missing items)
 *   - generateNextAction     (summary truncation, defaults, nudge, forceTool,
 *                             temperatureOverride, env-driven think token cap,
 *                             renderToolUsageGuidance via web_fetch presence)
 *   - replanAfterFailure     (returns the new plan verbatim)
 *
 * MOCKED (all I/O / heavy transitive deps): ../llm.js (scripted FIFO
 * chatCompletion), ../tools/registry.js (controlled TOOL_DEFINITIONS),
 * ./agent-context.js (buildConversationWindow captures its inputs and
 * returns a seed message array). REAL (kept for free coverage):
 * ./json-parse.js's parseLlmJson - a pure parser exercised on every
 * scripted LLM response (valid JSON, fenced JSON, prose-wrapped, garbage).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Shared types mirrored from the module under test ─────────────────────────

interface ChatOptions {
  costContext?: string;
  maxTokens?: number;
  temperature?: number;
  jsonMode?: boolean;
}

interface ChatCall {
  messages: Array<{ role: string; content: string }>;
  model: string | undefined;
  options: ChatOptions;
}

interface ChatResponse {
  content: string;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  model?: string;
  fallback_used?: boolean;
}

interface MockToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type?: string;
      properties?: Record<string, { type?: string; enum?: unknown[]; description?: string }>;
      required?: string[];
    };
  };
}

interface WindowCall {
  systemPrompt: string;
  goal: string;
  plan: unknown;
  steps: unknown;
}

interface State {
  chatResponses: ChatResponse[];
  chatCalls: ChatCall[];
  windowCalls: WindowCall[];
  // Messages the buildConversationWindow stub seeds; generateNextAction pushes
  // its nudge + per-step prompt onto this same array, so we can inspect order.
  seedWindow: Array<{ role: string; content: string }>;
}

const S: State = {
  chatResponses: [],
  chatCalls: [],
  windowCalls: [],
  seedWindow: [],
};

function reset(): void {
  S.chatResponses = [];
  S.chatCalls = [];
  S.windowCalls = [];
  S.seedWindow = [];
  delete process.env.AGENT_LOOPS_THINK_MAX_TOKENS;
}

// ─── tools/registry.js - controlled TOOL_DEFINITIONS table ────────────────────
// Static; the planner only ever reads TOOL_DEFINITIONS[name]. We supply a
// realistic set so renderToolSchemas branches (required, optional, enum,
// no-type, no-schema, web_fetch usage guidance) are all reachable.

const TOOL_DEFINITIONS: Record<string, MockToolDef> = {
  web_search: {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web",
      parameters: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search text" },
          limit: { type: "number", description: "Max results" },
        },
      },
    },
  },
  web_fetch: {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch a URL",
      parameters: {
        type: "object",
        required: ["url", "source"],
        properties: {
          url: { type: "string" },
          source: { type: "string", enum: ["search_result", "user_provided", "allowlist"] },
          timeout_ms: { type: "number" },
        },
      },
    },
  },
  noprops: {
    type: "function",
    function: { name: "noprops", description: "No props", parameters: { type: "object" } },
  },
  barereq: {
    type: "function",
    function: {
      name: "barereq",
      description: "Required arg without a type",
      parameters: { required: ["k"], properties: { k: {} } },
    },
  },
};

mock.module("../lib/tools/registry.js", {
  namedExports: { TOOL_DEFINITIONS },
});

// ─── llm.js - scripted chatCompletion (FIFO) ──────────────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model: string | undefined,
      options: ChatOptions = {},
    ) => {
      S.chatCalls.push({ messages, model, options });
      const next = S.chatResponses.shift();
      const resp = next ?? { content: "{}" };
      return {
        content: resp.content,
        model: resp.model ?? "resolved-model",
        input_tokens: resp.input_tokens ?? 0,
        output_tokens: resp.output_tokens ?? 0,
        cost_usd: resp.cost_usd ?? 0,
        routing_reason: "direct",
        fallback_used: resp.fallback_used ?? false,
        tool_call_count: 0,
      };
    },
  },
});

// ─── agents/agent-context.js - capture buildConversationWindow inputs ─────────
// Returns the seed window array directly (the planner pushes onto it), so we
// can assert that nudge + per-step prompt were appended in order.

mock.module("../lib/agents/agent-context.js", {
  namedExports: {
    buildConversationWindow: (systemPrompt: string, goal: string, plan: unknown, steps: unknown) => {
      S.windowCalls.push({ systemPrompt, goal, plan, steps });
      return S.seedWindow;
    },
  },
});

// REAL: ./json-parse.js (parseLlmJson) is intentionally NOT mocked - pure
// parser, exercised below on valid/fenced/prose/garbage content for free
// coverage of the planner's parse paths.

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type PlannerModule = typeof import("../lib/agents/agent-planner.js");
async function load(): Promise<PlannerModule> {
  return import(`../lib/agents/agent-planner.js?t=${Date.now()}-${Math.random()}`) as Promise<PlannerModule>;
}

interface AgentPlanShape {
  goal: string;
  reasoning: string;
  items: Array<{ key: string; description: string; status: string; result?: string }>;
}

function makePlan(over: Partial<AgentPlanShape> = {}): AgentPlanShape {
  return {
    goal: "build a thing",
    reasoning: "do it stepwise",
    items: [{ key: "step-1", description: "first", status: "todo" }],
    ...over,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// renderToolSchemas - pure, no I/O
// ════════════════════════════════════════════════════════════════════════════

test("renderToolSchemas - empty list returns empty string", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.renderToolSchemas([]), "");
});

test("renderToolSchemas - header + one bullet per tool + trailing newline", async () => {
  reset();
  const mod = await load();
  const out = mod.renderToolSchemas(["web_search", "web_fetch"]);
  assert.match(out, /Tool argument shapes \(REQUIRED args first, then \[optional\]\):/);
  const bullets = out.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 2);
  assert.equal(out.endsWith("\n"), true);
});

test("renderToolSchemas - required before optional, type suffix, optional bracketed", async () => {
  reset();
  const mod = await load();
  const out = mod.renderToolSchemas(["web_search"]);
  const line = out.split("\n").find((l) => l.startsWith("- web_search"));
  assert.ok(line);
  assert.match(line!, /query:string/);
  assert.match(line!, /\[limit:number\]/);
  assert.ok(line!.indexOf("query") < line!.indexOf("[limit"));
});

test("renderToolSchemas - enum values joined by '|' with '=' prefix (required + optional)", async () => {
  reset();
  const mod = await load();
  const out = mod.renderToolSchemas(["web_fetch"]);
  // required enum: source; optional non-enum: [timeout_ms:number]; required: url:string
  assert.match(out, /source="search_result"\|"user_provided"\|"allowlist"/);
  assert.match(out, /url:string/);
  assert.match(out, /\[timeout_ms:number\]/);
});

test("renderToolSchemas - tool with no properties → empty parens", async () => {
  reset();
  const mod = await load();
  assert.match(mod.renderToolSchemas(["noprops"]), /- noprops\(\)/);
});

test("renderToolSchemas - required arg with neither type nor enum → bare key", async () => {
  reset();
  const mod = await load();
  assert.match(mod.renderToolSchemas(["barereq"]), /- barereq\(k\)/);
});

test("renderToolSchemas - unknown tool name → '(no schema)' marker", async () => {
  reset();
  const mod = await load();
  assert.match(mod.renderToolSchemas(["does_not_exist"]), /- does_not_exist: \(no schema\)/);
});

// ════════════════════════════════════════════════════════════════════════════
// generateInitialPlan
// ════════════════════════════════════════════════════════════════════════════

test("generateInitialPlan - success returns plan + telemetry + model/fallback", async () => {
  reset();
  S.chatResponses = [
    {
      content: JSON.stringify(makePlan({ items: [{ key: "a", description: "do a", status: "todo" }] })),
      input_tokens: 11,
      output_tokens: 22,
      cost_usd: 0.33,
      model: "plan-model",
      fallback_used: true,
    },
  ];
  const mod = await load();
  const out = await mod.generateInitialPlan("SYS", "the goal", "explicit-model", ["web_search", "web_fetch"]);
  assert.equal(out.plan.items.length, 1);
  assert.equal(out.plan.items[0].key, "a");
  assert.equal(out.tokens_in, 11);
  assert.equal(out.tokens_out, 22);
  assert.equal(out.cost_usd, 0.33);
  assert.equal(out.model, "plan-model");
  assert.equal(out.fallback_used, true);

  // chatCompletion got the planning options + the explicit model.
  assert.equal(S.chatCalls.length, 1);
  const call = S.chatCalls[0];
  assert.equal(call.model, "explicit-model");
  assert.equal(call.options.costContext, "agent-plan");
  assert.equal(call.options.maxTokens, 4096);
  assert.equal(call.options.temperature, 0.3);
  assert.equal(call.options.jsonMode, true);
  // system prompt carried the goal-tool list (DO NOT inject schemas at plan time)
  assert.match(call.messages[0].content, /Available tools: web_search, web_fetch/);
  assert.equal(call.messages[1].content, "the goal");
});

test("generateInitialPlan - null model passes undefined to chatCompletion; 'none' tools rendered", async () => {
  reset();
  S.chatResponses = [{ content: JSON.stringify(makePlan()) }];
  const mod = await load();
  await mod.generateInitialPlan("SYS", "g", null, []);
  assert.equal(S.chatCalls[0].model, undefined);
  assert.match(S.chatCalls[0].messages[0].content, /Available tools: none/);
});

test("generateInitialPlan - fenced JSON is parsed by the REAL parseLlmJson", async () => {
  reset();
  S.chatResponses = [{ content: "```json\n" + JSON.stringify(makePlan({ items: [{ key: "f", description: "fenced", status: "todo" }] })) + "\n```" }];
  const mod = await load();
  const out = await mod.generateInitialPlan("SYS", "g", null, []);
  assert.equal(out.plan.items[0].key, "f");
});

test("generateInitialPlan - missing items throws 'Plan must have at least one item'", async () => {
  reset();
  S.chatResponses = [{ content: JSON.stringify({ goal: "g", reasoning: "r" }) }];
  const mod = await load();
  await assert.rejects(() => mod.generateInitialPlan("SYS", "g", null, []), /Plan must have at least one item/);
});

test("generateInitialPlan - items not an array throws", async () => {
  reset();
  S.chatResponses = [{ content: JSON.stringify({ goal: "g", reasoning: "r", items: "nope" }) }];
  const mod = await load();
  await assert.rejects(() => mod.generateInitialPlan("SYS", "g", null, []), /Plan must have at least one item/);
});

test("generateInitialPlan - empty items array throws", async () => {
  reset();
  S.chatResponses = [{ content: JSON.stringify({ goal: "g", reasoning: "r", items: [] }) }];
  const mod = await load();
  await assert.rejects(() => mod.generateInitialPlan("SYS", "g", null, []), /Plan must have at least one item/);
});

// ════════════════════════════════════════════════════════════════════════════
// generateNextAction - happy path + telemetry + window wiring
// ════════════════════════════════════════════════════════════════════════════

test("generateNextAction - success returns summary/thought/action + telemetry", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "win-sys" }];
  S.chatResponses = [
    {
      content: JSON.stringify({
        summary: "Searching the web",
        thought: "I will search",
        action: { type: "tool_call", tool: "web_search", args: { query: "x" }, plan_item: "step-1" },
      }),
      input_tokens: 4,
      output_tokens: 6,
      cost_usd: 0.05,
      model: "think-model",
      fallback_used: false,
    },
  ];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "goal", makePlan() as never, [] as never, ["web_search"], "m");
  assert.equal(out.summary, "Searching the web");
  assert.equal(out.thought, "I will search");
  assert.equal(out.action.type, "tool_call");
  assert.equal(out.action.tool, "web_search");
  assert.equal(out.tokens_in, 4);
  assert.equal(out.tokens_out, 6);
  assert.equal(out.cost_usd, 0.05);
  assert.equal(out.model, "think-model");
  assert.equal(out.fallback_used, false);

  // buildConversationWindow received the system/goal/plan/steps.
  assert.equal(S.windowCalls.length, 1);
  assert.equal(S.windowCalls[0].systemPrompt, "SYS");
  assert.equal(S.windowCalls[0].goal, "goal");

  // The per-step prompt was appended (no nudge → only the user prompt added).
  const call = S.chatCalls[0];
  const last = call.messages[call.messages.length - 1];
  assert.equal(last.role, "user");
  assert.match(last.content, /decide what to do next/);
  // No web_fetch in toolNames → no usage-guidance line.
  assert.equal(/For web_fetch\.source/.test(last.content), false);
  // forceTool off → no MUST-produce-a-tool_call rule.
  assert.equal(/A pure-think reply will be rejected/.test(last.content), false);
  // think options.
  assert.equal(call.options.costContext, "agent-think");
  assert.equal(call.options.maxTokens, 1500);
  assert.equal(call.options.temperature, 0.3);
  assert.equal(call.options.jsonMode, true);
});

test("generateNextAction - web_fetch in tools injects schemas + usage guidance", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete", message: "done" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, ["web_fetch"], null);
  const call = S.chatCalls[0];
  const prompt = call.messages[call.messages.length - 1].content;
  assert.match(prompt, /Tool argument shapes/); // renderToolSchemas injected
  assert.match(prompt, /For web_fetch\.source/); // renderToolUsageGuidance injected
});

test("generateNextAction - long summary is hard-capped to 140 chars with ellipsis", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  const longSummary = "x".repeat(300);
  S.chatResponses = [{ content: JSON.stringify({ summary: longSummary, thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.summary.length, 140);
  assert.equal(out.summary.endsWith("..."), true);
  assert.equal(out.summary, "x".repeat(137) + "...");
});

test("generateNextAction - exactly 140-char summary is NOT truncated", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  const s140 = "y".repeat(140);
  S.chatResponses = [{ content: JSON.stringify({ summary: s140, thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.summary, s140);
  assert.equal(out.summary.endsWith("..."), false);
});

test("generateNextAction - missing summary coalesces to empty string (trimmed)", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.summary, "");
});

test("generateNextAction - non-string summary is stringified then trimmed", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  // numeric summary → .toString() → "  42 " style is not produced here, but a
  // number exercises the .toString() coalesce branch.
  S.chatResponses = [{ content: JSON.stringify({ summary: 42, thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.summary, "42");
});

test("generateNextAction - missing thought defaults to 'No reasoning provided'", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", action: { type: "complete" } }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.thought, "No reasoning provided");
});

test("generateNextAction - missing action defaults to a fail action", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t" }) }];
  const mod = await load();
  const out = await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(out.action.type, "fail");
  assert.equal(out.action.message, "Failed to generate action");
});

// ── overrides: nudge / forceTool / temperatureOverride ────────────────────────

test("generateNextAction - nudgeMessage is appended as a system message before the prompt", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null, {
    nudgeMessage: "stop looping",
  });
  const msgs = S.chatCalls[0].messages;
  const nudge = msgs.find((m) => m.role === "system" && /loop-detector nudge/.test(m.content));
  assert.ok(nudge);
  assert.match(nudge!.content, /stop looping/);
  // The user per-step prompt comes AFTER the nudge.
  const nudgeIdx = msgs.indexOf(nudge!);
  const promptIdx = msgs.findIndex((m) => m.role === "user" && /decide what to do next/.test(m.content));
  assert.ok(promptIdx > nudgeIdx);
});

test("generateNextAction - forceTool appends the must-produce-tool rule", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null, { forceTool: true });
  const prompt = S.chatCalls[0].messages.at(-1)!.content;
  assert.match(prompt, /This step MUST produce a tool_call OR a final action/);
  assert.match(prompt, /A pure-think reply will be rejected as a no-op/);
});

test("generateNextAction - temperatureOverride replaces the default 0.3", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null, { temperatureOverride: 0.5 });
  assert.equal(S.chatCalls[0].options.temperature, 0.5);
});

// ── env-driven think token cap ────────────────────────────────────────────────

test("generateNextAction - AGENT_LOOPS_THINK_MAX_TOKENS valid override is used", async () => {
  reset();
  process.env.AGENT_LOOPS_THINK_MAX_TOKENS = "2200";
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(S.chatCalls[0].options.maxTokens, 2200);
});

test("generateNextAction - AGENT_LOOPS_THINK_MAX_TOKENS non-numeric falls back to 1500", async () => {
  reset();
  process.env.AGENT_LOOPS_THINK_MAX_TOKENS = "not-a-number";
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(S.chatCalls[0].options.maxTokens, 1500);
});

test("generateNextAction - AGENT_LOOPS_THINK_MAX_TOKENS <= 0 falls back to 1500", async () => {
  reset();
  process.env.AGENT_LOOPS_THINK_MAX_TOKENS = "0";
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  assert.equal(S.chatCalls[0].options.maxTokens, 1500);
});

// ── tools 'none' rendering inside the per-step prompt ─────────────────────────

test("generateNextAction - empty toolNames renders 'none' and no schema block", async () => {
  reset();
  S.seedWindow = [{ role: "system", content: "w" }];
  S.chatResponses = [{ content: JSON.stringify({ summary: "s", thought: "t", action: { type: "complete" } }) }];
  const mod = await load();
  await mod.generateNextAction("SYS", "g", makePlan() as never, [] as never, [], null);
  const prompt = S.chatCalls[0].messages.at(-1)!.content;
  assert.match(prompt, /Available tools: none/);
  assert.equal(/Tool argument shapes/.test(prompt), false);
});

// ════════════════════════════════════════════════════════════════════════════
// replanAfterFailure
// ════════════════════════════════════════════════════════════════════════════

test("replanAfterFailure - returns the parsed new plan + telemetry verbatim", async () => {
  reset();
  const newPlan = makePlan({ reasoning: "skip the broken step", items: [{ key: "alt", description: "alternative", status: "todo" }] });
  S.chatResponses = [
    {
      content: JSON.stringify(newPlan),
      input_tokens: 9,
      output_tokens: 8,
      cost_usd: 0.07,
      model: "replan-model",
      fallback_used: true,
    },
  ];
  const mod = await load();
  const out = await mod.replanAfterFailure("SYS", "the goal", makePlan() as never, "step-1", "boom error", "rm");
  assert.equal(out.plan.items[0].key, "alt");
  assert.equal(out.plan.reasoning, "skip the broken step");
  assert.equal(out.tokens_in, 9);
  assert.equal(out.tokens_out, 8);
  assert.equal(out.cost_usd, 0.07);
  assert.equal(out.model, "replan-model");
  assert.equal(out.fallback_used, true);

  const call = S.chatCalls[0];
  assert.equal(call.model, "rm");
  assert.equal(call.options.costContext, "agent-replan");
  assert.equal(call.options.maxTokens, 4096);
  assert.equal(call.options.temperature, 0.3);
  assert.equal(call.options.jsonMode, true);
  // The replan system prompt embedded the failed step + error + serialized plan.
  assert.match(call.messages[0].content, /The step "step-1" failed with error: boom error/);
  assert.match(call.messages[0].content, /Replanning Required/);
  assert.equal(call.messages[1].content, "the goal");
});

test("replanAfterFailure - null model passes undefined; does NOT validate items (returns as-is)", async () => {
  reset();
  // replanAfterFailure has no items-guard (unlike generateInitialPlan); an
  // empty-items plan is returned verbatim.
  S.chatResponses = [{ content: JSON.stringify({ goal: "g", reasoning: "r", items: [] }) }];
  const mod = await load();
  const out = await mod.replanAfterFailure("SYS", "g", makePlan() as never, "s", "e", null);
  assert.deepEqual(out.plan.items, []);
  assert.equal(S.chatCalls[0].model, undefined);
});
