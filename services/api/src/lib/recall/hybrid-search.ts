/**
 * Hybrid lexical + semantic search over conversation history (Hermes
 * Chapter 26.5, Prompt 7 - recall_search). Path A: lexical runs over
 * `messages.content_tsv` (Migration 040); semantic runs over
 * `tasks.embedding` (existing pgvector column) and projects each task's
 * rank to every message in the task. Reciprocal Rank Fusion combines the
 * two lanes with k=60 and FULL OUTER JOIN on message id.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module is read-only. It MUST NOT call invalidateSessionPrompt.
 *   Search results live in the conversation history as a tool result;
 *   they do not mutate the cached system prompt.
 *
 * Privacy:
 *   - Cloud-bound queries (privacy unset or "preferred") filter
 *     privacy_tier <> 'local' on both lanes. Private rows never leak.
 *   - Private Mode (privacy === "required") sees everything AND skips
 *     the semantic lane entirely (the local embedding model produces
 *     768-dim vectors that don't match tasks.embedding's 1536 dims).
 *     The recall tool generates a zero-vector for the unused parameter.
 */

import { query } from "../db.js";

export interface RecallHit {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: Date;
  privacy_tier: string;
  rrf_score: number;
  lexical_rank: number | null;
  semantic_rank: number | null;
}

export interface RecallSearchParams {
  query: string;
  project_id?: string;
  conversation_id?: string;
  from_date?: Date;
  to_date?: Date;
  /** Default 8, max 20. */
  limit?: number;
  /** OpenAI embedding (1536 dims) of the query, or zero-vector if
   *  skip_semantic is true (e.g. Private Mode). */
  query_embedding: number[];
  /** "required" sees local rows AND skips the semantic lane to avoid
   *  cross-dimension embedding mismatch. */
  privacy?: "required" | "preferred";
  /** Force lexical-only mode independent of privacy. The recall tool
   *  sets this when privacy === "required". */
  skip_semantic?: boolean;
}

export const RRF_K = 60;
export const PER_SIDE_POOL = 50;

export const HYBRID_SEARCH_SQL = `
  WITH lex AS (
    SELECT m.id,
           ROW_NUMBER() OVER (ORDER BY ts_rank_cd(m.content_tsv, plainto_tsquery('english', $1)) DESC) AS rank
      FROM messages m
     WHERE m.content_tsv @@ plainto_tsquery('english', $1)
       AND ($8::bool OR m.privacy_tier <> 'local')
       AND ($4::timestamptz IS NULL OR m.created_at >= $4)
       AND ($5::timestamptz IS NULL OR m.created_at <= $5)
       AND ($3::uuid IS NULL OR m.conversation_id = $3)
       AND ($2::uuid IS NULL OR EXISTS (
             SELECT 1 FROM conversations c
              WHERE c.id = m.conversation_id AND c.project_id = $2))
     ORDER BY ts_rank_cd(m.content_tsv, plainto_tsquery('english', $1)) DESC
     LIMIT ${PER_SIDE_POOL}
  ),
  sem AS (
    SELECT m.id,
           ROW_NUMBER() OVER (ORDER BY t.embedding <=> $6::vector ASC) AS rank
      FROM messages m
      JOIN tasks t ON t.id = m.task_id
     WHERE NOT $9::bool
       AND t.embedding IS NOT NULL
       AND ($8::bool OR m.privacy_tier <> 'local')
       AND ($4::timestamptz IS NULL OR m.created_at >= $4)
       AND ($5::timestamptz IS NULL OR m.created_at <= $5)
       AND ($3::uuid IS NULL OR m.conversation_id = $3)
       AND ($2::uuid IS NULL OR EXISTS (
             SELECT 1 FROM conversations c
              WHERE c.id = m.conversation_id AND c.project_id = $2))
     ORDER BY t.embedding <=> $6::vector ASC
     LIMIT ${PER_SIDE_POOL}
  ),
  fused AS (
    SELECT COALESCE(l.id, s.id) AS id,
           COALESCE(1.0/(${RRF_K}.0 + l.rank::float), 0.0)
           + COALESCE(1.0/(${RRF_K}.0 + s.rank::float), 0.0) AS rrf_score,
           l.rank AS lexical_rank,
           s.rank AS semantic_rank
      FROM lex l
      FULL OUTER JOIN sem s USING (id)
  )
  SELECT m.id::text AS id,
         m.conversation_id::text AS conversation_id,
         m.role,
         m.content,
         m.created_at,
         m.privacy_tier,
         f.rrf_score::float AS rrf_score,
         f.lexical_rank::int AS lexical_rank,
         f.semantic_rank::int AS semantic_rank
    FROM fused f
    JOIN messages m ON m.id = f.id
   ORDER BY f.rrf_score DESC
   LIMIT $7
`;

export async function hybridSearch(p: RecallSearchParams): Promise<RecallHit[]> {
  const limit = Math.min(Math.max(p.limit ?? 8, 1), 20);
  const includeLocal = p.privacy === "required";
  const skipSemantic = p.skip_semantic ?? includeLocal;
  const vec = `[${p.query_embedding.join(",")}]`;

  const result = await query<RecallHit>(HYBRID_SEARCH_SQL, [
    p.query,
    p.project_id ?? null,
    p.conversation_id ?? null,
    p.from_date ?? null,
    p.to_date ?? null,
    vec,
    limit,
    includeLocal,
    skipSemantic,
  ]);
  return result.rows.map((r) => ({
    ...r,
    rrf_score: Number(r.rrf_score),
    lexical_rank: r.lexical_rank == null ? null : Number(r.lexical_rank),
    semantic_rank: r.semantic_rank == null ? null : Number(r.semantic_rank),
  }));
}
