// CORA - the canonical Context -> Observe -> Reason -> Act loop, made explicit.
//
// The agent runner records each step with an operational `StepPhase`
// (think / act / observe / replan; see types.ts and saveStep in
// agent-runner.ts). Those phases ARE persisted to agent_steps and replayed by
// the trace UI, but they are an operational vocabulary, not the four-stage
// agent-anatomy model. This module names that model and maps the recorded
// phases onto it, so a run can be read/replayed as a CORA cycle (exposed as
// `cora_stage` on each step by the agent-run trace API).
//
// The four stages:
//   - context : assemble the step input (goal + plan + prior observations +
//               memory). This is the implicit top-of-loop assembly in
//               agent-runner.ts; it has no recorded StepPhase of its own.
//   - observe : ingest the result of the previous action (an `observe` step).
//   - reason  : the model decides the next action (`think`) or revises the plan
//               after failure (`replan`).
//   - act     : execute the chosen tool call or user message (`act`).

import type { StepPhase } from "./types.js";

export type CoraStage = "context" | "observe" | "reason" | "act";

/** The canonical CORA cycle order, for replay / display. */
export const CORA_STAGES: readonly CoraStage[] = ["context", "observe", "reason", "act"];

/**
 * Map a recorded operational phase to its CORA stage. `context` is the implicit
 * input-assembly stage and is not a recorded phase, so it never appears here.
 */
export const CORA_STAGE: Record<StepPhase, CoraStage> = {
  observe: "observe",
  think: "reason",
  replan: "reason",
  act: "act",
};

/** CORA stage for a recorded step phase. */
export function coraStage(phase: StepPhase): CoraStage {
  return CORA_STAGE[phase];
}
