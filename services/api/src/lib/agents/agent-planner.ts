import { chatCompletion } from "../llm.js";
import { TOOL_DEFINITIONS } from "../tools/registry.js";
import type { AgentPlan, AgentAction, AgentStep } from "./types.js";
import { buildConversationWindow } from "./agent-context.js";
import { parseLlmJson } from "./json-parse.js";

/**
 * v1.4.0.1 Issue 1 - render TOOL_DEFINITIONS schemas as compact text
 * for the per-step (generateNextAction) prompt. Pre-fix, the planner
 * only sent tool NAMES; the model had to guess arg shapes from
 * training data, missing v1.4.0 additions like web_fetch's required
 * `source` field.
 *
 * Compact format: avoids markdown headers (`###`) and verbose prose
 * that triggers the model to write essay-length responses (the
 * larger format produced 12K-char outputs that broke JSON parsing
 * in initial verification - see commit message for detail).
 *
 * One line per tool with required args inlined and optional args in
 * brackets. Enum values listed when present; descriptions truncated.
 *
 * Token cost: ~20-40 tokens per tool. With ~5 tools per agent, ~150
 * tokens per think turn. Negligible.
 */
export function renderToolSchemas(toolNames: readonly string[]): string {
  if (toolNames.length === 0) return "";
  const lines: string[] = ["", "Tool argument shapes (REQUIRED args first, then [optional]):"];
  for (const name of toolNames) {
    const def = TOOL_DEFINITIONS[name];
    if (!def) {
      lines.push(`- ${name}: (no schema)`);
      continue;
    }
    const params = (def.function.parameters as {
      type?: string;
      properties?: Record<string, { type?: string; enum?: unknown[]; description?: string }>;
      required?: string[];
    }) ?? {};
    const required = new Set(params.required ?? []);
    const props = params.properties ?? {};
    const argParts: string[] = [];
    // Required first
    for (const [k, p] of Object.entries(props)) {
      if (!required.has(k)) continue;
      let suffix = "";
      if (Array.isArray(p.enum) && p.enum.length > 0) {
        suffix = `=${p.enum.map((v) => JSON.stringify(v)).join("|")}`;
      } else if (p.type) {
        suffix = `:${p.type}`;
      }
      argParts.push(`${k}${suffix}`);
    }
    // Optional in brackets
    for (const [k, p] of Object.entries(props)) {
      if (required.has(k)) continue;
      let suffix = "";
      if (Array.isArray(p.enum) && p.enum.length > 0) {
        suffix = `=${p.enum.map((v) => JSON.stringify(v)).join("|")}`;
      } else if (p.type) {
        suffix = `:${p.type}`;
      }
      argParts.push(`[${k}${suffix}]`);
    }
    lines.push(`- ${name}(${argParts.join(", ")})`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Common-case guidance for the planner. Compact form so the model
 * doesn't write essays. Today this only covers web_fetch's `source`
 * field (the v1.4.0 addition the planner didn't know how to
 * populate). When future tools add new required fields, add a tight
 * line here.
 */
function renderToolUsageGuidance(toolNames: readonly string[]): string {
  if (!toolNames.includes("web_fetch")) return "";
  return 'For web_fetch.source: "search_result" if URL came from web_search this run; "user_provided" if URL was in the user prompt; "allowlist" if on the trusted list; "sitemap_discovered" if followed from a fetched sitemap. If you have no verifiable source, do NOT call web_fetch.\n';
}

export async function generateInitialPlan(
  systemPrompt: string,
  goal: string,
  model: string | null,
  toolNames: string[]
): Promise<{ plan: AgentPlan; tokens_in: number; tokens_out: number; cost_usd: number; model: string; fallback_used: boolean }> {
  // v1.4.0.1 Issue 1 - DO NOT inject schemas at plan-generation time.
  // Plans are prose item descriptions; the model doesn't need argument
  // schemas to draft them. Adding the schema block here caused the
  // model to produce 12K-char prose responses that broke JSON parsing.
  // Schemas are injected at the per-step (generateNextAction) call
  // instead - where tool args are actually decided.
  const planningPrompt = `${systemPrompt}

## Instructions

You are starting a new autonomous task. Create a structured plan to achieve the goal.

Available tools: ${toolNames.length > 0 ? toolNames.join(", ") : "none"}

CRITICAL: Respond with ONLY valid JSON. No markdown, no extra text. Keep strings concise (under 200 chars each).
{
  "goal": "restate the goal concisely",
  "reasoning": "1-2 sentences explaining your approach",
  "items": [
    { "key": "step-1", "description": "what to do", "status": "todo" },
    ...
  ]
}

Keep the plan to 3-8 items. Each item should be a concrete, actionable step.`;

  const response = await chatCompletion(
    [
      { role: "system", content: planningPrompt },
      { role: "user", content: goal },
    ],
    model ?? undefined,
    { costContext: "agent-plan", maxTokens: 4096, temperature: 0.3, jsonMode: true }
  );

  const plan = parseLlmJson(response.content) as AgentPlan;
  if (!plan.items || !Array.isArray(plan.items) || plan.items.length === 0) {
    throw new Error("Plan must have at least one item");
  }

  return {
    plan,
    tokens_in: response.input_tokens,
    tokens_out: response.output_tokens,
    cost_usd: response.cost_usd,
    // Migration 064 - surface the resolved model + fallback flag so
    // the runner can stamp them on the persisted step. The agent
    // detail page renders these as "active model" / "fallback used".
    model: response.model,
    fallback_used: response.fallback_used,
  };
}

export async function generateNextAction(
  systemPrompt: string,
  goal: string,
  plan: AgentPlan,
  steps: AgentStep[],
  toolNames: string[],
  model: string | null,
  /**
   * v1.5 - semantic-loop staged escalation overrides. The runner
   * passes these when Stages 2/3/4 fire so the next think breaks the
   * loop without a hard halt:
   *   - nudgeMessage: prepended as a system-level note before the
   *     per-step prompt (Stages 2 + 3)
   *   - forceTool: when true, append a "must call a tool or finalize"
   *     constraint so a pure-think reply trips the runner's no-op
   *     check (Stage 3)
   *   - temperatureOverride: replace the default 0.3 sampling temp
   *     (Stage 4 model swap bumps by +0.2 → 0.5)
   * All three undefined → no behavior change vs the legacy call.
   */
  overrides?: { nudgeMessage?: string; forceTool?: boolean; temperatureOverride?: number }
): Promise<{ summary: string; thought: string; action: AgentAction; tokens_in: number; tokens_out: number; cost_usd: number; model: string; fallback_used: boolean }> {
  const messages = buildConversationWindow(systemPrompt, goal, plan, steps);

  // Stage 2 + 3 nudge: prepended as a system-role message ahead of
  // the per-step instruction so the model sees it as authoritative
  // guidance rather than user content. Idempotent for the no-overrides
  // path (overrides?.nudgeMessage is undefined → no-op).
  if (overrides?.nudgeMessage) {
    messages.push({ role: "system", content: `[loop-detector nudge]\n${overrides.nudgeMessage}` });
  }

  const forceToolRule = overrides?.forceTool
    ? "\n- IMPORTANT: This step MUST produce a tool_call OR a final action.type=\"complete\". A pure-think reply will be rejected as a no-op."
    : "";

  const nextStepPrompt = `Based on the current plan and what has happened so far, decide what to do next.

Available tools: ${toolNames.length > 0 ? toolNames.join(", ") : "none"}
${renderToolSchemas(toolNames)}${renderToolUsageGuidance(toolNames)}
CRITICAL: Respond with ONLY valid JSON. No markdown, no extra text. Keep strings concise (under 200 chars each).
{
  "summary": "ONE concise sentence (max 140 chars) describing what this step does, written for a human watching the run live. Use plain language, no JSON, no quotes. Example: 'Searching for trending AI buzzwords on TechCrunch' or 'Writing index.html with the page skeleton'.",
  "thought": "your reasoning about what to do next and why",
  "action": {
    "type": "tool_call" | "complete" | "fail",
    "tool": "tool_name (if type=tool_call)",
    "args": { ... (if type=tool_call) },
    "message": "final result (if type=complete) or error reason (if type=fail)",
    "plan_item": "the key of the plan item this action addresses"
  }
}

Rules:
- Pick the next uncompleted plan item and work on it
- If all items are done, use type "complete" with a final summary
- If you are stuck after multiple failures, use type "fail"
- For tool_call, provide the tool name and arguments
- Keep the "thought" field brief - 1-3 sentences, not an essay. Long thoughts overflow the JSON envelope and get rejected.
- The "summary" field is REQUIRED on every response. It powers the live dashboard.${forceToolRule}`;

  messages.push({ role: "user", content: nextStepPrompt });

  // v1.4.0 Phase E - root-cause mitigation for parse_loop. Cap think
  // output so the model can't write an envelope that overflows JSON
  // parsing (Mode 2 from the audit: Hawaii run at column 5368). The
  // config-driven cap is conservative; raise via
  // AGENT_LOOPS_THINK_MAX_TOKENS env override if model-quality drops.
  const thinkMaxRaw = process.env.AGENT_LOOPS_THINK_MAX_TOKENS;
  const thinkMaxParsed = thinkMaxRaw ? parseInt(thinkMaxRaw, 10) : NaN;
  const thinkMaxTokens = Number.isFinite(thinkMaxParsed) && thinkMaxParsed > 0 ? thinkMaxParsed : 1500;

  const response = await chatCompletion(
    messages,
    model ?? undefined,
    { costContext: "agent-think", maxTokens: thinkMaxTokens, temperature: overrides?.temperatureOverride ?? 0.3, jsonMode: true }
  );

  const parsed = parseLlmJson(response.content) as { summary?: string; thought: string; action: AgentAction };

  // v1.4.0 Phase F - capture the model's per-step summary. Hard-cap to
  // ~140 chars at the boundary so a long summary can't bloat WS
  // payloads or step-list rows.
  const rawSummary = (parsed.summary ?? "").toString().trim();
  const summary = rawSummary.length > 140 ? rawSummary.slice(0, 137) + "..." : rawSummary;

  return {
    summary,
    thought: parsed.thought ?? "No reasoning provided",
    action: parsed.action ?? { type: "fail", message: "Failed to generate action" },
    tokens_in: response.input_tokens,
    tokens_out: response.output_tokens,
    cost_usd: response.cost_usd,
    // Migration 064 - see generateInitialPlan; same rationale.
    model: response.model,
    fallback_used: response.fallback_used,
  };
}

export async function replanAfterFailure(
  systemPrompt: string,
  goal: string,
  plan: AgentPlan,
  failedStep: string,
  error: string,
  model: string | null
): Promise<{ plan: AgentPlan; tokens_in: number; tokens_out: number; cost_usd: number; model: string; fallback_used: boolean }> {
  const replanPrompt = `${systemPrompt}

## Replanning Required

The step "${failedStep}" failed with error: ${error}

Current plan:
${JSON.stringify(plan, null, 2)}

Create an updated plan that works around this failure. You may:
- Mark the failed step as "skipped" and add alternative steps
- Restructure the remaining plan
- Try a different approach entirely

Respond with the complete updated plan as valid JSON:
{
  "goal": "...",
  "reasoning": "what changed and why",
  "items": [ ... ]
}`;

  const response = await chatCompletion(
    [
      { role: "system", content: replanPrompt },
      { role: "user", content: goal },
    ],
    model ?? undefined,
    { costContext: "agent-replan", maxTokens: 4096, temperature: 0.3, jsonMode: true }
  );

  const newPlan = parseLlmJson(response.content) as AgentPlan;
  return {
    plan: newPlan,
    tokens_in: response.input_tokens,
    tokens_out: response.output_tokens,
    cost_usd: response.cost_usd,
    // Migration 064 - see generateInitialPlan; same rationale.
    model: response.model,
    fallback_used: response.fallback_used,
  };
}
