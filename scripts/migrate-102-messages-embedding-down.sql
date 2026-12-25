-- Reverse of migrate-102-messages-embedding.sql

DROP INDEX IF EXISTS idx_messages_embedding_hnsw;
ALTER TABLE messages DROP COLUMN IF EXISTS embedding_model;
ALTER TABLE messages DROP COLUMN IF EXISTS embedding;
