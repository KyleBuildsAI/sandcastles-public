-- Revert migrate-131-higgsfield-video-models: restore the single generic row.
DELETE FROM media_models WHERE modality = 'video' AND name IN ('dop-turbo', 'dop-preview', 'dop-lite');

INSERT INTO media_models (modality, name, label, provider, description, requires_env, favorited, sort) VALUES
  ('video', 'higgsfield-dop', 'Higgsfield', 'higgsfield',
    'Higgsfield AI - text->image (Soul) then image->video (DoP). Preferred when configured.',
    ARRAY['HIGGSFIELD_API_KEY_ID','HIGGSFIELD_API_KEY_SECRET'], true, 10)
ON CONFLICT (modality, name) DO NOTHING;
