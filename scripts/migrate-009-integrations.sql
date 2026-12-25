-- SandCastles Migration 009: Calendar and Email Integrations
-- Adds credentials table, 9 new tools, and tool permissions.
-- Safe to run multiple times (idempotent).

-- Credentials table for encrypted service account keys and app passwords
CREATE TABLE IF NOT EXISTS credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service TEXT NOT NULL UNIQUE,
    credential_type TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed 9 new tools: 4 calendar + 5 email
INSERT INTO tools (name, description, handler, config, enabled) VALUES
    ('calendar_list_events', 'List Google Calendar events for a date range', 'calendar', '{}', true),
    ('calendar_create_event', 'Create a new Google Calendar event', 'calendar', '{}', true),
    ('calendar_update_event', 'Update an existing Google Calendar event', 'calendar', '{}', true),
    ('calendar_delete_event', 'Delete a Google Calendar event', 'calendar', '{}', true),
    ('email_list_unread', 'List unread emails from inbox', 'email', '{}', true),
    ('email_read', 'Read a specific email by ID', 'email', '{}', true),
    ('email_search', 'Search emails by query', 'email', '{}', true),
    ('email_send', 'Send a new email (requires approval)', 'email', '{}', true),
    ('email_reply', 'Reply to an email (requires approval)', 'email', '{}', true)
ON CONFLICT (name) DO NOTHING;

-- All assistants get calendar read + email read
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name IN ('calendar_list_events', 'email_list_unread', 'email_read', 'email_search')
ON CONFLICT (assistant_id, tool_id) DO NOTHING;

-- General, Writer, Concierge also get calendar write + email send
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name IN ('calendar_create_event', 'calendar_update_event', 'calendar_delete_event', 'email_send', 'email_reply')
AND a.slug IN ('general', 'writer', 'concierge')
ON CONFLICT (assistant_id, tool_id) DO NOTHING;
