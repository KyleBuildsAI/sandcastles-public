-- SandCastles Migration 035: Privacy tier for memory rows
-- Tags conversations, messages, facts, memory_summaries, and tasks with the
-- privacy mode in effect when the row was written. Cloud-bound retrieval
-- queries filter rows where privacy_tier='local'; private sessions see all.
--
-- Default 'cloud' is correct historically - pre-Phase-4b traffic was all
-- cloud-routed. New private rows must be tagged 'local' on insert.
--
-- We also flag the embedding model used so we can spot pre-existing leaks
-- (rows tagged 'local' but cloud-embedded). Existing rows backfill to
-- the registry default 'text-embedding-3-small' which is harmless because
-- privacy_tier is 'cloud' for all of them.

ALTER TABLE conversations    ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE messages         ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE facts            ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE facts            ADD COLUMN IF NOT EXISTS embedding_model TEXT;
ALTER TABLE memory_summaries ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE tasks            ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE tasks            ADD COLUMN IF NOT EXISTS embedding_model TEXT;

-- Indexes - every retrieval path that could surface private rows to a
-- cloud-bound caller filters by privacy_tier.
CREATE INDEX IF NOT EXISTS idx_conversations_privacy ON conversations(privacy_tier);
CREATE INDEX IF NOT EXISTS idx_messages_privacy      ON messages(privacy_tier);
CREATE INDEX IF NOT EXISTS idx_facts_privacy         ON facts(privacy_tier);
CREATE INDEX IF NOT EXISTS idx_summaries_privacy     ON memory_summaries(privacy_tier);
CREATE INDEX IF NOT EXISTS idx_tasks_privacy         ON tasks(privacy_tier);
