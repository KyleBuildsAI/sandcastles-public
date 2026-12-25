/**
 * Agent planner - renderToolSchemas pure-function tests. The other
 * exports (generateInitialPlan, generateNextAction, replanAfterFailure)
 * call chatCompletion and would need an LLM mock; that's out of scope
 * for this pass.
 *
 * We mock the tools registry so we can control the schema input and
 * verify renderToolSchemas's output shape exactly.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface MockToolDef {
  function: {
    parameters: {
      type?: string;
      properties?: Record<string, { type?: string; enum?: unknown[]; description?: string }>;
      required?: string[];
    };
  };
}

const fakeRegistry: Record<string, MockToolDef> = {
  search: {
    function: {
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
  fetch: {
    function: {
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
  empty: {
    function: { parameters: { type: "object" } },
  },
};

mock.module("../lib/tools/registry.js", {
  namedExports: { TOOL_DEFINITIONS: fakeRegistry },
});
// agent-planner imports a lot transitively via tools/registry; stub the
// other heavy modules out too.
mock.module("../lib/llm.js", {
  namedExports: { chatCompletion: async () => ({}) },
});
mock.module("../lib/agents/agent-context.js", {
  namedExports: { buildConversationWindow: () => "" },
});

const stamp = Date.now();
const mod = await import(`../lib/agents/agent-planner.js?t=${stamp}`);
const { renderToolSchemas } = mod as { renderToolSchemas: (toolNames: readonly string[]) => string };

// ── basic shape ───────────────────────────────────────────────────

test("(1) renderToolSchemas: empty tool list → empty string", () => {
  assert.equal(renderToolSchemas([]), "");
});

test("(2) renderToolSchemas: includes the section header", () => {
  const out = renderToolSchemas(["search"]);
  assert.match(out, /Tool argument shapes/);
});

test("(3) renderToolSchemas: produces one bullet line per tool", () => {
  const out = renderToolSchemas(["search", "fetch"]);
  // Two bullet lines (one per tool) plus header & blank lines.
  const bullets = out.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 2);
});

test("(4) renderToolSchemas: required args appear before optional", () => {
  const out = renderToolSchemas(["search"]);
  // search has required=[query], optional=[limit]
  // Expect 'query' to appear before '[limit]' within the search line.
  const line = out.split("\n").find((l) => l.startsWith("- search"));
  assert.ok(line);
  const qIdx = line!.indexOf("query");
  const lIdx = line!.indexOf("[limit");
  assert.ok(qIdx > -1 && lIdx > -1 && qIdx < lIdx);
});

test("(5) renderToolSchemas: optional args wrapped in [brackets]", () => {
  const out = renderToolSchemas(["search"]);
  assert.match(out, /\[limit:number\]/);
});

test("(6) renderToolSchemas: type appears with ':' prefix when no enum", () => {
  const out = renderToolSchemas(["fetch"]);
  assert.match(out, /url:string/);
});

test("(7) renderToolSchemas: enum values appear with '=' joined by '|'", () => {
  const out = renderToolSchemas(["fetch"]);
  // fetch.source has enum: ["search_result", "user_provided", "allowlist"]
  assert.match(out, /source="search_result"\|"user_provided"\|"allowlist"/);
});

test("(8) renderToolSchemas: tool with no properties → '()' empty parens", () => {
  const out = renderToolSchemas(["empty"]);
  assert.match(out, /- empty\(\)/);
});

test("(9) renderToolSchemas: unknown tool name → '(no schema)' marker", () => {
  const out = renderToolSchemas(["nonexistent"]);
  assert.match(out, /- nonexistent: \(no schema\)/);
});

test("(10) renderToolSchemas: trailing newline so block joins cleanly with prompt", () => {
  const out = renderToolSchemas(["search"]);
  assert.equal(out.endsWith("\n"), true);
});

test("(11) renderToolSchemas: deterministic - same input twice byte-identical", () => {
  const a = renderToolSchemas(["search", "fetch"]);
  const b = renderToolSchemas(["search", "fetch"]);
  assert.equal(a, b);
});

test("(12) renderToolSchemas: tool order is preserved from input", () => {
  const reversed = renderToolSchemas(["fetch", "search"]);
  const fIdx = reversed.indexOf("- fetch");
  const sIdx = reversed.indexOf("- search");
  assert.ok(fIdx > -1 && sIdx > -1 && fIdx < sIdx);
});

test("(13) renderToolSchemas: required arg without type still rendered (bare key)", () => {
  // Add a synthetic tool with required key but no type/enum
  fakeRegistry.bare = {
    function: {
      parameters: {
        required: ["k"],
        properties: { k: {} },
      },
    },
  };
  const out = renderToolSchemas(["bare"]);
  assert.match(out, /- bare\(k\)/);
  delete fakeRegistry.bare;
});
