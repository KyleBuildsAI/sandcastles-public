/**
 * Recall summarizer with tiered routing - Hermes Chapter 26.5, Prompt 7.
 *
 *   Primary: gemini-2.5-flash (Google free tier, $0.00 per call)
 *   Fallback: claude-haiku-4-5 (~$0.0008 per call)
 *
 * Both routes go through the existing LiteLLM gateway so cost telemetry,
 * fallback logging, and future model swaps are config-only changes.
 *
 * Sticky daily-cap state: the in-process flag flips ON when Gemini returns
 * a daily-quota error, routes every subsequent call directly to Haiku, and
 * resets when the local Pacific date changes (matching Google's quota
 * boundary). API restart resets the state - at worst we waste one fallback
 * call before re-pinning.
 *
 * Private Mode (privacy === "required") hard-blocks both cloud tiers and
 * returns null summary with reason "private_mode_no_summarization". The
 * "preferred" privacy mode does NOT skip - only "required" does.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   Read-only retrieval helper. MUST NOT call invalidateSessionPrompt.
 */

import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";
import type { RecallHit } from "./hybrid-search.js";

const PRIMARY_MODEL = "gemini-2.5-flash";
const FALLBACK_MODEL = "claude-haiku-4-5";
const PRIMARY_TIMEOUT_MS = parseInt(process.env.RECALL_PRIMARY_TIMEOUT_MS ?? "10000", 10);
const FALLBACK_TIMEOUT_MS = parseInt(process.env.RECALL_FALLBACK_TIMEOUT_MS ?? "15000", 10);
const MAX_INPUT_TOKENS = parseInt(process.env.RECALL_MAX_INPUT_TOKENS ?? "8000", 10);
const MAX_OUTPUT_TOKENS = parseInt(process.env.RECALL_MAX_OUTPUT_TOKENS ?? "320", 10);
// Evaluated per-call so a runtime config flip takes effect without restart.
function geminiEnabled(): boolean {
  return (process.env.RECALL_GEMINI_ENABLED ?? "true").toLowerCase() !== "false";
}

// Token estimate: 4 bytes ≈ 1 token. Same heuristic as Prompt 4 catalog.
function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

function ptDateString(): string {
  return new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles" });
}

interface QuotaState { exhaustedToday: boolean; lastResetPtDate: string }
const quota: QuotaState = { exhaustedToday: false, lastResetPtDate: ptDateString() };

function rolloverIfNewDay(): void {
  const today = ptDateString();
  if (today !== quota.lastResetPtDate) {
    quota.exhaustedToday = false;
    quota.lastResetPtDate = today;
  }
}

export function _resetQuotaForTests(): void {
  quota.exhaustedToday = false;
  quota.lastResetPtDate = ptDateString();
}
export function _setQuotaExhaustedForTests(exhausted: boolean): void {
  quota.exhaustedToday = exhausted;
  quota.lastResetPtDate = ptDateString();
}
export function _setQuotaLastResetPtDateForTests(date: string): void {
  quota.lastResetPtDate = date;
}

export type SummarizerTier = "primary" | "fallback" | "skipped";
export type FallbackReason =
  | "gemini_rate_limited"
  | "gemini_daily_cap"
  | "gemini_timeout"
  | "gemini_provider_error"
  | "gemini_disabled_by_config"
  | "private_mode_no_summarization"
  | "all_summarizers_failed"
  | "no_hits";

export interface SummarizerResult {
  summary: string | null;
  model: string;
  tier: SummarizerTier;
  cost_usd: number;
  latency_ms: number;
  fallback_reason: FallbackReason | null;
  input_truncated: boolean;
}

export interface SummarizerContext {
  /** True when privacy === "required". */
  private_mode: boolean;
}

const SYSTEM_PROMPT = `You are summarizing search results from a user's conversation history.

Rules for your output:
- Produce a SINGLE coherent paragraph that answers the user's query if the hits contain the answer.
- Cite which hits the answer came from by number, e.g. "[hit 3]" or "[hit 1, hit 4]".
- If the hits do NOT answer the query, say so explicitly and briefly.
- Do NOT include hits that are clearly off-topic.
- Do NOT speculate beyond what the hits say.
- Stay under 200 words.
- Return only the paragraph. No preamble, no headers, no list.`;

function buildHitsBlock(hits: RecallHit[]): { block: string; truncated: boolean } {
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const ts = h.created_at instanceof Date ? h.created_at.toISOString() : String(h.created_at);
    const line = `[hit ${i + 1}] ${ts} ${h.role}: ${h.content}`;
    const cost = estimateTokens(line) + 4;
    if (used + cost > MAX_INPUT_TOKENS) { truncated = true; break; }
    lines.push(line);
    used += cost;
  }
  return { block: lines.join("\n"), truncated };
}

function classifyError(err: unknown): { kind: FallbackReason; isDailyCap: boolean } {
  const message = err instanceof Error ? err.message : String(err);
  const status = (err as { statusCode?: number; status?: number } | null)?.statusCode
              ?? (err as { statusCode?: number; status?: number } | null)?.status
              ?? 0;
  const lower = message.toLowerCase();
  if (lower.includes("timeout") || lower.includes("aborted")) return { kind: "gemini_timeout", isDailyCap: false };
  if (status === 429 || lower.includes("rate limit") || lower.includes("resource_exhausted") || lower.includes("quota")) {
    const isDaily = /per[ -_]day|daily|requests_per_day|rpd|free_tier_requests/.test(lower);
    return { kind: isDaily ? "gemini_daily_cap" : "gemini_rate_limited", isDailyCap: isDaily };
  }
  return { kind: "gemini_provider_error", isDailyCap: false };
}

interface CallResult { content: string; cost_usd: number }

async function callModel(model: string, query: string, hitsBlock: string, timeoutMs: number, costContext: string): Promise<CallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const userMsg = `User query: "${query}"\n\nTop matches:\n${hitsBlock}`;
    const resp = await chatCompletion(
      [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userMsg },
      ],
      model,
      { costContext, maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.2 },
    );
    return { content: resp.content.trim(), cost_usd: resp.cost_usd ?? 0 };
  } finally {
    clearTimeout(timer);
  }
}

export async function summarizeHits(
  query: string,
  hits: RecallHit[],
  ctx: SummarizerContext,
): Promise<SummarizerResult> {
  rolloverIfNewDay();
  const t0 = Date.now();

  // Privacy is a categorical block - flag it before any other shortcircuit
  // so the agent always sees the right reason for an empty summary.
  if (ctx.private_mode) {
    return { summary: null, model: "none", tier: "skipped", cost_usd: 0, latency_ms: Date.now() - t0, fallback_reason: "private_mode_no_summarization", input_truncated: false };
  }
  if (hits.length === 0) {
    return { summary: null, model: "none", tier: "skipped", cost_usd: 0, latency_ms: Date.now() - t0, fallback_reason: "no_hits", input_truncated: false };
  }

  const { block: hitsBlock, truncated } = buildHitsBlock(hits);

  // Direct-to-fallback paths.
  if (!geminiEnabled()) {
    return runFallback("gemini_disabled_by_config", query, hitsBlock, truncated, t0);
  }
  if (quota.exhaustedToday) {
    return runFallback("gemini_daily_cap", query, hitsBlock, truncated, t0);
  }

  // Try primary.
  try {
    const r = await callModel(PRIMARY_MODEL, query, hitsBlock, PRIMARY_TIMEOUT_MS, "recall-summary-primary");
    return { summary: r.content, model: PRIMARY_MODEL, tier: "primary", cost_usd: r.cost_usd, latency_ms: Date.now() - t0, fallback_reason: null, input_truncated: truncated };
  } catch (err) {
    const c = classifyError(err);
    logEvent("warn", "recall", "gemini_failed", { metadata: { reason: c.kind, is_daily_cap: c.isDailyCap, error: err instanceof Error ? err.message : String(err) } });
    if (c.isDailyCap) quota.exhaustedToday = true;
    return runFallback(c.kind, query, hitsBlock, truncated, t0);
  }
}

async function runFallback(reason: FallbackReason, query: string, hitsBlock: string, truncated: boolean, t0: number): Promise<SummarizerResult> {
  try {
    const r = await callModel(FALLBACK_MODEL, query, hitsBlock, FALLBACK_TIMEOUT_MS, "recall-summary-fallback");
    return { summary: r.content, model: FALLBACK_MODEL, tier: "fallback", cost_usd: r.cost_usd, latency_ms: Date.now() - t0, fallback_reason: reason, input_truncated: truncated };
  } catch (err) {
    logEvent("error", "recall", "haiku_fallback_failed", { metadata: { reason, error: err instanceof Error ? err.message : String(err) } });
    return { summary: null, model: FALLBACK_MODEL, tier: "fallback", cost_usd: 0, latency_ms: Date.now() - t0, fallback_reason: "all_summarizers_failed", input_truncated: truncated };
  }
}
