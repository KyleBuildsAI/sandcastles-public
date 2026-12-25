import type { AgentStep, AgentPlan } from "./types.js";
import { extractInnerThought } from "./loop-detector.js";

interface Message {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Per-observation cap inside the recent window. One giant tool output (a
 *  scraped page, a big file read) must not blow the whole context. Head+tail
 *  slicing keeps the start (command, result shape) AND the end (errors are
 *  usually last), eliding the middle. */
const OBSERVATION_HEAD_CHARS = 3000;
const OBSERVATION_TAIL_CHARS = 800;
export function capObservation(text: string): string {
  const max = OBSERVATION_HEAD_CHARS + OBSERVATION_TAIL_CHARS;
  if (text.length <= max + 200) return text; // not worth eliding for a sliver
  const omitted = text.length - max;
  return `${text.slice(0, OBSERVATION_HEAD_CHARS)}\n\n[... ${omitted.toLocaleString()} chars elided - middle of a long output ...]\n\n${text.slice(-OBSERVATION_TAIL_CHARS)}`;
}

/** Rough chars-per-token estimate; matches the convention used elsewhere. */
const WINDOW_CHAR_CEILING = 90_000; // ~22K tokens for the step transcript

/**
 * Build the conversation window for the LLM, keeping recent steps in full
 * and summarizing older ones to avoid context overflow.
 */
export function buildConversationWindow(
  systemPrompt: string,
  goal: string,
  plan: AgentPlan | null,
  steps: AgentStep[],
  maxRecentSteps: number = 5
): Message[] {
  // Total-window guard: if the assembled window still exceeds the ceiling
  // (possible when several capped observations stack up), rebuild with a
  // smaller recent window before giving up. Recursion bottoms out at 2.
  const messages = assembleWindow(systemPrompt, goal, plan, steps, maxRecentSteps);
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars > WINDOW_CHAR_CEILING && maxRecentSteps > 2) {
    return buildConversationWindow(systemPrompt, goal, plan, steps, Math.max(2, maxRecentSteps - 2));
  }
  return messages;
}

function assembleWindow(
  systemPrompt: string,
  goal: string,
  plan: AgentPlan | null,
  steps: AgentStep[],
  maxRecentSteps: number
): Message[] {
  const messages: Message[] = [];

  // System prompt with current plan state
  let system = systemPrompt + "\n\n## Current Goal\n" + goal;

  if (plan) {
    system += "\n\n## Current Plan\n";
    for (const item of plan.items) {
      const marker = item.status === "done" ? "[x]" : item.status === "in_progress" ? "[~]" : item.status === "failed" ? "[!]" : "[ ]";
      system += `${marker} ${item.key}: ${item.description}`;
      if (item.result) system += ` → ${item.result.slice(0, 200)}`;
      system += "\n";
    }
  }

  messages.push({ role: "system", content: system });

  // Separate old steps (summarized) from recent steps (full)
  const recentSteps = steps.slice(-maxRecentSteps);
  const olderSteps = steps.slice(0, -maxRecentSteps);

  // Summarize older steps into a single context block
  if (olderSteps.length > 0) {
    const summaryLines = olderSteps
      .filter((s) => s.phase === "observe" && s.observation)
      .map((s) => `Step ${s.step_number}: ${s.observation!.slice(0, 150)}`)
      .join("\n");

    if (summaryLines) {
      messages.push({ role: "user", content: `## Summary of Earlier Steps (${olderSteps.length} steps)\n${summaryLines}` });
    }
  }

  // Include recent steps in full
  for (const step of recentSteps) {
    if (step.phase === "think" && step.thought) {
      // v1.4.0 Phase F+G - agent_steps.thought is now a JSON envelope
      // {summary, thought}. Strip the envelope so the planner sees only
      // the inner reasoning text in its conversation window. Legacy
      // plain-text rows pass through unchanged.
      messages.push({ role: "assistant", content: extractInnerThought(step.thought) });
    } else if (step.phase === "act" && step.action) {
      messages.push({ role: "assistant", content: `Action: ${JSON.stringify(step.action)}` });
    } else if (step.phase === "observe" && step.observation) {
      messages.push({ role: "user", content: `Observation: ${capObservation(step.observation)}` });
    } else if (step.phase === "replan" && step.plan_diff) {
      messages.push({ role: "assistant", content: `Plan updated: ${JSON.stringify(step.plan_diff)}` });
    }
  }

  return messages;
}
