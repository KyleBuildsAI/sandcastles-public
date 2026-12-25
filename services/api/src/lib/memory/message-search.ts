/**
 * P6-3b: semantic message-history search.
 *
 * Queries the two parallel embedding columns (embedding 1536-dim cloud +
 * embedding_local 768-dim local) added by P6-3a.2/.3 via HNSW indexes.
 *
 * Strategy A locked by Brain: dual-embed the query (once into each
 * dimensional space via the B1 modelOverride helper extension), query both
 * columns independently, return two separate result sets without merging.
 * Each space is attempted in parallel - partial failure (e.g., workstation
 * down → local embed throws) produces partial results, never total failure.
 *
 * Placement at chat.ts:566+ as per-turn injection (NOT inside the frozen
 * system-prompt cache). See gotchas memory for the frozen-snapshot vs
 * per-turn-freshness lesson - semantic message retrieval MUST be per-turn
 * because relevant past messages shift as the conversation evolves.
 *
 * Privacy filter mirrors fact-search.ts:38 verbatim. Without it, a
 * privacy='preferred' (cloud) query would retrieve privacy_tier='local'
 * messages into the cloud-tier session's context - defeating the P6-3a.2/.3
 * privacy architecture at the read layer.
 *
 * excludeMessageId is mandatory in the chat-flow caller because
 * chat.ts:312 (insertMessage user) runs BEFORE chat.ts:566+ (per-turn
 * assembly) - without exclusion, the just-inserted user message dominates
 * retrieval at cosine ~1.0 against its own content.
 */

import { query } from "../db.js";
import { generateEmbeddingDetailed } from "../embeddings.js";
import { logEvent } from "../observability/logger.js";
import type { EmbeddingResult } from "../embeddings.js";

export interface MessageSearchOptions {
  /** Filter to a single conversation. Omit for cross-conversation recall. */
  conversationId?: string;
  /** Drop hits whose role is in this list. Default: ['system']. */
  excludeRoles?: Array<"user" | "assistant" | "system">;
  /**
   * Exclude a specific message ID from results. REQUIRED in chat-flow
   * contexts where the just-inserted user message would otherwise dominate
   * retrieval at cosine ~1.0 against itself. Caller threads userMessageId
   * from insertMessage's return.
   */
  excludeMessageId?: string;
  /** Top-K per space (so the API returns up to 2 × limit hits total). Default 5. */
  limit?: number;
  /**
   * Privacy mode mirroring fact-search semantics:
   *   'required' → caller is in private mode; local-tier messages ARE returned.
   *   'preferred' / undefined → cloud-tier session; local-tier messages EXCLUDED.
   * This is the C3 privacy fix - DO NOT drop the filter.
   */
  privacy?: "required" | "preferred";
}

export interface MessageHit {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  created_at: Date;
  /** Cosine distance (LOWER = more similar; pgvector <=> operator). */
  distance: number;
}

export interface MessageSearchResult {
  /** Hits from the cloud (1536-dim) embedding column. */
  cloud: MessageHit[];
  /** Hits from the local (768-dim) embedding column. */
  local: MessageHit[];
}

const EMPTY_RESULT: MessageSearchResult = { cloud: [], local: [] };

/** Independent error catch per embedding call - partial failure (one space
 *  throws, the other succeeds) produces partial results. */
async function tryEmbedWithOverride(
  text: string,
  override: "local" | "cloud",
): Promise<EmbeddingResult | null> {
  try {
    return await generateEmbeddingDetailed(text, { modelOverride: override });
  } catch (err) {
    await logEvent("warn", "message-search", "embedding generation failed for override", {
      metadata: {
        override,
        err: err instanceof Error ? err.message : String(err),
      },
    });
    return null;
  }
}

interface ColumnQuerySpec {
  /** Column the vector lives in. */
  vectorColumn: "embedding" | "embedding_local";
  /** Pre-stringified vector literal for pgvector cast. */
  vectorLiteral: string;
}

async function queryColumn(
  spec: ColumnQuerySpec,
  options: MessageSearchOptions,
  limit: number,
): Promise<MessageHit[]> {
  const params: unknown[] = [spec.vectorLiteral];
  let where = `${spec.vectorColumn} IS NOT NULL`;

  if (options.conversationId) {
    params.push(options.conversationId);
    where += ` AND conversation_id = $${params.length}`;
  }

  const excludeRoles = options.excludeRoles ?? ["system"];
  if (excludeRoles.length > 0) {
    params.push(excludeRoles);
    where += ` AND role <> ALL($${params.length}::text[])`;
  }

  if (options.excludeMessageId) {
    params.push(options.excludeMessageId);
    where += ` AND id <> $${params.length}`;
  }

  // C3 PRIVACY-CRITICAL: mirror fact-search.ts:38 verbatim.
  // Without this, cloud-tier queries retrieve local-tier messages →
  // defeats P6-3a.2/.3 privacy architecture at the read layer.
  if (options.privacy !== "required") {
    where += ` AND privacy_tier <> 'local'`;
  }

  params.push(limit);
  const limitParam = `$${params.length}`;

  const sql = `
    SELECT id, conversation_id, role, content, created_at,
           ${spec.vectorColumn} <=> $1::vector AS distance
    FROM messages
    WHERE ${where}
    ORDER BY ${spec.vectorColumn} <=> $1::vector
    LIMIT ${limitParam}
  `;

  const result = await query<MessageHit>(sql, params);
  return result.rows;
}

/**
 * Search the messages table for semantically relevant past messages.
 * Returns two separate result sets - caller decides how to present
 * (recommendation: dedupe by id when rendering for the LLM, keep
 * separate when surfaced through API).
 */
export async function searchMessageHistory(
  searchQuery: string,
  options: MessageSearchOptions = {},
): Promise<MessageSearchResult> {
  if (typeof searchQuery !== "string" || searchQuery.trim().length === 0) {
    return EMPTY_RESULT;
  }

  const limit = options.limit ?? 5;

  // Dual-embed query - Strategy A. Both spaces attempted in parallel; each
  // independently catches errors so partial failure (workstation down →
  // local throws) still produces partial results.
  const [localQueryResult, cloudQueryResult] = await Promise.all([
    tryEmbedWithOverride(searchQuery, "local"),
    tryEmbedWithOverride(searchQuery, "cloud"),
  ]);

  const cloudHits: MessageHit[] =
    cloudQueryResult && cloudQueryResult.vector?.length === 1536
      ? await queryColumn(
          {
            vectorColumn: "embedding",
            vectorLiteral: `[${cloudQueryResult.vector.join(",")}]`,
          },
          options,
          limit,
        )
      : [];

  const localHits: MessageHit[] =
    localQueryResult && localQueryResult.vector?.length === 768
      ? await queryColumn(
          {
            vectorColumn: "embedding_local",
            vectorLiteral: `[${localQueryResult.vector.join(",")}]`,
          },
          options,
          limit,
        )
      : [];

  return { cloud: cloudHits, local: localHits };
}

/**
 * Render search results as a prompt block. Dedupes by id (a message that
 * scores high in both spaces appears once) and sorts by best-distance
 * ascending. Content truncated to keep token cost bounded.
 *
 * Returns "" when both result sets are empty - caller should test the
 * return and skip the system-message injection entirely on empty.
 */
const MAX_CONTENT_CHARS = 200;
const MAX_TOTAL_HITS = 10;

export function formatMessageHitsForPrompt(result: MessageSearchResult): string {
  const merged = new Map<string, MessageHit>();
  for (const hit of [...result.cloud, ...result.local]) {
    const existing = merged.get(hit.id);
    if (!existing || hit.distance < existing.distance) {
      merged.set(hit.id, hit);
    }
  }
  if (merged.size === 0) return "";

  const sorted = Array.from(merged.values())
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_TOTAL_HITS);

  const lines = sorted.map((hit) => {
    const ts = hit.created_at instanceof Date
      ? hit.created_at.toISOString().slice(0, 10)
      : String(hit.created_at).slice(0, 10);
    const trimmed = hit.content.length > MAX_CONTENT_CHARS
      ? hit.content.slice(0, MAX_CONTENT_CHARS) + "…"
      : hit.content;
    return `- [${ts} ${hit.role}] ${trimmed.replace(/\s+/g, " ").trim()}`;
  });

  return `## Relevant Past Messages

Semantically similar messages from prior turns:
${lines.join("\n")}

These are reference points - they may or may not directly answer the current question. Use them when relevant.`;
}
