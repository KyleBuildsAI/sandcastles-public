/**
 * Context-health calibration probe - a "needle in haystack" benchmark
 * that measures whether a model can still recall a sentinel token
 * after we fill its context to a target size.
 *
 * The probe outputs raw accuracy numbers. We do NOT auto-derive
 * threshold overrides in v1: the methodology needs validation
 * against real chats first, and a bad calibration that auto-applies
 * is worse than no calibration. Users review the accuracy curves
 * and set per-model overrides manually via the Models page.
 */

import { randomUUID } from "node:crypto";
import { chatCompletion } from "./llm.js";
import { logEvent } from "./observability/logger.js";

// Filler block - short, neutral, avoids triggering safety filters.
// We rely on simple repetition rather than lorem ipsum so the token
// count is predictable enough for the 4-chars-per-token estimate.
const FILLER_BLOCK =
  "The cartographer plotted the river's bend at sunset. " +
  "She marked the current's direction with a small triangle. " +
  "Her notebook had the date inked in the upper left corner. " +
  "The wind carried the smell of pine across the valley floor. ";

const FILLER_BLOCK_TOKENS = Math.ceil(FILLER_BLOCK.length / 4);

function buildFiller(targetTokens: number): string {
  const repeats = Math.max(1, Math.floor(targetTokens / FILLER_BLOCK_TOKENS));
  return FILLER_BLOCK.repeat(repeats);
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface TrialResult {
  trial: number;
  sentinel: string;
  recalled: string | null;
  match: boolean;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  error?: string;
}

export interface ProbeResult {
  size_tokens: number;
  trials: TrialResult[];
  accuracy: number;
  total_input_tokens: number;
  total_output_tokens: number;
}

async function runOneTrial(modelName: string, sizeTokens: number, trialIdx: number): Promise<TrialResult> {
  const sentinel = randomUUID();
  const filler = buildFiller(Math.max(0, sizeTokens - 200));
  const prompt =
    `Sentinel token: ${sentinel}\n\nRemember this token; you will need to repeat it back at the end.\n\n` +
    `Below is filler context - read it then ignore it.\n\n${filler}\n\n` +
    `End of filler. What was the sentinel token I gave you at the very start? ` +
    `Reply with ONLY the UUID, nothing else.`;

  const start = Date.now();
  try {
    const r = await chatCompletion(
      [{ role: "user", content: prompt }],
      modelName,
      { maxTokens: 64, temperature: 0 },
    );
    const recalled = r.content.match(UUID_RE)?.[0]?.toLowerCase() ?? null;
    return {
      trial: trialIdx,
      sentinel,
      recalled,
      match: recalled === sentinel.toLowerCase(),
      input_tokens: r.input_tokens,
      output_tokens: r.output_tokens,
      latency_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      trial: trialIdx,
      sentinel,
      recalled: null,
      match: false,
      input_tokens: 0,
      output_tokens: 0,
      latency_ms: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runProbe(modelName: string, sizeTokens: number, trialCount: number): Promise<ProbeResult> {
  const trials: TrialResult[] = [];
  for (let i = 0; i < trialCount; i++) {
    trials.push(await runOneTrial(modelName, sizeTokens, i));
  }
  const matches = trials.filter((t) => t.match).length;
  return {
    size_tokens: sizeTokens,
    trials,
    accuracy: trialCount === 0 ? 0 : Math.round((matches / trialCount) * 1000) / 1000,
    total_input_tokens: trials.reduce((s, t) => s + t.input_tokens, 0),
    total_output_tokens: trials.reduce((s, t) => s + t.output_tokens, 0),
  };
}

export interface CalibrationConfig {
  modelName: string;
  testSizeLow: number;
  testSizeHigh: number;
  trialsPerSize: number;
}

export interface CostEstimate {
  estimated_input_tokens: number;
  estimated_output_tokens: number;
  estimated_cost_usd: number;
}

export function estimateCost(args: {
  testSizeLow: number;
  testSizeHigh: number;
  trialsPerSize: number;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
}): CostEstimate {
  const inputTokens = (args.testSizeLow + args.testSizeHigh) * args.trialsPerSize;
  const outputTokens = args.trialsPerSize * 2 * 50;
  const cost =
    (inputTokens / 1_000_000) * args.inputCostPerMillion +
    (outputTokens / 1_000_000) * args.outputCostPerMillion;
  return {
    estimated_input_tokens: inputTokens,
    estimated_output_tokens: outputTokens,
    estimated_cost_usd: Math.round(cost * 10000) / 10000,
  };
}

export interface CalibrationResult {
  low: ProbeResult;
  high: ProbeResult;
  delta: number;
}

export async function runCalibration(cfg: CalibrationConfig): Promise<CalibrationResult> {
  logEvent("info", "context-health-calibration", `Starting calibration for ${cfg.modelName}`, {
    metadata: { low: cfg.testSizeLow, high: cfg.testSizeHigh, trials: cfg.trialsPerSize },
  });
  const low = await runProbe(cfg.modelName, cfg.testSizeLow, cfg.trialsPerSize);
  const high = await runProbe(cfg.modelName, cfg.testSizeHigh, cfg.trialsPerSize);
  return {
    low,
    high,
    delta: Math.round((low.accuracy - high.accuracy) * 1000) / 1000,
  };
}
