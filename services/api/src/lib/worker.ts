// H8: BullMQ worker processor extracted from index.ts. Handles all job types:
// summarize-conversation, backup-db, generate-skill, test-skill, detect-pattern,
// weekly-report, prune-logs, meta-harness-scan, scheduled-task, analyze-failure,
// extract-facts, and the subtask execution path.
import type { Job } from "./queue.js";
import { query } from "./db.js";
import { taskQueue } from "./queue.js";
import { broadcastEvent } from "./websocket.js";
import { sendPushNotification } from "./push.js";
import { createApproval } from "./approval.js";
import { executeSubtask } from "./executor.js";
import { getReadySubtasks, checkTaskComplete, assembleResult, handleSubtaskFailure } from "./executor.js";
import { logEvent } from "./observability/logger.js";
import type { Subtask, Assistant } from "../types/index.js";

export async function subtaskProcessor(job: Job<Record<string, unknown>>): Promise<void> {
  // Dead-letter self-test: fails once per token (permanent under attempts:1),
  // then succeeds on retry. Drives the DLQ proof; no side effects.
  if (job.name === "dlq-selftest") {
    const { runDlqSelftest } = await import("./dead-letter-selftest.js");
    runDlqSelftest(String(job.data.token ?? ""));
    return;
  }

  // Handle summarize-conversation jobs
  if (job.name === "summarize-conversation") {
    const { summarizeConversation } = await import("./memory/summarizer.js");
    await summarizeConversation(
      job.data.conversationId as string,
      job.data.messages as Array<{ role: string; content: string; created_at: Date }>,
      { privacy: job.data.privacy as "required" | "preferred" | undefined }
    );
    return;
  }

  // Weekly Reflect digest (repeatable, Sunday 6 PM LA). Pref-gated inside.
  if (job.name === "reflect-digest") {
    const { runReflectDigest } = await import("./reflect/digest.js");
    await runReflectDigest();
    return;
  }

  // Handle backup-db jobs (repeatable; BullMQ auto-fires the next run)
  if (job.name === "backup-db") {
    const { runBackup, pruneBackups } = await import("./backup.js");
    const result = await runBackup();
    const pruned = await pruneBackups(parseInt(process.env.LOG_RETENTION_DAYS ?? "30", 10));
    logEvent("info", "backup", `Daily backup completed: ${result.filename}. Pruned ${pruned} old backup(s).`);
    return;
  }

  // Handle chatjimmy-canary jobs (repeatable; BullMQ auto-fires the next run, so
  // no self-re-arm here). Direct demo probe + transition-only Telegram alert.
  if (job.name === "chatjimmy-canary") {
    const { runChatjimmyCanary } = await import("./chatjimmy-canary.js");
    await runChatjimmyCanary();
    return;
  }

  // Handle generate-skill jobs
  if (job.name === "generate-skill") {
    const { generateSkillCandidate } = await import("./autoskill/generator.js");
    await generateSkillCandidate(job.data.patternId as string);
    return;
  }

  // Handle test-skill jobs
  if (job.name === "test-skill") {
    const { testSkillCandidate } = await import("./autoskill/tester.js");
    await testSkillCandidate(job.data.candidateId as string);
    return;
  }

  // Handle detect-pattern jobs
  if (job.name === "detect-pattern") {
    const { detectPattern } = await import("./autoskill/detector.js");
    await detectPattern(job.data.taskId as string);
    return;
  }

  // Handle weekly-report jobs (repeatable; BullMQ auto-fires the next run)
  if (job.name === "weekly-report") {
    const { generateWeeklyReport } = await import("./observability/reporter.js");
    await generateWeeklyReport();
    return;
  }

  // Handle prune-logs jobs (repeatable; BullMQ auto-fires the next run)
  if (job.name === "prune-logs") {
    const { pruneLogs } = await import("./observability/reporter.js");
    await pruneLogs();
    return;
  }

  // Handle meta-harness-scan jobs (repeatable; cadence lives in
  // meta_harness_config and is runtime-adjustable via /v1/meta-harness/config)
  if (job.name === "meta-harness-scan") {
    const { runScheduledMetaHarnessScan } = await import("./meta-harness/schedule.js");
    await runScheduledMetaHarnessScan();
    return;
  }

  // Heartbeat pulse (BullMQ repeatable; OpenClaw-style proactive check-in)
  if (job.name === "heartbeat-beat") {
    const { runHeartbeat } = await import("./heartbeat/index.js");
    await runHeartbeat("schedule");
    return;
  }

  // Handle curator-scan jobs (repeatable; auto-files unfiled conversations
  // into folders when the Curator monitor is enabled — cadence in curator_config)
  if (job.name === "curator-scan") {
    const { runCuratorScan } = await import("./curator.js");
    await runCuratorScan();
    return;
  }

  // Handle Headhunter scheduled runs (BullMQ repeatable)
  if (job.name === "headhunter-run") {
    const { runPipeline } = await import("./headhunter/pipeline.js");
    await runPipeline("schedule");
    return;
  }

  // Handle scheduled-task jobs (user-defined cron schedules)
  if (job.name.startsWith("scheduled-task:")) {
    const { runScheduledTask, scheduleIdFromJobName } = await import("./schedules.js");
    const scheduleId = scheduleIdFromJobName(job.name);
    if (scheduleId) {
      await runScheduledTask(scheduleId);
    }
    return;
  }

  // Handle analyze-failure jobs
  if (job.name === "analyze-failure") {
    const { analyzeFailure } = await import("./observability/failure-analyzer.js");
    await analyzeFailure(job.data.taskId as string);
    return;
  }

  // Handle extract-facts jobs
  if (job.name === "extract-facts") {
    const { extractFacts } = await import("./memory/fact-extractor.js");
    await extractFacts(
      job.data.inputMessage as string,
      job.data.outputMessage as string,
      (job.data.taskId as string) ?? null,
      (job.data.conversationId as string) ?? null,
      (job.data.projectId as string) ?? null,
      { privacy: job.data.privacy as "required" | "preferred" | undefined }
    );
    return;
  }

  // Handle refresh-openrouter-catalog jobs (biweekly, v1.5.0)
  if (job.name === "refresh-openrouter-catalog") {
    const { runCatalogRefresh, scheduleOpenRouterRefresh } = await import("./openrouter-refresh.js");
    try {
      await runCatalogRefresh();
    } catch (err) {
      const { query: dbQuery } = await import("./db.js");
      await dbQuery(
        `INSERT INTO openrouter_catalog_snapshot (raw, model_count, error)
         VALUES ('{}'::jsonb, 0, $1)`,
        [err instanceof Error ? err.message : String(err)],
      );
      logEvent("error", "openrouter_refresh", `Refresh failed: ${err instanceof Error ? err.message : err}`);
    }
    // Always re-arm so a single failed run doesn't end the schedule.
    await scheduleOpenRouterRefresh();
    return;
  }

  // Handle agent_run jobs
  if (job.name === "agent_run") {
    const { runAgent } = await import("./agents/agent-runner.js");
    const controller = new AbortController();
    try {
      await runAgent(job.data.runId as string, controller.signal);
    } catch (err) {
      const { query: dbQuery } = await import("./db.js");
      await dbQuery(
        "UPDATE agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
        [err instanceof Error ? err.message : String(err), job.data.runId]
      );
    }
    return;
  }

  // Handle multi-agent-run jobs (Multi-Agents page)
  if (job.name === "multi-agent-run") {
    const { runMultiAgent } = await import("./multi-agents/executor.js");
    try {
      await runMultiAgent(job.data.runId as string);
    } catch (err) {
      const { query: dbQuery } = await import("./db.js");
      await dbQuery(
        "UPDATE multi_agent_runs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2",
        [err instanceof Error ? err.message : String(err), job.data.runId]
      );
    }
    return;
  }

  // ── Subtask execution path ──────────────────────────────────────────
  const { taskId, subtaskId } = job.data as { taskId: string; subtaskId: string };

  const subtaskResult = await query<Subtask>("SELECT * FROM subtasks WHERE id = $1", [subtaskId]);
  if (subtaskResult.rows.length === 0) throw new Error(`Subtask ${subtaskId} not found`);
  const subtask = subtaskResult.rows[0];

  const taskResult = await query<{ id: string; input_message: string; created_at: Date; plan: unknown }>(
    "SELECT id, input_message, created_at, plan FROM tasks WHERE id = $1", [taskId]
  );
  if (taskResult.rows.length === 0) throw new Error(`Task ${taskId} not found`);
  const task = taskResult.rows[0];

  // Check task timeout
  const taskTimeoutMs = parseInt(process.env.ORCHESTRATOR_TIMEOUT_MS ?? "600000", 10);
  const elapsed = Date.now() - new Date(task.created_at).getTime();
  if (elapsed > taskTimeoutMs) {
    await query("UPDATE subtasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: "Task timed out" }), subtaskId]);
    await query("UPDATE subtasks SET status = 'cancelled' WHERE task_id = $1 AND status IN ('pending', 'queued')", [taskId]);
    await query("UPDATE tasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: "Task timed out" }), taskId]);
    taskQueue.add("analyze-failure", { taskId }).catch(() => { /* fire-and-forget */ });
    return;
  }

  // Check approval
  const existingApproval = await query<{ id: string; status: string }>(
    "SELECT id, status FROM approvals WHERE subtask_id = $1 ORDER BY created_at DESC LIMIT 1", [subtaskId]
  );
  if (existingApproval.rows.length > 0 && existingApproval.rows[0].status === "pending") return;

  if (existingApproval.rows.length === 0 && task.plan) {
    const plan = task.plan as { subtasks: Array<{ key: string; approval: { tier: number; category: string; reason: string } | null }> };
    const planSubtask = plan.subtasks?.find((s) => s.key === subtask.key);
    if (planSubtask?.approval) {
      const category = planSubtask.approval.category || planSubtask.approval.reason || "Requires approval";
      const summary = planSubtask.approval.reason || planSubtask.approval.category || subtask.description;
      const approvalId = await createApproval(subtaskId, planSubtask.approval.tier as 1 | 2 | 3, category, summary);
      await query("UPDATE subtasks SET status = 'awaiting_input' WHERE id = $1", [subtaskId]);
      await query("UPDATE tasks SET status = 'awaiting_input' WHERE id = $1 AND status = 'executing'", [taskId]);
      broadcastEvent({
        type: "approval_request", task_id: taskId,
        data: { subtask_key: subtask.key, tier: planSubtask.approval.tier, category, summary, approval_id: approvalId },
        timestamp: new Date().toISOString(),
      });
      sendPushNotification("Approval Required", `Tier ${planSubtask.approval.tier}: ${summary.slice(0, 100)}`, `/tasks/${taskId}`).catch(() => { /* fire-and-forget */ });
      return;
    }
  }

  // Execute the subtask
  try {
    let assistant: Assistant;
    if (subtask.assistant_id) {
      const aResult = await query<Assistant>("SELECT * FROM assistants WHERE id = $1", [subtask.assistant_id]);
      if (aResult.rows.length === 0) throw new Error(`Assistant ${subtask.assistant_id} not found`);
      assistant = aResult.rows[0];
    } else {
      const aResult = await query<Assistant>("SELECT * FROM assistants WHERE is_default = true LIMIT 1");
      assistant = aResult.rows[0];
    }

    await query("UPDATE subtasks SET status = 'executing', started_at = NOW() WHERE id = $1", [subtaskId]);
    logEvent("info", "worker", `Subtask started: ${subtask.key}`, { taskId, subtaskId });
    broadcastEvent({ type: "subtask_update", task_id: taskId, data: { subtask_key: subtask.key, status: "executing" }, timestamp: new Date().toISOString() });

    const subtaskTimeoutMs = parseInt(process.env.SUBTASK_TIMEOUT_MS ?? "180000", 10);
    const result = await Promise.race([
      executeSubtask(subtask, task.input_message, assistant),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Subtask timed out")), subtaskTimeoutMs)),
    ]);

    await query(
      `UPDATE subtasks SET status = 'completed', output = $1, model_used = $2, input_tokens = $3,
       output_tokens = $4, latency_ms = $5, completed_at = NOW() WHERE id = $6`,
      [result.output, result.model, result.input_tokens, result.output_tokens, result.latency_ms, subtaskId]
    );
    logEvent("info", "worker", `Subtask completed: ${subtask.key}`, { taskId, subtaskId, metadata: { model: result.model, latency_ms: result.latency_ms } });
    broadcastEvent({ type: "subtask_update", task_id: taskId, data: { subtask_key: subtask.key, status: "completed", output_preview: result.output.slice(0, 200) }, timestamp: new Date().toISOString() });

    const ready = await getReadySubtasks(taskId);
    for (const readySt of ready) {
      await taskQueue.add("execute-subtask", { taskId, subtaskId: readySt.id });
    }

    const { complete, allSucceeded } = await checkTaskComplete(taskId);
    if (complete && allSucceeded) await assembleResult(taskId);
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await query("UPDATE subtasks SET status = 'failed', error_details = $1, completed_at = NOW() WHERE id = $2",
      [JSON.stringify({ error: errorMsg }), subtaskId]);
    logEvent("error", "worker", `Subtask failed: ${subtask.key}: ${errorMsg.slice(0, 200)}`, { taskId, subtaskId });
    await handleSubtaskFailure(subtask, taskId, errorMsg);
  }
}
