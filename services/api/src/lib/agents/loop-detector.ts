/**
 * v1.4.0 Phase E - Loop detection.
 *
 * Four pure detectors plus utility helpers. The agent runner wires them
 * into the main loop:
 *
 *   1. action_loop  - same hash(tool, normalized_args, error_class) twice
 *                     within a single plan item. Catches "tool returned
 *                     same error, agent retries identically" - the UFC
 *                     run pattern from the audit.
 *   2. chain_loop   - current step's action signature matches the
 *                     previous step's. Catches cross-step thrashing
 *                     even when each plan item only fires once.
 *   3. semantic_loop - last 3 think blocks share pairwise cosine
 *                      similarity > threshold (default 0.85). Catches
 *                      "agent rationalizes the same way three times".
 *   4. parse_loop    - 3 consecutive JSON parse failures on think output.
 *                      Catches the Mode 2 failure pattern (Hawaii run
 *                      a5638f3b: "Unterminated string at column 5368").
 *
 * Module is pure functions - no DB access, no LLM calls. The runner
 * passes already-loaded steps and an embed function. Keeps it
 * unit-testable without mocks for the detectors themselves.
 *
 * Stateless. No frozen-snapshot guard.
 */
import type { AgentStep, AgentAction } from "./types.js";

// ─────────────────────────────────────────────────────────────────────────
// Action signature: hash(tool_name, normalized_arg_shape, error_class)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Reduce action.args to a structurally-comparable string. We don't
 * hash exact arg values (that would miss the UFC case where the
 * agent retried with slightly-altered query strings) - we hash the
 * argument SHAPE: keys + types + canonical-form value classes.
 *
 * Example:
 *   {tool: "web_search", args: {query: "UFC events 2024"}} → 'web_search|query=str'
 *   {tool: "web_fetch",  args: {url: "https://x.com"}}     → 'web_fetch|url=str'
 *
 * The action_loop detector also folds in the error_class from the
 * observation, so "search denied" + "search denied" with different
 * queries still trips. That's the explicit design from the audit.
 */
export function normalizedArgShape(args: unknown): string {
  if (args === null || args === undefined) return "";
  if (typeof args !== "object") return typeof args;
  const entries = Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => `${k}=${typeOf(v)}`)
    .sort();
  return entries.join(",");
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/**
 * Extract a stable error class from an observation string. Today the
 * convention is "Error: <message>" - we slice the first ~40 chars of
 * the message after the prefix and lowercase it. That's enough to
 * collapse "Permission denied: foo" + "Permission denied: bar" to
 * the same class while keeping "Permission denied" distinct from
 * "HTTP 404".
 */
export function errorClass(observation: string | null | undefined): string | undefined {
  if (!observation) return undefined;
  if (!observation.startsWith("Error:")) return undefined;
  const tail = observation.slice("Error:".length).trim();
  return tail.slice(0, 40).toLowerCase();
}

/**
 * Build the action signature string. Used for both action_loop and
 * chain_loop detectors. error_class is optional - for chain_loop
 * comparing across step boundaries we pass undefined to track only
 * the action shape.
 */
export function actionSignature(action: AgentAction | null | undefined, errClass?: string): string {
  if (!action || typeof action !== "object") return "no-action";
  const tool = (action as { tool?: string }).tool ?? "no-tool";
  const args = (action as { args?: unknown }).args;
  const shape = normalizedArgShape(args);
  return errClass !== undefined
    ? `${tool}|${shape}|err=${errClass}`
    : `${tool}|${shape}`;
}

/**
 * Detect action_loop: within the current plan item, the same
 * action signature (tool + arg shape + error class) appears twice.
 */
export function detectActionLoop(
  steps: readonly AgentStep[],
  currentPlanItem: string | null | undefined,
): boolean {
  if (!currentPlanItem) return false;
  const sigs = new Set<string>();
  for (const step of steps) {
    if (step.phase !== "act") continue;
    const action = step.action;
    if (!action) continue;
    const item = (action as { plan_item?: string }).plan_item;
    if (item !== currentPlanItem) continue;

    // Find the paired observe step (same step_number + 1) to extract
    // error class. The runner saves observe at stepNumber+1 of act.
    const observe = steps.find(
      (s) => s.run_id === step.run_id && s.step_number === step.step_number + 1 && s.phase === "observe",
    );
    const errClass = errorClass(observe?.observation);
    // v1.4.1 - skip the signature add when the action succeeded
    // (no error class). Two successful-with-same-arg-shape calls
    // in one plan item are legitimate (e.g. two web_fetches on two
    // distinct URLs, two file_writes for two distinct files). The
    // detector's job is to catch error-loop thrashing, not to
    // throttle repeat-success. Triggered by a v1.4.1 live verification
    // run where the buzzword research agent made two successful
    // web_fetch calls and was incorrectly blocked.
    if (errClass === undefined) continue;
    const sig = actionSignature(action as AgentAction, errClass);
    if (sigs.has(sig)) return true;
    sigs.add(sig);
  }
  return false;
}

/**
 * Detect chain_loop: the current act-phase signature equals the
 * previous act-phase signature, AND both calls produced the same
 * error class. Looks across the last two act steps regardless of
 * plan item.
 *
 * v1.4.1 - same fix shape as detectActionLoop. Two consecutive
 * SUCCESSFUL calls with identical arg shape are legitimate progress
 * (sequential fetches across distinct URLs, sequential writes across
 * distinct files), not a loop. The detector now requires both calls
 * to share an error class - that's the actual thrashing pattern this
 * is here to catch.
 */
export function detectChainLoop(steps: readonly AgentStep[]): boolean {
  const acts = steps.filter((s) => s.phase === "act" && s.action);
  if (acts.length < 2) return false;
  const last = acts[acts.length - 1];
  const prev = acts[acts.length - 2];
  const lastObs = steps.find(
    (s) => s.run_id === last.run_id && s.step_number === last.step_number + 1 && s.phase === "observe",
  );
  const prevObs = steps.find(
    (s) => s.run_id === prev.run_id && s.step_number === prev.step_number + 1 && s.phase === "observe",
  );
  const lastErr = errorClass(lastObs?.observation);
  const prevErr = errorClass(prevObs?.observation);
  // Skip when either call succeeded - consecutive successes aren't a loop.
  if (lastErr === undefined || prevErr === undefined) return false;
  return actionSignature(last.action as AgentAction, lastErr) === actionSignature(prev.action as AgentAction, prevErr);
}

// ─────────────────────────────────────────────────────────────────────────
// Semantic similarity over think blocks
// ─────────────────────────────────────────────────────────────────────────

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Extract the inner reasoning text from a stored `agent_steps.thought`
 * value. Phase F (v1.4.0) wraps thoughts as JSON `{"summary":"...",
 * "thought":"..."}` so the dashboard can show summary by default.
 * Direct readers (semantic-loop embedding, planner conversation
 * window) need the inner text - not the JSON wrapper - or comparison
 * and continuation degrade.
 *
 * Returns:
 *   - the parsed `thought` field, when raw is a valid envelope
 *   - the literal raw string, when raw is plain text (legacy pre-
 *     Phase-F rows) or malformed JSON
 *   - empty string when raw is null/undefined
 *
 * Never throws. The string-itself fallback is intentional - old
 * rows and malformed envelopes still embed/render usefully.
 */
export function extractInnerThought(raw: string | null | undefined): string {
  if (!raw) return "";
  if (raw.length === 0 || raw[0] !== "{") return raw;
  try {
    const obj = JSON.parse(raw) as { thought?: unknown };
    if (typeof obj.thought === "string") return obj.thought;
  } catch { /* fall through */ }
  return raw;
}

/**
 * Detect semantic_loop: the last 3 completed think-phase thoughts
 * share PAIRWISE cosine similarity above threshold. We require the
 * pairwise condition because two-of-three high-similarity could fire
 * spuriously on agents that re-state the goal early in each step.
 *
 * embedFn is injected so callers can mock it in tests. The runner
 * passes generateEmbedding from lib/embeddings.js.
 *
 * Phase F note: agent_steps.thought may be a JSON envelope.
 * extractInnerThought peels it before embedding so cosine compares
 * actual reasoning text, not envelope syntax.
 *
 * If any of the last 3 thoughts is missing or empty, OR if any
 * embedding call returns null, the detector returns false (no loop)
 * - fail-soft, same as extractor/validator.
 */
export async function detectSemanticLoop(
  steps: readonly AgentStep[],
  embedFn: (text: string) => Promise<number[] | null>,
  threshold = 0.85,
): Promise<boolean> {
  const thoughts = steps
    .filter((s) => s.phase === "think" && s.status === "completed" && typeof s.thought === "string" && s.thought.length > 0)
    .map((s) => extractInnerThought(s.thought as string))
    .filter((t) => t.length > 0);

  if (thoughts.length < 3) return false;
  const last3 = thoughts.slice(-3);

  const embeddings = await Promise.all(last3.map((t) => embedFn(t)));
  if (embeddings.some((e) => e === null)) return false;
  const [a, b, c] = embeddings as number[][];

  const ab = cosineSimilarity(a, b);
  const bc = cosineSimilarity(b, c);
  const ac = cosineSimilarity(a, c);

  return ab > threshold && bc > threshold && ac > threshold;
}

// ─────────────────────────────────────────────────────────────────────────
// Staged semantic-loop response (v1.5.x)
//
// Replaces the immediate-block legacy of detectSemanticLoop with a
// graduated response. The legacy bool detector still exists for
// callers that need the raw signal; new runner code routes through
// evaluateSemanticLoop() instead, which returns a Stage 0-5 decision
// based on similarity, fresh-evidence presence, and the per-run
// escalation history the runner threads in.
// ─────────────────────────────────────────────────────────────────────────

export type SemanticLoopStage = 0 | 1 | 2 | 3 | 4 | 5;

export type SemanticLoopAction =
  | "none"
  | "silent"
  | "nudge"
  | "steer"
  | "model_swap"
  | "block";

export interface SemanticLoopState {
  /** Stage 2/3 nudges issued so far on this run. */
  nudgesIssued: number;
  /** Stage 4 model swaps fired so far on this run. */
  modelSwapsTriggered: number;
  /** step_number of the most recent stage-fire (any stage > 0). */
  lastTriggerStep: number | null;
  /** Append-only log of every escalation event for audit + dashboard. */
  escalationHistory: Array<{
    step: number;
    stage: SemanticLoopStage;
    similarity: number;
    threshold: number;
    freshEvidence: boolean;
    action: SemanticLoopAction;
  }>;
}

export interface SemanticLoopConfig {
  enabled: boolean;
  window: number;
  warnThreshold: number;
  hardThreshold: number;
  freshEvidenceBypass: boolean;
  maxNudges: number;
  maxBlocksFromLoopAlone: number;
  modelSwapEnabled: boolean;
}

export interface SemanticLoopEvaluation {
  stage: SemanticLoopStage;
  action: SemanticLoopAction;
  windowSize: number;
  maxSimilarity: number;
  meanSimilarity: number;
  freshEvidence: boolean;
  threshold: number;
  /** Why this stage was chosen - terse, log-friendly. */
  reason: string;
}

/**
 * Detect "fresh evidence" within the window: anything that means
 * the agent's similar reasoning is OK because the world around it
 * just changed. Returns true if any of the windowed steps include
 * a tool call (success OR error - error is signal too) or a write
 * action that changed scratchpad/memory/files.
 *
 * This is the bypass that distinguishes "consistent reasoning over
 * new data" (good) from "rationalizing the same thing without
 * progress" (bad). When it returns true the staged evaluator
 * downgrades to Stage 1 silent - log only, no escalation.
 */
export function hasFreshEvidence(steps: readonly AgentStep[], windowSize: number): boolean {
  if (windowSize <= 0) return false;
  // Window over the most recent steps regardless of phase, so a tool
  // call ANY time during the suspect think sequence counts as fresh
  // evidence even if the window's last step happens to be a think.
  const tail = steps.slice(-windowSize);
  for (const s of tail) {
    if (s.phase === "act" && s.action) {
      const action = s.action as { tool?: string; type?: string };
      if (typeof action.tool === "string" && action.tool.length > 0) return true;
      if (action.type === "tool_call") return true;
    }
    if (s.phase === "observe" && typeof s.observation === "string" && s.observation.length > 0) {
      // Any observation - success or error - is new data the next
      // think can reason about.
      return true;
    }
  }
  return false;
}

/**
 * Compute pairwise cosine similarities across an arbitrary-size
 * window of embeddings. Returns max + mean for log fields and
 * threshold compares. Returns null if any embedding is missing or
 * the window has fewer than 2 vectors (no pairs to compare).
 */
function pairwiseSimilarity(embeddings: ReadonlyArray<number[]>): { max: number; mean: number } | null {
  if (embeddings.length < 2) return null;
  let max = 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < embeddings.length; i++) {
    for (let j = i + 1; j < embeddings.length; j++) {
      const sim = cosineSimilarity(embeddings[i], embeddings[j]);
      if (sim > max) max = sim;
      sum += sim;
      count++;
    }
  }
  return { max, mean: count > 0 ? sum / count : 0 };
}

/**
 * Staged semantic-loop evaluator. Replaces the bool-only
 * detectSemanticLoop wrapper used by the legacy runner path.
 *
 * Decision tree:
 *   - window not yet full / fewer than 2 valid thoughts → Stage 0
 *   - max pairwise similarity ≤ warnThreshold → Stage 0
 *   - fresh evidence in window → Stage 1 (silent log)
 *   - similarity ≥ hardThreshold → fast-track to Stage 4 (model swap),
 *     unless model swap is disabled or we've exhausted the budget
 *   - first nudge for this run → Stage 2
 *   - second nudge → Stage 3 (steer: nudge + force tool/output)
 *   - >= maxNudges already issued → Stage 4
 *   - Stage 4 already fired and similarity persists → Stage 5 (block,
 *     existing legacy path)
 *
 * Pure: takes embeddings + state in, returns evaluation out. Runner
 * is responsible for calling embedFn, advancing state, and acting on
 * the returned action.
 */
export function evaluateSemanticLoop(
  embeddings: ReadonlyArray<number[] | null>,
  freshEvidence: boolean,
  state: Readonly<SemanticLoopState>,
  config: Readonly<SemanticLoopConfig>,
): SemanticLoopEvaluation {
  if (!config.enabled) {
    return { stage: 0, action: "none", windowSize: embeddings.length, maxSimilarity: 0, meanSimilarity: 0, freshEvidence, threshold: config.warnThreshold, reason: "detector disabled" };
  }

  // Filter null embeddings; need at least 2 valid vectors for a pair.
  const valid = embeddings.filter((e): e is number[] => e !== null);
  if (valid.length < 2 || valid.length < config.window) {
    return { stage: 0, action: "none", windowSize: valid.length, maxSimilarity: 0, meanSimilarity: 0, freshEvidence, threshold: config.warnThreshold, reason: "window not full" };
  }

  const sims = pairwiseSimilarity(valid);
  if (!sims) {
    return { stage: 0, action: "none", windowSize: valid.length, maxSimilarity: 0, meanSimilarity: 0, freshEvidence, threshold: config.warnThreshold, reason: "insufficient embeddings" };
  }

  // Warn check uses MEAN pairwise similarity. A single repeated
  // think (one tight pair in an otherwise diverse window) shouldn't
  // trip an escalation - only consistent reasoning across the whole
  // window should. Hard check below uses MAX so a single very-tight
  // pair still fast-tracks (that's a strong signal of true repetition).
  if (sims.mean <= config.warnThreshold) {
    return { stage: 0, action: "none", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "below warn threshold" };
  }

  // Above warn but with fresh evidence - Stage 1 silent.
  if (config.freshEvidenceBypass && freshEvidence) {
    return { stage: 1, action: "silent", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "fresh evidence bypass" };
  }

  // Hard threshold fast-track to Stage 4 (or 5 if swap exhausted/disabled).
  if (sims.max >= config.hardThreshold) {
    if (config.modelSwapEnabled && state.modelSwapsTriggered < 1) {
      return { stage: 4, action: "model_swap", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.hardThreshold, reason: "above hard threshold" };
    }
    if (state.escalationHistory.filter((h) => h.action === "block").length < config.maxBlocksFromLoopAlone) {
      return { stage: 5, action: "block", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.hardThreshold, reason: "hard threshold + swap exhausted" };
    }
    // Block budget exhausted - degrade to silent so a runaway never blocks twice.
    return { stage: 1, action: "silent", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.hardThreshold, reason: "block budget exhausted" };
  }

  // Warn band, no fresh evidence. Escalate by counter.
  if (state.nudgesIssued === 0) {
    return { stage: 2, action: "nudge", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "first nudge" };
  }
  if (state.nudgesIssued < config.maxNudges) {
    return { stage: 3, action: "steer", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "second nudge - steer" };
  }
  // Nudge budget exhausted. Try model swap, else block.
  if (config.modelSwapEnabled && state.modelSwapsTriggered < 1) {
    return { stage: 4, action: "model_swap", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "nudges exhausted" };
  }
  if (state.escalationHistory.filter((h) => h.action === "block").length < config.maxBlocksFromLoopAlone) {
    return { stage: 5, action: "block", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "escalation exhausted" };
  }
  return { stage: 1, action: "silent", windowSize: valid.length, maxSimilarity: sims.max, meanSimilarity: sims.mean, freshEvidence, threshold: config.warnThreshold, reason: "block budget exhausted" };
}

export function newSemanticLoopState(): SemanticLoopState {
  return { nudgesIssued: 0, modelSwapsTriggered: 0, lastTriggerStep: null, escalationHistory: [] };
}

// ─────────────────────────────────────────────────────────────────────────
// Staged chain_loop response (v1.5.x)
//
// Same shape as the semantic_loop staged evaluator: instead of an
// immediate hard-block, the runner gets back a stage decision and
// applies recovery (nudge → steer → model swap) before falling
// through to the legacy block as a last resort. Fixes the "agent
// blocked at step 128 because two consecutive acts had identical
// signatures" failure mode that was killing long runs.
// ─────────────────────────────────────────────────────────────────────────

export type ChainLoopAction = "none" | "nudge" | "steer" | "model_swap" | "block";

export interface ChainLoopState {
  nudgesIssued: number;
  modelSwapsTriggered: number;
  lastTriggerStep: number | null;
  escalationHistory: Array<{
    step: number;
    stage: SemanticLoopStage;
    action: ChainLoopAction;
    reason: string;
  }>;
}

export interface ChainLoopConfig {
  enabled: boolean;
  maxNudges: number;
  maxBlocksFromLoopAlone: number;
  modelSwapEnabled: boolean;
}

export interface ChainLoopEvaluation {
  stage: SemanticLoopStage;
  action: ChainLoopAction;
  reason: string;
}

/**
 * Decide what to do when detectChainLoop returns true.
 *
 * Same escalation arc as semantic_loop:
 *   - first detection on this run → Stage 2 nudge (next think gets a
 *     "your last two actions had identical shape; vary your approach"
 *     system note)
 *   - second detection → Stage 3 steer (nudge + force a tool/finalize
 *     so the planner can't just emit another duplicate-shape act)
 *   - third detection → Stage 4 model swap (clear model pin + bump
 *     temperature; a different model commonly picks different tools
 *     or different arg shapes)
 *   - fourth detection → Stage 5 block (legacy behavior, runner
 *     surfaces reason=chain_loop with escalation history)
 *
 * Pure: takes the bool detector result + state in, returns a stage
 * decision out. Runner advances state and applies the action.
 */
export function evaluateChainLoop(
  detected: boolean,
  state: Readonly<ChainLoopState>,
  config: Readonly<ChainLoopConfig>,
): ChainLoopEvaluation {
  if (!config.enabled || !detected) return { stage: 0, action: "none", reason: detected ? "detector disabled" : "no chain loop" };
  if (state.nudgesIssued === 0) return { stage: 2, action: "nudge", reason: "first nudge" };
  if (state.nudgesIssued < config.maxNudges) return { stage: 3, action: "steer", reason: "second nudge - steer" };
  if (config.modelSwapEnabled && state.modelSwapsTriggered < 1) return { stage: 4, action: "model_swap", reason: "nudges exhausted" };
  if (state.escalationHistory.filter((h) => h.action === "block").length < config.maxBlocksFromLoopAlone) {
    return { stage: 5, action: "block", reason: "escalation exhausted" };
  }
  return { stage: 0, action: "none", reason: "block budget exhausted" };
}

export function newChainLoopState(): ChainLoopState {
  return { nudgesIssued: 0, modelSwapsTriggered: 0, lastTriggerStep: null, escalationHistory: [] };
}

// ─────────────────────────────────────────────────────────────────────────
// Parse-loop counter helper
// ─────────────────────────────────────────────────────────────────────────

/**
 * Trivial helper: returns true when consecutive parse-fail count
 * meets the threshold. Exposed as a function so the runner-side
 * wiring is symmetric with the other detectors. The actual counter
 * lives on a local variable in the runner's main loop.
 */
export function detectParseLoop(consecutiveParseFailures: number, threshold = 3): boolean {
  return consecutiveParseFailures >= threshold;
}

/**
 * Recognize a JSON-parse error from agent-planner.parseJson. Today
 * those throws all start with "Failed to parse JSON" - we match that
 * prefix.
 */
export function isParseFailure(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.startsWith("Failed to parse JSON");
}
