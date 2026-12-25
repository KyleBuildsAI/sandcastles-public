/**
 * v1.5 mandatory human-in-the-loop clarification gate tests.
 *
 * Pure unit tests on lib/agents/clarification.ts helpers. Runner
 * integration is exercised by the chapter-30 deploy smoke + the
 * E2E pause/resume verification in the verification log.
 *
 * Distinct from the older clarification.test.ts (Chapter 30
 * Clarification Engine - different system, kept side-by-side).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CLARIFICATION_QUESTIONS,
  resolveAnswers,
  useRecommendedDefaults,
  renderAnswersAsGuidance,
  buildAssumptionQuestion,
} from "../lib/agents/clarification.js";

test("(1) DEFAULT set has 3 questions, each with a recommended option", () => {
  const qs = DEFAULT_CLARIFICATION_QUESTIONS;
  assert.equal(qs.length, 3);
  for (const q of qs) {
    // 3-5 options total: 2-4 canonical + the appended custom-text option.
    assert.ok(q.options.length >= 3 && q.options.length <= 5);
    assert.ok(q.options.some((o) => o.id === q.recommended), `recommended ${q.recommended} must be one of options`);
  }
});

test("(2) DEFAULT covers direction, detail, optimize keys (matches spec)", () => {
  const keys = DEFAULT_CLARIFICATION_QUESTIONS.map((q) => q.key);
  assert.deepEqual(keys, ["direction", "detail", "optimize"]);
});

test("(3) resolveAnswers normalizes user input + fills missing with recommended", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "C" },
    { question_key: "optimize", option_id: "A" },
  ]);
  assert.equal(answers.length, 3);
  assert.equal(answers.find((a) => a.question_key === "direction")?.option_id, "C");
  assert.equal(answers.find((a) => a.question_key === "detail")?.option_id, "B");
  assert.equal(answers.find((a) => a.question_key === "optimize")?.option_id, "A");
});

test("(4) resolveAnswers ignores unknown question_keys", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "made_up_key", option_id: "Z" },
  ]);
  assert.equal(answers[0].option_id, "B");
  assert.equal(answers[1].option_id, "B");
  assert.equal(answers[2].option_id, "B");
});

test("(5) resolveAnswers ignores invalid option_ids for known questions", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "Z" },
  ]);
  assert.equal(answers.find((a) => a.question_key === "direction")?.option_id, "B");
});

test("(6) resolveAnswers handles null/undefined raw input", () => {
  const a1 = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, null);
  const a2 = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, undefined);
  assert.equal(a1.length, 3);
  assert.equal(a2.length, 3);
  for (const a of [...a1, ...a2]) {
    const q = DEFAULT_CLARIFICATION_QUESTIONS.find((qq) => qq.key === a.question_key)!;
    assert.equal(a.option_id, q.recommended);
  }
});

test("(7) useRecommendedDefaults returns one entry per question with recommended id", () => {
  const a = useRecommendedDefaults(DEFAULT_CLARIFICATION_QUESTIONS);
  assert.equal(a.length, 3);
  for (const ans of a) {
    const q = DEFAULT_CLARIFICATION_QUESTIONS.find((qq) => qq.key === ans.question_key)!;
    assert.equal(ans.option_id, q.recommended);
  }
});

test("(8) renderAnswersAsGuidance produces a binding-context block the planner can append", () => {
  const a = useRecommendedDefaults(DEFAULT_CLARIFICATION_QUESTIONS);
  const block = renderAnswersAsGuidance(DEFAULT_CLARIFICATION_QUESTIONS, a);
  assert.match(block, /User clarifications \(binding\):/);
  for (const q of DEFAULT_CLARIFICATION_QUESTIONS) {
    assert.match(block, new RegExp(q.prompt.replace(/\?/g, "\\?")));
  }
});

test("(9) renderAnswersAsGuidance silently drops unknown answer entries", () => {
  const block = renderAnswersAsGuidance(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "made_up", option_id: "Z" },
    { question_key: "direction", option_id: "A" },
  ]);
  assert.match(block, /Fastest practical answer/);
  assert.doesNotMatch(block, /made_up/);
});

// ── In-run assumption questions (v1.5 follow-up) ────────────────────────

test("(10) missing_query trigger produces a 4-option MC with Continue recommended", () => {
  const { question, reason } = buildAssumptionQuestion({
    kind: "missing_query",
    toolName: "web_search",
    planItemDescription: "research vector db latency",
    goal: "Compare vector dbs",
  });
  // 3 canonical options (Continue / Narrow / Skip) + 1 appended custom-text option (id "X").
  assert.equal(question.options.length, 4);
  assert.equal(question.recommended, "A");
  assert.deepEqual(question.options.map((o) => o.id), ["A", "B", "C", "X"]);
  assert.match(question.options[0].label, /Continue with the most likely interpretation/);
  assert.match(question.options[2].label, /Skip this lookup/);
  assert.match(question.options[3].label, /Let me type my own answer/);
  assert.equal(question.options[3].requires_custom_text, true);
  assert.match(reason, /search results/);
});

test("(11) missing_source trigger recommends Skip (option C)", () => {
  const { question, reason } = buildAssumptionQuestion({
    kind: "missing_source",
    toolName: "web_fetch",
    url: "https://example.com/page",
  });
  assert.equal(question.recommended, "C");
  assert.match(reason, /unverified URLs/);
  assert.equal(question.options.length, 4);
});

test("(12) failed_lookup trigger recommends Retry (option A) and quotes the last error", () => {
  const { question, reason } = buildAssumptionQuestion({
    kind: "failed_lookup",
    toolName: "web_search",
    lastError: "rate limit exceeded",
  });
  assert.equal(question.recommended, "A");
  assert.match(reason, /rate limit/);
});

test("(13) ambiguous_direction trigger uses generic 4-option MC", () => {
  const { question } = buildAssumptionQuestion({
    kind: "ambiguous_direction",
    reason: "Two equally valid topics matched the prompt.",
  });
  assert.equal(question.options.length, 4);
  assert.equal(question.recommended, "A");
});

test("(14) custom trigger passes through the caller's question shape", () => {
  const { question, reason } = buildAssumptionQuestion({
    kind: "custom",
    key: "vendor_choice",
    prompt: "Which vendor should I prioritize?",
    reason: "Affects cost and reliability.",
    recommended: "B",
    options: [
      { id: "A", label: "Anthropic" },
      { id: "B", label: "OpenAI" },
      { id: "C", label: "Mix" },
    ],
  });
  assert.equal(question.key, "vendor_choice");
  assert.equal(question.recommended, "B");
  // 3 caller-supplied options + 1 appended custom-text option.
  assert.equal(question.options.length, 4);
  assert.equal(question.options[3].requires_custom_text, true);
  assert.equal(reason, "Affects cost and reliability.");
});

test("(15) all assumption triggers produce stable, unique question keys", () => {
  const triggers = [
    { kind: "missing_query" as const, toolName: "web_search", goal: "g" },
    { kind: "missing_url" as const, toolName: "web_fetch" },
    { kind: "missing_source" as const, toolName: "web_fetch", url: "https://x.com" },
    { kind: "ambiguous_direction" as const, reason: "x" },
  ];
  const keys = triggers.map((t) => buildAssumptionQuestion(t).question.key);
  for (const k of keys) {
    assert.match(k, /^assumption_\d+$/);
  }
});

// ── Custom-text option (v1.5 follow-up) ─────────────────────────────────

test("(16) every DEFAULT question has a final custom-text option", () => {
  for (const q of DEFAULT_CLARIFICATION_QUESTIONS) {
    const last = q.options[q.options.length - 1];
    assert.equal(last.requires_custom_text, true, `${q.key} last option must be custom-text`);
    assert.ok(typeof last.placeholder === "string" && last.placeholder.length > 0,
      `${q.key} custom option must have a placeholder`);
    assert.ok(last.id !== q.recommended,
      `${q.key} custom option must NOT be the recommended default`);
  }
});

test("(17) every assumption trigger appends a custom-text option", () => {
  const triggers = [
    { kind: "missing_query" as const, toolName: "web_search", goal: "g" },
    { kind: "missing_url" as const, toolName: "web_fetch" },
    { kind: "missing_source" as const, toolName: "web_fetch", url: "https://x.com" },
    { kind: "invalid_source" as const, toolName: "web_fetch", url: "https://x.com", got: "memory" },
    { kind: "failed_lookup" as const, toolName: "web_search", lastError: "timeout" },
    { kind: "ambiguous_direction" as const, reason: "two valid topics" },
  ];
  for (const t of triggers) {
    const { question } = buildAssumptionQuestion(t);
    const last = question.options[question.options.length - 1];
    assert.equal(last.requires_custom_text, true, `trigger ${t.kind} must end with custom-text option`);
    assert.ok(typeof last.placeholder === "string" && last.placeholder.length > 0);
    assert.ok(last.id !== question.recommended,
      `${t.kind} custom option must NOT be the recommended default`);
  }
});

test("(18) custom trigger lets caller supply options; custom is appended if not present", () => {
  const { question } = buildAssumptionQuestion({
    kind: "custom",
    key: "vendor_choice",
    prompt: "Pick a vendor",
    reason: "Cost-sensitive",
    recommended: "A",
    options: [
      { id: "A", label: "Anthropic" },
      { id: "B", label: "OpenAI" },
    ],
  });
  assert.equal(question.options.length, 3);
  const last = question.options[2];
  assert.equal(last.requires_custom_text, true);
});

test("(19) resolveAnswers preserves custom_text and stamps metadata", () => {
  const customText = "Focus on open-source first; mention paid options only if much better.";
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "X", custom_text: customText },
  ]);
  const direction = answers.find((a) => a.question_key === "direction")!;
  assert.equal(direction.option_id, "X");
  assert.equal(direction.custom_text, customText);
  assert.ok(direction.selected_option_label && direction.selected_option_label.length > 0);
  assert.ok(direction.answered_at && direction.answered_at.length > 0);
});

test("(20) resolveAnswers REJECTS custom option with empty/whitespace text (falls back to recommended)", () => {
  for (const empty of ["", "   ", "\n\n"]) {
    const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
      { question_key: "direction", option_id: "X", custom_text: empty },
    ]);
    const direction = answers.find((a) => a.question_key === "direction")!;
    assert.equal(direction.option_id, "B", `empty custom_text "${empty}" must fall back to recommended B`);
    assert.equal(direction.custom_text, undefined);
  }
});

test("(21) resolveAnswers REJECTS custom option with no custom_text field at all", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "X" },
  ]);
  assert.equal(answers.find((a) => a.question_key === "direction")?.option_id, "B");
});

test("(22) renderAnswersAsGuidance uses custom_text when present (overrides option label)", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "X", custom_text: "Prioritize cost over speed" },
  ]);
  const block = renderAnswersAsGuidance(DEFAULT_CLARIFICATION_QUESTIONS, answers);
  assert.match(block, /"Prioritize cost over speed" \(user-provided\)/);
  // The literal "Let me type my own answer" label should NOT appear.
  assert.doesNotMatch(block, /Let me type my own answer/);
});

test("(23) useRecommendedDefaults never picks the custom option", () => {
  const answers = useRecommendedDefaults(DEFAULT_CLARIFICATION_QUESTIONS);
  for (const a of answers) {
    const q = DEFAULT_CLARIFICATION_QUESTIONS.find((qq) => qq.key === a.question_key)!;
    const opt = q.options.find((o) => o.id === a.option_id)!;
    assert.notEqual(opt.requires_custom_text, true,
      `recommended option for ${q.key} must not be the custom-text option`);
  }
});

test("(24) multiple questions can each carry custom_text independently", () => {
  const answers = resolveAnswers(DEFAULT_CLARIFICATION_QUESTIONS, [
    { question_key: "direction", option_id: "X", custom_text: "Custom A" },
    { question_key: "detail",    option_id: "X", custom_text: "Custom B" },
  ]);
  assert.equal(answers.find((a) => a.question_key === "direction")?.custom_text, "Custom A");
  assert.equal(answers.find((a) => a.question_key === "detail")?.custom_text, "Custom B");
  // Third question wasn't answered → falls back to recommended (no custom_text).
  const optimize = answers.find((a) => a.question_key === "optimize")!;
  assert.equal(optimize.option_id, "B");
  assert.equal(optimize.custom_text, undefined);
});
