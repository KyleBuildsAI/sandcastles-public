/**
 * CORA stage mapping: the agent's operational StepPhase values map onto the
 * canonical Context -> Observe -> Reason -> Act loop. A new StepPhase must be
 * mapped here (exhaustiveness check) so the trace's cora_stage never goes
 * undefined.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { coraStage, CORA_STAGE, CORA_STAGES } from "../lib/agents/cora.js";
import type { StepPhase } from "../lib/agents/types.js";

test("each recorded phase maps to the right CORA stage", () => {
  assert.equal(coraStage("observe"), "observe");
  assert.equal(coraStage("think"), "reason");
  assert.equal(coraStage("replan"), "reason");
  assert.equal(coraStage("act"), "act");
});

test("the canonical cycle order is context -> observe -> reason -> act", () => {
  assert.deepEqual([...CORA_STAGES], ["context", "observe", "reason", "act"]);
});

test("every StepPhase has a CORA mapping (no undefined trace stage)", () => {
  const phases: StepPhase[] = ["think", "act", "observe", "replan"];
  for (const p of phases) {
    assert.ok(CORA_STAGE[p], `phase "${p}" must map to a CORA stage`);
    assert.ok(["context", "observe", "reason", "act"].includes(CORA_STAGE[p]));
  }
  // The mapping covers exactly the StepPhase set (no stray keys).
  assert.deepEqual(Object.keys(CORA_STAGE).sort(), [...phases].sort());
});
