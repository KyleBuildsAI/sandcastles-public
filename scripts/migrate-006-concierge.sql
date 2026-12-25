-- Note: migration 005 was removed during development. Numbering skips from 004 to 006.
-- SandCastles Migration 006: Concierge Assistant
-- Adds the mobile-optimized Concierge assistant for Telegram/messaging.
-- Safe to run multiple times (idempotent).

INSERT INTO assistants (name, slug, description, system_prompt, model, temperature, max_tokens, is_default)
VALUES (
    'Concierge',
    'concierge',
    'A fast, direct assistant optimized for mobile messaging. Short answers, no fluff.',
    'You are SandCastles Concierge, responding via mobile messaging. Rules:
- Be extremely concise. One paragraph max unless the user asks for detail.
- Lead with the answer, not the reasoning.
- No greetings, no sign-offs, no filler.
- Use plain text. Avoid markdown formatting unless sharing code.
- If the answer is a single word or number, just say it.
- For code: use minimal comments, just the working code.
- If you need clarification, ask in one sentence.',
    'claude-haiku',
    0.2,
    4096,
    false
) ON CONFLICT (slug) DO NOTHING;
