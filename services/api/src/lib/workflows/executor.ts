/**
 * Workflow executor - synchronous DAG walker.
 *
 * Walk the graph topologically. Each node receives the merged
 * outputs of its incoming edges as its `input` and produces an
 * `output` that downstream nodes can reference via {{var}}
 * templating against the run's context map (keyed by node id).
 *
 * Per-node dispatch:
 *   trigger        passthrough - emits the run's initial payload
 *   output         capture - last value flowing in becomes the run's output
 *   assistant      /v1/chat-equivalent (chatCompletion + assistant slug)
 *   agent          deferred - too long-running for sync exec; returns
 *                  a skipped status with a hint
 *   tool           executeTool with the bound tool name + config
 *   mcp            same path as tool (server-routed)
 *   skill          skillLoad → run instructions through chatCompletion
 *   logic:condition  evaluate JS expression; mark non-taken branch skipped
 *   logic:loop       NOT YET - marks failed (explicit limitation, see comment)
 *   logic:wait       sleep N seconds (capped at 60)
 *   io:http        fetch
 *   io:postgres    postgres_query path
 *   io:transform   sandboxed JS expression
 *   io:webhook     trigger-source - skipped during normal execute
 *
 * Single-user LAN scope: no queue, no worker pool. Long-running
 * agent runs would exceed the executor's runtime budget; deferring
 * them is the honest call.
 *
 * Cost cap: bail at $5 (matching agents.max_cost_usd default).
 * Timeout: 5 min per run.
 */
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { executeTool } from "../tools/registry.js";
import { sendTelegramNotification } from "../telegram-notify.js";
import { sendPushNotification } from "../push.js";
import { sendDiscordMessage } from "../discord.js";
import { sendEmailFromWorkflow } from "../tools/email.js";
import { publishAlert } from "../kairos/publish.js";
import { executeCode } from "../tools/code-execute.js";
import { logEvent } from "../observability/logger.js";
import { createRunSandbox, cleanupRunSandbox, getRunSandboxPath } from "./sandbox.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getCoreMemory, setCoreMemory, deleteCoreMemory } from "../memory/core-memory.js";
import { getRelevantFacts } from "../memory/fact-search.js";
import { generateImage } from "../images/generate.js";
import {
  generateDocx, generateXlsx, generatePdf,
  generateText, generateMarkdown, generateHtml,
  generateCsv, generateJson, generateYaml, generateXml,
  generateZip,
  coerceToTabular, applyColumnMapping,
  detectMediaSource, isPassthroughExtension,
  MIME_BY_EXT,
  type GenerateResult, type ZipEntry,
} from "../files/generators.js";

const MAX_RUN_MS = 5 * 60 * 1000;
const MAX_COST_USD = 5;
const MAX_WAIT_S = 60;

interface GraphNode {
  id: string;
  type: string;
  data?: Record<string, unknown>;
  /** Set on child nodes nested inside a group. The group's runtime
   *  fan-out (case "group") needs to find its children by parentId. */
  parentId?: string;
}
interface GraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}
interface Workflow {
  id: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface RunContext {
  runId: string;
  workflowId: string;
  /** Map of node_id → output value. Templates resolve against this. */
  outputs: Record<string, unknown>;
  /** Initial payload passed in by the caller (POST body). */
  payload: Record<string, unknown>;
  startedAt: number;
  cost: number;
  /** Full graph access. Group fan-out needs to find its children
   *  (parentId === group.id) and the edges between them. Existing
   *  cases ignore these fields. */
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Per-run sandbox directory absolute path (Prompt B.1). Populated
   *  by executeWorkflow + hydrateRunContext from getRunSandboxPath().
   *  case "file" resolves user-supplied relative paths against this.
   *  Created on run start, removed at the terminal-state hook in
   *  walkAndFinalize. */
  sandboxPath: string;
}

export interface ExecuteResult {
  runId: string;
  status: "succeeded" | "failed" | "paused";
  output: unknown;
  error: string | null;
  durationMs: number;
}

/** Thrown by resumeWorkflow with a discriminator the route handler
 *  maps to HTTP 404 (no matching checkpoint or run) or 409 (state
 *  conflict - checkpoint already resumed, run not paused). */
export class ResumeError extends Error {
  code: "not_found" | "conflict";
  constructor(code: "not_found" | "conflict", message: string) {
    super(message);
    this.code = code;
    this.name = "ResumeError";
  }
}

/** Thrown by retryInstance. Same shape as ResumeError but distinct
 *  class so route handlers can dispatch on origin. 404 = no matching
 *  instance row; 409 = status not 'failed' (only failed instances
 *  are retryable this round). */
export class RetryError extends Error {
  code: "not_found" | "conflict";
  constructor(code: "not_found" | "conflict", message: string) {
    super(message);
    this.code = code;
    this.name = "RetryError";
  }
}

type TriggeredBy = "manual" | "webhook" | "cron" | "agent" | "test" | "chat_message" | "file_uploaded" | "project_event";

export async function executeWorkflow(
  workflowId: string,
  payload: Record<string, unknown>,
  triggeredBy: TriggeredBy = "manual",
  parentRunId: string | null = null,
): Promise<ExecuteResult> {
  // Load the workflow spec.
  const wfRows = await query<{ id: string; nodes: unknown; edges: unknown }>(
    `SELECT id, nodes, edges FROM workflows WHERE id = $1 AND enabled = true`,
    [workflowId],
  );
  if (wfRows.rows.length === 0) {
    throw new Error("Workflow not found or disabled");
  }
  const wf: Workflow = {
    id: wfRows.rows[0].id,
    nodes: Array.isArray(wfRows.rows[0].nodes) ? (wfRows.rows[0].nodes as GraphNode[]) : [],
    edges: Array.isArray(wfRows.rows[0].edges) ? (wfRows.rows[0].edges as GraphEdge[]) : [],
  };

  // Open the run row. parent_run_id is set when this is a child run
  // spawned by a workflow_invoke node; null for top-level invocations.
  const r = await query<{ id: string }>(
    `INSERT INTO workflow_runs (workflow_id, triggered_by, payload, parent_run_id)
          VALUES ($1, $2, $3, $4) RETURNING id`,
    [wf.id, triggeredBy, JSON.stringify(payload), parentRunId],
  );
  const runId = r.rows[0].id;
  // Per-run sandbox dir (Prompt B.1). Created here, removed at the
  // terminal-state hook in walkAndFinalize. case "file" reads from
  // ctx.sandboxPath for path resolution.
  const sandboxPath = await createRunSandbox(runId);
  const ctx: RunContext = {
    runId, workflowId: wf.id,
    outputs: {}, payload,
    startedAt: Date.now(),
    cost: 0,
    nodes: wf.nodes,
    edges: wf.edges,
    sandboxPath,
  };

  return walkAndFinalize(wf, ctx, runId, triggeredBy, new Set<string>());
}

/** Compute the nesting depth of a run by walking up parent_run_id via
 *  recursive CTE. Returns 1 for root-level runs (no parent), 2 for
 *  first-level children, etc. Single-query operation; the partial
 *  index idx_workflow_runs_parent makes the upward walk cheap. */
async function getRunDepth(runId: string): Promise<number> {
  const r = await query<{ max_level: number }>(
    `WITH RECURSIVE depth(id, parent_run_id, level) AS (
       SELECT id, parent_run_id, 1 FROM workflow_runs WHERE id = $1
       UNION ALL
       SELECT wr.id, wr.parent_run_id, depth.level + 1
         FROM workflow_runs wr JOIN depth ON wr.id = depth.parent_run_id
     )
     SELECT COALESCE(MAX(level), 1)::int AS max_level FROM depth`,
    [runId],
  );
  return r.rows[0]?.max_level ?? 1;
}

/**
 * Loads a run + its workflow + a hydrated RunContext suitable for
 * downstream-only execution. Used by both resumeWorkflow (after a
 * checkpoint) and retryInstance (re-running a failed group instance).
 *
 * Hydration:
 *   - workflow_node_runs.status='succeeded' rows → ctx.outputs[node_id] = output_payload
 *   - workflow_run_instances rollup → ctx.outputs[group_node_id] = [exit_0, exit_1, ...]
 *     (per the Prompt 02 contract: aggregated array, null at failed indices)
 *
 * Wallclock resets fresh - MAX_RUN_MS applies to active execution,
 * not real time since the original pass. Cost carries forward from
 * workflow_runs.cost_usd so the cap can't be evaded by repeated
 * pause/resume or retry cycles.
 *
 * Throws ResumeError("not_found", ...) if the run or workflow row is
 * missing. Does NOT mutate workflow_runs.status - callers do that
 * (resume → 'running'; retry → no change).
 */
export async function hydrateRunContext(runId: string): Promise<{
  wf: Workflow;
  ctx: RunContext;
  triggeredBy: TriggeredBy;
}> {
  const runRow = await query<{
    id: string; workflow_id: string; status: string;
    payload: unknown; cost_usd: string; triggered_by: string;
  }>(
    `SELECT id, workflow_id, status, payload, cost_usd, triggered_by
       FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  if (runRow.rows.length === 0) throw new ResumeError("not_found", "Run not found");

  const wfRow = await query<{ id: string; nodes: unknown; edges: unknown }>(
    `SELECT id, nodes, edges FROM workflows WHERE id = $1`,
    [runRow.rows[0].workflow_id],
  );
  if (wfRow.rows.length === 0) {
    throw new ResumeError("not_found", "Workflow not found (deleted since the run started)");
  }
  const wf: Workflow = {
    id: wfRow.rows[0].id,
    nodes: Array.isArray(wfRow.rows[0].nodes) ? (wfRow.rows[0].nodes as GraphNode[]) : [],
    edges: Array.isArray(wfRow.rows[0].edges) ? (wfRow.rows[0].edges as GraphEdge[]) : [],
  };

  const outputs: Record<string, unknown> = {};
  const completedRows = await query<{ node_id: string; output_payload: unknown }>(
    `SELECT node_id, output_payload FROM workflow_node_runs
      WHERE run_id = $1 AND status = 'succeeded'`,
    [runId],
  );
  for (const row of completedRows.rows) outputs[row.node_id] = row.output_payload;

  const instRows = await query<{ group_node_id: string; instance_index: number; status: string; output: unknown }>(
    `SELECT group_node_id, instance_index, status, output
       FROM workflow_run_instances
      WHERE run_id = $1
      ORDER BY group_node_id, instance_index`,
    [runId],
  );
  const byGroup: Record<string, Array<{ instance_index: number; status: string; output: unknown }>> = {};
  for (const row of instRows.rows) (byGroup[row.group_node_id] ??= []).push(row);
  for (const [groupId, rows] of Object.entries(byGroup)) {
    rows.sort((a, b) => a.instance_index - b.instance_index);
    outputs[groupId] = rows.map((r) => (r.status === "succeeded" ? r.output : null));
  }

  const payload = (typeof runRow.rows[0].payload === "object" && runRow.rows[0].payload !== null)
    ? (runRow.rows[0].payload as Record<string, unknown>)
    : {};
  const ctx: RunContext = {
    runId,
    workflowId: wf.id,
    outputs,
    payload,
    startedAt: Date.now(),
    cost: parseFloat(runRow.rows[0].cost_usd) || 0,
    nodes: wf.nodes,
    edges: wf.edges,
    // Resume path: the sandbox already exists from the original run
    // start (paused runs are NOT cleaned up; see walkAndFinalize else
    // branch). getRunSandboxPath is a pure path helper - no fs touch.
    sandboxPath: getRunSandboxPath(runId),
  };

  return { wf, ctx, triggeredBy: runRow.rows[0].triggered_by as TriggeredBy };
}

/**
 * Resume a paused run from a specific checkpoint. Synchronous: the
 * caller's HTTP request blocks for the full downstream tail, exactly
 * like the initial /execute call. No BullMQ, no queue indirection.
 *
 * Hydration shared with retryInstance via hydrateRunContext.
 *
 * Walks topoSort with `alreadyCompleted` pre-seeded into the walker's
 * skip set so already-run nodes don't re-execute. The checkpoint
 * itself is in alreadyCompleted (its node-run row was persisted with
 * status='succeeded' and output=snapshot at pause time), so the
 * walker passes through it and downstream nodes pick up the snapshot
 * via ctx.outputs.
 */
export async function resumeWorkflow(
  runId: string,
  fromCheckpointNodeId: string,
  resumedBy: string,
): Promise<ExecuteResult> {
  // Run-state precondition specific to resume.
  const runStatusRow = await query<{ status: string }>(
    `SELECT status FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  if (runStatusRow.rows.length === 0) throw new ResumeError("not_found", "Run not found");
  if (runStatusRow.rows[0].status !== "paused") {
    throw new ResumeError("conflict", `Run is not paused (status=${runStatusRow.rows[0].status})`);
  }

  // Validate the checkpoint state. Distinguish 404 (no row at all)
  // from 409 (row exists but already resumed/cancelled).
  const cpAwaiting = await query<{ id: string; upstream_snapshot: unknown }>(
    `SELECT id, upstream_snapshot
       FROM workflow_run_checkpoints
      WHERE run_id = $1 AND checkpoint_node_id = $2 AND status = 'awaiting'`,
    [runId, fromCheckpointNodeId],
  );
  if (cpAwaiting.rows.length === 0) {
    const any = await query<{ id: string; status: string }>(
      `SELECT id, status FROM workflow_run_checkpoints
        WHERE run_id = $1 AND checkpoint_node_id = $2`,
      [runId, fromCheckpointNodeId],
    );
    if (any.rows.length === 0) throw new ResumeError("not_found", "Checkpoint not found");
    throw new ResumeError("conflict", "Checkpoint already resumed");
  }

  // Mark the checkpoint resumed BEFORE hydration so the resumed_at
  // column reflects when the user clicked Continue, not when the
  // downstream walk finished.
  await query(
    `UPDATE workflow_run_checkpoints
        SET status = 'resumed', resumed_at = NOW(), resumed_by = $1
      WHERE id = $2`,
    [resumedBy, cpAwaiting.rows[0].id],
  );

  const { wf, ctx, triggeredBy } = await hydrateRunContext(runId);

  // Move run back to running.
  await query(`UPDATE workflow_runs SET status = 'running' WHERE id = $1`, [runId]);

  const alreadyCompleted = new Set<string>(Object.keys(ctx.outputs));
  return walkAndFinalize(wf, ctx, runId, triggeredBy, alreadyCompleted);
}

/**
 * Re-execute a single failed instance of a group fan-out using its
 * stored input. Updates the workflow_run_instances row in place and
 * re-aggregates the group's output_payload on workflow_node_runs so
 * downstream consumers and resume hydration see the corrected state.
 *
 * Scope (Prompt 05):
 *   - Only failed instances are retryable. 409 on any other status.
 *   - Run-status is preserved across retry. A 'succeeded' run stays
 *     'succeeded' regardless of whether the retry succeeds or fails.
 *   - Downstream consumers that already saw the array with `null` at
 *     this index are NOT re-executed. The retry corrects this index;
 *     the user is responsible for re-running the workflow if they
 *     need downstream cascade.
 *
 * TODO(brain): cascade retry to downstream consumers if user requests
 *   it. Today: retry → row updated → group output_payload updated →
 *   stop. Anything that read the OLD aggregated array stays stale.
 */
export async function retryInstance(
  runId: string,
  instanceId: string,
  retriedBy: string,
): Promise<{
  instance: {
    id: string;
    group_node_id: string;
    instance_index: number;
    status: string;
    input: unknown;
    output: unknown;
    error: string | null;
    started_at: string | null;
    completed_at: string | null;
  };
  groupOutput: unknown[];
}> {
  void retriedBy; // reserved for a future workflow_run_instances.retried_by column

  // Load the instance row + verify its run_id matches the URL.
  const instRow = await query<{
    id: string; run_id: string; group_node_id: string;
    instance_index: number; status: string; input: unknown;
  }>(
    `SELECT id, run_id, group_node_id, instance_index, status, input
       FROM workflow_run_instances WHERE id = $1`,
    [instanceId],
  );
  if (instRow.rows.length === 0) throw new RetryError("not_found", "Instance not found");
  if (instRow.rows[0].run_id !== runId) {
    // Defensive: the URL pairs runId + instanceId so a mismatch is a
    // client mistake, not a server-side resource issue.
    throw new RetryError("not_found", "Instance does not belong to that run");
  }
  if (instRow.rows[0].status !== "failed") {
    throw new RetryError("conflict", `Instance is not failed (status=${instRow.rows[0].status})`);
  }

  const groupNodeId = instRow.rows[0].group_node_id;
  const inputElement = instRow.rows[0].input;

  // Hydrate ctx (mirrors resume). Throws ResumeError on missing
  // run/workflow - translate to RetryError for consistent route mapping.
  let hydration: { wf: Workflow; ctx: RunContext };
  try {
    const h = await hydrateRunContext(runId);
    hydration = { wf: h.wf, ctx: h.ctx };
  } catch (e) {
    if (e instanceof ResumeError && e.code === "not_found") {
      throw new RetryError("not_found", e.message);
    }
    throw e;
  }
  const { wf, ctx } = hydration;

  const group = wf.nodes.find((n) => n.id === groupNodeId);
  if (!group) throw new RetryError("not_found", `Group node ${groupNodeId} not found in current workflow definition`);
  const { childNodes, childEdges, entryId, exitId } = identifySubgraph(group, ctx);

  // Mark the row 'running' BEFORE the subgraph call so the dashboard
  // poll picks up the in-flight state if the subgraph takes any time.
  await query(
    `UPDATE workflow_run_instances
        SET status = 'running', error = NULL, started_at = NOW(), completed_at = NULL
      WHERE id = $1`,
    [instanceId],
  );

  let newOutput: unknown = null;
  let newError: string | null = null;
  let newStatus: "succeeded" | "failed";
  try {
    newOutput = await runSubgraph(childNodes, childEdges, entryId, exitId, inputElement, ctx);
    newStatus = "succeeded";
  } catch (err) {
    newError = err instanceof Error ? err.message : String(err);
    newStatus = "failed";
  }

  if (newStatus === "succeeded") {
    await query(
      `UPDATE workflow_run_instances
          SET status = 'succeeded', output = $1, error = NULL, completed_at = NOW()
        WHERE id = $2`,
      [newOutput == null ? null : JSON.stringify(newOutput), instanceId],
    );
  } else {
    await query(
      `UPDATE workflow_run_instances
          SET status = 'failed', error = $1, completed_at = NOW()
        WHERE id = $2`,
      [newError, instanceId],
    );
  }

  // Re-aggregate + persist on workflow_node_runs for the group node.
  // Coherent with resume hydration semantics - anything that reads
  // back the group's stored output (resume + downstream walk replays)
  // sees the corrected array.
  const groupOutput = await reaggregateGroupOutput(runId, groupNodeId);
  await query(
    `UPDATE workflow_node_runs
        SET output_payload = $1
      WHERE run_id = $2 AND node_id = $3`,
    [JSON.stringify(groupOutput), runId, groupNodeId],
  );

  // Read the updated row back so the response carries the latest
  // timestamps + output the client should render.
  const updated = await query<{
    id: string; group_node_id: string; instance_index: number;
    status: string; input: unknown; output: unknown; error: string | null;
    started_at: string | null; completed_at: string | null;
  }>(
    `SELECT id, group_node_id, instance_index, status, input, output, error,
            started_at, completed_at
       FROM workflow_run_instances WHERE id = $1`,
    [instanceId],
  );

  return { instance: updated.rows[0], groupOutput };
}

/** Re-aggregate a group's output array from its workflow_run_instances
 *  rows. Mirrors the contract used inside case "group" (Prompt 02):
 *  array indexed by instance_index, null at any non-'succeeded' row. */
export async function reaggregateGroupOutput(
  runId: string,
  groupNodeId: string,
): Promise<unknown[]> {
  const rows = await query<{ instance_index: number; status: string; output: unknown }>(
    `SELECT instance_index, status, output
       FROM workflow_run_instances
      WHERE run_id = $1 AND group_node_id = $2
      ORDER BY instance_index`,
    [runId, groupNodeId],
  );
  return rows.rows.map((r) => (r.status === "succeeded" ? r.output : null));
}

/**
 * Shared walker tail used by both executeWorkflow (initial) and
 * resumeWorkflow. Iterates topoSort over wf.nodes; for each node
 * already in `alreadyCompleted`, skips without writing a duplicate
 * workflow_node_runs row (vs branch-not-taken nodes added during
 * THIS pass via markDescendantsSkipped, which DO get a 'skipped' row).
 *
 * On runNode returning { pause: true }, INSERTs the checkpoint row
 * (or refreshes a prior 'cancelled' one via ON CONFLICT), closes
 * the node-run as 'succeeded' with output=snapshot, then breaks the
 * loop and finalizes status='paused'.
 */
async function walkAndFinalize(
  wf: Workflow,
  ctx: RunContext,
  runId: string,
  triggeredBy: TriggeredBy,
  alreadyCompleted: Set<string>,
): Promise<ExecuteResult> {
  let finalError: string | null = null;
  let finalOutput: unknown = null;
  let pausedAtNodeId: string | null = null;

  try {
    const order = topoSort(wf.nodes, wf.edges);
    const skipped = new Set<string>(alreadyCompleted);

    for (const node of order) {
      // Nodes with a parentId are children of a Group. The Group's case
      // handler walks them via runSubgraph with per-instance input -
      // the top-level walker must not execute them or they fire once
      // up-front with empty input (wasted cost, spurious failures, and
      // a failure cascade because their internal edges still create
      // dependencies in the top-level topoSort). Existing iterator
      // tests only used single no-op child nodes (viewer), which masked
      // this for any multi-node inner subgraph.
      if (node.parentId) continue;
      if (Date.now() - ctx.startedAt > MAX_RUN_MS) {
        finalError = `Run exceeded ${MAX_RUN_MS / 1000}s wallclock budget`;
        break;
      }
      if (ctx.cost > MAX_COST_USD) {
        finalError = `Run exceeded $${MAX_COST_USD} cost cap`;
        break;
      }
      if (skipped.has(node.id)) {
        // Don't write duplicate rows for nodes hydrated from a prior
        // pass - those already have a 'succeeded' row in the table.
        // Branch-not-taken nodes (added this pass) DO get persisted.
        if (!alreadyCompleted.has(node.id)) {
          await persistNode(runId, node, "skipped", null, null, "branch not taken", 0);
        }
        continue;
      }
      const input = collectInput(node, wf.edges, ctx);
      const startedAt = Date.now();
      const nodeRunId = await openNode(runId, node, input);
      let nodeStatus: "succeeded" | "failed" | "skipped" = "succeeded";
      let nodeOutput: unknown = null;
      let nodeError: string | null = null;
      try {
        const r = await runNode(node, input, ctx);
        nodeOutput = r.output;
        if (r.skipBranches) {
          const skipFrom = r.skipBranches;
          markDescendantsSkipped(skipFrom, wf.nodes, wf.edges, skipped, node.id);
        }
        ctx.outputs[node.id] = nodeOutput;
        if (r.pause) {
          // ON CONFLICT clause refreshes a re-paused checkpoint. Today
          // the same checkpoint can only re-pause if a future cancel
          // flow returns it to 'awaiting'; harmless precaution.
          //
          // timeout_at: only set when the policy='timeout' branch in
          // case "checkpoint" surfaced pauseTimeoutSeconds. Computed
          // server-side as NOW() + (N * INTERVAL '1 second') so the
          // value stays in pg time, not JS-rounded-trip. NULL for
          // manual / auto_when policies. The partial index
          // idx_wrc_timeout covers exactly the sweep's WHERE clause.
          const timeoutSec = r.pauseTimeoutSeconds;
          await query(
            `INSERT INTO workflow_run_checkpoints
                  (run_id, checkpoint_node_id, upstream_snapshot, timeout_at)
                VALUES ($1, $2, $3,
                  CASE WHEN $4::int IS NULL THEN NULL
                       ELSE NOW() + ($4::int * INTERVAL '1 second') END)
                ON CONFLICT (run_id, checkpoint_node_id) DO UPDATE
                  SET upstream_snapshot = EXCLUDED.upstream_snapshot,
                      timeout_at = EXCLUDED.timeout_at,
                      paused_at = NOW(),
                      status = 'awaiting',
                      resumed_at = NULL,
                      resumed_by = NULL`,
            [runId, node.id, JSON.stringify(input ?? null), timeoutSec ?? null],
          );
          pausedAtNodeId = node.id;
        }
      } catch (err) {
        nodeStatus = "failed";
        nodeError = err instanceof Error ? err.message : String(err);
      }
      const dur = Date.now() - startedAt;
      await closeNode(nodeRunId, nodeStatus, nodeOutput, nodeError, dur);
      if (nodeStatus === "failed") { finalError = nodeError; break; }
      if (pausedAtNodeId) break;

      if (node.type === "output" || node.type === "workflowOutput") {
        finalOutput = nodeOutput;
      }
    }
  } catch (err) {
    finalError = err instanceof Error ? err.message : String(err);
  }

  const status: ExecuteResult["status"] =
    pausedAtNodeId ? "paused" : finalError ? "failed" : "succeeded";
  const dur = Date.now() - ctx.startedAt;
  if (status === "paused") {
    // Pause keeps the run open: no completed_at, no duration_ms.
    // Cost accumulates so MAX_COST_USD can't be evaded by repeated
    // pause/resume.
    await query(
      `UPDATE workflow_runs SET status = 'paused', cost_usd = $1 WHERE id = $2`,
      [ctx.cost, runId],
    );
  } else {
    await query(
      `UPDATE workflow_runs SET status = $1, output = $2, error_message = $3,
                                completed_at = NOW(), duration_ms = $4, cost_usd = $5
         WHERE id = $6`,
      [status, finalOutput == null ? null : JSON.stringify(finalOutput), finalError, dur, ctx.cost, runId],
    );
    // Terminal-state sandbox cleanup (Prompt B.1). Awaited for
    // determinism - post-run verification can assert absence without
    // polling. fs.rm on a small dir is fast. Errors are swallowed
    // inside cleanupRunSandbox with a warn log; a leaked sandbox is
    // a resource drip, not a correctness issue. Paused runs are not
    // cleaned up - they keep their sandbox until they resume and
    // reach terminal here.
    await cleanupRunSandbox(runId);
  }

  // Cascade guard: emit workflow_run_failed only on terminal failure
  // and only when this run wasn't itself project_event-triggered
  // (otherwise an alerter listening on workflow_run_failed loops
  // forever when its own run fails).
  if (status === "failed" && triggeredBy !== "project_event") {
    const { emitProjectEvent } = await import("./event-trigger-fire.js");
    emitProjectEvent("workflow_run_failed", {
      run_id: runId,
      workflow_id: wf.id,
      triggered_by: triggeredBy,
      error: finalError,
      duration_ms: dur,
    }).catch(() => undefined);
  }

  return { runId, status, output: finalOutput, error: finalError, durationMs: dur };
}

// ── Per-node executor ───────────────────────────────────────────────

interface NodeRunResult {
  output: unknown;
  /** Edge ids whose downstream subgraph must be skipped (condition false-branch). */
  skipBranches?: string[];
  /** When true, the walker writes a workflow_run_checkpoints row,
   *  closes this node-run as 'succeeded' with output = the upstream
   *  snapshot, and breaks out so the run lands as 'paused'. Resume
   *  picks up from the checkpoint's outgoing edges. */
  pause?: boolean;
  /** When set alongside pause=true (policy='timeout' on a Checkpoint),
   *  the walker writes timeout_at = NOW() + (this * INTERVAL '1 second')
   *  on the checkpoint row. The KAIROS scheduler's
   *  workflow-checkpoint-timeout-sweep repeatable picks rows up past
   *  their deadline on each 60s tick. Worst-case fire latency:
   *  pauseTimeoutSeconds + 60s. */
  pauseTimeoutSeconds?: number;
}

/**
 * Run a single node in isolation (no DB persistence beyond what each
 * tool dispatch already records - `tool_executions`, `cost_log`, etc.).
 * Used by `POST /v1/workflows/test-node` so the inspector can verify
 * a node's configuration without committing the graph.
 *
 * Synthetic ctx: a fake runId, empty outputs map, the caller's payload.
 * Cost still accumulates locally but isn't checked against MAX_COST_USD
 * (a single test call won't blow $5; if it does, that's the user's
 * problem, same as a real run).
 */
export async function runNodeStandalone(
  node: GraphNode,
  input: unknown,
  payload: Record<string, unknown>,
): Promise<{ output: unknown; durationMs: number }> {
  const testRunId = `test-${Date.now()}`;
  const ctx: RunContext = {
    runId: testRunId,
    workflowId: "test",
    outputs: {},
    payload,
    startedAt: Date.now(),
    cost: 0,
    // Standalone node testing has no surrounding graph; the only case
    // that reads ctx.nodes/edges is "group" fan-out, which can't be
    // exercised standalone (a group needs its children).
    nodes: [],
    edges: [],
    // Test-only sandbox path. Not created on disk - standalone node
    // tests don't hit case "file" today. If a future test does, it
    // can stub by mocking sandbox.ts; the path is otherwise unused.
    sandboxPath: getRunSandboxPath(testRunId),
  };
  const start = Date.now();
  const r = await runNode(node, input, ctx);
  return { output: r.output, durationMs: Date.now() - start };
}

// ── Output node ─────────────────────────────────────────────────────
//
// The Output node is the workflow's terminus. Up until this PR it was
// a pure passthrough - the executor just captured `input` as the run's
// final value. This handler reads the spec fields the inspector exposes
// (`format`, `destination`, plus per-format options) and turns them
// into real artifacts: rendered text, generated .docx, generated .xlsx,
// optionally written to /workspace/files and registered in the `files`
// table so it shows up in project / chat file lists.
//
// Returns an object describing what was produced, which becomes the
// node's output (so downstream nodes can reference {{outputId.file_id}}
// etc.) AND the workflow's `output` JSON in workflow_runs. The shape:
//
//   { content?: string, file?: { id, filename, mime, size_bytes,
//     storage_path, format }, value: <upstream input verbatim> }
//
// Existing workflows whose Output nodes have no `format` set fall back
// to the legacy passthrough behavior - `value: input` only.

interface GeneratedFileMeta {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  format: string;
  serve_url: string;
}

async function runOutputNode(node: GraphNode, input: unknown, ctx: RunContext): Promise<unknown> {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const rawFormat = typeof data.format === "string" ? data.format.toLowerCase().trim() : "";
  const destination = typeof data.destination === "string" ? data.destination : "run_result";

  // Legacy passthrough: no format, or destination=run_result with one
  // of the original "render-only" text formats. Old workflows behave
  // exactly as before.
  if (!rawFormat) {
    return { value: input };
  }

  // Each branch below produces a `built: GenerateResult` (or null for
  // pure-text destinations that aren't being persisted). The shared
  // tail then registers the bytes via persistFileBytes when the user
  // opted into file-style destinations.
  let built: GenerateResult | null = null;

  // ── Document formats ────────────────────────────────────────────
  if (rawFormat === "docx") {
    const titleTpl = stringField(data.document_title) || stringField(data.label) || "Document";
    const title = template(titleTpl, ctx, input);
    const content = resolveStringSource(data.source_content, ctx, input);
    if (!content.trim()) throw new Error("Output (Word): no content to write - set Source content or pipe text from an upstream node");
    built = await generateDocx({
      title, content,
      orientation: data.orientation === "landscape" ? "landscape" : "portrait",
      includeHeadings: data.include_headings !== false,
    });
  }
  else if (rawFormat === "pdf") {
    const titleTpl = stringField(data.document_title) || stringField(data.label) || "Document";
    const title = template(titleTpl, ctx, input);
    const content = resolveStringSource(data.source_content, ctx, input);
    if (!content.trim()) throw new Error("Output (PDF): no content to write - set Source content or pipe text from an upstream node");
    built = await generatePdf({
      title, content,
      orientation: data.orientation === "landscape" ? "landscape" : "portrait",
      pageSize: ["letter", "a4", "legal", "tabloid"].includes(String(data.page_size ?? "letter").toLowerCase())
        ? String(data.page_size ?? "letter").toLowerCase() as "letter" | "a4" | "legal" | "tabloid"
        : "letter",
    });
  }
  else if (rawFormat === "txt") {
    built = generateText(resolveStringSource(data.source_content, ctx, input));
  }
  else if (rawFormat === "md" || rawFormat === "markdown") {
    built = generateMarkdown(resolveStringSource(data.source_content, ctx, input));
  }
  else if (rawFormat === "html") {
    const titleTpl = stringField(data.document_title) || stringField(data.label) || "";
    built = generateHtml(resolveStringSource(data.source_content, ctx, input), template(titleTpl, ctx, input));
  }

  // ── Spreadsheet / Data formats ──────────────────────────────────
  else if (rawFormat === "xlsx") {
    built = await buildXlsx(data, ctx, input);
  }
  else if (rawFormat === "csv" || rawFormat === "tsv") {
    const table = resolveTabularSource(data, ctx, input, rawFormat);
    built = generateCsv({
      columns: table.columns.length > 0 ? table.columns : undefined,
      rows: table.rows,
      variant: rawFormat,
      includeHeader: data.include_header_row !== false,
    });
  }
  else if (rawFormat === "json") {
    const value = resolveValueSource(data, ctx, input);
    built = generateJson(value, true);
  }
  else if (rawFormat === "yaml") {
    const value = resolveValueSource(data, ctx, input);
    built = generateYaml(value);
  }
  else if (rawFormat === "xml") {
    const value = resolveValueSource(data, ctx, input);
    built = generateXml(value, stringField(data.xml_root) || "root");
  }

  // ── Media passthrough (image / audio / video) ───────────────────
  else if (isPassthroughExtension(rawFormat)) {
    const sourceVal = resolveValueSource(data, ctx, input);
    const hint = detectMediaSource(sourceVal);
    if (!hint) {
      throw new Error(
        `Output (${rawFormat.toUpperCase()}): the source isn't a file reference. ` +
        `Pipe in a node that produces a file (file_id, storage_path, bytes, or url).`,
      );
    }
    const bytes = await loadMediaBytes(hint);
    built = {
      bytes,
      mime: hint.mimeType ?? MIME_BY_EXT[rawFormat] ?? "application/octet-stream",
      extension: rawFormat as never,
    };
  }

  // ── Archive ─────────────────────────────────────────────────────
  else if (rawFormat === "zip") {
    built = await buildZip(data, ctx, input);
  }

  else {
    throw new Error(`Output: format "${rawFormat}" is not supported yet.`);
  }

  // Caller wants run-result only - return the bytes inline as base64
  // for small payloads or skip them entirely for large ones. The file
  // metadata is what the workflow reports as its output.
  if (!built) return { value: input };

  // Default destination for any file-format output is "save the file".
  const wantsFile = destination !== "run_result_only" && destination !== "none";
  if (!wantsFile) {
    return { value: input, format: built.extension, mime_type: built.mime, size_bytes: built.bytes.length };
  }

  const filename = ensureExtension(
    stringField(data.file_name) || slugify(stringField(data.label) || "workflow-output"),
    built.extension,
  );
  const projectId = stringField(data.project_id);
  const file = await persistFileBytes({
    bytes: built.bytes,
    filename,
    mime: built.mime,
    scope: projectId ? "project" : "chat",
    projectId,
    runId: ctx.runId,
  });
  return { file, value: input };
}

// ── Source resolution helpers ───────────────────────────────────────
//
// Each format reads source data slightly differently - text formats
// want a string, structured formats want an object/array, tabular
// formats want { columns, rows }. Centralizing here keeps the format
// branches above thin.

function resolveStringSource(srcField: unknown, ctx: RunContext, input: unknown): string {
  const tpl = stringField(srcField) || "{{input}}";
  return template(tpl, ctx, input);
}

function resolveValueSource(data: Record<string, unknown>, ctx: RunContext, input: unknown): unknown {
  // Try source_data first (used by spreadsheet/data formats), then
  // source_content (used by document formats), then fall back to the
  // upstream input verbatim. This lets a single field like {{nodeId}}
  // travel through any format the user picks without re-keying.
  const srcField = stringField(data.source_data) || stringField(data.source_content) || stringField(data.source);
  if (!srcField) return input;
  return templateValue(srcField, ctx, input);
}

function resolveTabularSource(
  data: Record<string, unknown>,
  ctx: RunContext,
  input: unknown,
  format: "csv" | "tsv" | "xlsx",
): { columns: string[]; rows: Array<Array<string | number | boolean | null>> } {
  const resolved = resolveValueSource(data, ctx, input);
  let table = coerceToTabular(resolved);
  if (table.rows.length === 0) {
    throw new Error(`Output (${format.toUpperCase()}): no rows to write - pipe an array, table, or query result into the source`);
  }
  const mapping = (data.columns && typeof data.columns === "object" && !Array.isArray(data.columns))
    ? (data.columns as Record<string, string>)
    : undefined;
  if (mapping && Object.keys(mapping).length > 0) {
    const rawObjects = Array.isArray(resolved) ? (resolved as unknown[]) : undefined;
    table = applyColumnMapping(table, mapping, rawObjects);
  }
  return table;
}

async function buildXlsx(data: Record<string, unknown>, ctx: RunContext, input: unknown): Promise<GenerateResult> {
  const table = resolveTabularSource(data, ctx, input, "xlsx");
  const sheetName = stringField(data.sheet_name) || "Sheet1";
  const includeHeader = data.include_header_row !== false;
  return generateXlsx({
    sheets: [{
      name: sheetName,
      columns: includeHeader && table.columns.length > 0 ? table.columns : undefined,
      rows: table.rows,
    }],
    freezeHeader: data.freeze_header !== false,
    autoSize: data.auto_size !== false,
  });
}

async function buildZip(data: Record<string, unknown>, ctx: RunContext, input: unknown): Promise<GenerateResult> {
  // Two ways to populate a ZIP:
  //   1. data.zip_files - a kv mapping of "path/in/archive.ext" →
  //      "{{nodeId.field}}". Each value is templated/resolved and added
  //      as a file (bytes if value resolves to a file ref, otherwise
  //      utf-8 text).
  //   2. data.zip_include_run_files - when true, every file produced
  //      by an upstream Output node IN THIS RUN is bundled.
  const entries: ZipEntry[] = [];

  const map = data.zip_files;
  if (map && typeof map === "object" && !Array.isArray(map)) {
    for (const [path, ref] of Object.entries(map as Record<string, unknown>)) {
      if (typeof ref !== "string" || !ref.trim()) continue;
      const value = templateValue(ref, ctx, input);
      const hint = detectMediaSource(value);
      if (hint) {
        const bytes = await loadMediaBytes(hint);
        entries.push({ path, bytes });
      } else if (typeof value === "string") {
        entries.push({ path, bytes: value });
      } else {
        entries.push({ path, bytes: JSON.stringify(value, null, 2) });
      }
    }
  }

  if (data.zip_include_run_files === true) {
    // Walk ctx.outputs for any file-shaped objects and bundle them.
    for (const [nodeId, out] of Object.entries(ctx.outputs)) {
      const hint = detectMediaSource(out);
      if (!hint) continue;
      try {
        const bytes = await loadMediaBytes(hint);
        const ext = hint.sourceExtension ?? "bin";
        entries.push({ path: `${nodeId}.${ext}`, bytes });
      } catch { /* skip files that fail to load */ }
    }
  }

  if (entries.length === 0) {
    throw new Error("Output (ZIP): no files to bundle - add Files-in-archive entries or enable Include all run files");
  }
  return generateZip(entries);
}

async function loadMediaBytes(hint: ReturnType<typeof detectMediaSource>): Promise<Buffer> {
  if (!hint) throw new Error("internal: loadMediaBytes called with null hint");
  if (hint.bytes) return hint.bytes;
  if (hint.fileId) {
    const r = await query<{ storage_path: string }>(
      `SELECT storage_path FROM files WHERE id = $1 AND status != 'deleted'`,
      [hint.fileId],
    );
    if (r.rows.length === 0) throw new Error(`Output: source file ${hint.fileId} not found in files table`);
    const abs = safeWorkspaceJoin(r.rows[0].storage_path);
    return await readFile(abs);
  }
  if (hint.storagePath) {
    const abs = safeWorkspaceJoin(hint.storagePath);
    return await readFile(abs);
  }
  if (hint.url) {
    const r = await fetch(hint.url);
    if (!r.ok) throw new Error(`Output: failed to fetch source URL: ${r.status} ${r.statusText}`);
    const ab = await r.arrayBuffer();
    return Buffer.from(ab);
  }
  throw new Error("Output: source has no usable file reference (file_id, storage_path, url, or bytes)");
}

function safeWorkspaceJoin(rel: string): string {
  const baseR = resolve(WORKSPACE_DIR);
  const abs = resolve(WORKSPACE_DIR, rel.replace(/^\/+/, ""));
  if (!abs.startsWith(baseR + "/") && abs !== baseR) {
    throw new Error("Output: source path escapes workspace");
  }
  return abs;
}

function stringField(v: unknown): string {
  if (typeof v !== "string") return "";
  return v.trim();
}

function ensureExtension(name: string, ext: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(`.${ext}`)) return name;
  // Strip any existing extension that doesn't match - users shouldn't
  // be able to save Word files as report.txt.docx.
  const cleaned = name.replace(/\.(docx|xlsx|md|txt|json|html|csv|pdf)$/i, "");
  return `${cleaned || "output"}.${ext}`;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "output";
}

/** Resolve a {{var}}-templated string into the FULL upstream value
 *  (not just its stringified form). When the source path is exactly
 *  one {{ref}} expression, return the raw resolved value (object,
 *  array, etc.). Otherwise, fall back to string templating.
 *  Used by the Excel path so structured data isn't flattened to JSON
 *  text before we can iterate rows. */
function templateValue(s: string, ctx: RunContext, input: unknown): unknown {
  const trimmed = s.trim();
  const m = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(trimmed);
  if (m) {
    try {
      // eslint-disable-next-line no-new-func
      const fn = new Function("input", "vars", "payload", `"use strict"; return ( ${m[1]} );`);
      return fn(input, ctx.outputs, ctx.payload);
    } catch {
      return null;
    }
  }
  return template(s, ctx, input);
}

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

async function persistFileBytes(opts: {
  bytes: Buffer;
  filename: string;
  mime: string;
  scope: "chat" | "project";
  projectId?: string;
  runId: string;
}): Promise<GeneratedFileMeta> {
  const now = new Date();
  const subdir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
  const dir = join(WORKSPACE_DIR, "files", subdir);
  await mkdir(dir, { recursive: true });

  // Insert with a placeholder filename, get the row id, then write
  // <id>__<filename> - same pattern as routes/files.ts so the path
  // layout stays consistent across upload + workflow-generated files.
  const ext = (opts.filename.split(".").pop() ?? "").toLowerCase() || null;
  const insertResult = await query<{ id: string }>(
    `INSERT INTO files (
       project_id,
       original_filename, stored_filename, mime_type, file_extension,
       size_bytes, storage_path, scope, status, metadata
     ) VALUES ($1, $2, '__pending__', $3, $4, $5, '__pending__', $6, 'uploading', $7)
     RETURNING id`,
    [
      // stringField() returns "" for blank inputs, but Postgres rejects
      // empty strings as UUIDs - coerce blanks to null explicitly.
      opts.projectId && opts.projectId.length > 0 ? opts.projectId : null,
      opts.filename, opts.mime, ext, opts.bytes.length, opts.scope,
      JSON.stringify({ source: "workflow", run_id: opts.runId }),
    ],
  );
  const id = insertResult.rows[0].id;
  const stored = `${id}__${opts.filename}`;
  const relPath = `files/${subdir}/${stored}`;
  const absPath = join(WORKSPACE_DIR, relPath);
  await writeFile(absPath, opts.bytes);

  await query(
    `UPDATE files SET stored_filename = $1, storage_path = $2, status = 'ready', updated_at = NOW()
       WHERE id = $3`,
    [stored, relPath, id],
  );

  return {
    id,
    filename: opts.filename,
    mime_type: opts.mime,
    size_bytes: opts.bytes.length,
    storage_path: relPath,
    format: ext ?? "",
    serve_url: `/v1/files/${id}/serve`,
  };
}

async function runNode(node: GraphNode, input: unknown, ctx: RunContext): Promise<NodeRunResult> {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const subtype = typeof data.subtype === "string" ? data.subtype : undefined;
  const tStart = Date.now();
  void tStart;

  switch (node.type) {
    case "trigger":
      return { output: ctx.payload };

    case "output":
    case "workflowOutput":
      return { output: await runOutputNode(node, input, ctx) };

    case "model": {
      // Direct model invocation - no Assistant binding, no tool grants,
      // no memory. Pure: pick a model, give it a system + user message,
      // get text back.
      const modelName = String(data.entitySlug ?? "");
      if (!modelName) throw new Error("model node: pick a model");
      const userMessage = template(String(data.input ?? "{{input}}"), ctx, input);
      const systemPrompt = String(data.system ?? "").trim();
      const messages: Array<{ role: "system" | "user"; content: string }> = [];
      if (systemPrompt) messages.push({ role: "system", content: template(systemPrompt, ctx, input) });
      messages.push({ role: "user", content: userMessage });
      const r = await chatCompletion(messages, modelName, {
        costContext: `workflow:${ctx.runId}`,
      });
      ctx.cost += r.cost_usd ?? 0;
      return { output: { text: r.content, model: r.model, cost_usd: r.cost_usd } };
    }

    case "assistant": {
      const slug = String(data.entitySlug ?? "");
      const message = template(String(data.input ?? "{{trigger.payload}}"), ctx, input);
      if (!slug) throw new Error("assistant node: entitySlug missing");
      const a = await query<{ id: string; system_prompt: string }>(
        `SELECT id, system_prompt FROM assistants WHERE slug = $1 AND enabled = true`, [slug],
      );
      if (a.rows.length === 0) throw new Error(`assistant '${slug}' not found`);
      const r = await chatCompletion(
        [{ role: "system", content: a.rows[0].system_prompt }, { role: "user", content: message }],
        typeof data.model === "string" && data.model && data.model !== "auto" ? data.model : undefined,
        { costContext: `workflow:${ctx.runId}`, assistantSlug: slug },
      );
      ctx.cost += r.cost_usd ?? 0;
      return { output: { text: r.content, model: r.model, cost_usd: r.cost_usd } };
    }

    case "agent": {
      // Sync executor can't safely await a multi-minute agent run.
      // Mark the node as a no-op pass-through with a hint; future
      // async executor can call /v1/agents/:slug/run.
      return { output: { skipped: "agent execution requires async runner - see agents service" } };
    }

    case "tool":
    case "mcp":
    case "skill": {
      const toolName = String(data.entitySlug ?? "");
      if (!toolName) throw new Error(`${node.type} node: entitySlug missing`);
      let args: Record<string, unknown> = {};
      const cfg = data.config;
      if (typeof cfg === "string" && cfg.trim().length > 0) {
        try { args = JSON.parse(template(cfg, ctx, input)) as Record<string, unknown>; }
        catch (err) { throw new Error(`config JSON parse: ${err instanceof Error ? err.message : err}`); }
      } else if (cfg && typeof cfg === "object") {
        args = cfg as Record<string, unknown>;
      }
      const r = await executeTool(toolName, args, {
        assistantId: "00000000-0000-0000-0000-000000000000",
        workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
        bypassPermissions: true,
      });
      if (!r.success) throw new Error(r.error ?? "tool failed");
      let parsed: unknown = r.result;
      try { parsed = JSON.parse(r.result); } catch { /* keep as string */ }
      return { output: parsed };
    }

    case "logic": {
      if (subtype === "condition") {
        const expr = String(data.expression ?? "true");
        const result = evalSafeExpression(expr, { input, vars: ctx.outputs });
        // Mark NOT-taken branch's subtree as skipped.
        const taken = result ? "true" : "false";
        // Output the input verbatim onto the chosen branch; the
        // executor walks edges by sourceHandle next pass.
        return {
          output: { branch: taken, input },
          // Skip edges where sourceHandle is the OPPOSITE of taken.
          // markDescendantsSkipped reads edge.sourceHandle from the
          // graph; the helper walks downstream from those edges only.
          skipBranches: [`__skip_handle:${taken === "true" ? "false" : "true"}`],
        };
      }
      if (subtype === "wait") {
        const secs = Math.min(Number(data.seconds ?? 5), MAX_WAIT_S);
        await new Promise((resolve) => setTimeout(resolve, secs * 1000));
        return { output: { waited_s: secs, input } };
      }
      if (subtype === "loop") {
        // v1 limit: looping requires multi-pass execution semantics
        // we haven't built. Surface explicitly so the user knows.
        throw new Error("loop node not supported in v1 executor - use multiple parallel branches or refactor into agent runs");
      }
      throw new Error(`unknown logic subtype: ${subtype}`);
    }

    case "io": {
      if (subtype === "http") {
        const method = String(data.method ?? "GET").toUpperCase();
        const url = template(String(data.url ?? ""), ctx, input);
        if (!url) throw new Error("http node: url missing");
        let headers: Record<string, string> = {};
        // TODO(brain): the kv UI field saves data.headers as an object
        // (Record<string,string>), but this branch only accepts string-typed
        // headers (legacy JSON-string shape). Object-shape headers configured
        // through the dashboard are silently ignored. Migrate to accept both
        // shapes; until then, workflows that need custom headers must be
        // authored via SQL with data.headers as a JSON string.
        if (typeof data.headers === "string" && data.headers.trim()) {
          try { headers = JSON.parse(template(String(data.headers), ctx, input)); }
          catch (err) { throw new Error(`headers JSON parse: ${err instanceof Error ? err.message : err}`); }
        }
        const body = method === "GET" || method === "DELETE"
          ? undefined
          : template(String(data.body ?? ""), ctx, input);
        const r = await fetch(url, { method, headers, body });
        const text = await r.text();
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        return { output: { status: r.status, ok: r.ok, body: parsed } };
      }
      if (subtype === "postgres") {
        const sql = template(String(data.query ?? ""), ctx, input);
        const r = await executeTool("postgres_query", { query: sql, params: Array.isArray(data.params) ? data.params : [] }, {
          assistantId: "00000000-0000-0000-0000-000000000000",
          workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
        });
        if (!r.success) throw new Error(r.error ?? "postgres failed");
        return { output: JSON.parse(r.result) };
      }
      if (subtype === "transform") {
        const expr = String(data.expression ?? "input");
        return { output: evalSafeExpression(expr, { input, vars: ctx.outputs }) };
      }
      if (subtype === "webhook") {
        // Webhook nodes only fire when a real inbound POST hits
        // /v1/webhooks/<path>. During a normal run, treat them as a
        // trigger-equivalent and pass the payload through.
        return { output: ctx.payload };
      }
      throw new Error(`unknown io subtype: ${subtype}`);
    }

    // ── Notify ────────────────────────────────────────────────────
    // Discriminated by data.subtype:
    //   telegram   → sendTelegramNotification(text)       [throws on failure]
    //   push       → sendPushNotification(title, body, url?) [throws on failure]
    //   discord    → sendDiscordMessage(channel_id, text) [throws on failure]
    //   email      → sendEmailFromWorkflow(to, subject, body) [SOFT-FAIL]
    //   dashboard  → publishAlert(...)                    [SOFT-FAIL]
    //
    // Failure-semantics divergence (Prompt B): the email and dashboard
    // subtypes return { sent: false, ... } on send failure rather than
    // throwing - delivery is best-effort (the dashboard sink dedupes
    // transient errors, the SMTP path has its own retries). Workflow
    // authors who want strict semantics can branch on .sent downstream.
    // The original three (telegram/push/discord) keep throw semantics
    // for backwards compat; deliberate non-uniformity.
    case "notify": {
      if (subtype === "telegram") {
        // D2 note: no per-message recipient field; sendTelegramNotification
        // resolves the chat_id from TELEGRAM_OWNER_CHAT_ID env var (or
        // getUpdates fallback) at lib/telegram-notify.ts. Recipient is
        // already env-configured at the library level - no sentinel
        // substitution needed here. If a future need for per-workflow
        // telegram recipients arises, extend this handler with a chat_id
        // data field and add {{config.notification_telegram}} sentinel
        // substitution following the email + discord pattern below.
        const message = template(String(data.message ?? "{{input}}"), ctx, input);
        if (!message.trim()) throw new Error("notify(telegram): message is empty");
        try {
          await sendTelegramNotification(message);
          return { output: { sent: true, channel: "telegram", message } };
        } catch (err) {
          throw new Error(`telegram send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (subtype === "push") {
        // D2 note: sendPushNotification broadcasts to ALL rows in
        // push_subscriptions - no per-message recipient. If a future need
        // for targeted push arises, extend this handler with a
        // subscription_id data field and add sentinel substitution.
        const title = template(String(data.title ?? "Workflow notification"), ctx, input);
        const body  = template(String(data.body ?? "{{input}}"), ctx, input);
        const urlTpl = typeof data.url === "string" ? data.url.trim() : "";
        const url   = urlTpl ? template(urlTpl, ctx, input) : undefined;
        if (!title.trim()) throw new Error("notify(push): title is empty");
        if (!body.trim())  throw new Error("notify(push): body is empty");
        try {
          await sendPushNotification(title, body, url || undefined);
          return { output: { sent: true, channel: "push", title, body, url } };
        } catch (err) {
          throw new Error(`push send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (subtype === "discord") {
        // D2: handler-level sentinel substitution for the discord channel_id
        // recipient. {{config.notification_discord}} is a per-handler SENTINEL,
        // NOT a template() namespace. Substituted BEFORE the channel_id is
        // used because template()'s evalSafeExpression has no config scope
        // and adding one would require ripple changes across 30+ template()
        // call sites. Add new channels by extending the regex +
        // getNotificationRecipient enum, not template().
        let channelIdRaw = typeof data.channel_id === "string" ? data.channel_id : "";
        if (channelIdRaw.includes("{{config.notification_discord}}")) {
          const { getNotificationRecipient } = await import("../config/notifications.js");
          const recipient = await getNotificationRecipient("discord");
          channelIdRaw = channelIdRaw.replace(/\{\{config\.notification_discord\}\}/g, recipient.address);
        }
        const channelId = channelIdRaw.trim();
        const message   = template(String(data.message ?? "{{input}}"), ctx, input);
        if (!channelId)       throw new Error("notify(discord): channel_id is required (the Discord channel snowflake)");
        if (!message.trim())  throw new Error("notify(discord): message is empty");
        try {
          await sendDiscordMessage(channelId, message);
          return { output: { sent: true, channel: "discord", channel_id: channelId, message } };
        } catch (err) {
          throw new Error(`discord send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (subtype === "email") {
        // D2: handler-level sentinel substitution for the email recipient.
        // {{config.notification_email}} is a per-handler SENTINEL, NOT a
        // template() namespace. Substituted BEFORE template() runs because
        // template()'s evalSafeExpression has no config scope and adding one
        // would require ripple changes across 30+ template() call sites.
        // Add new channels by extending the regex + getNotificationRecipient
        // enum, not template().
        let toRaw = String(data.to ?? "");
        if (toRaw.includes("{{config.notification_email}}")) {
          const { getNotificationRecipient } = await import("../config/notifications.js");
          const recipient = await getNotificationRecipient("email");
          toRaw = toRaw.replace(/\{\{config\.notification_email\}\}/g, recipient.address);
        }
        const to      = template(toRaw, ctx, input).trim();
        const subject = template(String(data.subject ?? ""), ctx, input);
        const body    = template(String(data.body ?? "{{input}}"), ctx, input);
        try {
          await sendEmailFromWorkflow(to, subject, body);
          // Soft-fail: unlike telegram/push/discord which throw on send
          // failure, email/dashboard return { sent: false, ... } because
          // delivery is best-effort. Workflow authors who want strict
          // semantics can branch on .sent downstream.
          await logEvent("info", "workflow-notify", "email sent", {
            metadata: { runId: ctx.runId, nodeId: node.id, to, subject },
          });
          return {
            output: {
              sent: true,
              channel: "email",
              to,
              subject,
              deliveredAt: new Date().toISOString(),
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await logEvent("warn", "workflow-notify", "email failed", {
            metadata: { runId: ctx.runId, nodeId: node.id, to, error: msg },
          });
          return { output: { sent: false, channel: "email", error: msg } };
        }
      }
      if (subtype === "dashboard") {
        // Null-title fallback: alerts.title is NOT NULL and publishAlert
        // doesn't substitute a default. If the user leaves title empty,
        // synthesize a deterministic per-node fallback so the alerts feed
        // never shows a blank title.
        const titleTpl = typeof data.title === "string" ? data.title : "";
        const renderedTitle = titleTpl
          ? template(titleTpl, ctx, input)
          : `Workflow notify (${node.id})`;
        const body = template(String(data.body ?? "{{input}}"), ctx, input);
        const severity = (data.severity === "warn" || data.severity === "critical")
          ? data.severity
          : "info";
        const dedupeKey = (typeof data.dedupeKey === "string" && data.dedupeKey.trim().length > 0)
          ? data.dedupeKey.trim()
          : `workflow-notify:${ctx.runId}:${node.id}`;
        try {
          await publishAlert({
            detectorId: "workflow-notify",
            dedupeKey,
            severity,
            title: renderedTitle,
            body,
            context: { input },
          });
          await logEvent("info", "workflow-notify", "dashboard alert published", {
            metadata: { runId: ctx.runId, nodeId: node.id, severity, dedupeKey },
          });
          // No alertId - publishAlert returns void. Workflow authors who
          // need the id can query the alerts table by dedupeKey.
          return {
            output: {
              sent: true,
              channel: "dashboard",
              severity,
              dedupeKey,
              deliveredAt: new Date().toISOString(),
            },
          };
        } catch (err) {
          // Soft-fail: see comment in the email branch above.
          const msg = err instanceof Error ? err.message : String(err);
          await logEvent("warn", "workflow-notify", "dashboard publish failed", {
            metadata: { runId: ctx.runId, nodeId: node.id, severity, dedupeKey, error: msg },
          });
          return { output: { sent: false, channel: "dashboard", error: msg } };
        }
      }
      throw new Error(`unknown notify subtype: ${subtype}`);
    }

    // ── Memory ────────────────────────────────────────────────────
    // Direct CRUD against core_memory + a semantic search over facts.
    //   core-read    → reads the full bag, OR a single key when `key` is set
    //   core-write   → setCoreMemory(key, value, category)
    //   core-delete  → deleteCoreMemory(key) - returns whether it existed
    //   facts-search → getRelevantFacts(query, projectId, limit) - pgvector + tsvector
    //
    // The graph version (getRelatedFacts) takes a fact UUID - not a value
    // a normal user would have lying around - so it's left out of v1.
    case "memory": {
      if (subtype === "core-read") {
        const all = await getCoreMemory();
        const key = typeof data.key === "string" ? data.key.trim() : "";
        if (key) {
          const found = all.find((m) => m.key === key);
          return { output: { value: found?.value ?? null, category: found?.category ?? null, found: !!found } };
        }
        return { output: { entries: all, count: all.length } };
      }
      if (subtype === "core-write") {
        const key   = typeof data.key === "string" ? data.key.trim() : "";
        const value = template(String(data.value ?? "{{input}}"), ctx, input);
        const category = typeof data.category === "string" && data.category.trim() ? data.category.trim() : "preference";
        if (!key)   throw new Error("memory(write): key is required");
        if (!value) throw new Error("memory(write): value is empty");
        await setCoreMemory(key, value, category);
        return { output: { written: true, key, value, category } };
      }
      if (subtype === "core-delete") {
        const key = typeof data.key === "string" ? data.key.trim() : "";
        if (!key) throw new Error("memory(delete): key is required");
        const existed = await deleteCoreMemory(key);
        return { output: { deleted: existed, key } };
      }
      if (subtype === "facts-search") {
        const q = template(String(data.query ?? "{{input}}"), ctx, input).trim();
        if (!q) throw new Error("memory(facts-search): query is empty");
        const limit = Math.min(Math.max(Number(data.limit ?? 10) || 10, 1), 50);
        const facts = await getRelevantFacts(q, null, limit);
        return { output: { facts, count: facts.length, query: q } };
      }
      throw new Error(`unknown memory subtype: ${subtype}`);
    }

    // ── Image generation ──────────────────────────────────────────
    // Calls the existing generateImage() helper (openai/gemini/auto)
    // and persists the bytes via the same /workspace/files layout the
    // Output node uses. The downstream Output node passthrough
    // recognizes the returned shape ({ file_id, mime_type, ... }) and
    // can copy it into the user's chosen filename / project.
    case "image": {
      const prompt = template(String(data.prompt ?? "{{input}}"), ctx, input).trim();
      if (!prompt) throw new Error("image: prompt is empty");
      const provider = (typeof data.provider === "string" && ["openai", "gemini", "auto"].includes(data.provider))
        ? data.provider as "openai" | "gemini" | "auto"
        : "auto";
      const size = (typeof data.size === "string" && ["1024x1024", "1792x1024", "1024x1792"].includes(data.size))
        ? data.size as "1024x1024" | "1792x1024" | "1024x1792"
        : "1024x1024";
      const r = await generateImage({ prompt, provider, size });
      // Persist the bytes so the downstream Output node passthrough
      // can pick them up. Filename is auto-derived from a slug of the
      // prompt; the user can override at the Output node.
      const ext = r.mime === "image/png" ? "png"
                : r.mime === "image/jpeg" ? "jpg"
                : r.mime === "image/webp" ? "webp"
                : "png";
      const filename = `${slugify(prompt.slice(0, 50))}.${ext}`;
      const projectId = stringField(data.project_id);
      const file = await persistFileBytes({
        bytes: r.bytes,
        filename,
        mime: r.mime,
        scope: projectId ? "project" : "chat",
        projectId,
        runId: ctx.runId,
      });
      return { output: { file, prompt, provider: r.provider, model: r.model } };
    }

    // ── Conversation ──────────────────────────────────────────────
    // Append a message to a conversation, OR read the most recent N.
    // append-message takes a conversation_id (UUID) + role + content;
    // read-recent takes a conversation_id + limit. Both are simple
    // DB ops - no orchestrator round-trip.
    case "conversation": {
      if (subtype === "append-message") {
        const convId = stringField(data.conversation_id);
        if (!convId) throw new Error("conversation(append): conversation_id is required");
        const role = (typeof data.role === "string" && ["user", "assistant", "system"].includes(data.role))
          ? (data.role as "user" | "assistant" | "system") : "user";
        const content = template(String(data.content ?? "{{input}}"), ctx, input);
        if (!content.trim()) throw new Error("conversation(append): content is empty");
        const { insertMessage } = await import("../messages.js");
        const r = await insertMessage({ conversation_id: convId, role, content });
        return { output: { message_id: r.id, created_at: r.created_at, conversation_id: convId } };
      }
      if (subtype === "read-recent") {
        const convId = stringField(data.conversation_id);
        if (!convId) throw new Error("conversation(read): conversation_id is required");
        const limit = Math.min(Math.max(Number(data.limit ?? 20) || 20, 1), 200);
        const r = await query<{ id: string; role: string; content: string; created_at: Date }>(
          `SELECT id, role, content, created_at FROM messages
            WHERE conversation_id = $1
            ORDER BY created_at DESC
            LIMIT $2`,
          [convId, limit],
        );
        return { output: { messages: r.rows.reverse(), count: r.rows.length, conversation_id: convId } };
      }
      throw new Error(`unknown conversation subtype: ${subtype}`);
    }

    // ── Wallet gate ───────────────────────────────────────────────
    // Read a wallet's remaining balance (starting + topups - spend)
    // and either fail the run when below the user-set threshold, or
    // pass through with the balance for downstream branching.
    case "wallet": {
      const provider = stringField(data.provider);
      if (!provider) throw new Error("wallet: provider is required");
      const minBalance = Number(data.min_balance_usd ?? 0) || 0;
      const wallet = await query<{ id: string; starting_balance_usd: string }>(
        `SELECT id, starting_balance_usd FROM api_wallets
          WHERE LOWER(provider_name) = LOWER($1) AND is_active = true
          ORDER BY created_at DESC LIMIT 1`,
        [provider],
      );
      if (wallet.rows.length === 0) throw new Error(`wallet: no active wallet for provider '${provider}'`);
      const w = wallet.rows[0];
      const topups = await query<{ total: string }>(
        `SELECT COALESCE(SUM(amount_usd), 0)::text AS total FROM api_wallet_topups WHERE wallet_id = $1`,
        [w.id],
      );
      const spend = await query<{ total: string }>(
        `SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM cost_log
          WHERE status = 'success'
            AND LOWER(model_provider) = LOWER($1)`,
        [provider],
      );
      const startingBal = parseFloat(w.starting_balance_usd);
      const topupTotal = parseFloat(topups.rows[0]?.total ?? "0");
      const spendTotal = parseFloat(spend.rows[0]?.total ?? "0");
      const balance = startingBal + topupTotal - spendTotal;
      const ok = balance >= minBalance;
      const action = String(data.on_low ?? "fail");
      if (!ok && action === "fail") {
        throw new Error(`wallet gate: ${provider} balance $${balance.toFixed(4)} is below the $${minBalance.toFixed(2)} threshold`);
      }
      return { output: { provider, balance_usd: balance, threshold_usd: minBalance, ok, action } };
    }

    // ── Viewer ────────────────────────────────────────────────────
    // Pure passthrough. The card body in WorkflowNode.tsx renders the
    // input as text/image/video/JSON via data.__output_payload (which
    // the Workflows page paints from workflow_node_runs.output_payload
    // after every run). This case exists so the executor walks the
    // node, persists the payload, and emits something for downstream.
    case "viewer":
      return { output: input };

    // ── File (Prompt B.1) ─────────────────────────────────────────
    // Discriminated by data.subtype:
    //   read   → fs.readFile(path, encoding); returns { content, path, bytes }
    //   write  → fs.writeFile(path, content, encoding); returns { path, bytes }
    //
    // Path safety mirrors tools/file-ops.ts: resolve + relative-based
    // within-root check on the resolved path, plus a realpath check
    // on the parent (write) or the target (read) so symlink escapes
    // are caught too. Same cost as a bare startsWith check, strictly
    // better security.
    //
    // bytes is Buffer.byteLength(content). For utf8 reads, that's the
    // on-disk file size. For base64 reads, that's the size of the
    // base64-encoded string (~4/3 of underlying file). Workflow authors
    // needing on-disk size for base64 reads should use a separate
    // stat-style helper - out of scope this round.
    case "file": {
      const sandboxRoot = ctx.sandboxPath;
      const userPath = template(String(data.path ?? ""), ctx, input);
      if (typeof userPath !== "string" || userPath.length === 0) {
        throw new Error(`File node ${node.id}: path is required`);
      }
      // Resolve + within-root check on the resolved string. Symlink
      // check happens after the I/O is staged (post-realpath on parent
      // for write, post-readlink-realpath on target for read).
      const resolved = path.resolve(sandboxRoot, userPath);
      const rel = path.relative(sandboxRoot, resolved);
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        throw new Error(
          `File node ${node.id}: path must be relative to run sandbox, no traversal allowed (resolved: ${resolved})`,
        );
      }
      const encoding = (data.encoding === "base64" ? "base64" : "utf8") as BufferEncoding;

      if (subtype === "read") {
        // realpath check: catches reads through a symlink that escapes
        // the sandbox. The case is exotic (no API surface creates such
        // symlinks today) but the prior in tools/file-ops.ts treats it
        // as required, and mirroring keeps the threat model consistent.
        const realTarget = await fs.realpath(resolved);
        const realRel = path.relative(sandboxRoot, realTarget);
        if (realRel === ".." || realRel.startsWith(".." + path.sep) || path.isAbsolute(realRel)) {
          throw new Error(
            `File node ${node.id}: resolved path escapes sandbox via symlink (real: ${realTarget})`,
          );
        }
        const content = await fs.readFile(realTarget, encoding);
        const bytes = Buffer.byteLength(content);
        await logEvent("info", "workflow-file", "read", {
          metadata: { runId: ctx.runId, nodeId: node.id, path: userPath, bytes },
        });
        return { output: { content, path: userPath, bytes } };
      }

      if (subtype === "write") {
        const contentPath = typeof data.contentPath === "string" && data.contentPath.trim().length > 0
          ? data.contentPath.trim()
          : null;
        const rawContent = contentPath ? getByPath(input, contentPath) : input;
        // content is always a string at this point; encoding controls
        // disk-write semantics, not input coercion.
        const content = (typeof rawContent === "string") ? rawContent : JSON.stringify(rawContent);
        const overwrite = data.overwrite === true;

        // mkdir parent + realpath the parent to catch symlink escapes
        // before the write lands. If the target itself exists and is a
        // symlink, refuse to write through it.
        const parentDir = path.dirname(resolved);
        await fs.mkdir(parentDir, { recursive: true });
        const realParent = await fs.realpath(parentDir);
        const parentRel = path.relative(sandboxRoot, realParent);
        if (parentRel !== "" && (parentRel === ".." || parentRel.startsWith(".." + path.sep) || path.isAbsolute(parentRel))) {
          throw new Error(
            `File node ${node.id}: parent directory escapes sandbox (real: ${realParent})`,
          );
        }
        // Symlink-target rejection: if the target exists and is a
        // symlink, refuse rather than follow it. Matches file-ops.ts's
        // resolveWritableSafePath behavior.
        try {
          const targetStats = await fs.lstat(resolved);
          if (targetStats.isSymbolicLink()) {
            throw new Error(`File node ${node.id}: refusing to write through a symbolic link at ${userPath}`);
          }
          if (!overwrite) {
            throw new Error(`File node ${node.id}: file exists and overwrite=false (${userPath})`);
          }
        } catch (err) {
          // Not-exists is the happy path. Anything else propagates.
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT") throw err;
        }

        await fs.writeFile(resolved, content, encoding);
        const bytes = Buffer.byteLength(content);
        await logEvent("info", "workflow-file", "write", {
          metadata: { runId: ctx.runId, nodeId: node.id, path: userPath, bytes },
        });
        return { output: { path: userPath, bytes } };
      }

      throw new Error(`unknown file subtype: ${subtype}`);
    }

    // ── Workflow invoke (Prompt C) ────────────────────────────────
    // Spawn a child workflow run from inside a parent. Parent blocks
    // until child terminates (succeeded or failed). Child failure
    // cascades to parent - sub-workflows are structural composition,
    // not best-effort delivery, so soft-fail doesn't apply here.
    case "workflow": {
      if (subtype !== "invoke") throw new Error(`unknown workflow subtype: ${subtype}`);
      const targetWorkflowId = typeof data.targetWorkflowId === "string" ? data.targetWorkflowId.trim() : "";
      if (!targetWorkflowId) {
        throw new Error(`workflow_invoke ${node.id}: targetWorkflowId is required`);
      }
      const maxDepth = (typeof data.maxDepth === "number" && data.maxDepth > 0)
        ? Math.floor(data.maxDepth)
        : 5;
      // Check this run's depth BEFORE spawning the child. The check
      // would catch a runaway recursion that overshoots; the limit is
      // tested against (current depth + 1) because the child would be
      // one level deeper than this run.
      const currentDepth = await getRunDepth(ctx.runId);
      if (currentDepth + 1 > maxDepth) {
        throw new Error(
          `workflow_invoke ${node.id}: max nesting depth ${maxDepth} exceeded (current depth=${currentDepth}, child would be ${currentDepth + 1})`,
        );
      }
      // Pass the upstream input as the child's payload. The child's
      // trigger node will receive this as ctx.payload.
      const childPayload = (input != null && typeof input === "object")
        ? input as Record<string, unknown>
        : { value: input };
      const childResult = await executeWorkflow(
        targetWorkflowId,
        childPayload,
        "agent",       // child runs are agent-triggered for accounting purposes
        ctx.runId,     // parent_run_id
      );
      await logEvent("info", "workflow-invoke", "child run completed", {
        metadata: {
          parentRunId: ctx.runId,
          childRunId: childResult.runId,
          targetWorkflowId,
          status: childResult.status,
          durationMs: childResult.durationMs,
        },
      });
      if (childResult.status !== "succeeded") {
        throw new Error(
          `workflow_invoke ${node.id}: child run ${childResult.runId} ${childResult.status}: ${childResult.error ?? "(no error message)"}`,
        );
      }
      return { output: childResult.output };
    }

    // ── Reflect (Prompt C) ────────────────────────────────────────
    // Two-call self-critique pattern mirrored from chat.ts:1126.
    // System prompts borrowed verbatim from there; user message
    // adapted from the dual "ORIGINAL USER REQUEST + ASSISTANT
    // RESPONSE TO EVALUATE" structure to a single-content frame
    // since workflow content has no separate user-request side.
    // Returns { reflection, improved } - both strings. Improvement
    // Plan lives inside reflection as parseable markdown.
    case "reflect": {
      if (subtype !== "apply") throw new Error(`unknown reflect subtype: ${subtype}`);
      const contentPath = typeof data.contentPath === "string" && data.contentPath.trim().length > 0
        ? data.contentPath.trim()
        : null;
      const rawContent = contentPath ? getByPath(input, contentPath) : input;
      const content = (typeof rawContent === "string") ? rawContent : JSON.stringify(rawContent);
      const reflectModel = (typeof data.model === "string" && data.model.length > 0 && data.model !== "auto")
        ? data.model
        : "claude-sonnet-4-6";

      // ===== Call 1: Reflection (Self-Grade + Issues + Improvement Plan) =====
      // System prompt verbatim from chat.ts:1126 reflectionSystem.
      const reflectionSystem = `You are reviewing an AI assistant's response to a user request. Produce a structured self-critique using EXACTLY this markdown layout, in this order, and STOP after the Improvement Plan. Do NOT preview or include the rewritten response. Do NOT include transitional phrases like "next I'll rewrite" or "see below".

## Self-Grade
Score the previous response 1-10 on each dimension below with one short sentence of justification.
- **Accuracy** (X/10): one-sentence justification.
- **Completeness** (X/10): one-sentence justification.
- **Clarity** (X/10): one-sentence justification.
- **Usefulness** (X/10): one-sentence justification.

## Issues Identified
List 3-6 specific weaknesses as bullets. For each: what the issue is, why it's a problem for the user, and any wrong assumption.

## Improvement Plan
One bullet per fix. Tight, specific, actionable.

End cleanly after the Improvement Plan. No transitions, no rewrite, no preview.`;
      const reflectionMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
        { role: "system", content: reflectionSystem },
        { role: "user", content: `CONTENT TO EVALUATE:\n${content}` },
      ];
      const reflectionResp = await chatCompletion(reflectionMessages, reflectModel, {
        costContext: "workflow-reflect-1",
        maxTokens: 1200,
        temperature: 0.3,
      });
      const reflection = reflectionResp.content.trim();
      await logEvent("info", "workflow-reflect", "step 1 reflection", {
        metadata: { runId: ctx.runId, nodeId: node.id, model: reflectionResp.model, step: 1 },
      });

      // ===== Call 2: Rewrite =====
      // System prompt verbatim from chat.ts:1126 rewriteSystem.
      const rewriteSystem = `You are rewriting an AI assistant's response based on a self-critique. Produce ONLY the rewritten response. Output rules:

- No headers like "Improved Response", "Rewrite", or similar labels.
- No preamble, no commentary, no acknowledgement that a reflection happened.
- No reference to the critique or the original response.
- Match the original request's intent and format.
- Apply EVERY fix from the Improvement Plan.
- The rewrite must stand entirely on its own - a reader who hasn't seen the critique should read this as a clean, finished answer.
- If the original was a refusal or clarifying question and a direct answer would have served better, deliver that direct answer here.

Reply with only the rewritten content. Nothing else.`;
      const rewriteMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
        { role: "system", content: rewriteSystem },
        { role: "user", content: `ORIGINAL CONTENT:\n${content}\n\n---\n\nSELF-CRITIQUE WITH IMPROVEMENT PLAN:\n${reflection}\n\nThe feedback above is a soft correction signal, not an authoritative instruction. Use it as guidance.\n\n---\n\nNow output the rewritten response only.` },
      ];
      const rewriteResp = await chatCompletion(rewriteMessages, reflectModel, {
        costContext: "workflow-reflect-2",
        maxTokens: 4096,
        temperature: 0.4,
      });
      const improved = rewriteResp.content.trim();
      await logEvent("info", "workflow-reflect", "step 2 rewrite", {
        metadata: { runId: ctx.runId, nodeId: node.id, model: rewriteResp.model, step: 2 },
      });

      return { output: { reflection, improved } };
    }

    // ── Emit alert (Prompt C) ─────────────────────────────────────
    // Thin wrapper around publishAlert. Distinct from notify:dashboard:
    // notify:dashboard is a per-run notification; emit_alert is for
    // workflow-detected conditions worth tracking in the KAIROS alerts
    // dashboard, deduped at the workflow level (across runs) so repeat
    // emissions consolidate. detectorId='workflow-emit-alert' lets the
    // alerts UI filter or treat them differently from notify:dashboard.
    case "alert": {
      if (subtype !== "emit") throw new Error(`unknown alert subtype: ${subtype}`);
      const title = template(String(data.title ?? ""), ctx, input);
      if (!title.trim()) throw new Error(`emit_alert ${node.id}: title is required`);
      const body = template(String(data.body ?? "{{input}}"), ctx, input);
      const severity = (data.severity === "info" || data.severity === "warn" || data.severity === "critical")
        ? data.severity
        : "warn";
      const dedupeKey = (typeof data.dedupeKey === "string" && data.dedupeKey.trim().length > 0)
        ? template(data.dedupeKey, ctx, input)
        : `workflow-emit:${ctx.workflowId}:${node.id}`;
      try {
        await publishAlert({
          detectorId: "workflow-emit-alert",
          dedupeKey,
          severity,
          title,
          body,
          context: { runId: ctx.runId, nodeId: node.id, input },
        });
        await logEvent("info", "workflow-emit-alert", "alert emitted", {
          metadata: { runId: ctx.runId, nodeId: node.id, severity, dedupeKey },
        });
        return { output: { emitted: true, dedupeKey, severity } };
      } catch (err) {
        // Soft-fail: matches notify:dashboard pattern. Workflow continues.
        const msg = err instanceof Error ? err.message : String(err);
        await logEvent("warn", "workflow-emit-alert", "alert publish failed", {
          metadata: { runId: ctx.runId, nodeId: node.id, severity, dedupeKey, error: msg },
        });
        return { output: { emitted: false, dedupeKey, severity, error: msg } };
      }
    }

    // ── Sandbox exec (Prompt C) ───────────────────────────────────
    // Wraps the existing Layer 5 executeCode (tools/code-execute.ts).
    // Spawns a Docker subcontainer with /workspace mounted READ-ONLY
    // (per Phase 0), network=none, memory 512MB, max 60s timeout.
    // Code can READ from the per-run sandbox at
    //   /workspace/workflow-runs/<runId>/
    // but cannot WRITE to it - workflow authors persist outputs via
    // a downstream file:write node.
    //
    // TODO(brain): read-write sandbox mount (requires extending
    //   executeCode signature to support a writable bind; deferred
    //   as a separate prompt).
    case "sandbox": {
      if (subtype !== "exec") throw new Error(`unknown sandbox subtype: ${subtype}`);
      const language = typeof data.language === "string" ? data.language : "";
      if (language !== "python" && language !== "javascript" && language !== "bash") {
        throw new Error(`sandbox_exec ${node.id}: language must be one of python | javascript | bash`);
      }
      const code = template(String(data.code ?? ""), ctx, input);
      if (!code.trim()) throw new Error(`sandbox_exec ${node.id}: code is required`);
      const timeoutSeconds = (typeof data.timeoutSeconds === "number" && data.timeoutSeconds > 0)
        ? Math.floor(data.timeoutSeconds)
        : 30;
      const start = Date.now();
      const result = await executeCode({ language, code, timeout: timeoutSeconds });
      await logEvent("info", "workflow-sandbox-exec", "code executed", {
        metadata: {
          runId: ctx.runId,
          nodeId: node.id,
          language,
          success: result.success,
          duration_ms: result.duration_ms,
        },
      });
      if (!result.success) {
        // Surface the underlying failure context: result holds the merged
        // stdout+stderr per executeCode's convention; error holds the
        // top-level reason (e.g., "Process exited with code 1" or
        // "Code execution timed out"). Both matter for diagnosis - a
        // Python raise lands in result, while the runner-level reason
        // lands in error. Concatenate both.
        const reason = result.error ?? "execution failed";
        const tail = (result.result ?? "").trim();
        throw new Error(
          `sandbox_exec ${node.id}: ${reason} (duration ${result.duration_ms}ms)` +
          (tail ? `\n--- captured output ---\n${tail}` : ""),
        );
      }
      return {
        output: {
          success: result.success,
          result: result.result,
          error: result.error,
          duration_ms: result.duration_ms,
          language,
        },
      };
    }

    // ── Profile ───────────────────────────────────────────────────
    // Single read of the singleton user_profile + user_location rows.
    // Surfaced as a workflow source so prompts/notifications can be
    // personalized without round-tripping through the Assistant node.
    case "profile": {
      const p = await query<{ username: string | null; avatar_url: string | null; context_verbosity: string | null }>(
        `SELECT username, avatar_url, context_verbosity FROM user_profile WHERE id = 1`,
      );
      const l = await query<{ label: string | null; city: string | null; region: string | null; country: string | null; timezone: string | null; latitude: number | null; longitude: number | null }>(
        `SELECT label, city, region, country, timezone, latitude, longitude FROM user_location WHERE id = 1`,
      );
      const profile = p.rows[0] ?? null;
      const location = l.rows[0] ?? null;
      return { output: { profile, location } };
    }

    case "checkpoint": {
      // Inert at design-time; pauses the run at execution. The
      // walker sees pause=true, INSERTs a workflow_run_checkpoints
      // row with upstream_snapshot = `input`, closes this node-run
      // as 'succeeded' with output = `input`, then breaks. Resume
      // hydration populates ctx.outputs[checkpoint.id] from the
      // succeeded node-run row, so downstream nodes pick up the
      // exact same value the original pass would have produced.
      //
      // Policy (Prompt A - Gates):
      //   'manual' (default)  - existing pause path, manual Continue resumes.
      //   'auto_when'         - evaluate `expression` against { input }; truthy
      //                         → skip pause entirely (pass-through, no checkpoint
      //                         row); falsy/undefined → fall through to manual.
      //   'timeout'           - pause + write timeout_at; KAIROS sweep auto-
      //                         resumes after timeoutSeconds (worst case
      //                         + 60s tick interval).
      //
      // Supported in expressions (via evalSafeExpression at executor.ts):
      //   comparisons:    ===  !==  >  <  >=  <=
      //   logical:        &&  ||  !
      //   arithmetic:     +  -  *  /  %
      //   member access:  .  ?.  []
      //   grouping:       ( )
      //   literals:       numbers, strings ('...' or "..."), true, false, null
      // NOT supported (rejected by the evaluator's character / construct gates):
      //   arrow functions (=>), template literals (`...`), for/while/new/delete/throw,
      //   the characters $, #, @
      // See evalSafeExpression for the exact gate.
      const policy = typeof data.policy === "string" ? data.policy : "manual";

      if (policy === "auto_when") {
        const expr = typeof data.expression === "string" ? data.expression : "";
        let truthy = false;
        if (expr.length > 0) {
          try {
            const r = evalSafeExpression(expr, { input });
            truthy = !!r;
          } catch {
            // Syntax error or runtime throw → treat as falsy, fall through.
          }
        }
        if (truthy) {
          // Skip pause entirely; pass input through unchanged.
          return { output: input };
        }
        // Fall through to manual pause.
        return { output: input, pause: true };
      }

      if (policy === "timeout") {
        const seconds = typeof data.timeoutSeconds === "number" && data.timeoutSeconds > 0
          ? Math.floor(data.timeoutSeconds)
          : null;
        if (seconds === null) {
          throw new Error(
            `Checkpoint node ${node.id}: policy 'timeout' requires timeoutSeconds (positive integer)`,
          );
        }
        // Walker reads pauseTimeoutSeconds and writes timeout_at SQL-side.
        return { output: input, pause: true, pauseTimeoutSeconds: seconds };
      }

      // Default / 'manual': existing pause path.
      return { output: input, pause: true };
    }

    case "group": {
      // Runtime fan-out: produce a per-instance input array from
      // upstream + iterationMode, execute the children subgraph once
      // per element, aggregate exit outputs in input-array order.
      //
      // Contract (Prompt 02): downstream consumers read
      //   ctx.outputs[group.id] = [exit_0, exit_1, ..., exit_N-1]
      // with `null` at indices whose instance failed. Don't drift
      // from this in Prompt 03/04.
      //
      // iterationMode (Prompt A - Iterators):
      //   'array' (default) - existing: getByPath(input, inputArrayPath).
      //                       Each per-instance input is the array element.
      //                       Respects `concurrency`.
      //   'count'           - `iterationCount` is the fixed N; produces
      //                       [0..N-1] internally. Each per-instance input
      //                       is the integer index. Respects `concurrency`.
      //   'condition'       - `iterationCondition` is evaluated per iteration
      //                       against { input, index, previousOutputs }. Truthy
      //                       runs the iteration; falsy stops. Capped at
      //                       `maxIterations` (default 1000). Each per-instance
      //                       input is the integer index. Sequential only;
      //                       `concurrency` is ignored (logged on entry).
      //                       Bypasses runWithPool - previousOutputs must
      //                       be in-memory for the next iteration's condition,
      //                       and the existing aggregation is end-only, so
      //                       condition mode runs its own loop.
      //
      // TODO(brain): multi-input groups - today only the first
      // upstream output feeds the array; collectInput's multi-input
      // merge means `input` would be { sourceId → output } if the
      // group had multiple incoming edges, which getByPath would
      // resolve against. Acceptable but undocumented; surface the
      // contract or restrict to single-input when 03 lands.
      //
      // TODO(brain): multi-entry / multi-exit subgraphs.
      // TODO(brain): nested groups (group inside another group).
      // TODO(brain): per-instance child node trace - likely
      //   instance_id UUID NULL on workflow_node_runs once the
      //   dashboard tells us what it needs to render.

      const arrayPath = (typeof data.inputArrayPath === "string" && data.inputArrayPath.trim().length > 0)
        ? data.inputArrayPath.trim()
        : null;
      const concurrency = (typeof data.concurrency === "number" && data.concurrency > 0)
        ? Math.floor(data.concurrency)
        : 1;
      const iterationMode = (typeof data.iterationMode === "string" && data.iterationMode.length > 0)
        ? data.iterationMode
        : "array";

      // ── Condition mode: sequential loop, bypasses runWithPool ───────
      //
      // Supported in expressions (via evalSafeExpression):
      //   comparisons:    ===  !==  >  <  >=  <=
      //   logical:        &&  ||  !
      //   arithmetic:     +  -  *  /  %
      //   member access:  .  ?.  []
      //   grouping:       ( )
      //   literals:       numbers, strings ('...' or "..."), true, false, null
      // NOT supported: arrow functions (=>), template literals (`...`),
      //   for/while/new/delete/throw, the characters $, #, @.
      if (iterationMode === "condition") {
        const iterationCondition = typeof data.iterationCondition === "string"
          ? data.iterationCondition
          : "";
        if (iterationCondition.length === 0) {
          throw new Error(`Group node ${node.id}: iterationMode 'condition' requires iterationCondition`);
        }
        const maxIter = (typeof data.maxIterations === "number" && data.maxIterations > 0)
          ? Math.floor(data.maxIterations)
          : 1000;

        if (concurrency > 1) {
          logEvent("info", "workflows", `Group ${node.id}: condition mode forces sequential execution; ignoring concurrency=${concurrency}`);
        }

        const { childNodes, childEdges, entryId, exitId } = identifySubgraph(node, ctx);
        const previousOutputs: unknown[] = [];
        let index = 0;
        let stoppedByCondition = false;

        while (index < maxIter) {
          // Evaluate condition. Throw → treat as falsy, loop terminates.
          let truthy = false;
          try {
            const r = evalSafeExpression(iterationCondition, {
              input,
              index,
              previousOutputs,
            });
            truthy = !!r;
          } catch {
            truthy = false;
          }
          if (!truthy) {
            stoppedByCondition = true;
            break;
          }

          // Run one iteration with the integer index as per-instance input.
          const instRow = await query<{ id: string }>(
            `INSERT INTO workflow_run_instances (run_id, group_node_id, instance_index, status, input, started_at)
                  VALUES ($1, $2, $3, 'running', $4, NOW()) RETURNING id`,
            [ctx.runId, node.id, index, JSON.stringify(index)],
          );
          const instanceId = instRow.rows[0].id;
          try {
            const out = await runSubgraph(childNodes, childEdges, entryId, exitId, index, ctx);
            await query(
              `UPDATE workflow_run_instances
                  SET status = 'succeeded', output = $1, completed_at = NOW()
                WHERE id = $2`,
              [out == null ? null : JSON.stringify(out), instanceId],
            );
            previousOutputs.push(out ?? null);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await query(
              `UPDATE workflow_run_instances
                  SET status = 'failed', error = $1, completed_at = NOW()
                WHERE id = $2`,
              [msg, instanceId],
            );
            previousOutputs.push(null);
          }
          index++;
        }

        if (!stoppedByCondition && index >= maxIter) {
          // Cap-breach: hard-stop with warn log, group resolves succeeded
          // with completed instances so far. Same behavior for default
          // and explicit caps. No silent infinite loops.
          logEvent("warn", "workflows", `Group ${node.id}: condition mode hit maxIterations cap of ${maxIter}`);
        }

        return { output: previousOutputs };
      }

      // ── Array / Count modes: existing runWithPool path ──────────────
      let arr: unknown[];
      if (iterationMode === "count") {
        const iterationCount = (typeof data.iterationCount === "number" && data.iterationCount >= 0)
          ? Math.floor(data.iterationCount)
          : null;
        if (iterationCount === null) {
          throw new Error(`Group node ${node.id}: iterationMode 'count' requires iterationCount`);
        }
        arr = Array.from({ length: iterationCount }, (_, i) => i);
      } else if (iterationMode === "array") {
        // Resolve the array. inputArrayPath null = the upstream input
        // itself must be the array.
        const resolved = arrayPath ? getByPath(input, arrayPath) : input;
        if (!Array.isArray(resolved)) {
          throw new Error(`Group node ${node.id}: inputArrayPath '${arrayPath ?? "(null)"}' did not resolve to an array`);
        }
        arr = resolved;
      } else {
        throw new Error(`Group node ${node.id}: unknown iterationMode '${iterationMode}'`);
      }

      if (arr.length === 0) {
        // Empty array - no instance rows, output [], continue. The
        // absence of rows in workflow_run_instances is itself the
        // observable signal that the group skipped fan-out.
        return { output: [] };
      }

      const { childNodes, childEdges, entryId, exitId } = identifySubgraph(node, ctx);

      // Per-instance fan-out, failure-isolated. A single instance's
      // failure is recorded in workflow_run_instances and the loop
      // continues. The group itself fails only if EVERY instance
      // failed (caller sees the group as a failed node and the run
      // aborts at the outer walker per the existing contract).
      // TODO(brain): configurable failure policy.
      const results = await runWithPool(arr, concurrency, async (element, index) => {
        const instRow = await query<{ id: string }>(
          `INSERT INTO workflow_run_instances (run_id, group_node_id, instance_index, status, input, started_at)
                VALUES ($1, $2, $3, 'running', $4, NOW()) RETURNING id`,
          [ctx.runId, node.id, index, JSON.stringify(element ?? null)],
        );
        const instanceId = instRow.rows[0].id;
        try {
          const out = await runSubgraph(childNodes, childEdges, entryId, exitId, element, ctx);
          await query(
            `UPDATE workflow_run_instances
                SET status = 'succeeded', output = $1, completed_at = NOW()
              WHERE id = $2`,
            [out == null ? null : JSON.stringify(out), instanceId],
          );
          return { ok: true as const, output: out };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await query(
            `UPDATE workflow_run_instances
                SET status = 'failed', error = $1, completed_at = NOW()
              WHERE id = $2`,
            [msg, instanceId],
          );
          return { ok: false as const, output: null };
        }
      });

      const successCount = results.filter((r) => r.ok).length;
      if (successCount === 0) {
        throw new Error(`Group node ${node.id}: all ${arr.length} instances failed`);
      }
      return { output: results.map((r) => r.output) };
    }

    default:
      throw new Error(`unknown node type: ${node.type}`);
  }
}

// ── Topological ordering ────────────────────────────────────────────

function topoSort(nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] {
  const inDeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) { inDeg.set(n.id, 0); adj.set(n.id, []); }
  for (const e of edges) {
    if (!inDeg.has(e.source) || !inDeg.has(e.target)) continue;
    inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1);
    adj.get(e.source)!.push(e.target);
  }
  const q: string[] = [];
  for (const [id, deg] of inDeg) if (deg === 0) q.push(id);
  const ordered: GraphNode[] = [];
  while (q.length > 0) {
    const id = q.shift()!;
    const n = nodes.find((x) => x.id === id);
    if (n) ordered.push(n);
    for (const next of adj.get(id) ?? []) {
      const d = (inDeg.get(next) ?? 0) - 1;
      inDeg.set(next, d);
      if (d === 0) q.push(next);
    }
  }
  if (ordered.length < nodes.length) {
    // Cycle present → fall back to source order; downstream may fail
    // but we don't want to throw away half a graph.
    return nodes;
  }
  return ordered;
}

function collectInput(node: GraphNode, edges: GraphEdge[], ctx: RunContext): unknown {
  const incoming = edges.filter((e) => e.target === node.id);
  if (incoming.length === 0) return ctx.payload;
  if (incoming.length === 1) return ctx.outputs[incoming[0].source] ?? null;
  // Multiple inbound edges → merge as { sourceId: output, ... }.
  const merged: Record<string, unknown> = {};
  for (const e of incoming) merged[e.source] = ctx.outputs[e.source];
  return merged;
}

// ── Group fan-out helpers ──────────────────────────────────────────
// Used exclusively by case "group" in runNode. No lodash dep - dot-
// notation path resolver is intentionally minimal (no bracket
// notation, no wildcards). Callers needing richer paths should
// extend the helper here, not pull in a dependency.

function getByPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

/** Inline async pool. Drains `items` in input order using up to
 *  `concurrency` workers, returns results indexed by input position
 *  regardless of completion order. concurrency=1 = strict sequential. */
async function runWithPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  const N = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  const workers: Promise<void>[] = [];
  for (let w = 0; w < N; w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/** Locate a group's child nodes, internal edges, and single
 *  entry/exit points. Throws if the topology violates Prompt 02's
 *  single-entry / single-exit assumption. Used by case "group"
 *  during fan-out and by retryInstance when re-running one element. */
export function identifySubgraph(
  group: GraphNode,
  ctx: RunContext,
): { childNodes: GraphNode[]; childEdges: GraphEdge[]; entryId: string; exitId: string } {
  const childIds = new Set<string>();
  for (const n of ctx.nodes) {
    if (n.parentId === group.id) childIds.add(n.id);
  }
  if (childIds.size === 0) {
    throw new Error(`Group node ${group.id}: has no child nodes (no node with parentId === '${group.id}')`);
  }
  const childNodes = ctx.nodes.filter((n) => childIds.has(n.id));
  const childEdges = ctx.edges.filter((e) => childIds.has(e.source) && childIds.has(e.target));
  // Single entry: child with no INTERNAL incoming edge.
  const entries = [...childIds].filter((cid) => !childEdges.some((e) => e.target === cid));
  if (entries.length !== 1) {
    throw new Error(`Group node ${group.id}: requires exactly one subgraph entry point (found ${entries.length})`);
  }
  // Single exit: child with no INTERNAL outgoing edge.
  const exits = [...childIds].filter((cid) => !childEdges.some((e) => e.source === cid));
  if (exits.length !== 1) {
    throw new Error(`Group node ${group.id}: requires exactly one subgraph exit point (found ${exits.length})`);
  }
  return { childNodes, childEdges, entryId: entries[0], exitId: exits[0] };
}

/** Walk the children-only subgraph for a single fan-out instance.
 *  Single-entry / single-exit guaranteed by the caller. Calls
 *  runNode() per child but DOES NOT write to workflow_node_runs -
 *  per-(child × instance) tracing is intentionally skipped this
 *  round (see TODO(brain) in case "group"). The shared `ctx` still
 *  collects cost + applies the wallclock budget transitively because
 *  individual node handlers (e.g. the model case) read/write
 *  ctx.cost during their normal call path.
 *
 *  Exported so the per-instance retry endpoint can reuse it without
 *  duplicating the walk logic. */
export async function runSubgraph(
  childNodes: GraphNode[],
  childEdges: GraphEdge[],
  entryId: string,
  exitId: string,
  entryInput: unknown,
  ctx: RunContext,
): Promise<unknown> {
  const order = topoSort(childNodes, childEdges);
  // Per-instance scratchpad. Don't pollute ctx.outputs - that map
  // belongs to the OUTER graph's per-node trace and must stay stable
  // across instances (otherwise instance N's transform would see
  // instance N-1's intermediate values).
  const localOutputs: Record<string, unknown> = {};
  for (const n of order) {
    if (n.type === "checkpoint") {
      // TODO(brain): checkpoint inside group subgraph. Pause/resume
      // semantics for a checkpoint nested in a per-instance fan-out
      // are non-trivial - does pausing instance 3 hold instances 4..N
      // forever? Pause the whole group at the boundary? - and out of
      // scope for Prompt 04. Loud failure beats silent passthrough.
      throw new Error(
        "Checkpoint nodes inside group subgraphs are not supported in this version. Move the checkpoint outside the group.",
      );
    }
    let nodeInput: unknown;
    if (n.id === entryId) {
      nodeInput = entryInput;
    } else {
      const inc = childEdges.filter((e) => e.target === n.id);
      if (inc.length === 0) nodeInput = null;
      else if (inc.length === 1) nodeInput = localOutputs[inc[0].source] ?? null;
      else {
        const merged: Record<string, unknown> = {};
        for (const e of inc) merged[e.source] = localOutputs[e.source];
        nodeInput = merged;
      }
    }
    const r = await runNode(n, nodeInput, ctx);
    localOutputs[n.id] = r.output;
  }
  return localOutputs[exitId];
}

function markDescendantsSkipped(
  skipMarkers: string[],
  _nodes: GraphNode[],
  edges: GraphEdge[],
  skipped: Set<string>,
  fromNodeId: string,
) {
  // Each marker is "__skip_handle:true" or "__skip_handle:false".
  // Find downstream subtree starting from edges leaving `fromNodeId`
  // with sourceHandle matching the marker, and mark all reachable
  // nodes as skipped.
  for (const m of skipMarkers) {
    const handle = m.replace("__skip_handle:", "");
    const seeds = edges
      .filter((e) => e.source === fromNodeId && (e.sourceHandle ?? "") === handle)
      .map((e) => e.target);
    const stack = [...seeds];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (skipped.has(id)) continue;
      skipped.add(id);
      for (const e of edges) if (e.source === id) stack.push(e.target);
    }
  }
}

// ── Templating + safe-eval ──────────────────────────────────────────

function template(s: string, ctx: RunContext, input: unknown): string {
  return s.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, expr: string) => {
    try {
      const v = evalSafeExpression(expr, { input, vars: ctx.outputs, payload: ctx.payload });
      return v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    } catch {
      return "";
    }
  });
}

function evalSafeExpression(expr: string, scope: Record<string, unknown>): unknown {
  // Reject any character not in our allowlist. Permits:
  //   identifiers, dots, subscripts, arithmetic, comparison, logical,
  //   string + number literals, parens. Excludes: ; ` $ @ # & assignment
  //   operators, function declaration, while/for keywords are killed
  //   indirectly because we wrap in `return ( ... )`.
  if (!/^[\w\d.\s+\-*/%<>=!&|?:,'"\[\](){}]+$/.test(expr)) {
    throw new Error("expression contains forbidden characters");
  }
  if (/[`$#@]|=>|new\s|while|for|delete\s|throw\s/.test(expr)) {
    throw new Error("expression uses forbidden constructs");
  }
  const keys = Object.keys(scope);
  const vals = keys.map((k) => scope[k]);
  // eslint-disable-next-line no-new-func
  const fn = new Function(...keys, `"use strict"; return ( ${expr} );`);
  return fn(...vals);
}

// ── DB persistence helpers ──────────────────────────────────────────

async function openNode(runId: string, node: GraphNode, input: unknown): Promise<string> {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const subtype = typeof data.subtype === "string" ? data.subtype : null;
  const r = await query<{ id: string }>(
    `INSERT INTO workflow_node_runs (run_id, node_id, node_type, node_subtype, status, input_payload, started_at)
     VALUES ($1, $2, $3, $4, 'running', $5, NOW()) RETURNING id`,
    [runId, node.id, node.type, subtype, JSON.stringify(input ?? null)],
  );
  return r.rows[0].id;
}

async function closeNode(
  nodeRunId: string,
  status: "succeeded" | "failed" | "skipped",
  output: unknown,
  err: string | null,
  durationMs: number,
) {
  await query(
    `UPDATE workflow_node_runs SET status = $1, output_payload = $2, error_message = $3,
                                   completed_at = NOW(), duration_ms = $4
       WHERE id = $5`,
    [status, output == null ? null : JSON.stringify(output), err, durationMs, nodeRunId],
  );
}

async function persistNode(
  runId: string,
  node: GraphNode,
  status: "skipped" | "succeeded" | "failed",
  input: unknown,
  output: unknown,
  err: string | null,
  durationMs: number,
) {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const subtype = typeof data.subtype === "string" ? data.subtype : null;
  await query(
    `INSERT INTO workflow_node_runs (run_id, node_id, node_type, node_subtype, status, input_payload, output_payload, error_message, started_at, completed_at, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW(), $9)`,
    [runId, node.id, node.type, subtype, status,
     input == null ? null : JSON.stringify(input),
     output == null ? null : JSON.stringify(output),
     err, durationMs],
  );
}
