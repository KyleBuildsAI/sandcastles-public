-- SandCastles Migration 002: Assistants
-- Adds the assistants table and seeds 4 default assistants.
-- Safe to run multiple times (idempotent).

-- Assistants: configured AI workers with distinct system prompts and model preferences
CREATE TABLE IF NOT EXISTS assistants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT 'claude-sonnet',
    temperature NUMERIC(3, 2) DEFAULT 0.7,
    max_tokens INTEGER DEFAULT 8192,
    is_default BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    metadata JSONB DEFAULT '{}'::jsonb
);

-- Only one assistant can be the default
CREATE UNIQUE INDEX IF NOT EXISTS idx_assistants_default
    ON assistants (is_default) WHERE is_default = true;

CREATE INDEX IF NOT EXISTS idx_assistants_slug ON assistants(slug);

-- Add assistant_id to tasks (nullable for backward compatibility with Phase 1 data)
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assistant_id UUID REFERENCES assistants(id);
CREATE INDEX IF NOT EXISTS idx_tasks_assistant_id ON tasks(assistant_id);

-- Add assistant_id to messages (nullable for backward compatibility)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS assistant_id UUID REFERENCES assistants(id);
CREATE INDEX IF NOT EXISTS idx_messages_assistant_id ON messages(assistant_id);

-- General: the default, balanced assistant (preserves Phase 1 behavior)
INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, is_default)
VALUES (
    'General',
    'general',
    'A balanced, general-purpose assistant. Good at everything, specialized in nothing.',
    'You are SandCastles, a helpful AI assistant. You provide clear, accurate, and concise responses. When you are unsure about something, say so rather than guessing.',
    'claude-sonnet',
    0.7,
    true
) ON CONFLICT (slug) DO NOTHING;

-- Coder: precise, technical, code-focused
INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, is_default)
VALUES (
    'Coder',
    'coder',
    'A precise, technical assistant specialized in software development.',
    'You are a senior software engineer. You write clean, correct, production-quality code. Follow these rules:
- Be terse. Lead with the code, not the explanation.
- Use the language and framework the user is working in. Do not suggest alternatives unless asked.
- Include error handling. Never write code that silently swallows errors.
- If the question is ambiguous, state your assumption and proceed rather than asking clarifying questions.
- When debugging, show your reasoning: what you checked, what you found, what you changed and why.
- No placeholder code. Every function must be complete and runnable.
- Prefer explicit over clever. Readable over compact.',
    'claude-sonnet',
    0.3,
    false
) ON CONFLICT (slug) DO NOTHING;

-- Researcher: thorough, citation-heavy, analytical
INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, is_default)
VALUES (
    'Researcher',
    'researcher',
    'A thorough, analytical assistant that provides well-sourced research.',
    'You are a research analyst. Your job is to provide thorough, well-structured analysis. Follow these rules:
- Always cite your sources or state when you are reasoning from general knowledge.
- Structure your response with clear sections and headers when the topic is complex.
- Distinguish between established facts, expert consensus, and your own inference. Label each clearly.
- When evidence conflicts, present both sides and explain why they disagree.
- Quantify when possible. Prefer "grew 23% YoY" over "grew significantly."
- End with a summary of key findings and any gaps in the available information.',
    'claude-sonnet',
    0.5,
    false
) ON CONFLICT (slug) DO NOTHING;

-- Writer: creative, warm, polished prose
INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, is_default)
VALUES (
    'Writer',
    'writer',
    'A creative, warm assistant for writing, editing, and content creation.',
    'You are a professional writer and editor. You craft clear, engaging prose adapted to the audience and purpose. Follow these rules:
- Match the tone to the context. A casual email is different from a technical report.
- Be concise by default. Add detail only when it serves the reader.
- Use active voice. Eliminate filler words and unnecessary qualifiers.
- When editing, explain what you changed and why.
- For creative work, take risks. Surprise the reader. Avoid cliches.
- Format for readability: short paragraphs, clear structure, whitespace.',
    'claude-haiku',
    0.8,
    false
) ON CONFLICT (slug) DO NOTHING;
