-- Register the workspace + image-gen + transcription tools so the
-- connected-stack block in system prompts lists them. Without these
-- rows the assistant only sees the existing 19 tools and has no way
-- to call image_generate / doc_create / sheet_create / transcribe_audio.

INSERT INTO tools (name, description, handler, enabled) VALUES
  ('image_generate',
   'Generate an image (gpt-image-1 or gemini-2.5-flash-image / Nano Banana). Persists to files + opens in Canvas.',
   'registry:image_generate', true),
  ('doc_create',
   'Create a rich-text document artifact in the active conversation. Opens in Canvas with autosave.',
   'registry:doc_create', true),
  ('sheet_create',
   'Create a spreadsheet artifact in the active conversation. Pass cols + rows or leave blank. Supports SUM/AVG/MIN/MAX/COUNT formulas.',
   'registry:sheet_create', true),
  ('transcribe_audio',
   'Transcribe an uploaded audio file (file_id from /v1/files/upload). Returns text or a not-configured hint until a Whisper-compatible provider is wired.',
   'registry:transcribe_audio', true)
ON CONFLICT (name) DO UPDATE SET
  description = EXCLUDED.description,
  handler = EXCLUDED.handler,
  enabled = true;

-- Grant the new tools to every existing assistant by default. The
-- connected-stack block falls back to "all globally enabled" when no
-- per-assistant grants exist anyway, but writing explicit rows keeps
-- per-assistant scoping consistent with the rest of the system.
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
  FROM assistants a
  CROSS JOIN tools t
 WHERE t.name IN ('image_generate', 'doc_create', 'sheet_create', 'transcribe_audio')
   AND NOT EXISTS (
     SELECT 1 FROM tool_permissions tp
      WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
   );
