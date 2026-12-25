/**
 * AutoSkill generator - autonomous skill candidate writer.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. Candidate creation
 *   is autonomous and must not affect any user's cached system prompt.
 *   See lib/prompt/system-prompt-cache.ts.
 */
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { taskQueue } from "../queue.js";
import { logEvent } from "../observability/logger.js";

interface PatternTask {
  id: string;
  input_message: string;
  output_message: string | null;
  result: string | null;
}

export async function generateSkillCandidate(patternId: string): Promise<void> {
  try {
    // 1. Load pattern
    const patternResult = await query<{ id: string; task_ids: string[]; task_count: number; pattern_description: string | null }>(
      "SELECT id, task_ids, task_count, pattern_description FROM prompt_patterns WHERE id = $1",
      [patternId]
    );
    if (patternResult.rows.length === 0) return;
    const pattern = patternResult.rows[0];

    // 2. Update status
    await query("UPDATE prompt_patterns SET status = 'generating', updated_at = NOW() WHERE id = $1", [patternId]);

    // Load associated tasks
    const tasks = await query<PatternTask>(
      "SELECT id, input_message, output_message, result FROM tasks WHERE id = ANY($1)",
      [pattern.task_ids]
    );
    if (tasks.rows.length === 0) {
      await query("UPDATE prompt_patterns SET status = 'dismissed', updated_at = NOW() WHERE id = $1", [patternId]);
      return;
    }

    // 3. Build prompt and send to Sonnet
    const taskExamples = tasks.rows.map((t, i) => {
      const output = t.result ?? t.output_message ?? "(no output)";
      return `Task ${i + 1}:\n  Input: ${t.input_message}\n  Output: ${output.slice(0, 1500)}`;
    }).join("\n\n");

    const response = await chatCompletion(
      [
        {
          role: "system",
          content: `You are generating a reusable skill definition for an AI agent system. The skill should capture a repeating task pattern so it can be applied to future similar requests.

Here are ${tasks.rows.length} tasks that follow the same pattern:

${taskExamples}

Generate a complete skill definition in YAML format. Follow this exact structure:

name: <Human-readable name>
slug: <lowercase-hyphenated-slug>
description: <One sentence describing what this skill does>
category: <One of: code, research, writing, data, communication, general>
model_tier: any
required_tools: <List of tool names needed, or empty list>
instructions: |
  <Detailed step-by-step instructions an AI assistant would follow to execute this skill.
   Be specific. Include output format requirements.
   Reference the task examples for the expected quality level.>
examples:
  - input: <Example input based on the task patterns>
    output: <Example output snippet>

Return ONLY the YAML. No explanation, no markdown fences.`,
        },
        { role: "user", content: `Pattern description: ${pattern.pattern_description ?? "Recurring task pattern"}\n\nGenerate the skill YAML.` },
      ],
      undefined,
      {
        routingContext: { assistantTier: "balanced", context: "skill-generation" },
        maxTokens: 2048,
        temperature: 0.3,
      }
    );

    // 4. Parse YAML response
    const yamlContent = response.content.trim().replace(/^```(?:yaml)?\s*\n?/i, "").replace(/\n?```\s*$/, "");

    // Simple YAML field extraction (avoid adding a YAML library dependency)
    const getName = (y: string) => y.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? "";
    const getSlug = (y: string) => y.match(/^slug:\s*(.+)$/m)?.[1]?.trim() ?? "";
    const getDesc = (y: string) => y.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? "";
    const getCat = (y: string) => y.match(/^category:\s*(.+)$/m)?.[1]?.trim() ?? "general";
    const getModelTier = (y: string) => y.match(/^model_tier:\s*(.+)$/m)?.[1]?.trim() ?? "any";
    const getTools = (y: string): string[] => {
      const match = y.match(/^required_tools:\s*\[([^\]]*)\]/m);
      if (match) return match[1].split(",").map((t) => t.trim().replace(/['"]/g, "")).filter(Boolean);
      // Multi-line list format
      const lines: string[] = [];
      const toolMatch = y.match(/^required_tools:\s*\n((?:\s+-\s+.+\n?)*)/m);
      if (toolMatch) {
        for (const line of toolMatch[1].split("\n")) {
          const item = line.match(/^\s+-\s+(.+)/)?.[1]?.trim();
          if (item) lines.push(item);
        }
      }
      return lines;
    };
    const getInstructions = (y: string): string => {
      const match = y.match(/^instructions:\s*\|?\s*\n([\s\S]*?)(?=^(?:examples|required_tools|model_tier|$))/m);
      if (match) return match[1].replace(/^ {2}/gm, "").trim();
      return y.match(/^instructions:\s*(.+)$/m)?.[1]?.trim() ?? "";
    };

    const name = getName(yamlContent);
    const slug = getSlug(yamlContent);
    const description = getDesc(yamlContent);
    const instructions = getInstructions(yamlContent);

    if (!name || !slug || !description || !instructions) {
      logEvent("warn", "worker", `Skill generation produced invalid YAML (missing fields)`, { metadata: { pattern_id: patternId } });
      await query("UPDATE prompt_patterns SET status = 'dismissed', updated_at = NOW() WHERE id = $1", [patternId]);
      return;
    }

    // 5. Check slug collision
    let finalSlug = slug;
    const existingSkill = await query<{ slug: string }>(
      "SELECT slug FROM skills WHERE slug = $1",
      [slug]
    );
    const existingCandidate = await query<{ slug: string }>(
      "SELECT slug FROM skill_candidates WHERE slug = $1",
      [slug]
    );
    if (existingSkill.rows.length > 0 || existingCandidate.rows.length > 0) {
      for (let v = 2; v <= 10; v++) {
        const trySlug = `${slug}-v${v}`;
        const check = await query<{ slug: string }>(
          "SELECT slug FROM skills WHERE slug = $1 UNION SELECT slug FROM skill_candidates WHERE slug = $1",
          [trySlug]
        );
        if (check.rows.length === 0) { finalSlug = trySlug; break; }
      }
    }

    const category = getCat(yamlContent);
    const modelTier = getModelTier(yamlContent);
    const requiredTools = getTools(yamlContent);

    // Build examples JSON
    const examplesJson: Array<{ input: string; output: string }> = [];
    const exampleMatch = yamlContent.match(/examples:\s*\n([\s\S]*?)$/m);
    if (exampleMatch) {
      const inputMatch = exampleMatch[1].match(/input:\s*(.+)/);
      const outputMatch = exampleMatch[1].match(/output:\s*(.+)/);
      if (inputMatch && outputMatch) {
        examplesJson.push({ input: inputMatch[1].trim(), output: outputMatch[1].trim() });
      }
    }

    // 6. Insert candidate
    const candidateResult = await query<{ id: string }>(
      `INSERT INTO skill_candidates (pattern_id, name, slug, description, category, instructions, required_tools, model_tier, examples, yaml_content, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft') RETURNING id`,
      [patternId, name, finalSlug, description, category, instructions, requiredTools, modelTier, JSON.stringify(examplesJson), yamlContent]
    );
    const candidateId = candidateResult.rows[0].id;

    // 7. Update pattern status
    await query("UPDATE prompt_patterns SET status = 'testing', updated_at = NOW() WHERE id = $1", [patternId]);

    logEvent("info", "worker", `Skill candidate generated: ${name} (${finalSlug})`, {
      metadata: { pattern_id: patternId, candidate_id: candidateId, slug: finalSlug },
    });

    // 8. Enqueue self-testing
    taskQueue.add("test-skill", { candidateId }).catch(() => {});
  } catch (err) {
    logEvent("error", "worker", `Skill generation failed: ${err instanceof Error ? err.message : String(err)}`, {
      metadata: { pattern_id: patternId },
    });
    await query("UPDATE prompt_patterns SET status = 'dismissed', updated_at = NOW() WHERE id = $1", [patternId]).catch(() => {});
  }
}
