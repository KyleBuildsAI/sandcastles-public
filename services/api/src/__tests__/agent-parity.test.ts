/**
 * v1.4.0 Phase A.2 - agent-tool parity helper unit tests.
 *
 * Locks the contract that:
 *   (a) tools listed in agents.tools[] but absent from the registry produce
 *       a violation
 *   (b) tools listed in agents.tools[] but not granted to the assistant
 *       produce a violation
 *   (c) grant rows pointing at unknown tool names produce a violation
 *   (d) disabled agents are skipped
 *   (e) explicitly denied permission rows are not treated as grants
 *
 * Pure helper - no DB access required.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { findParityViolations, type AgentRow, type ToolPermissionRow } from "../lib/agents/parity.js";

const REGISTRY = ["code_execute", "file_read", "file_write", "web_fetch"];

test("clean state produces no violations", () => {
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_fetch"] },
  ];
  const perms: ToolPermissionRow[] = [
    { assistant_slug: "researcher", tool_name: "web_fetch", allowed: true },
  ];
  assert.deepEqual(findParityViolations(REGISTRY, agents, perms), []);
});

test("agent tool not in registry → kind=agent_tool_not_in_registry", () => {
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_search"] },
  ];
  const v = findParityViolations(REGISTRY, agents, []);
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, "agent_tool_not_in_registry");
  if (v[0].kind === "agent_tool_not_in_registry") {
    assert.equal(v[0].agent_slug, "research");
    assert.equal(v[0].tool, "web_search");
  }
});

test("agent tool exists but assistant lacks grant → kind=agent_tool_not_granted_to_assistant", () => {
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_fetch"] },
  ];
  // No grant row for researcher↔web_fetch.
  const v = findParityViolations(REGISTRY, agents, []);
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, "agent_tool_not_granted_to_assistant");
  if (v[0].kind === "agent_tool_not_granted_to_assistant") {
    assert.equal(v[0].assistant_slug, "researcher");
    assert.equal(v[0].tool, "web_fetch");
  }
});

test("unknown tool in registry-violation suppresses the downstream grant violation", () => {
  // The agent lists a tool that doesn't exist. Reporting both
  // 'not in registry' AND 'not granted' would double-count; we suppress
  // the second.
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_search"] },
  ];
  const v = findParityViolations(REGISTRY, agents, []);
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, "agent_tool_not_in_registry");
});

test("permission row for unknown tool → kind=permission_for_unknown_tool", () => {
  const perms: ToolPermissionRow[] = [
    { assistant_slug: "researcher", tool_name: "web_search", allowed: true },
  ];
  const v = findParityViolations(REGISTRY, [], perms);
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, "permission_for_unknown_tool");
});

test("disabled agents are skipped", () => {
  const agents: AgentRow[] = [
    { slug: "research", enabled: false, assistant_slug: "researcher", tools: ["web_search"] },
  ];
  // Disabled agent's bad tool list is ignored.
  const v = findParityViolations(REGISTRY, agents, []);
  assert.equal(v.length, 0);
});

test("disallowed grant rows are not treated as grants", () => {
  // Even though there's a row for researcher↔web_fetch, it's allowed=false.
  // The agent claiming web_fetch should still trip the not_granted violation.
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_fetch"] },
  ];
  const perms: ToolPermissionRow[] = [
    { assistant_slug: "researcher", tool_name: "web_fetch", allowed: false },
  ];
  const v = findParityViolations(REGISTRY, agents, perms);
  assert.equal(v.length, 1);
  assert.equal(v[0].kind, "agent_tool_not_granted_to_assistant");
});

test("multiple agents, multiple violations", () => {
  const agents: AgentRow[] = [
    { slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_search", "web_fetch"] },
    { slug: "coder", enabled: true, assistant_slug: "coder", tools: ["shell_exec", "code_execute"] },
  ];
  const perms: ToolPermissionRow[] = [
    { assistant_slug: "researcher", tool_name: "web_fetch", allowed: true },
    { assistant_slug: "coder", tool_name: "code_execute", allowed: true },
  ];
  const v = findParityViolations(REGISTRY, agents, perms);
  // research → web_search not in registry (1)
  // coder    → shell_exec not in registry (1)
  assert.equal(v.length, 2);
  const kinds = v.map((x) => x.kind).sort();
  assert.deepEqual(kinds, ["agent_tool_not_in_registry", "agent_tool_not_in_registry"]);
});
