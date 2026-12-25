/**
 * Testing foundation - orchestrator planning-prompt assembly.
 *
 * buildPlanningPrompt is the system prompt every orchestrated task's plan
 * is generated from. If it drops the assistant roster, the tool lists, or
 * the approval-category rules, the planner silently produces plans that
 * assign work to assistants that can't do it or skip mandatory approvals.
 *
 * Pure string assembly via the orchestrator _testing seam; no DB, no
 * network (loadAssistantTools / listSkills are exercised by the
 * integration suite, not here).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { _testing, type AssistantTools, type SkillSummary } from "../lib/orchestrator.js";
import type { AssistantListItem } from "../types/index.js";

const { buildPlanningPrompt } = _testing;

function assistant(slug: string, name: string, description: string): AssistantListItem {
  return { slug, name, description } as AssistantListItem;
}

const ASSISTANTS = [
  assistant("general", "General", "Everyday requests"),
  assistant("coder", "Coder", "Writes and runs code"),
];

const TOOLS: AssistantTools[] = [
  { slug: "general", tools: [] },
  { slug: "coder", tools: ["code_execute", "file_ops"] },
];

const SKILLS: SkillSummary[] = [
  { slug: "code-review", name: "Code Review", description: "Review diffs for bugs" },
];

test("buildPlanningPrompt: lists every assistant with slug, name, and description", () => {
  const prompt = buildPlanningPrompt(ASSISTANTS, TOOLS, []);
  assert.ok(prompt.includes("- **general** (General): Everyday requests"));
  assert.ok(prompt.includes("- **coder** (Coder): Writes and runs code"));
});

test("buildPlanningPrompt: lists each assistant's tools, or (no tools)", () => {
  const prompt = buildPlanningPrompt(ASSISTANTS, TOOLS, []);
  assert.ok(prompt.includes("- general: (no tools)"));
  assert.ok(prompt.includes("- coder: code_execute, file_ops"));
});

test("buildPlanningPrompt: includes the skills section only when skills exist", () => {
  const withSkills = buildPlanningPrompt(ASSISTANTS, TOOLS, SKILLS);
  assert.ok(withSkills.includes("## Available Skills"));
  assert.ok(withSkills.includes("- **code-review**: Review diffs for bugs"));

  const withoutSkills = buildPlanningPrompt(ASSISTANTS, TOOLS, []);
  assert.ok(!withoutSkills.includes("## Available Skills"));
});

test("buildPlanningPrompt: carries the mandatory approval categories and tiers", () => {
  const prompt = buildPlanningPrompt(ASSISTANTS, TOOLS, []);
  // These lines drive the planner's approval tagging; the worker then
  // turns them into tiered approval gates. Losing one silently removes
  // a human checkpoint.
  assert.ok(prompt.includes("Sending emails or messages → tier: 2"));
  assert.ok(prompt.includes("Making purchases or payments → tier: 3"));
  assert.ok(prompt.includes("Deleting files or data → tier: 3"));
  assert.ok(prompt.includes("Publishing content publicly → tier: 2"));
  assert.ok(prompt.includes("Touching production servers → tier: 3"));
  assert.ok(prompt.includes("Modifying system configurations → tier: 3"));
});

test("buildPlanningPrompt: pins the JSON output contract the parser depends on", () => {
  const prompt = buildPlanningPrompt(ASSISTANTS, TOOLS, []);
  assert.ok(prompt.includes("Respond with valid JSON only"));
  assert.ok(prompt.includes('"subtasks"'));
  assert.ok(prompt.includes('"depends_on"'));
  assert.ok(prompt.includes('"approval"'));
});
