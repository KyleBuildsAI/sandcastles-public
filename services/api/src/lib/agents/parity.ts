/**
 * Three-way parity for agent tool grants.
 *
 * SandCastles has three sources of truth for "what tools an agent can
 * actually use":
 *
 *   1. tools/registry.ts TOOL_DEFINITIONS - what's actually implemented
 *      and dispatchable. This is the canonical source.
 *
 *   2. agents.tools[] (JSONB column) - what each agent definition lists
 *      as its available tool set. The agent-runner exposes this list to
 *      the planner: the planner names a tool from this list, the
 *      executor calls executeTool, the registry's permission check
 *      then validates against (3).
 *
 *   3. tool_permissions[assistant_id, tool_id] - per-assistant grants.
 *      An agent runs as a specific assistant (agents.assistant_id), so
 *      the permission check uses that assistant's row.
 *
 * Drift between these three is the failure mode that produced the
 * agent-reliability-hardening work item: agents listed `web_search` and
 * `shell_exec` in their tools[] arrays, but neither was implemented in
 * the registry - so the planner happily named them, the executor called
 * them, the permission lookup returned no row, and every call returned
 * "Permission denied" in a tight retry loop.
 *
 * This module provides the helper that detects drift. The unit test
 * locks the contract; a CI script
 * runs it against the live DB and exits non-zero on any violation.
 */

export interface RegistryToolName {
  name: string;
}

export interface AgentRow {
  slug: string;
  enabled: boolean;
  /** The agent's assigned assistant - by slug. */
  assistant_slug: string;
  /** Tools the agent definition claims to have. */
  tools: string[];
}

export interface ToolPermissionRow {
  assistant_slug: string;
  tool_name: string;
  allowed: boolean;
}

export type ParityViolation =
  | {
      kind: "agent_tool_not_in_registry";
      agent_slug: string;
      tool: string;
    }
  | {
      kind: "agent_tool_not_granted_to_assistant";
      agent_slug: string;
      assistant_slug: string;
      tool: string;
    }
  | {
      kind: "permission_for_unknown_tool";
      assistant_slug: string;
      tool: string;
    };

/**
 * Compute parity violations across the three sources. Pure function -
 * no DB access; the caller fetches rows and passes them in. That makes
 * the helper trivially unit-testable and keeps DB concerns at the edge.
 *
 * Disabled agents are skipped (their tools[] is irrelevant). Disallowed
 * permission rows (`allowed = false`) are skipped - they represent
 * explicit denials, not drift.
 */
export function findParityViolations(
  registryToolNames: readonly string[],
  agents: readonly AgentRow[],
  permissions: readonly ToolPermissionRow[],
): ParityViolation[] {
  const violations: ParityViolation[] = [];
  const registrySet = new Set(registryToolNames);

  // Build a lookup: which (assistant, tool) pairs are allowed?
  const grantedSet = new Set<string>();
  for (const p of permissions) {
    if (p.allowed) {
      grantedSet.add(`${p.assistant_slug}::${p.tool_name}`);
    }
  }

  // (a) Every tool listed by an enabled agent must exist in the registry.
  // (b) Every tool listed by an enabled agent must be granted to its assistant.
  for (const agent of agents) {
    if (!agent.enabled) continue;
    for (const tool of agent.tools) {
      if (!registrySet.has(tool)) {
        violations.push({ kind: "agent_tool_not_in_registry", agent_slug: agent.slug, tool });
        // Don't also report the grant gap for an unknown tool - the
        // registry violation is the real fix; the grant is downstream.
        continue;
      }
      const granted = grantedSet.has(`${agent.assistant_slug}::${tool}`);
      if (!granted) {
        violations.push({
          kind: "agent_tool_not_granted_to_assistant",
          agent_slug: agent.slug,
          assistant_slug: agent.assistant_slug,
          tool,
        });
      }
    }
  }

  // (c) Every grant row that references a tool name must point at a
  //     tool that exists in the registry. Loose grants (rows for tools
  //     that no longer exist) are silent landmines if the tool name is
  //     ever re-added with different semantics.
  for (const p of permissions) {
    if (!p.allowed) continue;
    if (!registrySet.has(p.tool_name)) {
      violations.push({
        kind: "permission_for_unknown_tool",
        assistant_slug: p.assistant_slug,
        tool: p.tool_name,
      });
    }
  }

  return violations;
}
