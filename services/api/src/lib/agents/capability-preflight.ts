/**
 * v1.4.0 Phase D.1 - Capability Preflight.
 *
 * Runs at agent-run START (after loadAgent, before generateInitialPlan).
 * Three-way check:
 *
 *   1. Every entry in `agents.tools[]` exists in `tools/registry.ts`.
 *   2. Every entry in `agents.tools[]` is granted to the agent's
 *      assistant via `tool_permissions` (assistant_id, tool_id, allowed=true).
 *   3. The agent's assistant exists at all.
 *
 * Gap → BlockedReport (reason="capability_gap") AND a
 * `trust_prompt_required` WS event with kind="capability_gap" so the
 * existing Chapter 30 trust surface can render an Elevate / Replan /
 * Abort prompt without inventing a new dispatcher.
 *
 * Reuses the parity helper (lib/agents/parity.ts) for the diff.
 *
 * Stateless - does not earn a frozen-snapshot guard.
 */
import { query } from "../db.js";
import { broadcastEvent } from "../websocket.js";
import { logEvent } from "../observability/logger.js";
import { setTaskBlocked } from "../lifecycle.js";
import { findParityViolations, type AgentRow, type ToolPermissionRow, type ParityViolation } from "./parity.js";

export interface CapabilityPreflightResult {
  ok: boolean;
  violations: ParityViolation[];
  /** Tool names that were validated and are usable. The runner narrows
   *  agent.tools[] to these before passing to the planner - preventing
   *  the planner from naming a tool the run can't actually call. */
  usable_tools: string[];
}

/**
 * Lazy-load the registry by reading the canonical TOOL_DEFINITIONS via
 * a fresh import. The registry exports its names indirectly through
 * getToolDefinitions(assistantId), but that function filters by
 * assistant grants - for our three-way diff we want the raw set.
 *
 * The registry source has the names hard-coded as object keys on
 * TOOL_DEFINITIONS. Importing the module gives us the keys.
 */
async function loadRegistryToolNames(): Promise<string[]> {
  const mod = await import("../tools/registry.js") as unknown as {
    TOOL_DEFINITIONS?: Record<string, unknown>;
  };
  if (mod.TOOL_DEFINITIONS && typeof mod.TOOL_DEFINITIONS === "object") {
    return Object.keys(mod.TOOL_DEFINITIONS);
  }
  // Fallback: query the tools table. Less precise (a tool can be in
  // the table but not in registry.ts) but better than failing closed.
  const r = await query<{ name: string }>("SELECT name FROM tools");
  return r.rows.map((row) => row.name);
}

async function loadAgentRowForRunner(agentSlug: string): Promise<AgentRow | null> {
  const r = await query<{
    slug: string;
    enabled: boolean;
    assistant_slug: string | null;
    tools: string[];
  }>(
    `SELECT a.slug, a.enabled, ass.slug AS assistant_slug, a.tools
       FROM agents a LEFT JOIN assistants ass ON a.assistant_id = ass.slug
      WHERE a.slug = $1
      LIMIT 1`,
    [agentSlug],
  );
  if (r.rows.length === 0) return null;
  const row = r.rows[0];
  if (!row.assistant_slug) return null;
  return {
    slug: row.slug,
    enabled: row.enabled,
    assistant_slug: row.assistant_slug,
    tools: row.tools ?? [],
  };
}

async function loadAssistantPermissions(assistantSlug: string): Promise<ToolPermissionRow[]> {
  const r = await query<{ assistant_slug: string; tool_name: string; allowed: boolean }>(
    `SELECT ass.slug AS assistant_slug, t.name AS tool_name, tp.allowed
       FROM tool_permissions tp
       JOIN assistants ass ON tp.assistant_id = ass.id
       JOIN tools t ON tp.tool_id = t.id
      WHERE ass.slug = $1`,
    [assistantSlug],
  );
  return r.rows;
}

/**
 * Run preflight for an agent run. Inputs are slugs (the runner already
 * has them). Returns a result object; the caller decides what to do
 * (typically: gap → setTaskBlocked + emit trust event + return).
 */
export async function runCapabilityPreflight(
  runId: string,
  linkedTaskId: string,
  agentSlug: string,
): Promise<CapabilityPreflightResult> {
  const agent = await loadAgentRowForRunner(agentSlug);
  if (!agent) {
    const v: ParityViolation[] = [{ kind: "agent_tool_not_in_registry", agent_slug: agentSlug, tool: "(agent missing or assistant unset)" }];
    await emitGapAndBlock(runId, linkedTaskId, v);
    return { ok: false, violations: v, usable_tools: [] };
  }

  const [registry, perms] = await Promise.all([
    loadRegistryToolNames(),
    loadAssistantPermissions(agent.assistant_slug),
  ]);

  const violationsAll = findParityViolations(registry, [agent], perms);
  // Scope to THIS run: permission_for_unknown_tool rows are drift between the
  // assistant's grants and the static registry (widget_* / notes_* register
  // dynamically at dispatch, so they're always "unknown" here). That drift is
  // not a capability gap unless the agent actually claims the tool - without
  // this filter, ANY agent backed by an assistant that has widget grants
  // (e.g. 'general') is blocked at step 0 forever.
  const claimed = new Set(agent.tools);
  const violations = violationsAll.filter((v) => claimed.has(v.tool));
  if (violations.length > 0) {
    await emitGapAndBlock(runId, linkedTaskId, violations);
    return { ok: false, violations, usable_tools: [] };
  }

  // All listed tools are usable. Narrow the runner's toolNames to the
  // intersection of (agent.tools[], granted) - but since violations is
  // empty we already know they match.
  return { ok: true, violations: [], usable_tools: [...agent.tools] };
}

async function emitGapAndBlock(
  runId: string,
  linkedTaskId: string,
  violations: ParityViolation[],
): Promise<void> {
  const summary = `capability gap: ${violations.length} tool${violations.length === 1 ? "" : "s"} unavailable`;
  await setTaskBlocked(linkedTaskId, {
    reason: "capability_gap",
    summary,
    phase: "preflight",
    metadata: { run_id: runId, violations },
  });

  // Trust system surface - Chapter 30 already wired the
  // `trust_prompt_required` event end-to-end (Telegram `tr_*`
  // callbacks, Web prompt panel). This event re-uses that surface
  // with kind="capability_gap" + an options array the user picks from.
  broadcastEvent({
    type: "trust_prompt_required",
    task_id: linkedTaskId,
    data: {
      kind: "capability_gap",
      run_id: runId,
      violations,
      options: ["elevate_grant", "replan_without_tool", "abort"],
    },
    timestamp: new Date().toISOString(),
  });

  logEvent("warn", "agent", `Capability preflight blocked: ${summary}`, {
    taskId: runId,
    metadata: { violations: JSON.stringify(violations) },
  });
}
