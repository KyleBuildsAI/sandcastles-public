-- SandCastles Migration 058 - DOWN.
-- Restores the multi-hop in-brand chains that 058 replaced.

UPDATE model_registry SET fallback = 'claude-opus-4-6',   updated_at = NOW() WHERE name = 'claude-opus-4-7';
UPDATE model_registry SET fallback = 'claude-sonnet-4-6', updated_at = NOW() WHERE name = 'claude-opus-4-6';
UPDATE model_registry SET fallback = 'claude-sonnet-4-6', updated_at = NOW() WHERE name = 'claude-sonnet-4-7';
UPDATE model_registry SET fallback = 'claude-haiku-4-5',  updated_at = NOW() WHERE name = 'claude-haiku-4-7';
UPDATE model_registry SET fallback = 'claude-haiku',      updated_at = NOW() WHERE name = 'claude-haiku-4-5';

UPDATE model_registry SET fallback = 'gpt-5',         updated_at = NOW() WHERE name = 'gpt-5.5';
UPDATE model_registry SET fallback = 'gpt-5-mini',    updated_at = NOW() WHERE name = 'gpt-5.5-mini';
UPDATE model_registry SET fallback = 'gpt-4o',        updated_at = NOW() WHERE name = 'gpt-5';
UPDATE model_registry SET fallback = 'gpt-4o-mini',   updated_at = NOW() WHERE name = 'gpt-5-mini';
UPDATE model_registry SET fallback = 'gpt-4o-mini',   updated_at = NOW() WHERE name = 'gpt-4o';
UPDATE model_registry SET fallback = NULL,            updated_at = NOW() WHERE name = 'gpt-4o-mini';
UPDATE model_registry SET fallback = 'o4-mini',       updated_at = NOW() WHERE name = 'o3';
UPDATE model_registry SET fallback = 'gpt-4o-mini',   updated_at = NOW() WHERE name = 'o4-mini';

UPDATE model_registry SET fallback = 'gemini-3-pro',     updated_at = NOW() WHERE name = 'gemini-3.1-pro';
UPDATE model_registry SET fallback = 'gemini-2.5-flash', updated_at = NOW() WHERE name = 'gemini-3.1-flash';
UPDATE model_registry SET fallback = 'gemini-2.5-pro',   updated_at = NOW() WHERE name = 'gemini-3-pro';
UPDATE model_registry SET fallback = 'gemini-2.5-flash', updated_at = NOW() WHERE name = 'gemini-3-flash';
UPDATE model_registry SET fallback = 'gemini-2.5-flash', updated_at = NOW() WHERE name = 'gemini-2.5-pro';

UPDATE model_registry SET fallback = 'deepseek-chat',     updated_at = NOW() WHERE name = 'deepseek-v4';
UPDATE model_registry SET fallback = 'or-claude-sonnet',  updated_at = NOW() WHERE name = 'deepseek-reasoner';
