-- Migration 014: HNSW indexes for vector similarity search
-- Phase 6b: Performance optimization for pgvector columns
-- HNSW works on empty/small tables (unlike ivfflat which needs training data)

CREATE INDEX IF NOT EXISTS idx_facts_embedding_hnsw ON facts USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_tasks_embedding_hnsw ON tasks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_skills_embedding_hnsw ON skills USING hnsw (embedding vector_cosine_ops);
