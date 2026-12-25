import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { estimateTextTokens } from "../token-estimate.js";
import { taskQueue } from "../queue.js";
import { logEvent } from "../observability/logger.js";

const SIMILARITY_THRESHOLD = 0.85;
const LOOKBACK_DAYS = 30;
const MAX_SIMILAR = 10;

export async function detectPattern(taskId: string): Promise<void> {
  try {
    // 1. Load task embedding
    const taskResult = await query<{ embedding: string | null; input_message: string }>(
      "SELECT embedding, input_message FROM tasks WHERE id = $1 AND status = 'completed'",
      [taskId]
    );
    if (taskResult.rows.length === 0) return;
    const task = taskResult.rows[0];
    if (!task.embedding) return; // Embeddings disabled or not generated

    // 2. Find similar recent tasks
    const similar = await query<{ id: string; similarity: number; input_message: string }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS similarity, input_message
       FROM tasks
       WHERE embedding IS NOT NULL
         AND status = 'completed'
         AND created_at > NOW() - make_interval(days => $4)
         AND id != $2
         AND id NOT IN (SELECT unnest(task_ids) FROM prompt_patterns WHERE status NOT IN ('dismissed', 'rejected'))
       ORDER BY embedding <=> $1::vector
       LIMIT $3`,
      [task.embedding, taskId, MAX_SIMILAR, LOOKBACK_DAYS]
    );

    // 3. Filter by threshold
    const matches = similar.rows.filter((r) => r.similarity >= SIMILARITY_THRESHOLD);
    if (matches.length < 1) return; // Need at least 1 match + current = 2 total

    const allTaskIds = [taskId, ...matches.map((m) => m.id)];

    // 4. Check for existing pattern containing any of these tasks
    const existingPattern = await query<{ id: string; task_ids: string[] }>(
      `SELECT id, task_ids FROM prompt_patterns
       WHERE status NOT IN ('dismissed', 'rejected')
         AND task_ids && $1::uuid[]`,
      [allTaskIds]
    );

    if (existingPattern.rows.length > 0) {
      // Update existing pattern
      const pattern = existingPattern.rows[0];
      const mergedIds = [...new Set([...pattern.task_ids, ...allTaskIds])];
      await query(
        "UPDATE prompt_patterns SET task_ids = $1, task_count = $2, updated_at = NOW() WHERE id = $3",
        [mergedIds, mergedIds.length, pattern.id]
      );
      logEvent("info", "worker", `Pattern updated: ${pattern.id.slice(0, 8)}... (${mergedIds.length} tasks)`, {
        taskId,
        metadata: { pattern_id: pattern.id, task_count: mergedIds.length },
      });
      return;
    }

    // 5. Create new pattern
    const patternResult = await query<{ id: string }>(
      `INSERT INTO prompt_patterns (task_ids, task_count, status)
       VALUES ($1, $2, 'detected') RETURNING id`,
      [allTaskIds, allTaskIds.length]
    );
    const patternId = patternResult.rows[0].id;

    // 6. Generate pattern description via Haiku
    const taskInputs = [task.input_message, ...matches.map((m) => m.input_message)];
    const inputList = taskInputs.map((t, i) => `${i + 1}. "${t.slice(0, 200)}"`).join("\n");
    const patternSystemPrompt = "You describe recurring patterns in user requests. Respond with exactly one sentence.";
    const patternUserPrompt = `These tasks follow a similar pattern. Describe the pattern in one sentence:\n\n${inputList}`;
    // Conservative prefill estimate (shared with the nano guard) so the
    // nano-tier routing rule can gate on size; CJK counts ~1 token/char.
    const inputTokenEstimate = estimateTextTokens(patternSystemPrompt) + estimateTextTokens(patternUserPrompt);

    try {
      const descResponse = await chatCompletion(
        [
          { role: "system", content: patternSystemPrompt },
          { role: "user", content: patternUserPrompt },
        ],
        undefined,
        {
          routingContext: { assistantTier: "fast", context: "pattern-description", inputTokenEstimate },
          maxTokens: 128,
          temperature: 0.2,
        }
      );
      await query(
        "UPDATE prompt_patterns SET pattern_description = $1 WHERE id = $2",
        [descResponse.content.trim(), patternId]
      );
    } catch {
      // fire-and-forget: Description generation failed - pattern still created, just no description
    }

    logEvent("info", "worker", `New pattern detected: ${allTaskIds.length} similar tasks`, {
      taskId,
      metadata: { pattern_id: patternId, task_count: allTaskIds.length, threshold: SIMILARITY_THRESHOLD },
    });

    // 7. Enqueue skill generation
    taskQueue.add("generate-skill", { patternId }).catch(() => {});
  } catch (err) {
    logEvent("error", "worker", `Pattern detection failed: ${err instanceof Error ? err.message : String(err)}`, { taskId });
  }
}
