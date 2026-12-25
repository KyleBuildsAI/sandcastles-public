-- Migration 112: enable video + audio artifacts and register the
-- video_generate + music_generate tools (granted to every assistant).

-- 1. Widen the artifacts CHECK constraints to allow video + audio.
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_artifact_type_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_artifact_type_check CHECK (artifact_type = ANY (ARRAY[
  'document','spreadsheet','meeting_recording','transcript','notes','data_table','html','react',
  'markdown','svg','mermaid','json','text','code','image','video','audio','pdf','diagram',
  'app_preview','external_url','unknown']));
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_renderer_type_check;
ALTER TABLE artifacts ADD CONSTRAINT artifacts_renderer_type_check CHECK (renderer_type = ANY (ARRAY[
  'document','spreadsheet','meeting','iframe','markdown','svg','mermaid','code','image','video',
  'audio','pdf','external','none']));

-- 2. Register the tools (mirrors the lib/widgets/seed.ts seeding idiom).
INSERT INTO tools (name, description, handler, enabled) VALUES
  ('video_generate', 'Generate a short video from a text prompt using Google Veo. Persisted as a video artifact and opened in Canvas.', 'registry:video_generate', true),
  ('music_generate', 'Generate a song or instrumental from a text prompt using Suno. Persisted as an audio artifact and opened in Canvas.', 'registry:music_generate', true)
ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description, handler = EXCLUDED.handler, enabled = true;

-- 3. Grant the tools to every assistant.
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true FROM assistants a CROSS JOIN tools t
 WHERE t.name IN ('video_generate', 'music_generate')
   AND NOT EXISTS (
     SELECT 1 FROM tool_permissions tp WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
   );
