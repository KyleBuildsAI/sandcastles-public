-- SandCastles Migration 040: lexical full-text search over messages
-- (Hermes Chapter 26.5, Prompt 7 of 7 - recall_search lexical lane).
--
-- Adds a STORED generated tsvector column on messages plus a GIN index.
-- No new extensions - built-in 'english' configuration handles stemming,
-- stopwords, and lexical normalization. Existing rows materialize their
-- tsvector automatically when the migration applies (STORED + GENERATED).
--
-- Path A (per Prompt 7 hand-off): the recall_search tool's lexical lane
-- runs over THIS column on messages; the semantic lane runs over the
-- existing tasks.embedding column and projects each task's rank to every
-- message in the task. A future hardening prompt can add per-message
-- embeddings for true per-message semantic granularity.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS content_tsv tsvector
  GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED;

CREATE INDEX IF NOT EXISTS idx_messages_content_tsv
  ON messages USING GIN (content_tsv);

ANALYZE messages;
