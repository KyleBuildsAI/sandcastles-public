-- SandCastles Migration 123: real image / video / voice model registry.
--
-- The Models page grouped media models by filtering the LLM model_registry's
-- capability tags (image_generation / video / audio). Those tags describe an
-- LLM's INPUT modality (e.g. "can read a video"), not a dedicated media
-- generator - so the Video/Voice tabs listed the wrong (text) models.
--
-- The actual media generators live in their own subsystems:
--   image → image_generate tool (OpenAI gpt-image-1, Google Nano Banana)
--   video → lib/video/generate.ts (Higgsfield, Google Veo)
--   voice → three realtime backends (Gemini Live, OpenAI Realtime, Grok Voice)
--
-- This table is the source of truth for those, with the same enable/favorite
-- controls as text models.

CREATE TABLE IF NOT EXISTS media_models (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  modality     text NOT NULL CONSTRAINT media_modality_check CHECK (modality IN ('image', 'video', 'voice')),
  name         text NOT NULL,                       -- provider model id
  label        text NOT NULL,                       -- friendly display name
  provider     text NOT NULL,                       -- higgsfield / openai / gemini / xai
  description  text,
  requires_env text[] NOT NULL DEFAULT '{}',        -- env keys needed to use it
  enabled      boolean NOT NULL DEFAULT true,
  favorited    boolean NOT NULL DEFAULT false,
  sort         int NOT NULL DEFAULT 100,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT media_models_uq UNIQUE (modality, name)
);

CREATE INDEX IF NOT EXISTS idx_media_models_modality ON media_models(modality);

-- Seed the real generators. favorited = the current default for that modality.
INSERT INTO media_models (modality, name, label, provider, description, requires_env, favorited, sort) VALUES
  -- Image
  ('image', 'gemini-2.5-flash-image', 'Nano Banana', 'gemini',
    'Google Gemini 2.5 Flash Image - fast, low-cost image generation (the ''auto'' default).',
    ARRAY['GEMINI_API_KEY'], true, 10),
  ('image', 'gpt-image-1', 'GPT Image 1', 'openai',
    'OpenAI gpt-image-1 (DALL·E 3 successor). High quality, higher cost.',
    ARRAY['OPENAI_API_KEY'], false, 20),
  -- Video
  ('video', 'higgsfield-dop', 'Higgsfield', 'higgsfield',
    'Higgsfield AI - text→image (Soul) then image→video (DoP). Preferred when configured.',
    ARRAY['HIGGSFIELD_API_KEY_ID', 'HIGGSFIELD_API_KEY_SECRET'], true, 10),
  ('video', 'veo-3.0-fast-generate-001', 'Google Veo 3 Fast', 'gemini',
    'Google Veo 3 (fast) text-to-video via the Gemini API. Fallback when Higgsfield is not configured.',
    ARRAY['GEMINI_API_KEY'], false, 20),
  -- Voice (realtime audio backends)
  ('voice', 'gemini-2.5-flash-native-audio-preview-12-2025', 'Gemini Live (Native Audio)', 'gemini',
    'Google Gemini Live native-audio realtime voice - the default Sandy voice backend.',
    ARRAY['GEMINI_API_KEY'], true, 10),
  ('voice', 'gpt-realtime-2', 'OpenAI Realtime', 'openai',
    'OpenAI GPT-Realtime-2 speech-to-speech realtime voice.',
    ARRAY['OPENAI_API_KEY'], false, 20),
  ('voice', 'grok-voice-latest', 'Grok Voice', 'xai',
    'xAI Grok Voice realtime - five built-in voices (Eve, Ara, Rex, Sal, Leo).',
    ARRAY['XAI_API_KEY'], false, 30)
ON CONFLICT (modality, name) DO NOTHING;

COMMENT ON TABLE media_models IS
  'Source of truth for image/video/voice generation models, with enable/favorite controls.';
