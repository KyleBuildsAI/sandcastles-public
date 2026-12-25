import { query } from "./db.js";
import { chatCompletion } from "./llm.js";
import { taskQueue } from "./queue.js";
import { replan } from "./orchestrator.js";
import { getToolDefinitions, executeTool } from "./tools/registry.js";
import { getSkill } from "./skills.js";
import { generateEmbedding } from "./embeddings.js";
import { broadcastEvent } from "./websocket.js";
import { sendPushNotification } from "./push.js";
import { logEvent } from "./observability/logger.js";
import type { Subtask, Assistant, AssistantListItem, ExecutionPlan } from "../types/index.js";

interface SubtaskResult {
  output: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
}

export async function executeSubtask(
  subtask: Subtask,
  taskInputMessage: string,
  assistant: Assistant
): Promise<SubtaskResult> {
  // Load outputs from dependency subtasks
  let dependencyContext = "";
  if (subtask.depends_on.length > 0) {
    const depResult = await query<{ key: string; output: string }>(
      "SELECT key, output FROM subtasks WHERE task_id = $1 AND key = ANY($2) AND status = 'completed' ORDER BY completed_at ASC",
      [subtask.task_id, subtask.depends_on]
    );
    if (depResult.rows.length > 0) {
      dependencyContext = "\n\n## Context from Previous Steps\n" +
        depResult.rows.map((d) => `### ${d.key}\n${d.output}`).join("\n\n");
    }
  }

  const userMessage = `## Your Task\n${subtask.description}${dependencyContext}\n\n## Original User Request\n${taskInputMessage}\n\nComplete your task. Focus only on what is asked. Your output will be used by subsequent steps or delivered as the final result.`;

  // Check for skill references in the subtask description
  let systemPrompt = assistant.system_prompt;
  const skillMatch = subtask.description.match(/[Uu]se the ['"]([a-z0-9-]+)['"]\s+skill/);
  if (skillMatch) {
    const skill = await getSkill(skillMatch[1]);
    if (skill) {
      let skillInstructions = skill.instructions;
      // Check for skill experiment
      const { checkExperiment } = await import("./experiments/engine.js");
      const skillExp = await checkExperiment("skill", skill.slug, subtask.task_id);
      if (skillExp && skillExp.variant === "b") {
        const mod = skillExp.modification as { instructions?: string };
        if (mod.instructions) skillInstructions = mod.instructions;
      }
      systemPrompt += `\n\n## Skill Instructions: ${skill.name}\n\n${skillInstructions}`;
    }
  }

  // Inject core memory + relevant facts
  const { formatCoreMemoryForPrompt } = await import("./memory/core-memory.js");
  const { getRelevantFacts, formatFactsForPrompt } = await import("./memory/fact-search.js");
  const coreBlock = await formatCoreMemoryForPrompt();
  if (coreBlock) systemPrompt += "\n\n" + coreBlock;
  const relevantFacts = await getRelevantFacts(subtask.description, undefined, 5);
  const factsBlock = formatFactsForPrompt(relevantFacts);
  if (factsBlock) systemPrompt += "\n\n" + factsBlock;

  const { renderUserContextBlock } = await import("./prompt/user-context.js");
  const userContextBlock = await renderUserContextBlock();
  if (userContextBlock) systemPrompt += "\n\n" + userContextBlock;

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessage },
  ];

  // Load tools for this assistant
  const toolDefs = await getToolDefinitions(assistant.id);

  const onToolCall = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await executeTool(name, args, {
      taskId: subtask.task_id,
      subtaskId: subtask.id,
      assistantId: assistant.id,
      workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
    });
    if (result.success) {
      logEvent("info", "tools", `Tool executed: ${name}`, { taskId: subtask.task_id, subtaskId: subtask.id, metadata: { tool: name, duration_ms: result.duration_ms } });
    } else {
      logEvent("error", "tools", `Tool failed: ${name}: ${result.error?.slice(0, 200)}`, { taskId: subtask.task_id, subtaskId: subtask.id, metadata: { tool: name } });
    }
    return result.success ? result.result : `Error: ${result.error}`;
  };

  const startTime = Date.now();
  const response = await chatCompletion(messages, undefined, {
    temperature: Number(assistant.temperature),
    maxTokens: assistant.max_tokens,
    tools: toolDefs.length > 0 ? toolDefs : undefined,
    onToolCall: toolDefs.length > 0 ? onToolCall : undefined,
    routingContext: {
      assistantTier: assistant.routing_tier ?? "balanced",
      assistantModel: assistant.model,
      taskId: subtask.task_id,
    },
    assistantSlug: assistant.slug,
    taskId: subtask.task_id,
    subtaskId: subtask.id,
  });
  const latencyMs = Date.now() - startTime;

  return {
    output: response.content,
    model: response.model,
    input_tokens: response.input_tokens,
    output_tokens: response.output_tokens,
    latency_ms: latencyMs,
  };
}

export async function getReadySubtasks(taskId: string): Promise<Subtask[]> {
  // A subtask is ready when it's pending and all its dependencies are completed
  const result = await query<Subtask>(
    `SELECT s.* FROM subtasks s
     WHERE s.task_id = $1
       AND s.status = 'pending'
       AND NOT EXISTS (
         SELECT 1 FROM unnest(s.depends_on) AS dep_key
         WHERE NOT EXISTS (
           SELECT 1 FROM subtasks d
           WHERE d.task_id = s.task_id
             AND d.key = dep_key
             AND d.status = 'completed'
         )
       )`,
    [taskId]
  );
  return result.rows;
}

export async function checkTaskComplete(taskId: string): Promise<{ complete: boolean; allSucceeded: boolean }> {
  const result = await query<{ total: string; terminal: string; completed: string }>(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE status IN ('completed', 'failed', 'cancelled')) AS terminal,
       COUNT(*) FILTER (WHERE status = 'completed') AS completed
     FROM subtasks WHERE task_id = $1`,
    [taskId]
  );
  const row = result.rows[0];
  const total = parseInt(row.total, 10);
  const terminal = parseInt(row.terminal, 10);
  const completed = parseInt(row.completed, 10);
  return {
    complete: total > 0 && terminal === total,
    allSucceeded: total > 0 && completed === total,
  };
}

export async function assembleResult(taskId: string): Promise<void> {
  // Find sink subtasks: keys not referenced in any other subtask's depends_on
  const allSubtasks = await query<{ key: string; output: string; depends_on: string[]; assistant_id: string | null }>(
    "SELECT key, output, depends_on, assistant_id FROM subtasks WHERE task_id = $1 AND status = 'completed'",
    [taskId]
  );

  const allDeps = new Set<string>();
  for (const st of allSubtasks.rows) {
    for (const dep of (st.depends_on ?? [])) {
      allDeps.add(dep);
    }
  }

  const sinks = allSubtasks.rows.filter((st) => !allDeps.has(st.key));

  let resultText: string;
  let sinkAssistantId: string | null = null;
  if (sinks.length === 1) {
    resultText = sinks[0].output ?? "";
    sinkAssistantId = sinks[0].assistant_id;
  } else if (sinks.length > 1) {
    resultText = sinks.map((s) => s.output ?? "").join("\n\n---\n\n");
    sinkAssistantId = sinks[0].assistant_id;
  } else {
    resultText = "No output produced.";
  }

  // Save result to task
  await query(
    "UPDATE tasks SET result = $1, status = 'completed', completed_at = NOW() WHERE id = $2",
    [resultText, taskId]
  );

  broadcastEvent({
    type: "task_complete",
    task_id: taskId,
    data: { result_preview: resultText.slice(0, 500) },
    timestamp: new Date().toISOString(),
  });

  // Push notification
  const taskInfo = await query<{ input_message: string }>("SELECT input_message FROM tasks WHERE id = $1", [taskId]);
  const inputMsg = taskInfo.rows[0]?.input_message ?? "Task";
  sendPushNotification("Task Complete", `"${inputMsg.slice(0, 50)}..." finished`, `/tasks/${taskId}`).catch(() => {});

  // Fire and forget - async fact extraction
  if (process.env.FACT_EXTRACTION_ENABLED !== "false") {
    const convResult2 = await query<{ conversation_id: string }>(
      "SELECT DISTINCT conversation_id FROM messages WHERE task_id = $1 LIMIT 1", [taskId]
    );
    taskQueue.add("extract-facts", {
      inputMessage: inputMsg,
      outputMessage: resultText.slice(0, 3000),
      taskId,
      conversationId: convResult2.rows[0]?.conversation_id ?? null,
    }).catch(() => {});
  }

  // Fire and forget - async pattern detection
  taskQueue.add("detect-pattern", { taskId }).catch(() => {});

  // Save as assistant message in the conversation
  // M6: Removed dead taskRow query (result was never used; convResult below is the actual lookup)
  const convResult = await query<{ conversation_id: string }>(
    "SELECT DISTINCT conversation_id FROM messages WHERE task_id = $1 LIMIT 1",
    [taskId]
  );

  if (convResult.rows.length > 0) {
    const { insertMessage } = await import("./messages.js");
    await insertMessage({
      conversation_id: convResult.rows[0].conversation_id,
      task_id: taskId,
      role: "assistant",
      content: resultText,
      assistant_id: sinkAssistantId,
    });
  }

  // Generate search vector and embedding for memory search
  try {
    const taskRow = await query<{ input_message: string }>(
      "SELECT input_message FROM tasks WHERE id = $1",
      [taskId]
    );
    if (taskRow.rows.length > 0) {
      const searchText = (taskRow.rows[0].input_message + " " + resultText).substring(0, 8000);
      // tasks.embedding is vector(1536) cloud; force cloud so the write matches
      // the column (local-first 768 fails the vector(1536) update).
      const embedding = await generateEmbedding(searchText, { modelOverride: "cloud" });
      const vectorStr = embedding ? `[${embedding.join(",")}]` : null;

      await query(
        `UPDATE tasks SET
          embedding = $1::vector,
          search_vector = to_tsvector('english', $2)
        WHERE id = $3`,
        [vectorStr, searchText, taskId]
      );
    }
  } catch (err) {
    logEvent("error", "executor", `Failed to generate task embedding/search_vector: ${err instanceof Error ? err.message : String(err)}`, { taskId });
  }
}

// Bounded re-planning: a failed subtask triggers a re-plan up to this many
// attempts (matching the agent path's iterative re-plan), then the task fails.
const MAX_REPLAN_ATTEMPTS = Number(process.env.DAG_MAX_REPLAN_ATTEMPTS) || 3;

export async function handleSubtaskFailure(
  subtask: Subtask,
  taskId: string,
  error: string
): Promise<void> {
  if (subtask.attempt < MAX_REPLAN_ATTEMPTS) {
    // Re-plan and retry (bounded by MAX_REPLAN_ATTEMPTS).
    try {
      const taskResult = await query<{ input_message: string; plan: ExecutionPlan }>(
        "SELECT input_message, plan FROM tasks WHERE id = $1",
        [taskId]
      );
      if (taskResult.rows.length === 0) return;

      const task = taskResult.rows[0];

      const assistantsResult = await query<AssistantListItem>(
        "SELECT id, name, slug, description, model, is_default, enabled, routing_tier FROM assistants WHERE enabled = true ORDER BY name"
      );

      const newPlan = await replan(
        task.plan,
        { key: subtask.key, error },
        task.input_message,
        assistantsResult.rows
      );

      // Cancel all pending subtasks from original plan
      await query(
        "UPDATE subtasks SET status = 'cancelled' WHERE task_id = $1 AND status = 'pending'",
        [taskId]
      );

      // Update task plan
      await query("UPDATE tasks SET plan = $1 WHERE id = $2", [JSON.stringify(newPlan), taskId]);

      // M9: Batch-load assistant slug→id map (was N+1 per subtask)
      const assistantMap = new Map<string, string>();
      for (const a of assistantsResult.rows) assistantMap.set(a.slug, a.id);

      // Insert new subtasks at the next attempt number (so a later failure can
      // re-plan again until MAX_REPLAN_ATTEMPTS is reached).
      const nextAttempt = subtask.attempt + 1;
      for (const st of newPlan.subtasks) {
        const assistantId = assistantMap.get(st.assistant) ?? null;

        await query(
          `INSERT INTO subtasks (task_id, key, description, assistant_id, status, depends_on, attempt)
           VALUES ($1, $2, $3, $4, 'pending', $5, $6)
           ON CONFLICT (task_id, key) DO NOTHING`,
          [taskId, st.key, st.description, assistantId, st.depends_on, nextAttempt]
        );
      }

      // Enqueue ready subtasks from new plan
      const ready = await getReadySubtasks(taskId);
      for (const readySt of ready) {
        await taskQueue.add("execute-subtask", {
          taskId,
          subtaskId: readySt.id,
        });
      }
    } catch (replanErr) {
      // Re-plan failed, fail the task
      await failTask(taskId, `Re-planning failed: ${replanErr instanceof Error ? replanErr.message : String(replanErr)}`);
    }
  } else {
    // Re-plan budget exhausted (attempt >= MAX_REPLAN_ATTEMPTS): fail the task.
    await failTask(taskId, error);
  }
}

async function failTask(taskId: string, error: string): Promise<void> {
  await query(
    "UPDATE subtasks SET status = 'cancelled' WHERE task_id = $1 AND status IN ('pending', 'queued')",
    [taskId]
  );
  await query(
    "UPDATE tasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
    [JSON.stringify({ error }), taskId]
  );

  broadcastEvent({
    type: "task_failed",
    task_id: taskId,
    data: { error },
    timestamp: new Date().toISOString(),
  });

  // Async failure analysis
  taskQueue.add("analyze-failure", { taskId }).catch(() => {});
}

export async function enqueueReadySubtasks(taskId: string): Promise<void> {
  const ready = await getReadySubtasks(taskId);
  for (const st of ready) {
    await taskQueue.add("execute-subtask", {
      taskId,
      subtaskId: st.id,
    });
  }
}
