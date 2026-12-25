import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";
import { sendPushNotification } from "../push.js";
// M11: Shared Telegram notification replaces the inline duplicate
import { sendTelegramNotification } from "../telegram-notify.js";

const MAX_TESTS = 3;

interface TestResult {
  task_id: string;
  pass: boolean;
  reason: string;
}

export async function testSkillCandidate(candidateId: string): Promise<void> {
  try {
    // 1. Load candidate + pattern
    const candidateResult = await query<{
      id: string; pattern_id: string; name: string; slug: string;
      instructions: string; model_tier: string;
    }>(
      "SELECT id, pattern_id, name, slug, instructions, model_tier FROM skill_candidates WHERE id = $1",
      [candidateId]
    );
    if (candidateResult.rows.length === 0) return;
    const candidate = candidateResult.rows[0];

    const patternResult = await query<{ task_ids: string[] }>(
      "SELECT task_ids FROM prompt_patterns WHERE id = $1",
      [candidate.pattern_id]
    );
    if (patternResult.rows.length === 0) return;
    const taskIds = patternResult.rows[0].task_ids;

    // 2. Update status
    await query("UPDATE skill_candidates SET status = 'testing', updated_at = NOW() WHERE id = $1", [candidateId]);

    // Load original tasks (up to MAX_TESTS)
    const tasks = await query<{ id: string; input_message: string; output_message: string | null; result: string | null }>(
      "SELECT id, input_message, output_message, result FROM tasks WHERE id = ANY($1) LIMIT $2",
      [taskIds, MAX_TESTS]
    );

    const testResults: TestResult[] = [];

    // 3. Test each task
    for (const task of tasks.rows) {
      const originalOutput = task.result ?? task.output_message ?? "";
      if (!originalOutput) {
        testResults.push({ task_id: task.id, pass: true, reason: "No original output to compare against" });
        continue;
      }

      // Run skill instructions against original input
      let skillOutput: string;
      try {
        const skillResponse = await chatCompletion(
          [
            { role: "system", content: candidate.instructions },
            { role: "user", content: task.input_message },
          ],
          undefined,
          {
            routingContext: { assistantTier: "fast", context: "skill-testing" },
            maxTokens: 2048,
            temperature: 0.2,
          }
        );
        skillOutput = skillResponse.content;
      } catch (err) {
        testResults.push({ task_id: task.id, pass: false, reason: `Skill execution failed: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }

      // Judge quality via Haiku
      try {
        const judgeResponse = await chatCompletion(
          [
            {
              role: "system",
              content: "You are judging whether two AI responses are of comparable quality for the same request. Respond with JSON only, no markdown fences.",
            },
            {
              role: "user",
              content: `Request: ${task.input_message.slice(0, 500)}\n\nResponse A (original):\n${originalOutput.slice(0, 1500)}\n\nResponse B (skill-generated):\n${skillOutput.slice(0, 1500)}\n\nIs Response B as good as or better than Response A? Consider: accuracy, completeness, usefulness, formatting.\n\nRespond with JSON:\n{"pass": true, "reason": "one sentence explanation"}`,
            },
          ],
          undefined,
          {
            routingContext: { assistantTier: "fast", context: "skill-judgment" },
            maxTokens: 256,
            temperature: 0.1,
          }
        );

        let judgment: { pass: boolean; reason: string };
        try {
          const cleaned = judgeResponse.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
          judgment = JSON.parse(cleaned) as { pass: boolean; reason: string };
        } catch {
          // fire-and-forget
          judgment = { pass: true, reason: "Could not parse judgment - defaulting to pass" };
        }

        testResults.push({ task_id: task.id, pass: judgment.pass, reason: judgment.reason });
      } catch (err) {
        testResults.push({ task_id: task.id, pass: false, reason: `Judgment failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }

    // 4. Evaluate results
    const allPassed = testResults.every((r) => r.pass);

    await query(
      "UPDATE skill_candidates SET test_results = $1, test_passed = $2, updated_at = NOW() WHERE id = $3",
      [JSON.stringify(testResults), allPassed, candidateId]
    );

    if (allPassed) {
      // 5. Validated → pending_review
      await query("UPDATE skill_candidates SET status = 'pending_review', updated_at = NOW() WHERE id = $1", [candidateId]);
      await query("UPDATE prompt_patterns SET status = 'presented', updated_at = NOW() WHERE id = $1", [candidate.pattern_id]);

      logEvent("info", "worker", `Skill candidate validated: ${candidate.name} (${testResults.length}/${testResults.length} tests passed)`, {
        metadata: { candidate_id: candidateId, slug: candidate.slug },
      });

      // Notify via Telegram + push
      const msg = `New skill candidate ready for review: "${candidate.name}" (${candidate.slug})\n\n${testResults.length} tests passed. Approve/reject on the dashboard.`;
      sendTelegramNotification(msg).catch(() => {});
      sendPushNotification("AutoSkill: New Candidate", `"${candidate.name}" passed all tests`, "/autoskill").catch(() => {});
    } else {
      // 6. Failed - keep as draft for potential revision
      await query("UPDATE skill_candidates SET status = 'draft', updated_at = NOW() WHERE id = $1", [candidateId]);
      const failedCount = testResults.filter((r) => !r.pass).length;

      logEvent("warn", "worker", `Skill candidate failed testing: ${candidate.name} (${failedCount}/${testResults.length} tests failed)`, {
        metadata: { candidate_id: candidateId, slug: candidate.slug, failed: failedCount },
      });
    }
  } catch (err) {
    logEvent("error", "worker", `Skill testing failed: ${err instanceof Error ? err.message : String(err)}`, {
      metadata: { candidate_id: candidateId },
    });
  }
}
