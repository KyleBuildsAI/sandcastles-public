-- P6-3a.2: per-message embedding column + companion model column.
--
-- embedding is a regular nullable vector column (NOT generated). Embedding
-- generation requires an external API call; Postgres has no way to populate
-- it inline. The adjacent content_tsv column uses GENERATED ALWAYS AS for
-- text search, but that pattern doesn't apply here.
--
-- embedding_model stores the model name per row (matches the facts table
-- convention). Future embedding-model migrations can filter retrieval to
-- vectors produced by a single model.
--
-- ADD COLUMN with a nullable column and no default is a metadata-only
-- operation in Postgres - no table rewrite, no locking, safe on the live
-- 559-row messages table regardless of size.

ALTER TABLE messages
  ADD COLUMN embedding vector(1536),
  ADD COLUMN embedding_model text;

-- HNSW partial index, matches facts and skills convention. Partial WHERE
-- keeps historical rows (NULL embedding until P6-3b backfill) out of the
-- index. After P6-3b backfills, the WHERE clause becomes always-true and
-- could be dropped - acceptable to leave for now.
CREATE INDEX idx_messages_embedding_hnsw ON messages
  USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL;
