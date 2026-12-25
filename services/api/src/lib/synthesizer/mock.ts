/**
 * Synthesizer mock-execute - pure topology + slug-resolution validation
 * with NO side effects. Walks the proposed graph and reports every
 * problem the executor would hit at run time, without dispatching any
 * tools, calling any LLMs, or persisting anything.
 *
 * The synthesizer agent calls this BEFORE submitting a draft so that
 * the approval gate can show "mock-execution: passed" or surface the
 * specific node + reason if it would have failed.
 *
 * Checks performed:
 *   1. Exactly one trigger node (warn on > 1, error on 0)
 *   2. At least one output node (warn on 0)
 *   3. No cycles (topological sort completes)
 *   4. Every non-trigger node has at least one inbound edge
 *   5. Every non-output node has at least one outbound edge
 *   6. Every entitySlug referenced by an assistant/agent/tool/mcp/skill/
 *      model node resolves to a live, enabled row in the corresponding
 *      table. (This is the most common synthesizer failure - the LLM
 *      hallucinates a slug.)
 *   7. Every condition node has both true + false outbound edges
 *   8. Every loop node has a positive max_iterations cap
 *
 * Returns a structured pass/fail with per-issue details. The agent can
 * iterate (regenerate, fix the offending nodes) before submitting.
 */
import { query } from "../db.js";

export interface MockNode {
  id: string;
  type: string;
  data?: Record<string, unknown>;
}
export interface MockEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
}

export interface MockIssue {
  severity: "error" | "warning";
  node_id?: string;
  message: string;
}

export interface MockResult {
  passed: boolean;
  errors: MockIssue[];
  warnings: MockIssue[];
  /** Slugs the graph references but the live DB doesn't recognize.
   *  Synthesizer routes these into the gap report. */
  unresolved_slugs: Array<{ kind: string; slug: string; node_id: string }>;
}

const ENTITY_BY_TYPE: Record<string, { table: string; enabled_filter: boolean }> = {
  assistant: { table: "assistants",   enabled_filter: true },
  agent:     { table: "agents",       enabled_filter: true },
  tool:      { table: "tools",        enabled_filter: true },
  mcp:       { table: "mcp_servers",  enabled_filter: true },
  skill:     { table: "skills",       enabled_filter: true },
  model:     { table: "model_registry", enabled_filter: true },
};

export async function mockExecuteWorkflow(nodes: MockNode[], edges: MockEdge[]): Promise<MockResult> {
  const errors: MockIssue[] = [];
  const warnings: MockIssue[] = [];
  const unresolved_slugs: MockResult["unresolved_slugs"] = [];

  // 1 + 2: trigger + output presence
  const triggers = nodes.filter((n) => n.type === "trigger");
  const outputs  = nodes.filter((n) => n.type === "output" || n.type === "workflowOutput");
  if (triggers.length === 0) errors.push({ severity: "error", message: "No trigger node - workflow has no entry point" });
  if (triggers.length > 1)   warnings.push({ severity: "warning", message: `${triggers.length} trigger nodes - only one fires per run` });
  if (outputs.length === 0)  warnings.push({ severity: "warning", message: "No output node - the run result will be the last executed node's output" });

  // 3: cycle check via Kahn's
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) { inDeg.set(n.id, 0); adj.set(n.id, []); }
  for (const e of edges) {
    if (!inDeg.has(e.source) || !inDeg.has(e.target)) continue;
    inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);
    adj.get(e.source)!.push(e.target);
  }
  const q: string[] = [];
  for (const [id, d] of inDeg) if (d === 0) q.push(id);
  let visited = 0;
  while (q.length > 0) {
    const id = q.shift()!;
    visited++;
    for (const next of adj.get(id) ?? []) {
      const nd = (inDeg.get(next) ?? 0) - 1;
      inDeg.set(next, nd);
      if (nd === 0) q.push(next);
    }
  }
  if (visited < nodes.length) errors.push({ severity: "error", message: "Cycle detected - graph cannot be topologically ordered" });

  // 4 + 5: connectivity
  for (const n of nodes) {
    const isEntry = n.type === "trigger" || (n.type === "io" && (n.data as { subtype?: string } | undefined)?.subtype === "webhook");
    const isExit  = n.type === "output" || n.type === "workflowOutput";
    const inCount  = edges.filter((e) => e.target === n.id).length;
    const outCount = edges.filter((e) => e.source === n.id).length;
    if (!isEntry && inCount === 0)  errors.push({ severity: "error", node_id: n.id, message: `${n.id}: no inbound edge - node will never run` });
    if (!isExit  && outCount === 0) warnings.push({ severity: "warning", node_id: n.id, message: `${n.id}: no outbound edge - output goes nowhere` });
  }

  // 6: slug resolution (the hottest synthesizer failure)
  for (const n of nodes) {
    const ent = ENTITY_BY_TYPE[n.type];
    if (!ent) continue;
    const slug = (n.data as { entitySlug?: string } | undefined)?.entitySlug;
    if (!slug) {
      errors.push({ severity: "error", node_id: n.id, message: `${n.id} (${n.type}): missing entitySlug` });
      continue;
    }
    // Pick the right id column. tools + mcp_servers use `name`; everything
    // else uses `slug`. model_registry uses `name`.
    const idCol = (n.type === "tool" || n.type === "mcp" || n.type === "model") ? "name" : "slug";
    try {
      const enabledClause = ent.enabled_filter ? "AND enabled = true" : "";
      const r = await query<{ id: string }>(
        `SELECT id FROM ${ent.table} WHERE ${idCol} = $1 ${enabledClause} LIMIT 1`,
        [slug],
      );
      if (r.rows.length === 0) {
        errors.push({ severity: "error", node_id: n.id, message: `${n.id} (${n.type}): slug "${slug}" not found in ${ent.table} (or not enabled)` });
        unresolved_slugs.push({ kind: n.type, slug, node_id: n.id });
      }
    } catch (err) {
      errors.push({ severity: "error", node_id: n.id, message: `${n.id} (${n.type}): slug-resolution error - ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  // 7: condition both branches connected
  for (const n of nodes) {
    if (n.type !== "logic") continue;
    const subtype = (n.data as { subtype?: string } | undefined)?.subtype;
    if (subtype === "condition") {
      const t = edges.some((e) => e.source === n.id && e.sourceHandle === "true");
      const f = edges.some((e) => e.source === n.id && e.sourceHandle === "false");
      if (!t) errors.push({ severity: "error", node_id: n.id, message: `${n.id}: condition node missing TRUE-branch edge` });
      if (!f) errors.push({ severity: "error", node_id: n.id, message: `${n.id}: condition node missing FALSE-branch edge` });
    }
    if (subtype === "loop") {
      const cap = Number((n.data as { max_iterations?: unknown } | undefined)?.max_iterations);
      if (!cap || cap < 1) errors.push({ severity: "error", node_id: n.id, message: `${n.id}: loop node needs a positive max_iterations cap` });
    }
  }

  return { passed: errors.length === 0, errors, warnings, unresolved_slugs };
}
