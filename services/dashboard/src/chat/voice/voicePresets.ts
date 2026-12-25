/**
 * Per-provider voice (timbre) catalogs for the Sandy menu picker.
 *
 * Each realtime provider exposes a set of named voices the operator can
 * choose from; the choice travels to the server (realtime: auth-frame
 * `voice`; ElevenLabs: tts POST `voiceId`) and is validated there
 * against the same allow-lists. "Default" sends nothing, so the server
 * keeps its env/model default - the historical sound.
 *
 * Voice names must match the server allow-lists:
 *   gemini-live      → ALLOWED_GEMINI_VOICES (routes/voice-live.ts)
 *   openai-realtime  → ALLOWED_OPENAI_VOICES (routes/voice-openai-live.ts)
 *   grok-realtime    → ALLOWED_GROK_VOICES   (routes/voice-grok-live.ts)
 * ElevenLabs uses account-specific voice IDs, so it takes a free-form
 * ID instead of a fixed preset list.
 */
import type { SandyProviderId } from "./useSandyProvider"

export interface VoicePreset {
  /** Sent to the server; "" = keep the provider's default voice. */
  id: string
  label: string
  desc: string
}

const DEFAULT_PRESET: VoicePreset = { id: "", label: "Default", desc: "The provider's built-in voice" }

export const VOICE_PRESETS: Partial<Record<SandyProviderId, VoicePreset[]>> = {
  "gemini-live": [
    DEFAULT_PRESET,
    { id: "Puck", label: "Puck", desc: "Bright, playful" },
    { id: "Charon", label: "Charon", desc: "Deep, measured" },
    { id: "Kore", label: "Kore", desc: "Warm, even" },
    { id: "Fenrir", label: "Fenrir", desc: "Strong, grounded" },
    { id: "Aoede", label: "Aoede", desc: "Light, melodic" },
    { id: "Leda", label: "Leda", desc: "Soft, friendly" },
    { id: "Orus", label: "Orus", desc: "Clear, neutral" },
    { id: "Zephyr", label: "Zephyr", desc: "Airy, calm" },
  ],
  "openai-realtime": [
    { id: "marin", label: "Marin", desc: "Natural, warm (default)" },
    { id: "cedar", label: "Cedar", desc: "Natural, grounded" },
    { id: "alloy", label: "Alloy", desc: "Neutral, balanced" },
    { id: "ash", label: "Ash", desc: "Calm, low" },
    { id: "ballad", label: "Ballad", desc: "Expressive, soft" },
    { id: "coral", label: "Coral", desc: "Bright, upbeat" },
    { id: "echo", label: "Echo", desc: "Even, clear" },
    { id: "sage", label: "Sage", desc: "Steady, thoughtful" },
    { id: "shimmer", label: "Shimmer", desc: "Light, airy" },
    { id: "verse", label: "Verse", desc: "Warm, dynamic" },
  ],
  "grok-realtime": [
    { id: "ara", label: "Ara", desc: "Upbeat female" },
    { id: "eve", label: "Eve", desc: "Soothing female (default)" },
    { id: "leo", label: "Leo", desc: "British male" },
    { id: "rex", label: "Rex", desc: "Calm male" },
    { id: "sal", label: "Sal", desc: "Smooth male" },
    { id: "gork", label: "Gork", desc: "Lazy male" },
  ],
}

/** Voices for a provider, or null when it has no named-preset picker
 *  (ElevenLabs = custom ID field; webspeech = browser default). */
export function voicesFor(provider: SandyProviderId): VoicePreset[] | null {
  return VOICE_PRESETS[provider] ?? null
}

/** The default voice id for a provider (first preset, or ""). */
export function defaultVoiceFor(provider: SandyProviderId): string {
  const list = VOICE_PRESETS[provider]
  return list && list.length > 0 ? list[0].id : ""
}
