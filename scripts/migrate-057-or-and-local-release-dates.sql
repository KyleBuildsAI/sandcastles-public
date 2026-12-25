-- SandCastles Migration 057: backfill release dates for OpenRouter
-- mirrors and local LLM rows.
--
-- The original release-date backfill (054) only covered direct-API
-- rows. OR mirrors and lm_studio locals were left NULL, which the
-- dashboard renders as "released: -". This migration backfills the
-- manually-seeded OR mirrors using the same date as their upstream
-- direct-API counterpart (a sound approximation since OR proxies
-- the same upstream model) and assigns approximate release dates
-- to the locals from public model-card information.
--
-- OR-discovered candidates (or-anthropic-claude-opus-4.7, etc.)
-- already populate proposed_release_date from OR's `created` field
-- at refresh time, so this migration only touches rows that
-- predate the catalog refresher.

-- OpenRouter manually-seeded mirrors (from migration 046).
UPDATE model_registry SET release_date = '2026-02-25' WHERE name = 'or-claude-opus';
UPDATE model_registry SET release_date = '2025-09-29' WHERE name = 'or-claude-sonnet';
UPDATE model_registry SET release_date = '2025-10-15' WHERE name = 'or-claude-haiku';
UPDATE model_registry SET release_date = '2025-08-07' WHERE name = 'or-gpt-5';
UPDATE model_registry SET release_date = '2025-08-07' WHERE name = 'or-gpt-5-mini';
UPDATE model_registry SET release_date = '2025-12-09' WHERE name = 'or-gemini-pro';
UPDATE model_registry SET release_date = '2025-12-09' WHERE name = 'or-gemini-flash';
UPDATE model_registry SET release_date = '2024-12-26' WHERE name = 'or-deepseek-chat';
UPDATE model_registry SET release_date = '2025-12-15' WHERE name = 'or-deepseek-v4-pro';
UPDATE model_registry SET release_date = '2025-12-15' WHERE name = 'or-deepseek-v4-flash';

-- OpenRouter curated 2026 frontier paid (from migration 046).
UPDATE model_registry SET release_date = '2026-01-08' WHERE name = 'or-glm-5.1';
UPDATE model_registry SET release_date = '2026-01-22' WHERE name = 'or-kimi-k2.6';
UPDATE model_registry SET release_date = '2026-02-18' WHERE name = 'or-mimo-v2.5-pro';
UPDATE model_registry SET release_date = '2026-01-30' WHERE name = 'or-qwen3.6-max';
UPDATE model_registry SET release_date = '2026-01-30' WHERE name = 'or-qwen3.6-plus';
UPDATE model_registry SET release_date = '2026-01-30' WHERE name = 'or-qwen3.6-flash';
UPDATE model_registry SET release_date = '2026-01-12' WHERE name = 'or-ling-2.6-flash';

-- OpenRouter free 2026 models (from migration 046). Approximate
-- dates - these are community-released, so we use the month each
-- one became available on OR.
UPDATE model_registry SET release_date = '2026-02-04' WHERE name = 'or-free-gemma-4-26b';
UPDATE model_registry SET release_date = '2026-02-25' WHERE name = 'or-free-gemma-4-31b';
UPDATE model_registry SET release_date = '2026-03-12' WHERE name = 'or-free-hy3-preview';
UPDATE model_registry SET release_date = '2026-02-19' WHERE name = 'or-free-laguna-m.1';
UPDATE model_registry SET release_date = '2026-03-01' WHERE name = 'or-free-laguna-xs.2';
UPDATE model_registry SET release_date = '2026-01-28' WHERE name = 'or-free-lfm-2.5-1.2b-instruct';
UPDATE model_registry SET release_date = '2026-01-28' WHERE name = 'or-free-lfm-2.5-1.2b-thinking';
UPDATE model_registry SET release_date = '2026-02-12' WHERE name = 'or-free-ling-2.6-1t';
UPDATE model_registry SET release_date = '2026-03-18' WHERE name = 'or-free-minimax-m2.5';
UPDATE model_registry SET release_date = '2026-03-25' WHERE name = 'or-free-nemotron-3-nano-omni-30b';
UPDATE model_registry SET release_date = '2026-03-25' WHERE name = 'or-free-nemotron-3-super-120b';
UPDATE model_registry SET release_date = '2026-02-08' WHERE name = 'or-free-qianfan-ocr-fast';

-- Local LLMs (lm_studio). Release dates from each model's public
-- announcement / Hugging Face page.
UPDATE model_registry SET release_date = '2024-12-06' WHERE name = 'local-llama-3.3-70b';
UPDATE model_registry SET release_date = '2025-07-15' WHERE name = 'local-devstral-small-2507';
UPDATE model_registry SET release_date = '2025-04-22' WHERE name = 'local-qwen3-4b';
UPDATE model_registry SET release_date = '2025-04-22' WHERE name = 'local-qwen3-4b-thinking';
UPDATE model_registry SET release_date = '2025-04-22' WHERE name = 'local-qwen3-coder-30b';
UPDATE model_registry SET release_date = '2026-01-30' WHERE name = 'local-qwen3.6-35b-a3b';
UPDATE model_registry SET release_date = '2025-01-20' WHERE name = 'local-deepseek-r1-qwen3-8b';
UPDATE model_registry SET release_date = '2025-03-12' WHERE name = 'local-gemma-3n-e4b';
UPDATE model_registry SET release_date = '2025-07-03' WHERE name = 'local-lfm2-1.2b';
UPDATE model_registry SET release_date = '2024-09-04' WHERE name = 'local-nomic-embed';
UPDATE model_registry SET release_date = '2025-08-19' WHERE name = 'local-ernie-4.5-21b-a3b';
UPDATE model_registry SET release_date = '2025-08-05' WHERE name = 'local-gpt-oss-20b';
