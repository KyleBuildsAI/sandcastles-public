import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { syncSchedulesForWorkflow } from "../lib/workflows/schedule-sync.js";
import { syncWebhooksForWorkflow } from "../lib/workflows/webhook-sync.js";
import { syncChatTriggersForWorkflow } from "../lib/workflows/chat-trigger-sync.js";
import { syncFileTriggersForWorkflow } from "../lib/workflows/file-trigger-sync.js";
import { syncEventTriggersForWorkflow } from "../lib/workflows/event-trigger-sync.js";

const router = Router();

interface Workflow {
  id: string; name: string; slug: string; description: string | null;
  nodes: unknown; edges: unknown; project_id: string | null;
  enabled: boolean; archived: boolean; archived_at: string | null;
  created_at: string; updated_at: string;
}

interface WorkflowNode {
  id: string;
  type: "assistant" | "agent" | "tool" | "mcp" | "skill" | "trigger" | "output";
  position: { x: number; y: number };
  data: { label: string; entityId?: string; entitySlug?: string };
}

interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  animated?: boolean;
  style?: Record<string, unknown>;
}

const ALLOWED_TYPES = new Set(["assistant", "agent", "tool", "mcp", "skill", "trigger", "output"]);
// Practical-unlimited cap. The earlier 500-char limit blocked real
// long-form descriptions; this still prevents pathological abuse
// without constraining users.
const MAX_PROMPT_LENGTH = 50000;
const MAX_NODES = 30;

router.get("/v1/workflows", async (req, res) => {
  // ?archived=true shows the archived list; otherwise archived workflows
  // are hidden from the default view. Mirrors the conversations route.
  const showArchived = req.query.archived === "true";
  try {
    const result = await query<Workflow & { node_count: string; edge_count: string }>(
      `SELECT w.*, jsonb_array_length(w.nodes) AS node_count, jsonb_array_length(w.edges) AS edge_count
       FROM workflows w WHERE w.archived = $1 ORDER BY w.updated_at DESC`,
      [showArchived]
    );
    res.json({ workflows: result.rows.map((w) => ({ ...w, node_count: parseInt(w.node_count, 10), edge_count: parseInt(w.edge_count, 10) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Cross-workflow run list. MUST be registered before /v1/workflows/:idOrSlug
// so the literal "runs" segment isn't caught as a slug.
router.get("/v1/workflows/runs", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const triggeredBy = typeof req.query.triggered_by === "string" ? req.query.triggered_by : "";
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
  const limitRaw = typeof req.query.limit === "string" ? parseInt(req.query.limit, 10) : 50;
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
  const offsetRaw = typeof req.query.offset === "string" ? parseInt(req.query.offset, 10) : 0;
  const offset = Number.isFinite(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    if (status) { conditions.push(`r.status = $${idx++}`); params.push(status); }
    if (triggeredBy) { conditions.push(`r.triggered_by = $${idx++}`); params.push(triggeredBy); }
    if (search) { conditions.push(`(w.name ILIKE $${idx} OR w.slug ILIKE $${idx})`); params.push(`%${search}%`); idx++; }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    params.push(limit); const limitIdx = idx++;
    params.push(offset); const offsetIdx = idx++;

    const rows = await query(
      `SELECT r.id, r.workflow_id, r.status, r.triggered_by,
              r.started_at, r.completed_at, r.duration_ms, r.cost_usd,
              r.error_message,
              w.name AS workflow_name, w.slug AS workflow_slug
         FROM workflow_runs r
         JOIN workflows w ON w.id = r.workflow_id
         ${where}
         ORDER BY r.started_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params,
    );
    const counts = await query<{ status: string; n: string }>(
      `SELECT status, COUNT(*)::text AS n FROM workflow_runs GROUP BY status`,
    );
    const byStatus: Record<string, number> = {};
    for (const c of counts.rows) byStatus[c.status] = parseInt(c.n, 10);
    res.json({ runs: rows.rows, counts: byStatus });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/workflows/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query<Workflow>(`SELECT * FROM workflows WHERE ${col} = $1`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Workflow not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/workflows", async (req, res) => {
  const { name, slug, description, nodes, edges, project_id } = req.body as Partial<Workflow>;
  if (!name || !slug) { res.status(400).json({ error: "name and slug are required" }); return; }
  try {
    const result = await query<Workflow>(
      `INSERT INTO workflows (name, slug, description, nodes, edges, project_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [name, slug, description ?? null, JSON.stringify(nodes ?? []), JSON.stringify(edges ?? []), project_id ?? null]
    );
    await syncSchedulesForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncWebhooksForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncChatTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncFileTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncEventTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("duplicate") || msg.includes("unique")) { res.status(409).json({ error: "Workflow slug already exists" }); return; }
    res.status(500).json({ error: msg });
  }
});

router.put("/v1/workflows/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  const body = req.body as Partial<Workflow>;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];
    let idx = 1;

    if (body.name !== undefined) { sets.push(`name = $${idx++}`); params.push(body.name); }
    if (body.description !== undefined) { sets.push(`description = $${idx++}`); params.push(body.description); }
    if (body.nodes !== undefined) { sets.push(`nodes = $${idx++}`); params.push(JSON.stringify(body.nodes)); }
    if (body.edges !== undefined) { sets.push(`edges = $${idx++}`); params.push(JSON.stringify(body.edges)); }
    if (body.enabled !== undefined) { sets.push(`enabled = $${idx++}`); params.push(body.enabled); }
    // Archiving stamps archived_at; unarchiving clears it. The trigger-sync
    // calls below re-run afterward, so archiving also tears down any live
    // schedules/webhooks/subscriptions (they gate on !archived).
    if (body.archived !== undefined) {
      sets.push(`archived = $${idx++}`); params.push(body.archived);
      sets.push(`archived_at = $${idx++}`); params.push(body.archived ? new Date() : null);
    }

    params.push(param);
    const result = await query<Workflow>(
      `UPDATE workflows SET ${sets.join(", ")} WHERE ${col} = $${idx} RETURNING *`, params
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Workflow not found" }); return; }
    await syncSchedulesForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncWebhooksForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncChatTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncFileTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    await syncEventTriggersForWorkflow(result.rows[0].id).catch(() => undefined);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/workflows/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query(`DELETE FROM workflows WHERE ${col} = $1 RETURNING id`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Workflow not found" }); return; }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ===== AI Generate =====

const WORKFLOW_SYSTEM_PROMPT = `You are a workflow architect for SandCastles. Given a natural-language description of a process, you produce a JSON workflow graph that fits the SandCastles palette.

NODE TYPES (use ONLY these - no others):
  trigger   - entry point. Exactly ONE per workflow. No inputs, one output.
  output    - terminal node. No outputs, one input. Use one or more to mark results.
  assistant - a SandCastles assistant. Pick by slug from the registry below.
  agent     - a SandCastles autonomous agent. Pick by slug from the registry below.
  tool      - a SandCastles tool. Pick by slug from the registry below.
  mcp       - an MCP server. Pick by slug from the registry below.
  skill     - a SandCastles skill. Pick by slug from the registry below.

RULES:
1. Output a SINGLE JSON object with exactly two keys: "nodes" and "edges". No markdown, no commentary, no code fences.
2. Every workflow MUST start with one trigger node and end with at least one output node.
3. Every non-trigger node must have at least one inbound edge. Every non-output node must have at least one outbound edge.
4. For assistant/agent/tool/mcp/skill nodes, only use entitySlug values present in the registry below. If the description doesn't match anything in the registry, prefer trigger → tool → output with a generic label.
5. Max 30 nodes total. Keep it as small as the description allows.
6. Position nodes left-to-right by execution order. Use x = 100 + (column * 220) and y = 100 + (row * 120). Branching pipelines may use multiple rows.
7. Edge ids must be unique strings. Source/target must reference existing node ids.

NODE SHAPE (exact):
  { "id": "<unique-string>", "type": "<nodeType>", "position": { "x": <number>, "y": <number> },
    "data": { "label": "<display label>", "entitySlug": "<slug if applicable>" } }

EDGE SHAPE (exact):
  { "id": "e-<n>", "source": "<node-id>", "target": "<node-id>", "animated": true }

Return ONLY the JSON object. No prose.`;

interface RegistryRow { slug: string; name: string }

async function loadRegistry(): Promise<{ assistants: RegistryRow[]; agents: RegistryRow[]; tools: RegistryRow[]; mcps: RegistryRow[]; skills: RegistryRow[] }> {
  const safeQuery = async (sql: string): Promise<RegistryRow[]> => {
    try { const r = await query<RegistryRow>(sql); return r.rows; } catch { return []; }
  };
  const [assistants, agents, tools, mcps, skills] = await Promise.all([
    safeQuery("SELECT slug, name FROM assistants WHERE enabled = true ORDER BY name LIMIT 50"),
    safeQuery("SELECT slug, name FROM agents ORDER BY name LIMIT 50"),
    safeQuery("SELECT slug, name FROM tools WHERE enabled = true ORDER BY name LIMIT 50"),
    safeQuery("SELECT slug, name FROM mcp_servers ORDER BY name LIMIT 50"),
    safeQuery("SELECT slug, name FROM skills WHERE enabled = true ORDER BY name LIMIT 50"),
  ]);
  return { assistants, agents, tools, mcps, skills };
}

function formatRegistry(reg: Awaited<ReturnType<typeof loadRegistry>>): string {
  const fmt = (label: string, rows: RegistryRow[]): string => {
    if (rows.length === 0) return `${label}: (none registered)`;
    return `${label}:\n${rows.map((r) => `  - slug: ${r.slug}  (${r.name})`).join("\n")}`;
  };
  return [
    fmt("ASSISTANTS", reg.assistants),
    fmt("AGENTS", reg.agents),
    fmt("TOOLS", reg.tools),
    fmt("MCP SERVERS", reg.mcps),
    fmt("SKILLS", reg.skills),
  ].join("\n\n");
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

function validateGraph(parsed: unknown): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } {
  if (!parsed || typeof parsed !== "object") throw new Error("Generated output is not an object");
  const obj = parsed as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(obj.nodes)) throw new Error("Generated output missing 'nodes' array");
  if (!Array.isArray(obj.edges)) throw new Error("Generated output missing 'edges' array");
  if (obj.nodes.length === 0) throw new Error("Generated workflow has zero nodes");
  if (obj.nodes.length > MAX_NODES) throw new Error(`Generated workflow exceeds ${MAX_NODES} nodes`);

  const nodeIds = new Set<string>();
  const nodes: WorkflowNode[] = obj.nodes.map((n, i) => {
    const node = n as Partial<WorkflowNode> & { data?: Partial<WorkflowNode["data"]> };
    if (!node.id || typeof node.id !== "string") throw new Error(`Node ${i} missing id`);
    if (nodeIds.has(node.id)) throw new Error(`Duplicate node id: ${node.id}`);
    nodeIds.add(node.id);
    if (!node.type || !ALLOWED_TYPES.has(node.type)) throw new Error(`Node ${node.id} has invalid type: ${node.type}`);
    const pos = node.position ?? { x: 0, y: 0 };
    return {
      id: node.id,
      type: node.type as WorkflowNode["type"],
      position: { x: Number(pos.x) || 0, y: Number(pos.y) || 0 },
      data: {
        label: typeof node.data?.label === "string" ? node.data.label : node.type,
        entitySlug: typeof node.data?.entitySlug === "string" ? node.data.entitySlug : undefined,
      },
    };
  });

  const edges: WorkflowEdge[] = obj.edges.map((e, i) => {
    const edge = e as Partial<WorkflowEdge>;
    if (!edge.source || !edge.target) throw new Error(`Edge ${i} missing source or target`);
    if (!nodeIds.has(edge.source)) throw new Error(`Edge ${i} references unknown source: ${edge.source}`);
    if (!nodeIds.has(edge.target)) throw new Error(`Edge ${i} references unknown target: ${edge.target}`);
    return {
      id: edge.id ?? `e-${i}`,
      source: edge.source,
      target: edge.target,
      animated: true,
      style: { stroke: "#3b82f6", strokeWidth: 2 },
    };
  });

  const triggers = nodes.filter((n) => n.type === "trigger");
  if (triggers.length === 0) throw new Error("Generated workflow has no trigger node");
  const outputs = nodes.filter((n) => n.type === "output");
  if (outputs.length === 0) throw new Error("Generated workflow has no output node");

  return { nodes, edges };
}

const WORKFLOW_DEFAULT_MODEL = "claude-sonnet-4-6";

router.post("/v1/workflows/generate", async (req, res) => {
  const { description, retry, model: modelOverride } = req.body as {
    description?: string; retry?: boolean; model?: string
  };
  if (!description || typeof description !== "string" || description.trim().length === 0) {
    res.status(400).json({ error: "description is required" });
    return;
  }
  if (description.length > MAX_PROMPT_LENGTH) {
    res.status(400).json({ error: `description too long (max ${MAX_PROMPT_LENGTH} chars)` });
    return;
  }

  // Centralized health-aware guard (lib/model-validation). Rejects
  // unknown / disabled / failed-health models before the LLM call.
  let modelToUse = WORKFLOW_DEFAULT_MODEL;
  if (modelOverride && typeof modelOverride === "string" && modelOverride !== WORKFLOW_DEFAULT_MODEL) {
    const { validateModelForExecution } = await import("../lib/model-validation.js");
    const v = await validateModelForExecution(modelOverride);
    if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
    modelToUse = modelOverride;
  }

  try {
    const registry = await loadRegistry();
    const registryBlock = formatRegistry(registry);

    const { chatCompletion } = await import("../lib/llm.js");
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: WORKFLOW_SYSTEM_PROMPT },
      { role: "system", content: `REGISTRY (use these slugs only):\n\n${registryBlock}` },
      { role: "user", content: description.trim() },
    ];
    if (retry) {
      messages.push({
        role: "user",
        content: "The previous JSON output failed validation. Generate again, paying close attention to the rules and shapes.",
      });
    }

    const response = await chatCompletion(
      messages,
      modelToUse,
      { costContext: "workflow-generate", maxTokens: 4096, temperature: 0.2 }
    );

    const jsonText = extractJson(response.content);
    let parsed: unknown;
    try { parsed = JSON.parse(jsonText); }
    catch (err) { throw new Error(`LLM output not valid JSON: ${err instanceof Error ? err.message : err}`); }

    const graph = validateGraph(parsed);
    res.json({
      nodes: graph.nodes,
      edges: graph.edges,
      cost_usd: response.cost_usd,
      tokens: { input: response.input_tokens, output: response.output_tokens },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Execution ───────────────────────────────────────────────────────

// POST /v1/workflows/test-node - run one node in isolation.
//
// Used by the inspector's "Test this node" button. Body is the in-flight
// node spec (NOT yet persisted), an optional sample input, and an
// optional payload that templates resolve against. Side effects depend
// on the node - `tool` calls go through `executeTool` and so they DO
// log to `tool_executions`; `assistant` calls bill to `cost_log`.
// Trigger / wait / transform / condition are pure.
router.post("/v1/workflows/test-node", async (req, res) => {
  const body = (req.body ?? {}) as {
    node?: { id?: string; type?: string; data?: Record<string, unknown> };
    input?: unknown;
    payload?: Record<string, unknown>;
  };
  if (!body.node || typeof body.node !== "object" || typeof body.node.type !== "string") {
    res.status(400).json({ ok: false, error: "node.type is required" });
    return;
  }
  const node = {
    id: body.node.id ?? "test",
    type: body.node.type,
    data: body.node.data ?? {},
  };
  const input = body.input ?? {};
  const payload = (body.payload && typeof body.payload === "object") ? body.payload : {};

  try {
    const { runNodeStandalone } = await import("../lib/workflows/executor.js");
    const r = await runNodeStandalone(node, input, payload);
    res.json({ ok: true, output: r.output, duration_ms: r.durationMs });
  } catch (err) {
    res.status(200).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/workflows/:idOrSlug/execute", async (req, res) => {
  const param = req.params.idOrSlug;
  const body = (req.body ?? {}) as { payload?: unknown };
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const wf = await query<{ id: string }>(`SELECT id FROM workflows WHERE ${col} = $1`, [param]);
    if (wf.rows.length === 0) { res.status(404).json({ error: "Workflow not found" }); return; }
    const { executeWorkflow } = await import("../lib/workflows/executor.js");
    // Run synchronously - single-user LAN, max 5 min budget, max $5
    // cost cap. The frontend will poll the run row for progress; for
    // very long workflows we'd want a background worker, but that's
    // an explicit future scope.
    const payload = (body.payload && typeof body.payload === "object") ? body.payload as Record<string, unknown> : {};
    const result = await executeWorkflow(wf.rows[0].id, payload, "manual");
    // 'paused' is an intentional in-progress state, not an error -
    // return 200 so the frontend's mutation resolves cleanly and the
    // run-detail polling picks up the paused state.
    res.status(result.status === "failed" ? 500 : 200).json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/workflows/runs/:runId", async (req, res) => {
  if (!UUID_REGEX.test(req.params.runId)) { res.status(400).json({ error: "Invalid run id" }); return; }
  try {
    const r = await query<{
      id: string; workflow_id: string; status: string; payload: unknown; output: unknown;
      error_message: string | null; started_at: Date; completed_at: Date | null;
      duration_ms: number | null; cost_usd: string;
    }>(`SELECT * FROM workflow_runs WHERE id = $1`, [req.params.runId]);
    if (r.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }
    const nodes = await query(
      `SELECT id, node_id, node_type, node_subtype, status, input_payload, output_payload,
              error_message, started_at, completed_at, duration_ms
         FROM workflow_node_runs
        WHERE run_id = $1
        ORDER BY started_at ASC NULLS LAST`,
      [req.params.runId],
    );
    res.json({ run: r.rows[0], nodes: nodes.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Checkpoint rollup for the run. Dashboard polls this every 2s while
// the run is paused so the CheckpointNode card can paint its
// awaiting/resumed state and surface the upstream snapshot.
router.get("/v1/workflows/runs/:runId/checkpoints", async (req, res) => {
  if (!UUID_REGEX.test(req.params.runId)) { res.status(400).json({ error: "Invalid run id" }); return; }
  try {
    const exists = await query<{ id: string }>(`SELECT id FROM workflow_runs WHERE id = $1`, [req.params.runId]);
    if (exists.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }
    const r = await query(
      `SELECT id, checkpoint_node_id, status, upstream_snapshot,
              paused_at, resumed_at, resumed_by
         FROM workflow_run_checkpoints
        WHERE run_id = $1
        ORDER BY paused_at`,
      [req.params.runId],
    );
    res.json({ checkpoints: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Resume a paused run from a specific checkpoint. Synchronous: the
// HTTP request blocks for the entire downstream tail (mirrors the
// /execute pattern). 404 = no checkpoint row exists for this
// (run, checkpoint_node_id). 409 = row exists but already resumed
// (or run is no longer 'paused'). Re-pausing downstream returns 200
// with status='paused'; the frontend's mutation resolves and polling
// continues to surface the new awaiting checkpoint.
router.post("/v1/workflows/runs/:runId/checkpoints/:checkpointNodeId/resume", async (req, res) => {
  if (!UUID_REGEX.test(req.params.runId)) { res.status(400).json({ error: "Invalid run id" }); return; }
  try {
    // resumed_by: prefer a JWT-derived id when middleware has populated
    // req.user; fall back to 'system'. Defensive cast - auth shape
    // varies across routes in this codebase.
    const reqUser = (req as { user?: { id?: string; sub?: string; email?: string } }).user;
    const resumedBy = reqUser?.email ?? reqUser?.id ?? reqUser?.sub ?? "system";
    const { resumeWorkflow, ResumeError } = await import("../lib/workflows/executor.js");
    try {
      const result = await resumeWorkflow(req.params.runId, req.params.checkpointNodeId, resumedBy);
      res.status(result.status === "failed" ? 500 : 200).json(result);
    } catch (e) {
      if (e instanceof ResumeError) {
        if (e.code === "not_found") { res.status(404).json({ error: e.message }); return; }
        res.status(409).json({ error: e.message });
        return;
      }
      throw e;
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Retry a single failed group instance. Synchronous: the HTTP request
// blocks for the per-instance subgraph runtime (mirrors /execute and
// /resume). 404 = no row OR run/instance pair mismatch; 409 = row
// exists but its status is not 'failed' (only failed instances are
// retryable this round).
//
// Returns { instance: <updated row>, groupOutput: <re-aggregated array> }.
// Run-level workflow_runs.status is preserved across retry.
router.post("/v1/workflows/runs/:runId/instances/:instanceId/retry", async (req, res) => {
  if (!UUID_REGEX.test(req.params.runId)) { res.status(400).json({ error: "Invalid run id" }); return; }
  if (!UUID_REGEX.test(req.params.instanceId)) { res.status(400).json({ error: "Invalid instance id" }); return; }
  try {
    const reqUser = (req as { user?: { id?: string; sub?: string; email?: string } }).user;
    const retriedBy = reqUser?.email ?? reqUser?.id ?? reqUser?.sub ?? "system";
    const { retryInstance, RetryError } = await import("../lib/workflows/executor.js");
    try {
      const result = await retryInstance(req.params.runId, req.params.instanceId, retriedBy);
      res.json(result);
    } catch (e) {
      if (e instanceof RetryError) {
        if (e.code === "not_found") { res.status(404).json({ error: e.message }); return; }
        res.status(409).json({ error: e.message });
        return;
      }
      throw e;
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Per-instance fan-out trace for group nodes in this run. The
// dashboard polls this while any instance is pending|running so the
// GroupNode card can paint a live row per array element. Ordered by
// (group_node_id, instance_index) so the dashboard can group by
// group_node_id without an extra sort.
router.get("/v1/workflows/runs/:runId/instances", async (req, res) => {
  if (!UUID_REGEX.test(req.params.runId)) { res.status(400).json({ error: "Invalid run id" }); return; }
  try {
    const exists = await query<{ id: string }>(`SELECT id FROM workflow_runs WHERE id = $1`, [req.params.runId]);
    if (exists.rows.length === 0) { res.status(404).json({ error: "Run not found" }); return; }
    const r = await query(
      `SELECT id, group_node_id, instance_index, status, input, output, error,
              started_at, completed_at
         FROM workflow_run_instances
        WHERE run_id = $1
        ORDER BY group_node_id, instance_index`,
      [req.params.runId],
    );
    res.json({ instances: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/workflows/:idOrSlug/runs", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const wf = await query<{ id: string }>(`SELECT id FROM workflows WHERE ${col} = $1`, [param]);
    if (wf.rows.length === 0) { res.status(404).json({ error: "Workflow not found" }); return; }
    const r = await query(
      `SELECT id, status, started_at, completed_at, duration_ms, cost_usd, error_message, triggered_by
         FROM workflow_runs WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 50`,
      [wf.rows[0].id],
    );
    res.json({ runs: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// D3 - manual trigger for the orphaned-sandbox sweep. Synchronous: the
// HTTP request blocks for the sweep's duration (single JOIN query +
// per-row rm). Acceptable today (~0 orphans on disk); if sweeps grow to
// thousands of dirs, switch to async/background pattern.
router.post("/v1/workflows/sandbox/sweep", async (_req, res) => {
  try {
    const { sweepOrphanedSandboxes } = await import("../lib/workflows/sandbox-sweep.js");
    const result = await sweepOrphanedSandboxes();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
