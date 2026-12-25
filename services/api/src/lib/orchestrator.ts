import { chatCompletion } from "./llm.js";
import { query } from "./db.js";
import { listSkills } from "./skills.js";
import { logEvent } from "./observability/logger.js";
import type { AssistantListItem, ExecutionPlan, SubtaskPlan } from "../types/index.js";

export interface AssistantTools {
  slug: string;
  tools: string[];
}

async function loadAssistantTools(assistants: AssistantListItem[]): Promise<AssistantTools[]> {
  const result = await query<{ slug: string; tool_name: string }>(
    `SELECT a.slug, t.name AS tool_name
     FROM tool_permissions tp
     JOIN assistants a ON tp.assistant_id = a.id
     JOIN tools t ON tp.tool_id = t.id
     WHERE tp.allowed = true AND t.enabled = true
     ORDER BY a.slug, t.name`
  );

  const toolMap = new Map<string, string[]>();
  for (const row of result.rows) {
    const existing = toolMap.get(row.slug) ?? [];
    existing.push(row.tool_name);
    toolMap.set(row.slug, existing);
  }

  return assistants.map((a) => ({
    slug: a.slug,
    tools: toolMap.get(a.slug) ?? [],
  }));
}

export interface SkillSummary {
  slug: string;
  name: string;
  description: string;
}

function buildPlanningPrompt(assistants: AssistantListItem[], assistantTools: AssistantTools[], skills: SkillSummary[]): string {
  const assistantList = assistants
    .map((a) => `- **${a.slug}** (${a.name}): ${a.description}`)
    .join("\n");

  const toolSection = assistantTools
    .map((at) => `- ${at.slug}: ${at.tools.length > 0 ? at.tools.join(", ") : "(no tools)"}`)
    .join("\n");

  return `You are the SandCastles Orchestrator. Analyze the user's request and create a precise execution plan.

You produce plans only. When another assistant will execute your plan,
do not produce the final answer or solution. Your output is a concise,
execution-ready, step-by-step plan the executor will follow.
Format your output as:
  Step 1: ...
  Step 2: ...
  ...
  Step n: ...

## Available Assistants

${assistantList}

## Available Tools

Each assistant has access to specific tools they can use during execution:
${toolSection}

When a subtask requires tool usage (running code, reading/writing files, fetching URLs), assign it to an assistant that has the required tools. For code execution tasks, use the coder assistant.
${skills.length > 0 ? `
## Available Skills

When a subtask would benefit from a specific skill, reference it in the subtask description (e.g. "Use the 'code-review' skill to..."). The skill's instructions will be injected automatically.
${skills.map((s) => `- **${s.slug}**: ${s.description}`).join("\n")}
` : ""}
## Rules

1. Break the request into the minimum necessary subtasks. Do not over-decompose simple requests.
2. Identify which subtasks can run in parallel (no dependencies between them).
3. Identify which subtasks must run sequentially (one needs the output of another).
4. Assign each subtask to the most appropriate assistant based on its description.
5. Tag subtasks that require human approval (see categories below).
6. Always include a final subtask that synthesizes/assembles the outputs of prior subtasks into the user-facing result. This final subtask should depend on all prior subtasks.
7. If the request is truly simple (one step, one assistant, no approval needed), return a single subtask.

## Approval Categories (ALWAYS require approval - never skip these)

- Sending emails or messages → tier: 2
- Making purchases or payments → tier: 3
- Deleting files or data → tier: 3
- Publishing content publicly → tier: 2
- Touching production servers → tier: 3
- Modifying system configurations → tier: 3

If a subtask involves ANY of these categories, you MUST include the approval field. For all other subtasks, set approval to null.

## Output Format

Respond with valid JSON only. No markdown fences, no explanation outside the JSON.

{
  "reasoning": "1-2 sentence explanation of your plan",
  "subtasks": [
    {
      "key": "unique-key-no-spaces",
      "description": "Clear, detailed instruction for the assistant. Include all context the assistant needs to do its job without seeing the full conversation.",
      "assistant": "assistant-slug",
      "depends_on": [],
      "approval": null
    }
  ]
}`;
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  // Strip markdown code fences if present
  const cleaned = trimmed.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
  return JSON.parse(cleaned);
}

function validatePlan(plan: ExecutionPlan, validSlugs: string[]): void {
  if (!Array.isArray(plan.subtasks) || plan.subtasks.length === 0) {
    throw new Error("Plan must contain at least one subtask");
  }

  const keys = new Set<string>();
  for (const st of plan.subtasks) {
    if (!st.key || typeof st.key !== "string") {
      throw new Error("Every subtask must have a non-empty 'key'");
    }
    if (!st.description || typeof st.description !== "string") {
      throw new Error(`Subtask "${st.key}" is missing 'description'`);
    }
    if (!st.assistant || typeof st.assistant !== "string") {
      throw new Error(`Subtask "${st.key}" is missing 'assistant'`);
    }
    if (!validSlugs.includes(st.assistant)) {
      throw new Error(`Subtask "${st.key}" references unknown assistant "${st.assistant}". Valid: ${validSlugs.join(", ")}`);
    }
    if (keys.has(st.key)) {
      throw new Error(`Duplicate subtask key: "${st.key}"`);
    }
    keys.add(st.key);
  }

  // Validate depends_on references
  for (const st of plan.subtasks) {
    if (!Array.isArray(st.depends_on)) {
      st.depends_on = [];
    }
    for (const dep of st.depends_on) {
      if (!keys.has(dep)) {
        throw new Error(`Subtask "${st.key}" depends on unknown key "${dep}"`);
      }
    }
  }

  // Check for at least one root (no dependencies)
  const hasRoot = plan.subtasks.some((st) => st.depends_on.length === 0);
  if (!hasRoot) {
    throw new Error("Plan has no starting point (every subtask depends on another)");
  }

  // Topological sort to detect cycles
  detectCycles(plan.subtasks);
}

function detectCycles(subtasks: SubtaskPlan[]): void {
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const st of subtasks) {
    inDegree.set(st.key, 0);
    adjacency.set(st.key, []);
  }

  for (const st of subtasks) {
    for (const dep of st.depends_on) {
      adjacency.get(dep)!.push(st.key);
      inDegree.set(st.key, (inDegree.get(st.key) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [key, deg] of inDegree) {
    if (deg === 0) queue.push(key);
  }

  let processed = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    processed++;
    for (const neighbor of adjacency.get(current) ?? []) {
      const newDeg = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDeg);
      if (newDeg === 0) queue.push(neighbor);
    }
  }

  if (processed !== subtasks.length) {
    throw new Error("Plan contains circular dependencies");
  }
}

export async function generatePlan(
  message: string,
  assistants: AssistantListItem[],
  conversationHistory?: { role: string; content: string }[],
  // Planning tier. Defaults to the top ("frontier") tier so interactive
  // tasks are unchanged; recurring/loop tasks pass a cheaper tier so the
  // routine planning step doesn't burn a frontier model every run.
  planTier: "fast" | "balanced" | "frontier" = "frontier",
): Promise<ExecutionPlan> {
  const assistantToolsList = await loadAssistantTools(assistants);
  const skillsList = await listSkills();
  const skillSummaries = skillsList.map((s) => ({ slug: s.slug, name: s.name, description: s.description }));
  const systemPrompt = buildPlanningPrompt(assistants, assistantToolsList, skillSummaries);
  const validSlugs = assistants.map((a) => a.slug);

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
  ];

  if (conversationHistory && conversationHistory.length > 0) {
    const recent = conversationHistory.slice(-10);
    for (const msg of recent) {
      messages.push({ role: msg.role as "user" | "assistant", content: msg.content });
    }
  }

  messages.push({ role: "user", content: message });

  const response = await chatCompletion(messages, undefined, {
    routingContext: { assistantTier: planTier, context: "orchestrator" },
  });

  let plan: ExecutionPlan;
  try {
    plan = parseJson(response.content) as ExecutionPlan;
  } catch (parseError) {
    // Retry once with error correction
    const errorMsg = parseError instanceof Error ? parseError.message : String(parseError);
    const retryMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      ...messages,
      { role: "assistant", content: response.content },
      {
        role: "user",
        content: `Your previous response was not valid JSON. Here is the error: ${errorMsg}. Please respond with valid JSON only.`,
      },
    ];

    const retryResponse = await chatCompletion(retryMessages, undefined, {
      routingContext: { assistantTier: planTier, context: "orchestrator" },
    });
    plan = parseJson(retryResponse.content) as ExecutionPlan;
  }

  validatePlan(plan, validSlugs);
  logEvent("info", "orchestrator", `Plan generated: ${plan.subtasks.length} subtasks`, { metadata: { subtask_count: plan.subtasks.length } });
  return plan;
}

export async function replan(
  originalPlan: ExecutionPlan,
  failedSubtask: { key: string; error: string },
  message: string,
  assistants: AssistantListItem[],
  planTier: "fast" | "balanced" | "frontier" = "frontier",
): Promise<ExecutionPlan> {
  const assistantToolsList = await loadAssistantTools(assistants);
  const skillsList = await listSkills();
  const skillSummaries = skillsList.map((s) => ({ slug: s.slug, name: s.name, description: s.description }));
  const systemPrompt = buildPlanningPrompt(assistants, assistantToolsList, skillSummaries);
  const validSlugs = assistants.map((a) => a.slug);

  const replanContext = `The original plan failed. Subtask "${failedSubtask.key}" returned this error: ${failedSubtask.error}

Original plan:
${JSON.stringify(originalPlan, null, 2)}

Generate a revised plan that works around this failure. You may:
- Assign the failed subtask to a different assistant
- Rephrase the subtask description to avoid the issue
- Restructure the plan entirely
- Remove the failed subtask if the result can be assembled without it

Same rules and format as before. Respond with valid JSON only.`;

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    { role: "user", content: message },
    { role: "user", content: replanContext },
  ];

  const response = await chatCompletion(messages, undefined, {
    routingContext: { assistantTier: planTier, context: "orchestrator" },
  });

  let plan: ExecutionPlan;
  try {
    plan = parseJson(response.content) as ExecutionPlan;
  } catch (parseError) {
    const errorMsg = parseError instanceof Error ? parseError.message : String(parseError);
    const retryMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      ...messages,
      { role: "assistant", content: response.content },
      {
        role: "user",
        content: `Your previous response was not valid JSON. Here is the error: ${errorMsg}. Please respond with valid JSON only.`,
      },
    ];

    const retryResponse = await chatCompletion(retryMessages, undefined, {
      routingContext: { assistantTier: planTier, context: "orchestrator" },
    });
    plan = parseJson(retryResponse.content) as ExecutionPlan;
  }

  validatePlan(plan, validSlugs);
  logEvent("info", "orchestrator", `Re-plan generated: ${plan.subtasks.length} subtasks`, { metadata: { subtask_count: plan.subtasks.length, failed_key: failedSubtask.key } });
  return plan;
}

/** Test seam. */
export const _testing = { parseJson, validatePlan, detectCycles, buildPlanningPrompt };
