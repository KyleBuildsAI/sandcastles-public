-- Reverse of migrate-103-messages-embedding-local.sql

DROP INDEX IF EXISTS idx_messages_embedding_local_hnsw;
ALTER TABLE messages DROP COLUMN IF EXISTS embedding_local_model;
ALTER TABLE messages DROP COLUMN IF EXISTS embedding_local;
