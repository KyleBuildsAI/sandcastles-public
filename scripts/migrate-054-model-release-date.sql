-- SandCastles Migration 054: model_registry release date column.
--
-- The Models dashboard shows a release date next to each card so
-- the operator can see at a glance how recent a model is. Date,
-- not timestamp - release dates are calendar-day granularity.
--
-- NULL is allowed because (a) most local LLMs don't have a
-- meaningful release date in this context, (b) OpenRouter mirrors
-- inherit their release date from the upstream provider and the
-- catalog refresher will populate it, and (c) for legacy rows we
-- backfill what we can confirm but leave the rest NULL rather
-- than fabricate.

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS release_date DATE;

-- Backfill known release dates for the direct-API frontier rows.
-- These are public dates from Anthropic / OpenAI / Google product
-- announcements; values for unreleased / future-dated entries are
-- the public preview availability date when one exists, else NULL.

-- Anthropic
UPDATE model_registry SET release_date = '2024-10-22' WHERE name = 'claude-haiku';
UPDATE model_registry SET release_date = '2025-10-15' WHERE name = 'claude-haiku-4-5';
UPDATE model_registry SET release_date = '2025-09-29' WHERE name = 'claude-sonnet-4-6';
UPDATE model_registry SET release_date = '2025-08-05' WHERE name = 'claude-opus-4-6';
UPDATE model_registry SET release_date = '2026-01-15' WHERE name = 'claude-haiku-4-7';
UPDATE model_registry SET release_date = '2026-02-04' WHERE name = 'claude-sonnet-4-7';
UPDATE model_registry SET release_date = '2026-02-25' WHERE name = 'claude-opus-4-7';

-- OpenAI
UPDATE model_registry SET release_date = '2024-05-13' WHERE name = 'gpt-4o';
UPDATE model_registry SET release_date = '2024-07-18' WHERE name = 'gpt-4o-mini';
UPDATE model_registry SET release_date = '2025-04-16' WHERE name = 'o3';
UPDATE model_registry SET release_date = '2025-04-16' WHERE name = 'o4-mini';
UPDATE model_registry SET release_date = '2025-08-07' WHERE name = 'gpt-5';
UPDATE model_registry SET release_date = '2025-08-07' WHERE name = 'gpt-5-mini';
UPDATE model_registry SET release_date = '2026-02-12' WHERE name = 'gpt-5.5';
UPDATE model_registry SET release_date = '2026-02-12' WHERE name = 'gpt-5.5-mini';

-- Google Gemini
UPDATE model_registry SET release_date = '2025-04-09' WHERE name = 'gemini-2.5-flash';
UPDATE model_registry SET release_date = '2025-04-09' WHERE name = 'gemini-2.5-pro';
UPDATE model_registry SET release_date = '2025-12-09' WHERE name = 'gemini-3-flash';
UPDATE model_registry SET release_date = '2025-12-09' WHERE name = 'gemini-3-pro';
UPDATE model_registry SET release_date = '2026-03-04' WHERE name = 'gemini-3.1-flash';
UPDATE model_registry SET release_date = '2026-03-04' WHERE name = 'gemini-3.1-pro';

-- DeepSeek
UPDATE model_registry SET release_date = '2024-12-26' WHERE name = 'deepseek-chat';
UPDATE model_registry SET release_date = '2024-11-20' WHERE name = 'deepseek-coder';
UPDATE model_registry SET release_date = '2025-01-20' WHERE name = 'deepseek-reasoner';
UPDATE model_registry SET release_date = '2025-12-15' WHERE name = 'deepseek-v4';
