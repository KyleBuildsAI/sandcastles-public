/**
 * Testing foundation - execution-plan validation (the DAG state machine's
 * front gate).
 *
 * Every orchestrated task starts life as an LLM-produced plan; validatePlan
 * and detectCycles are the only things standing between a malformed plan
 * and a stuck task. Covers, via the orchestrator _testing seam:
 *   - parseJson: markdown fence stripping around model JSON
 *   - validatePlan: every rejection branch (empty, missing fields, unknown
 *     assistant, duplicate keys, unknown deps, no root) plus depends_on
 *     coercion
 *   - detectCycles: cycle detection via topological sort
 *
 * Pure logic, no DB, no network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { _testing } from "../lib/orchestrator.js";
import type { ExecutionPlan, SubtaskPlan } from "../types/index.js";

const { parseJson, validatePlan, detectCycles } = _testing;

function subtask(overrides: Partial<SubtaskPlan> = {}): SubtaskPlan {
  return {
    key: "step-1",
    description: "Do the thing",
    assistant: "general",
    depends_on: [],
    approval: null,
    ...overrides,
  } as SubtaskPlan;
}

function plan(subtasks: SubtaskPlan[]): ExecutionPlan {
  return { reasoning: "test plan", subtasks } as ExecutionPlan;
}

// ── parseJson ──────────────────────────────────────────────────────────────

test("parseJson: parses plain JSON", () => {
  assert.deepEqual(parseJson('{"a": 1}'), { a: 1 });
});

test("parseJson: strips ```json fences", () => {
  assert.deepEqual(parseJson('```json\n{"a": 1}\n```'), { a: 1 });
});

test("parseJson: strips bare ``` fences and surrounding whitespace", () => {
  assert.deepEqual(parseJson('  ```\n{"a": 1}\n```  '), { a: 1 });
});

test("parseJson: throws on non-JSON", () => {
  assert.throws(() => parseJson("here is your plan:"));
});

// ── validatePlan rejection branches ────────────────────────────────────────

test("validatePlan: accepts a minimal single-subtask plan", () => {
  assert.doesNotThrow(() => validatePlan(plan([subtask()]), ["general"]));
});

test("validatePlan: rejects an empty plan", () => {
  assert.throws(() => validatePlan(plan([]), ["general"]), /at least one subtask/);
});

test("validatePlan: rejects a missing key", () => {
  assert.throws(
    () => validatePlan(plan([subtask({ key: "" })]), ["general"]),
    /non-empty 'key'/
  );
});

test("validatePlan: rejects a missing description", () => {
  assert.throws(
    () => validatePlan(plan([subtask({ description: "" })]), ["general"]),
    /missing 'description'/
  );
});

test("validatePlan: rejects an unknown assistant and names the valid ones", () => {
  assert.throws(
    () => validatePlan(plan([subtask({ assistant: "ghost" })]), ["general", "coder"]),
    /unknown assistant "ghost".*general, coder/
  );
});

test("validatePlan: rejects duplicate subtask keys", () => {
  assert.throws(
    () => validatePlan(plan([subtask(), subtask()]), ["general"]),
    /Duplicate subtask key/
  );
});

test("validatePlan: rejects depends_on referencing an unknown key", () => {
  assert.throws(
    () => validatePlan(plan([subtask({ depends_on: ["nope"] })]), ["general"]),
    /depends on unknown key "nope"/
  );
});

test("validatePlan: coerces a non-array depends_on to an empty array", () => {
  const st = subtask({ depends_on: undefined as unknown as string[] });
  const p = plan([st]);
  validatePlan(p, ["general"]);
  assert.deepEqual(p.subtasks[0].depends_on, []);
});

test("validatePlan: rejects a plan where every subtask depends on another", () => {
  // Two nodes pointing at each other: no root AND a cycle. The no-root
  // check fires first.
  const p = plan([
    subtask({ key: "a", depends_on: ["b"] }),
    subtask({ key: "b", depends_on: ["a"] }),
  ]);
  assert.throws(() => validatePlan(p, ["general"]), /no starting point/);
});

test("validatePlan: rejects a cycle that has a valid root", () => {
  // root -> a -> b -> a: root exists, so only the cycle check can catch it.
  const p = plan([
    subtask({ key: "root" }),
    subtask({ key: "a", depends_on: ["b", "root"] }),
    subtask({ key: "b", depends_on: ["a"] }),
  ]);
  assert.throws(() => validatePlan(p, ["general"]), /circular/i);
});

// ── detectCycles directly ──────────────────────────────────────────────────

test("detectCycles: accepts a diamond DAG", () => {
  assert.doesNotThrow(() =>
    detectCycles([
      subtask({ key: "a" }),
      subtask({ key: "b", depends_on: ["a"] }),
      subtask({ key: "c", depends_on: ["a"] }),
      subtask({ key: "d", depends_on: ["b", "c"] }),
    ])
  );
});

test("detectCycles: rejects a three-node cycle", () => {
  assert.throws(
    () =>
      detectCycles([
        subtask({ key: "a", depends_on: ["c"] }),
        subtask({ key: "b", depends_on: ["a"] }),
        subtask({ key: "c", depends_on: ["b"] }),
      ]),
    /circular/i
  );
});
