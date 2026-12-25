import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "./logger.js";

interface FailedTask {
  id: string;
  input_message: string;
  error_details: Record<string, unknown> | string | null;
  is_orchestrated: boolean;
}

interface FailedSubtask {
  key: string;
  description: string;
  status: string;
  error_details: Record<string, unknown> | string | null;
  model_used: string | null;
}

function stringifyError(err: Record<string, unknown> | string | null): string {
  if (err === null) return "unknown error";
  if (typeof err === "string") return err;
  return JSON.stringify(err);
}

interface AnalysisResult {
  what_happened: string;
  why: string;
  similar_count: number;
  recommendations: string[];
  severity: "low" | "medium" | "high" | "critical";
}

export async function analyzeFailure(taskId: string): Promise<void> {
  try {
    // 1. Load failed task
    const taskResult = await query<FailedTask>(
      "SELECT id, input_message, error_details, is_orchestrated FROM tasks WHERE id = $1 AND status = 'failed'",
      [taskId]
    );
    if (taskResult.rows.length === 0) return;
    const task = taskResult.rows[0];

    // 2. Load subtasks if orchestrated
    let subtaskSummary = "N/A (simple chat task)";
    if (task.is_orchestrated) {
      const subtasks = await query<FailedSubtask>(
        "SELECT key, description, status, error_details, model_used FROM subtasks WHERE task_id = $1 ORDER BY created_at",
        [taskId]
      );
      if (subtasks.rows.length > 0) {
        subtaskSummary = subtasks.rows
          .map((s) => `- ${s.key} [${s.status}]: ${s.description.slice(0, 100)}${s.error_details ? ` | Error: ${stringifyError(s.error_details).slice(0, 150)}` : ""}`)
          .join("\n");
      }
    }

    // 3. Load recent similar failures
    const recentFailures = await query<{ input_message: string; error_details: Record<string, unknown> | string | null; created_at: Date }>(
      "SELECT input_message, error_details, created_at FROM tasks WHERE status = 'failed' AND id != $1 ORDER BY created_at DESC LIMIT 5",
      [taskId]
    );
    const similarSummary = recentFailures.rows.length > 0
      ? recentFailures.rows.map((f) => `- "${f.input_message.slice(0, 80)}": ${stringifyError(f.error_details).slice(0, 150)}`).join("\n")
      : "No recent failures.";

    // 4. Build prompt and send to Haiku
    const errorStr = stringifyError(task.error_details);
    const userContent = `Task input: "${task.input_message}"
Task status: failed
Error details: ${errorStr}
Subtasks: ${subtaskSummary}
Recent similar failures (last 5): ${similarSummary}

Respond with JSON:
{
  "what_happened": "One sentence: what went wrong",
  "why": "One sentence: the root cause",
  "similar_count": 0,
  "recommendations": ["Actionable suggestion 1", "Actionable suggestion 2"],
  "severity": "low|medium|high|critical"
}`;

    // Self-analysis runs on Opus - see v1.1.1 spec Item 6.
    const response = await chatCompletion(
      [
        { role: "system", content: "You are analyzing a failed task in an AI agent system. Provide a concise root cause analysis. Respond with valid JSON only, no markdown fences." },
        { role: "user", content: userContent },
      ],
      "claude-opus",
      {
        costContext: "failure-analysis",
        maxTokens: 1024,
        temperature: 0.2,
      }
    );

    // 5. Parse response
    let analysis: AnalysisResult;
    try {
      const cleaned = response.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
      analysis = JSON.parse(cleaned) as AnalysisResult;
    } catch {
      // fire-and-forget: Fallback if Haiku returns non-JSON
      analysis = {
        what_happened: response.content.slice(0, 200),
        why: "Could not parse structured analysis",
        similar_count: 0,
        recommendations: [],
        severity: "medium",
      };
    }

    // Validate severity
    const validSeverities = ["low", "medium", "high", "critical"] as const;
    if (!validSeverities.includes(analysis.severity)) {
      analysis.severity = "medium";
    }

    // 6. Insert into failure_analyses
    await query(
      `INSERT INTO failure_analyses (task_id, what_happened, why, similar_failures, recommendations, severity)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        taskId,
        analysis.what_happened,
        analysis.why,
        analysis.similar_count ?? 0,
        analysis.recommendations ?? [],
        analysis.severity,
      ]
    );

    logEvent("info", "worker", `Failure analysis complete for task`, { taskId, metadata: { severity: analysis.severity } });
  } catch (err) {
    // Failure analysis itself failed - log but don't propagate
    logEvent("error", "worker", `Failure analysis error: ${err instanceof Error ? err.message : String(err)}`, { taskId });
  }
}
