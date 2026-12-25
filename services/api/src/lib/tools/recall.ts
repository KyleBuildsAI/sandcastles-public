/**
 * recall_search tool - Hermes Chapter 26.5, Prompt 7 of 7.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. recall_search is
 *   a read-only retrieval tool. Search results live in the conversation
 *   history as a tool result, not in the cached system prompt. Frozen-
 *   snapshot contract from Prompt 1 holds.
 */

import { generateEmbeddingDetailed } from "../embeddings.js";
import { logEvent } from "../observability/logger.js";
import { hybridSearch, type RecallHit } from "../recall/hybrid-search.js";
import { summarizeHits, type SummarizerResult } from "../recall/summarizer.js";

const EMBEDDING_DIM = 1536; // OpenAI text-embedding-3-small. tasks.embedding column is vector(1536).
const ZERO_VECTOR = new Array(EMBEDDING_DIM).fill(0);

interface RecallToolInput {
  query?: unknown;
  project_id?: unknown;
  conversation_id?: unknown;
  from_date?: unknown;
  to_date?: unknown;
  limit?: unknown;
  summarize?: unknown;
}

export interface RecallToolContext {
  conversationId?: string;
  privacy?: "required" | "preferred";
}

export interface RecallToolResponse {
  success: boolean;
  query?: string;
  search_method?: "hybrid" | "lexical_only";
  hits?: Array<RecallHit & { rank: number }>;
  summary?: string | null;
  summarizer?: {
    model: string;
    tier: "primary" | "fallback" | "skipped";
    cost_usd: number;
    latency_ms: number;
    fallback_reason: string | null;
    input_truncated: boolean;
  };
  error?: string;
}

function asUuidOrUndef(v: unknown): string | undefined {
  if (typeof v !== "string" || !v) return undefined;
  return v;
}
function asDateOrUndef(v: unknown): Date | undefined {
  if (typeof v !== "string" || !v) return undefined;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : undefined;
}

export async function recallSearch(input: RecallToolInput, ctx: RecallToolContext): Promise<RecallToolResponse> {
  const startedAt = Date.now();
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query) {
    return { success: false, error: "query is required" };
  }
  let limit = typeof input.limit === "number" ? Math.floor(input.limit) : 8;
  if (!Number.isFinite(limit) || limit < 1) limit = 8;
  if (limit > 20) {
    return { success: false, error: "limit must be between 1 and 20" };
  }

  const summarizeFlag = input.summarize !== false; // default true
  const privateMode = ctx.privacy === "required";

  // Generate query embedding for the semantic lane. In Private Mode we
  // skip semantic entirely (cross-dim mismatch with local-nomic-embed)
  // and pass a zero-vector to the SQL parameter. Non-private queries force
  // the cloud (1536) model to match tasks.embedding's vector(1536) index;
  // the local-first default (768) would fail the length gate below and
  // silently fall back to the zero-vector, killing the semantic lane.
  let queryEmbedding: number[] = ZERO_VECTOR;
  if (!privateMode) {
    const emb = await generateEmbeddingDetailed(query, { modelOverride: "cloud" }).catch(() => null);
    if (emb && emb.vector.length === EMBEDDING_DIM) queryEmbedding = emb.vector;
  }

  const t1 = Date.now();
  let hits: RecallHit[] = [];
  try {
    hits = await hybridSearch({
      query,
      project_id: asUuidOrUndef(input.project_id),
      conversation_id: asUuidOrUndef(input.conversation_id),
      from_date: asDateOrUndef(input.from_date),
      to_date: asDateOrUndef(input.to_date),
      limit,
      query_embedding: queryEmbedding,
      privacy: ctx.privacy,
      skip_semantic: privateMode,
    });
  } catch (err) {
    logEvent("error", "recall", "hybrid_search_failed", { metadata: { error: err instanceof Error ? err.message : String(err) } });
    return { success: false, error: `hybrid search failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const searchLatencyMs = Date.now() - t1;

  const rankedHits = hits.map((h, i) => ({ ...h, rank: i + 1 }));

  let summarizer: SummarizerResult | undefined;
  let summary: string | null | undefined;
  if (summarizeFlag) {
    summarizer = await summarizeHits(query, hits, { private_mode: privateMode });
    summary = summarizer.summary;
  }

  logEvent("info", "recall", "recall_search", {
    metadata: {
      event: "recall_search",
      conversation_id: ctx.conversationId ?? null,
      query_length: query.length,
      hit_count: hits.length,
      summarized: summarizeFlag,
      summarizer_tier: summarizer?.tier ?? null,
      summarizer_model: summarizer?.model ?? null,
      fallback_reason: summarizer?.fallback_reason ?? null,
      latency_ms_search: searchLatencyMs,
      latency_ms_summary: summarizer?.latency_ms ?? 0,
      total_cost_usd: summarizer?.cost_usd ?? 0,
      total_latency_ms: Date.now() - startedAt,
      private_mode: privateMode,
    },
  });

  const response: RecallToolResponse = {
    success: true,
    query,
    search_method: privateMode ? "lexical_only" : "hybrid",
    hits: rankedHits,
  };
  if (summarizeFlag) {
    response.summary = summary ?? null;
    if (summarizer) {
      response.summarizer = {
        model: summarizer.model,
        tier: summarizer.tier,
        cost_usd: summarizer.cost_usd,
        latency_ms: summarizer.latency_ms,
        fallback_reason: summarizer.fallback_reason,
        input_truncated: summarizer.input_truncated,
      };
    }
  }
  return response;
}
