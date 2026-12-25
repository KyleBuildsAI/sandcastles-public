-- P6-3a.3: parallel local-embedding column for the 768-dim local model.
--
-- Addresses the dimensional-mismatch finding from P6-3a.2: SandCastles'
-- deployment uses LOCAL_FIRST_ENABLED routing which sends embeddings to a
-- 768-dim local model (nomic-embed) when the workstation is available.
-- P6-3a.2's single 1536-dim column dropped those vectors via the dimension
-- guard. This migration adds a parallel column that captures them.
--
-- Per-row, EITHER embedding (cloud, 1536-dim) OR embedding_local (local,
-- 768-dim) is populated - not both, never neither when shouldEmbed=true and
-- the helper returns a known dimension. The captureEmbedding dispatch (in
-- lib/messages.ts) picks the right column pair based on the returned
-- vector's length.
--
-- ADD COLUMN with nullable + no default is metadata-only in Postgres - safe
-- on the live 559-row messages table regardless of size.

ALTER TABLE messages
  ADD COLUMN embedding_local vector(768),
  ADD COLUMN embedding_local_model text;

-- HNSW partial index for local-dimension similarity queries.
-- Same partial-index pattern as P6-3a.2's idx_messages_embedding_hnsw.
CREATE INDEX idx_messages_embedding_local_hnsw ON messages
  USING hnsw (embedding_local vector_cosine_ops)
  WHERE embedding_local IS NOT NULL;
