-- Migration 015: Add enabled column to assistants for soft-delete
-- v1.1.0 Step 4: Assistant CRUD

ALTER TABLE assistants ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS idx_assistants_enabled ON assistants(enabled) WHERE enabled = true;
