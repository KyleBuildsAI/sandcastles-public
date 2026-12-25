-- migrate-131-higgsfield-video-models: expand the Higgsfield video catalog.
--
-- Higgsfield's video generator is DoP (Director of Photography, image->video).
-- It exposes three quality/speed tiers and 121 camera-motion presets. The
-- motions are a DoP *parameter*, not separate models, so the real selectable
-- video models are the three tiers below. Replace the single generic
-- 'higgsfield-dop' row with turbo / preview / lite.
--
-- Display/catalog only: lib/video/generate.ts picks the provider from env
-- (Higgsfield when configured, else Veo) and does not read media_models, so
-- this is safe for the generation path.
DELETE FROM media_models WHERE modality = 'video' AND name = 'higgsfield-dop';

INSERT INTO media_models (modality, name, label, provider, description, requires_env, enabled, favorited, sort) VALUES
  ('video', 'dop-turbo', 'Higgsfield DoP - Turbo', 'higgsfield',
    'Higgsfield Director-of-Photography (image->video), Turbo tier - fastest and lowest cost. Text->image (Soul) then image->video (DoP), with 121 camera-motion presets.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, true, 10),
  ('video', 'dop-preview', 'Higgsfield DoP - Preview', 'higgsfield',
    'Higgsfield DoP (image->video), Preview tier - highest-quality cinematic renders (slower).',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 11),
  ('video', 'dop-lite', 'Higgsfield DoP - Lite', 'higgsfield',
    'Higgsfield DoP (image->video), Lite tier - fast, economical previews.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 12)
ON CONFLICT (modality, name) DO UPDATE SET
  label = EXCLUDED.label, provider = EXCLUDED.provider, description = EXCLUDED.description,
  requires_env = EXCLUDED.requires_env, enabled = EXCLUDED.enabled, sort = EXCLUDED.sort, updated_at = now();
