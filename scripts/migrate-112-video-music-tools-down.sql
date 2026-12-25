-- Down migration for 112.
DELETE FROM tool_permissions WHERE tool_id IN (SELECT id FROM tools WHERE name IN ('video_generate', 'music_generate'));
DELETE FROM tools WHERE name IN ('video_generate', 'music_generate');
