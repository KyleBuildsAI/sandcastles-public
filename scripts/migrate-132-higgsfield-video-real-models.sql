-- migrate-132-higgsfield-video-real-models: correct the Higgsfield video catalog.
--
-- Live-API probing (POST /v1/image2video/{model} with empty body: 422 = valid
-- model needing params, 404 = model not found) shows Higgsfield's image->video
-- API accepts exactly FOUR model slugs: dop, kling, seedance, minimax.
-- The dop-turbo/preview/lite rows added in migration 131 are DoP *params*, not
-- model slugs, so they are removed here. Higgsfield exposes no text2video task;
-- text->video is the Soul (text->image) -> image2video/{model} chain the app
-- already uses. veo (Google, native text->video) is kept as the direct option.
DELETE FROM media_models WHERE modality = 'video'
  AND name IN ('dop-turbo', 'dop-preview', 'dop-lite', 'higgsfield-dop');

INSERT INTO media_models (modality, name, label, provider, description, requires_env, enabled, favorited, sort) VALUES
  ('video', 'dop', 'Higgsfield DoP', 'higgsfield',
    'Higgsfield native cinematic image->video, with 121 camera-motion presets and turbo/preview/lite quality tiers. Text->video via Soul (text->image) then DoP.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, true, 10),
  ('video', 'kling', 'Kling (via Higgsfield)', 'higgsfield',
    'Kling image->video, accessed through Higgsfield. Text->video via Soul then Kling.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 11),
  ('video', 'seedance', 'Seedance (via Higgsfield)', 'higgsfield',
    'ByteDance Seedance image->video, accessed through Higgsfield. Text->video via Soul then Seedance.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 12),
  ('video', 'minimax', 'MiniMax Hailuo (via Higgsfield)', 'higgsfield',
    'MiniMax Hailuo image->video, accessed through Higgsfield. Text->video via Soul then MiniMax.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 13)
ON CONFLICT (modality, name) DO UPDATE SET
  label = EXCLUDED.label, description = EXCLUDED.description, provider = EXCLUDED.provider,
  requires_env = EXCLUDED.requires_env, enabled = EXCLUDED.enabled, sort = EXCLUDED.sort, updated_at = now();
