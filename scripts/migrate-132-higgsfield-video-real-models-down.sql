-- Revert migrate-132: restore the tier rows from migration 131.
DELETE FROM media_models WHERE modality = 'video' AND name IN ('dop', 'kling', 'seedance', 'minimax');

INSERT INTO media_models (modality, name, label, provider, description, requires_env, enabled, favorited, sort) VALUES
  ('video', 'dop-turbo', 'Higgsfield DoP - Turbo', 'higgsfield',
    'Higgsfield DoP image->video, Turbo tier.', ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, true, 10),
  ('video', 'dop-preview', 'Higgsfield DoP - Preview', 'higgsfield',
    'Higgsfield DoP image->video, Preview tier.', ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 11),
  ('video', 'dop-lite', 'Higgsfield DoP - Lite', 'higgsfield',
    'Higgsfield DoP image->video, Lite tier.', ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, false, 12)
ON CONFLICT (modality, name) DO NOTHING;
