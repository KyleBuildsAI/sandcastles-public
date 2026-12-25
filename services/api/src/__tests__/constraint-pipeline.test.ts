/**
 * v1.4.0 Phase B - Constraint pipeline tests.
 *
 * Mocks chatCompletion (the LiteLLM gateway). Tests the extractor,
 * validator, and renderers end-to-end on the typescript surface.
 *
 * The flagship case is a faithful reproduction of the original failed
 * buzzword run (3a2cce0d / 38998384, 2026-04-30): the user said "2026"
 * verbatim; the planner widened to "2025-2026". Asserts:
 *   - extractor returns an exact_value=2026 constraint
 *   - extractor returns an exclusion of 2025
 *   - validator catches a "2025-2026" plan as a `widened` violation
 *   - renderViolationFeedback formats the feedback for retry
 *
 * Container-only because the LLM mock uses --experimental-test-module-mocks.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// Per-call handler registry - each test sets it before the call.
let llmHandler: (system: string, user: string, model?: string) => Promise<{ content: string; cost_usd: number; model: string; input_tokens: number; output_tokens: number }> =
  async (_s, _u, m) => ({ content: '{"constraints":[]}', cost_usd: 0, model: m ?? "?", input_tokens: 0, output_tokens: 0 });

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      msgs: Array<{ role: string; content: string }>,
      model?: string,
    ) => {
      const sys = msgs.find((m) => m.role === "system")?.content ?? "";
      const user = msgs.find((m) => m.role === "user")?.content ?? "";
      const r = await llmHandler(sys, user, model);
      return {
        content: r.content,
        cost_usd: r.cost_usd,
        model: r.model,
        input_tokens: r.input_tokens,
        output_tokens: r.output_tokens,
        routing_reason: "test",
        fallback_used: false,
      };
    },
  },
});

async function freshExtractor(): Promise<typeof import("../lib/agents/constraint-extractor.js")> {
  return import(`../lib/agents/constraint-extractor.js?t=${Date.now()}-${Math.random()}`);
}
async function freshValidator(): Promise<typeof import("../lib/agents/constraint-validator.js")> {
  return import(`../lib/agents/constraint-validator.js?t=${Date.now()}-${Math.random()}`);
}

// ── EXTRACTOR ────────────────────────────────────────────────────────────

test("extractor: empty constraints when goal has none", async () => {
  llmHandler = async () => ({
    content: '{"constraints":[]}',
    cost_usd: 0.001, model: "claude-haiku-4-5", input_tokens: 50, output_tokens: 5,
  });
  const m = await freshExtractor();
  const r = await m.extractConstraints("research interesting things");
  assert.equal(r.constraints.length, 0);
  assert.equal(r.fallback, false);
  assert.ok(r.cost_usd > 0);
});

test("extractor: buzzword-2026 case - extracts year as exact_value AND exclusion", async () => {
  // Aligned with live extraction observed during v1.4.0 Phase G
  // verification on 2026-05-01. Live Haiku reads
  //   "trending AI buzz words like prompt, agentic and so on"
  // as DESCRIPTIVE CONTEXT, not as a hard format rule on the
  // buzzword shape. The original unit-test version asserted a
  // synthetic "single word or short phrase" format constraint
  // - that's not what the model produces, and rewriting the
  // prompt to force it would over-specify. The protections that
  // ACTUALLY matter (year exact_value + exclusion, .AI domain
  // format, list deliverable format, $200 threshold) are all
  // covered.
  llmHandler = async () => ({
    content: JSON.stringify({
      constraints: [
        {
          type: "exact_value",
          verbatim: "in 2026",
          value: 2026,
          rationale: "user explicitly named the year as the scope of the research",
        },
        {
          type: "exclusion",
          verbatim: "in 2026",
          value: [2025, 2027],
          rationale: "the user said 'in 2026' - adjacent years are out of scope",
        },
        {
          type: "format",
          verbatim: "domain ending in .AI",
          value: ".AI",
          rationale: "user explicitly named the TLD",
        },
        {
          type: "threshold",
          verbatim: "under $200",
          value: { op: "<", value: 200 },
          rationale: "user explicitly capped the price",
        },
        {
          type: "format",
          verbatim: "come back with a list of domains",
          value: "list",
          rationale: "user specified the shape of the deliverable",
        },
      ],
    }),
    cost_usd: 0.002, model: "claude-haiku-4-5", input_tokens: 200, output_tokens: 80,
  });
  const m = await freshExtractor();
  const r = await m.extractConstraints(
    "I want you to look up all of the trending AI buzz words like prompt, agentic and so on that are in 2026 " +
    "and then I want you to go pair that with the domain ending in .AI and figure out if it's available for " +
    "under $200. Please come back with a list of domains that are available and meet the criteria.",
  );
  assert.equal(r.constraints.length, 5);

  // Year protection - the actual production failure pattern this
  // pipeline was built to prevent.
  const exactYear = r.constraints.find((c) => c.type === "exact_value");
  assert.ok(exactYear, "expected an exact_value constraint for the year");
  if (exactYear) {
    assert.equal(exactYear.value, 2026);
  }
  const exclusion = r.constraints.find((c) => c.type === "exclusion");
  assert.ok(exclusion, "expected an exclusion constraint for adjacent years");
  if (exclusion) {
    assert.deepEqual(exclusion.value, [2025, 2027]);
  }

  // Domain TLD format - protects against the agent silently
  // searching .com / .io / .dev domains.
  const domainFormat = r.constraints.find(
    (c) => c.type === "format" && typeof c.value === "string" && c.value.includes(".AI"),
  );
  assert.ok(domainFormat, "expected a format constraint for .AI TLD");

  // Price threshold.
  const threshold = r.constraints.find((c) => c.type === "threshold");
  assert.ok(threshold, "expected a threshold constraint");

  // Deliverable shape - useful enough that we lock it.
  const deliverableFormat = r.constraints.find(
    (c) => c.type === "format" && typeof c.value === "string" && c.value === "list",
  );
  assert.ok(deliverableFormat, "expected a format constraint for the deliverable shape");
});

test("extractor: malformed JSON twice → fallback=true with empty constraints", async () => {
  let n = 0;
  llmHandler = async () => {
    n++;
    return { content: `not even close to JSON ${n}`, cost_usd: 0.001, model: "claude-haiku-4-5", input_tokens: 30, output_tokens: 5 };
  };
  const m = await freshExtractor();
  const r = await m.extractConstraints("research the moon");
  assert.equal(r.fallback, true);
  assert.equal(r.constraints.length, 0);
  assert.equal(n, 2, "expected exactly 2 attempts");
});

test("extractor: malformed first then valid → recovers", async () => {
  let n = 0;
  llmHandler = async () => {
    n++;
    if (n === 1) return { content: "not json", cost_usd: 0.001, model: "claude-haiku-4-5", input_tokens: 30, output_tokens: 5 };
    return { content: '{"constraints":[{"type":"format","verbatim":"as JSON","value":"JSON","rationale":"x"}]}', cost_usd: 0.001, model: "claude-haiku-4-5", input_tokens: 30, output_tokens: 10 };
  };
  const m = await freshExtractor();
  const r = await m.extractConstraints("return as JSON");
  assert.equal(r.fallback, false);
  assert.equal(r.constraints.length, 1);
});

test("extractor: code-fenced JSON parses correctly", async () => {
  llmHandler = async () => ({
    content: '```json\n{"constraints":[{"type":"format","verbatim":"as Markdown","value":"markdown","rationale":"format requested"}]}\n```',
    cost_usd: 0.001, model: "claude-haiku-4-5", input_tokens: 30, output_tokens: 10,
  });
  const m = await freshExtractor();
  const r = await m.extractConstraints("respond as Markdown");
  assert.equal(r.fallback, false);
  assert.equal(r.constraints.length, 1);
  assert.equal(r.constraints[0].type, "format");
});

test("renderLockedConstraintsBlock: empty constraints → empty string", async () => {
  const m = await freshExtractor();
  assert.equal(m.renderLockedConstraintsBlock([]), "");
});

test("renderLockedConstraintsBlock: includes 'LOCKED CONSTRAINTS' header and verbatim", async () => {
  const m = await freshExtractor();
  const block = m.renderLockedConstraintsBlock([
    { type: "exact_value", verbatim: "2026", value: 2026, rationale: "user said so" },
  ]);
  assert.match(block, /LOCKED CONSTRAINTS/);
  assert.match(block, /You may not relax, widen, narrow, or reinterpret them/);
  assert.match(block, /verbatim="2026"/);
  assert.match(block, /value=2026/);
  assert.match(block, /why: user said so/);
});

// ── VALIDATOR ────────────────────────────────────────────────────────────

const PLAN_2025_2026 = {
  goal: "Find trending AI buzzwords for 2026, check .ai domain availability under $200",
  items: [
    { key: "step-1", status: "todo" as const, description: "Research trending AI buzzwords and terminology for 2025-2026 from tech publications" },
    { key: "step-2", status: "todo" as const, description: "Compile a master list of 30-50 AI buzzwords/phrases" },
  ],
  reasoning: "I'll research current and emerging AI buzzwords/trends for 2025 and 2026, then check .ai domain availability.",
};

test("validator: empty constraints → no violations, no LLM call", async () => {
  let calls = 0;
  llmHandler = async () => { calls++; return { content: '{"violations":[]}', cost_usd: 0, model: "?", input_tokens: 0, output_tokens: 0 }; };
  const m = await freshValidator();
  const r = await m.validatePlanAgainstConstraints(PLAN_2025_2026, []);
  assert.equal(r.violations.length, 0);
  assert.equal(r.fallback, false);
  assert.equal(calls, 0, "validator should short-circuit on empty constraints");
});

test("validator: catches the 2025-2026 widening as a violation", async () => {
  // Mock the validator's response - flagship test against the original
  // production failure mode.
  llmHandler = async () => ({
    content: JSON.stringify({
      violations: [
        {
          constraint_verbatim: "2026",
          plan_excerpt: "Research trending AI buzzwords and terminology for 2025-2026",
          diagnosis: "widened",
          explanation: "the user specified 2026; the plan covers 2025-2026, including a year the user excluded",
        },
      ],
    }),
    cost_usd: 0.002, model: "claude-haiku-4-5", input_tokens: 250, output_tokens: 50,
  });
  const m = await freshValidator();
  const r = await m.validatePlanAgainstConstraints(PLAN_2025_2026, [
    { type: "exact_value", verbatim: "2026", value: 2026, rationale: "user named the year" },
    { type: "exclusion", verbatim: "2026", value: [2025, 2027], rationale: "adjacent years out of scope" },
  ]);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].diagnosis, "widened");
  assert.equal(r.violations[0].constraint_verbatim, "2026");
  assert.match(r.violations[0].plan_excerpt, /2025-2026/);
});

test("validator: malformed JSON twice → fallback=true (fail-soft)", async () => {
  llmHandler = async () => ({ content: "garbage", cost_usd: 0.001, model: "?", input_tokens: 30, output_tokens: 5 });
  const m = await freshValidator();
  const r = await m.validatePlanAgainstConstraints(PLAN_2025_2026, [
    { type: "exact_value", verbatim: "2026", value: 2026, rationale: "x" },
  ]);
  assert.equal(r.fallback, true);
  assert.equal(r.violations.length, 0);
});

test("renderViolationFeedback: empty violations → empty string", async () => {
  const m = await freshValidator();
  assert.equal(m.renderViolationFeedback([]), "");
});

test("renderViolationFeedback: includes diagnosis verbatim and constraint", async () => {
  const m = await freshValidator();
  const text = m.renderViolationFeedback([
    {
      constraint_verbatim: "2026",
      plan_excerpt: "trends in 2025-2026",
      diagnosis: "widened",
      explanation: "the plan mentions 2025 which the user excluded",
    },
  ]);
  assert.match(text, /WIDENED/);
  assert.match(text, /constraint: 2026/);
  assert.match(text, /plan said:.*2025-2026/);
  assert.match(text, /Regenerate the plan honoring every locked constraint/);
});
