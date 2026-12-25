/**
 * Multi-Agent run executor.
 *
 * Picks up a row from `multi_agent_runs` and drives it to completion
 * via Orchestrator → (Planner →) Builder → Orchestrator-verify, with
 * up to MULTI_AGENT_MAX_REVISIONS revision rounds.
 *
 * Persists every turn into multi_agent_messages so the dashboard
 * timeline can render the full back-and-forth.
 *
 * Status transitions:
 *   running → verifying → revising? → complete | failed | blocked
 *
 * Wallclock cap: multi_agent_runs.max_duration_seconds (mirrors
 * agent_runs). On trip → status='blocked' (resumable via the future
 * Continue endpoint, mirroring the agent_runs pattern from v1.4.2).
 */
import { chatCompletion } from "../llm.js";
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { executeTool, getToolDefinitions, TOOL_DEFINITIONS, type ToolContext } from "../tools/registry.js";
import {
  buildOrchestratorSystemPrompt,
  buildPlannerSystemPrompt,
  buildBuilderSystemPrompt,
} from "./prompts.js";

const MAX_REVISIONS = parseInt(process.env.MULTI_AGENT_MAX_REVISIONS ?? "3", 10);

interface RunRow {
  id: string;
  conversation_id: string | null;
  tier: "two_agent" | "three_agent";
  orchestrator_model: string;
  planner_model: string | null;
  builder_model: string;
  status: string;
  revision_count: number;
  max_duration_seconds: number;
  user_prompt: string;
}

export async function runMultiAgent(runId: string): Promise<void> {
  const run = await loadRun(runId);
  if (!run) {
    logEvent("error", "multi-agents", `Run ${runId} not found`);
    return;
  }
  if (run.status !== "running") {
    logEvent("warn", "multi-agents", `Run ${runId} not in running state (${run.status}); skipping`);
    return;
  }

  const deadline = Date.now() + run.max_duration_seconds * 1000;
  const overBudget = () => Date.now() > deadline;

  try {
    let outcome: { final: string; verified: boolean } | null = null;
    let revisionFeedback: string | null = null;

    for (let round = 0; round <= MAX_REVISIONS; round++) {
      if (overBudget()) {
        await markBlocked(runId, "Wallclock budget exceeded before completion");
        return;
      }
      if (await abortIfCancelled(runId)) return;

      // Step 1: Orchestrator produces an instruction (or revision).
      const handoff = await orchestratorPlan(run, revisionFeedback);
      if (overBudget()) { await markBlocked(runId, "Wallclock budget exceeded after orchestrator plan"); return; }
      if (await abortIfCancelled(runId)) return;

      // Step 2: Build the actual deliverable.
      let builderOutput: string;
      if (run.tier === "two_agent") {
        builderOutput = await callBuilder(run, handoff.instruction);
      } else {
        builderOutput = await runPlannerLoop(run, handoff.instruction, deadline);
      }
      if (overBudget()) { await markBlocked(runId, "Wallclock budget exceeded after builder/planner"); return; }
      // Cancel before verify: skips a wasted verify LLM call AND avoids the
      // setStatus('verifying') write clobbering the endpoint's 'failed'.
      if (await abortIfCancelled(runId)) return;

      // Step 3: Orchestrator verifies.
      await setStatus(runId, "verifying");
      const verdict = await orchestratorVerify(run, handoff.instruction, builderOutput);
      // Cancel after verify: don't process the verdict or re-enter the revision
      // loop (which would setStatus back to running/revising over 'failed').
      if (await abortIfCancelled(runId)) return;

      if (verdict.pass) {
        outcome = { final: builderOutput, verified: true };
        break;
      }

      // Failed verification - record revision feedback and loop, unless cap reached.
      if (round >= MAX_REVISIONS) {
        outcome = { final: builderOutput, verified: false };
        break;
      }
      revisionFeedback = verdict.feedback || "Verification failed without specific feedback. Try a different approach.";
      await setStatus(runId, "revising");
      await query(`UPDATE multi_agent_runs SET revision_count = revision_count + 1 WHERE id = $1`, [runId]);
      run.revision_count++;
      await setStatus(runId, "running");
    }

    if (!outcome) {
      await markFailed(runId, "Executor exited the revision loop without an outcome");
      return;
    }

    if (outcome.verified) {
      await query(
        `UPDATE multi_agent_runs
            SET status = 'complete', final_output = $2, completed_at = NOW()
          WHERE id = $1`,
        [runId, outcome.final],
      );
    } else {
      await query(
        `UPDATE multi_agent_runs
            SET status = 'failed',
                final_output = $2,
                error = 'Revision cap reached without passing verification',
                completed_at = NOW()
          WHERE id = $1`,
        [runId, outcome.final],
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("error", "multi-agents", `Run ${runId} failed: ${msg}`);
    await markFailed(runId, msg);
  }
}

// ────────────────────── Role calls ──────────────────────

async function orchestratorPlan(
  run: RunRow,
  revisionFeedback: string | null,
): Promise<{ instruction: string }> {
  const system = await buildOrchestratorSystemPrompt({
    conversationId: run.conversation_id,
    userPrompt: run.user_prompt,
  });

  const userMessage = revisionFeedback
    ? `The previous attempt failed verification. Feedback:\n${revisionFeedback}\n\nOriginal user prompt:\n${run.user_prompt}\n\nProduce a revised instruction. Reply ONLY with JSON: {"instruction": "<single instruction for the next agent>"}`
    : `User prompt:\n${run.user_prompt}\n\nProduce ONE instruction for the next agent (${run.tier === "two_agent" ? "Builder" : "Planner"}). Reply ONLY with JSON: {"instruction": "<single instruction>"}`;

  await persistMessage(run.id, "orchestrator", "inbound", userMessage, run.orchestrator_model);

  const response = await chatCompletion(
    [
      { role: "system", content: system },
      { role: "user", content: userMessage },
    ],
    run.orchestrator_model,
    { jsonMode: true, costContext: `multi-agent:${run.id}:orchestrator-plan` },
  );

  await persistMessage(
    run.id,
    "orchestrator",
    "outbound",
    response.content,
    run.orchestrator_model,
    response.input_tokens,
    response.output_tokens,
    response.cost_usd,
  );

  const parsed = parseJson(response.content);
  const instruction = typeof parsed?.instruction === "string" ? parsed.instruction : response.content;
  return { instruction };
}

async function orchestratorVerify(
  run: RunRow,
  instruction: string,
  builderOutput: string,
): Promise<{ pass: boolean; feedback: string }> {
  const system = await buildOrchestratorSystemPrompt({
    conversationId: run.conversation_id,
    userPrompt: run.user_prompt,
  });
  const userMessage = `Original user prompt:\n${run.user_prompt}\n\nInstruction you issued:\n${instruction}\n\nResult delivered:\n${builderOutput}\n\nDoes the result satisfy the user's prompt? Reply ONLY with JSON: {"pass": true|false, "feedback": "<empty if pass, else what's wrong>"}`;

  await persistMessage(run.id, "orchestrator", "inbound", userMessage, run.orchestrator_model);

  const response = await chatCompletion(
    [
      { role: "system", content: system },
      { role: "user", content: userMessage },
    ],
    run.orchestrator_model,
    { jsonMode: true, costContext: `multi-agent:${run.id}:orchestrator-verify` },
  );

  await persistMessage(
    run.id,
    "orchestrator",
    "outbound",
    response.content,
    run.orchestrator_model,
    response.input_tokens,
    response.output_tokens,
    response.cost_usd,
  );

  const parsed = parseJson(response.content);
  return {
    pass: parsed?.pass === true,
    feedback: typeof parsed?.feedback === "string" ? parsed.feedback : "",
  };
}

async function callBuilder(run: RunRow, instruction: string): Promise<string> {
  const system = await buildBuilderSystemPrompt();
  const tools = await getBuilderTools();

  await persistMessage(run.id, "builder", "inbound", instruction, run.builder_model);

  const ctx: ToolContext = {
    assistantId: SYSTEM_ASSISTANT_ID,
    workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
    conversationId: run.conversation_id ?? undefined,
  };

  const response = await chatCompletion(
    [
      { role: "system", content: system },
      { role: "user", content: instruction },
    ],
    run.builder_model,
    {
      tools: tools.length > 0 ? tools : undefined,
      onToolCall: tools.length > 0
        ? async (name, args) => {
            const result = await executeTool(name, args, ctx);
            return result.success ? result.result : `Error: ${result.error ?? "tool failed"}`;
          }
        : undefined,
      costContext: `multi-agent:${run.id}:builder`,
    },
  );

  await persistMessage(
    run.id,
    "builder",
    "outbound",
    response.content,
    run.builder_model,
    response.input_tokens,
    response.output_tokens,
    response.cost_usd,
  );

  return response.content;
}

async function runPlannerLoop(run: RunRow, orchestratorInstruction: string, deadline: number): Promise<string> {
  if (!run.planner_model) throw new Error("planner_model required for three_agent tier");
  const system = await buildPlannerSystemPrompt();

  // Step A: Planner decomposes the goal into ordered steps.
  const decomposeMsg = `Goal from Orchestrator:\n${orchestratorInstruction}\n\nDecompose into an ordered list of steps. Reply ONLY with JSON: {"steps": ["<step 1>", "<step 2>", ...]}`;
  await persistMessage(run.id, "planner", "inbound", decomposeMsg, run.planner_model);

  const planResponse = await chatCompletion(
    [
      { role: "system", content: system },
      { role: "user", content: decomposeMsg },
    ],
    run.planner_model,
    { jsonMode: true, costContext: `multi-agent:${run.id}:planner-decompose` },
  );

  await persistMessage(
    run.id,
    "planner",
    "outbound",
    planResponse.content,
    run.planner_model,
    planResponse.input_tokens,
    planResponse.output_tokens,
    planResponse.cost_usd,
  );

  const parsedPlan = parseJson(planResponse.content);
  const steps = Array.isArray(parsedPlan?.steps)
    ? (parsedPlan.steps as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  if (steps.length === 0) {
    // Planner didn't decompose - fall back to a single-step run.
    return callBuilder(run, orchestratorInstruction);
  }

  // Step B: dispatch each step to the Builder sequentially.
  const stepResults: Array<{ step: string; result: string }> = [];
  for (const step of steps) {
    if (Date.now() > deadline) break;
    const result = await callBuilder(run, step);
    stepResults.push({ step, result });
  }

  // Step C: Planner aggregates Builder outputs.
  const aggregateMsg = `Step results:\n${stepResults
    .map((r, i) => `Step ${i + 1}: ${r.step}\nResult: ${r.result}`)
    .join("\n\n")}\n\nAggregate into a single final answer for the Orchestrator. Reply ONLY with JSON: {"aggregate": "<final answer>"}`;

  await persistMessage(run.id, "planner", "inbound", aggregateMsg, run.planner_model);

  const aggregateResponse = await chatCompletion(
    [
      { role: "system", content: system },
      { role: "user", content: aggregateMsg },
    ],
    run.planner_model,
    { jsonMode: true, costContext: `multi-agent:${run.id}:planner-aggregate` },
  );

  await persistMessage(
    run.id,
    "planner",
    "outbound",
    aggregateResponse.content,
    run.planner_model,
    aggregateResponse.input_tokens,
    aggregateResponse.output_tokens,
    aggregateResponse.cost_usd,
  );

  const parsedAggregate = parseJson(aggregateResponse.content);
  return typeof parsedAggregate?.aggregate === "string"
    ? parsedAggregate.aggregate
    : aggregateResponse.content;
}

// ────────────────────── Helpers ──────────────────────

// Synthetic assistant id for Multi-Agent Builder calls. Does NOT need
// to be a row in the assistants table - the tool registry only needs
// it to look up tool_permissions, and Multi-Agent Builder calls fall
// through to globally-enabled tools (via the registry's getToolDefinitions
// flow) without bypassPermissions because we explicitly want approval
// gates to fire normally for the user's tier policy.
const SYSTEM_ASSISTANT_ID = "00000000-0000-0000-0000-000000000000";

async function getBuilderTools(): Promise<Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }>> {
  // Try the real registry path first (per-assistant grants). With the
  // synthetic SYSTEM_ASSISTANT_ID this returns [], so fall back to the
  // global TOOL_DEFINITIONS table - every tool registered at boot,
  // unfiltered. The approval pipeline still enforces tier rules at
  // call time.
  const fromGrants = await getToolDefinitions(SYSTEM_ASSISTANT_ID);
  if (fromGrants.length > 0) return fromGrants;
  return Object.values(TOOL_DEFINITIONS);
}

async function loadRun(runId: string): Promise<RunRow | null> {
  const r = await query<RunRow>(
    `SELECT id, conversation_id, tier, orchestrator_model, planner_model,
            builder_model, status, revision_count, max_duration_seconds, user_prompt
       FROM multi_agent_runs WHERE id = $1`,
    [runId],
  );
  return r.rows[0] ?? null;
}

async function setStatus(runId: string, status: string): Promise<void> {
  await query(`UPDATE multi_agent_runs SET status = $2 WHERE id = $1`, [runId, status]);
}

async function markBlocked(runId: string, reason: string): Promise<void> {
  await query(
    `UPDATE multi_agent_runs
        SET status = 'blocked', error = $2
      WHERE id = $1`,
    [runId, reason],
  );
}

async function markFailed(runId: string, reason: string): Promise<void> {
  await query(
    `UPDATE multi_agent_runs
        SET status = 'failed', error = $2, completed_at = NOW()
      WHERE id = $1`,
    [runId, reason],
  );
}

/**
 * Cooperative cancellation. The POST /runs/:id/cancel endpoint flips a live
 * row to status='failed' out-of-band; the executor re-reads the row between
 * steps and bails so a cancelled run stops burning tokens instead of running
 * to its wallclock cap. Mid-run the executor only ever writes
 * running/verifying/revising, so ANY terminal status observed here came from
 * outside - treat it as a stop signal.
 */
async function isCancelled(runId: string): Promise<boolean> {
  try {
    const r = await query<{ status: string }>(
      `SELECT status FROM multi_agent_runs WHERE id = $1`,
      [runId],
    );
    const status = r.rows[0]?.status;
    return status === "failed" || status === "complete" || status === "blocked";
  } catch {
    // A transient read failure must not abort a healthy run - fail open.
    return false;
  }
}

async function abortIfCancelled(runId: string): Promise<boolean> {
  if (await isCancelled(runId)) {
    logEvent("info", "multi-agents", `Run ${runId} cancelled; executor stopping before next step`);
    return true;
  }
  return false;
}

async function persistMessage(
  runId: string,
  role: "orchestrator" | "planner" | "builder",
  direction: "inbound" | "outbound",
  content: string,
  model: string,
  tokensIn = 0,
  tokensOut = 0,
  cost = 0,
): Promise<void> {
  await query(
    `INSERT INTO multi_agent_messages
       (run_id, role, direction, content, model_used, cost_usd, tokens_in, tokens_out)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [runId, role, direction, content, model, cost, tokensIn, tokensOut],
  );
}

function parseJson(content: string): Record<string, unknown> | null {
  try {
    // Strip any accidental markdown fences before parse.
    const trimmed = content.trim().replace(/^```json\s*|\s*```$/gi, "").trim();
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}
