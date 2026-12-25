/**
 * Testing foundation - trust-tier enforcement primitives.
 *
 * Complements the existing trust-rules.test.ts (which covers the checkTrust
 * cascade, scope expiry, and audit logging) with focused coverage of the
 * three primitives the whole permission system rests on:
 *   - patternMatches: how stored rule patterns match live tool calls
 *   - detectHardLimit / detectHardLimitsInText: the six Tier-3 categories
 *   - hardLimitGate: the deterministic deny/allow gate on the universal
 *     executeTool chokepoint (absolute vs grant-able categories)
 *
 * Mocks only lib/db.js; no Postgres, no network.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface FakeRule {
  id: string;
  scope: "once" | "task" | "project" | "always";
  dimension: "source" | "tool" | "action";
  pattern: string;
  effect: "allow" | "deny" | "deny_block";
  task_id: string | null;
  project_id: string | null;
  created_at: string;
  revoked_at: string | null;
  created_by_event_id: string | null;
}

const dbState = {
  rules: [] as FakeRule[],
  nextId: 1,
};

function addRule(pattern: string, effect: FakeRule["effect"], dimension: FakeRule["dimension"] = "tool"): void {
  dbState.rules.push({
    id: String(dbState.nextId++),
    scope: "always",
    dimension,
    pattern,
    effect,
    task_id: null,
    project_id: null,
    created_at: new Date(Date.now() - dbState.nextId * 1000).toISOString(),
    revoked_at: null,
    created_by_event_id: null,
  });
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string) => {
      // fetchActiveRules: emulate the real ORDER BY (deny_block, deny,
      // allow; then task/project/always; then newest first) so the
      // first-match-wins loop sees rules in production order.
      if (sql.includes("FROM trust_rules") && sql.includes("revoked_at IS NULL")) {
        const effectRank = (r: FakeRule): number =>
          r.effect === "deny_block" ? 0 : r.effect === "deny" ? 1 : 2;
        const scopeRank = (r: FakeRule): number =>
          r.scope === "task" ? 0 : r.scope === "project" ? 1 : 2;
        const rows = dbState.rules
          .filter((r) => r.revoked_at === null)
          .sort((a, b) =>
            effectRank(a) - effectRank(b)
            || scopeRank(a) - scopeRank(b)
            || b.created_at.localeCompare(a.created_at));
        return { rows };
      }
      if (sql.startsWith("INSERT INTO trust_audit_log")) return { rows: [] };
      return { rows: [] };
    },
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: async () => undefined },
});

const { _testing, hardLimitGate } = await import("../lib/security/trust-rules.js");
const { detectHardLimitsInText, TOOL_HARD_LIMITS } = await import("../lib/security/hard-limits.js");
const { detectHardLimit, patternMatches } = _testing;

type ToolCall = { tool: string; source?: string; action?: string; description: string };

function rule(pattern: string, dimension: FakeRule["dimension"]): FakeRule {
  return {
    id: "r1", scope: "always", dimension, pattern, effect: "allow",
    task_id: null, project_id: null, created_at: new Date().toISOString(),
    revoked_at: null, created_by_event_id: null,
  };
}

const CTX = { taskId: "task-1", projectId: null };

// ── patternMatches ─────────────────────────────────────────────────────────

test("patternMatches: bare tool name matches case-insensitively", () => {
  const call: ToolCall = { tool: "Web_Fetch", description: "fetch a page" };
  assert.equal(patternMatches(rule("web_fetch", "tool"), call), true);
  assert.equal(patternMatches(rule("bash", "tool"), call), false);
});

test("patternMatches: tool(action) form requires both tool and action", () => {
  const call: ToolCall = { tool: "Bash", action: "git status", description: "run git status" };
  assert.equal(patternMatches(rule("bash(git status)", "tool"), call), true);
  assert.equal(patternMatches(rule("bash(rm -rf)", "tool"), call), false);
});

test("patternMatches: tool:source form matches the call's source", () => {
  const call: ToolCall = { tool: "web_fetch", source: "arxiv.org", description: "fetch arxiv" };
  assert.equal(patternMatches(rule("web_fetch:arxiv.org", "source"), call), true);
  assert.equal(patternMatches(rule("web_fetch:evil.com", "source"), call), false);
});

test("patternMatches: tool:* wildcard matches any source under that tool only", () => {
  const call: ToolCall = { tool: "web_fetch", source: "anything.example", description: "fetch" };
  assert.equal(patternMatches(rule("web_fetch:*", "source"), call), true);
  const otherTool: ToolCall = { tool: "email_send", source: "anything.example", description: "send" };
  assert.equal(patternMatches(rule("web_fetch:*", "source"), otherTool), false);
});

test("patternMatches: source and action dimensions match their own field, not others", () => {
  const call: ToolCall = { tool: "file_ops", source: "/workspace/notes.md", action: "read", description: "read a file" };
  assert.equal(patternMatches(rule("/workspace/notes.md", "source"), call), true);
  assert.equal(patternMatches(rule("read", "action"), call), true);
  assert.equal(patternMatches(rule("read", "source"), call), false);
});

// ── detectHardLimit / detectHardLimitsInText ───────────────────────────────

test("detectHardLimit: flags each Tier-3 category from the call envelope", () => {
  const cases: Array<[string, string]> = [
    ["purchase a subscription for the user", "money"],
    ["rm -rf the build directory", "deletion"],
    ["send an email to the customer", "messaging"],
    ["deploy the new site", "publishing"],
    ["edit /etc/nginx/nginx.conf", "system_config"],
  ];
  for (const [description, category] of cases) {
    const hit = detectHardLimit({ tool: "code_execute", description });
    assert.ok(hit, `expected a hard limit for: ${description}`);
    assert.equal(hit.tier, 3);
    assert.equal(hit.category, category, description);
  }
});

test("detectHardLimit: a dangerous action verb alone triggers tier 3", () => {
  const hit = detectHardLimit({ tool: "file_ops", action: "delete", description: "tidy the folder" });
  assert.ok(hit);
  assert.equal(hit.category, "deletion");
});

test("detectHardLimit: benign calls pass clean", () => {
  assert.equal(detectHardLimit({ tool: "web_search", description: "look up the weather in LA" }), null);
  assert.equal(detectHardLimit({ tool: "recall", action: "read", description: "summarize my notes" }), null);
});

test("detectHardLimitsInText: returns every category, deduped", () => {
  const hits = detectHardLimitsInText(
    "purchase the domain, then purchase hosting, then delete the old site and deploy the new one"
  );
  const categories = hits.map((h) => h.category).sort();
  // "deploy" trips both publishing and production; money appears once
  // despite two purchase mentions.
  assert.deepEqual(categories, ["deletion", "money", "production", "publishing"]);
});

test("TOOL_HARD_LIMITS: identity map covers the known-dangerous tools", () => {
  assert.equal(TOOL_HARD_LIMITS["email_send"], "messaging");
  assert.equal(TOOL_HARD_LIMITS["calendar_delete_event"], "deletion");
  // code_execute is deliberately NOT identity-mapped; its danger is in
  // the arguments and stays covered by the content scan.
  assert.equal(TOOL_HARD_LIMITS["code_execute"], undefined);
});

// ── hardLimitGate ──────────────────────────────────────────────────────────

test("hardLimitGate: absolute categories are denied even with an allow rule on file", async () => {
  dbState.rules = [];
  addRule("calendar_delete_event", "allow");
  const res = await hardLimitGate(
    { tool: "calendar_delete_event", description: "remove the standup event" },
    CTX,
  );
  assert.deepEqual(res, { decision: "deny", category: "deletion", reason: "absolute" });
});

test("hardLimitGate: grant-able category without a standing grant is denied", async () => {
  dbState.rules = [];
  const res = await hardLimitGate(
    { tool: "email_send", description: "send the weekly digest" },
    CTX,
  );
  assert.deepEqual(res, { decision: "deny", category: "messaging", reason: "no_grant" });
});

test("hardLimitGate: grant-able category with a matching allow rule is allowed", async () => {
  dbState.rules = [];
  addRule("email_send", "allow");
  const res = await hardLimitGate(
    { tool: "email_send", description: "send the weekly digest" },
    CTX,
  );
  assert.deepEqual(res, { decision: "allow" });
});

test("hardLimitGate: a deny rule beats an allow rule for the same pattern", async () => {
  dbState.rules = [];
  addRule("email_send", "allow");
  addRule("email_send", "deny");
  const res = await hardLimitGate(
    { tool: "email_send", description: "send the weekly digest" },
    CTX,
  );
  assert.deepEqual(res, { decision: "deny", category: "messaging", reason: "no_grant" });
});

test("hardLimitGate: content scan backstop catches dangerous arguments on unmapped tools", async () => {
  dbState.rules = [];
  const res = await hardLimitGate(
    { tool: "code_execute", description: "run: rm -rf /workspace/old-data" },
    CTX,
  );
  assert.equal(res.decision, "deny");
  assert.equal((res as { category: string }).category, "deletion");
  assert.equal((res as { reason: string }).reason, "absolute");
});

test("hardLimitGate: clean calls on unclassified tools are allowed", async () => {
  dbState.rules = [];
  const res = await hardLimitGate(
    { tool: "web_search", description: "find the latest node LTS version" },
    CTX,
  );
  assert.deepEqual(res, { decision: "allow" });
});
