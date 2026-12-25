/**
 * useVoiceSettings - chat voice preferences with localStorage backing.
 *
 * Settings:
 *   enable_readback        - master toggle. When false, speaker
 *                            buttons are still rendered but TTS calls
 *                            no-op (we never silently swallow audio).
 *                            Actually: when false, speaker buttons hide.
 *   auto_read_replies      - speak each new assistant message as it
 *                            arrives.
 *   auto_send_after_voice  - when mic transcription finishes, send
 *                            immediately instead of placing in input.
 *   voice_uri              - selected SpeechSynthesisVoice (URI key).
 *                            null = browser default.
 *   rate                   - 0.5 .. 2.0
 *   pitch                  - 0 .. 2
 *   language               - BCP-47 tag for SpeechRecognition (e.g.
 *                            "en-US"). The TTS voice list is filtered
 *                            client-side; recognition uses this directly.
 *
 * Persistence is per-browser (no user-account profile yet). Storage
 * key is "sc.voice.settings.v1" - the v-suffix lets us evolve the
 * shape without nuking everyone's choices.
 */
import { useCallback, useEffect, useState } from "react"

export interface VoiceSettings {
  enable_readback: boolean
  auto_read_replies: boolean
  auto_send_after_voice: boolean
  voice_uri: string | null
  rate: number
  pitch: number
  language: string
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enable_readback: true,
  auto_read_replies: false,
  auto_send_after_voice: false,
  voice_uri: null,
  rate: 1.0,
  pitch: 1.0,
  language: typeof navigator !== "undefined" ? (navigator.language || "en-US") : "en-US",
}

const STORAGE_KEY = "sc.voice.settings.v1"

function load(): VoiceSettings {
  if (typeof window === "undefined") return DEFAULT_VOICE_SETTINGS
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULT_VOICE_SETTINGS
    const parsed = JSON.parse(raw)
    return { ...DEFAULT_VOICE_SETTINGS, ...parsed }
  } catch {
    return DEFAULT_VOICE_SETTINGS
  }
}

export function useVoiceSettings() {
  const [settings, setSettingsState] = useState<VoiceSettings>(() => load())

  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)) } catch { /* quota / private mode */ }
  }, [settings])

  const set = useCallback(<K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) => {
    setSettingsState((prev) => ({ ...prev, [key]: value }))
  }, [])

  const update = useCallback((patch: Partial<VoiceSettings>) => {
    setSettingsState((prev) => ({ ...prev, ...patch }))
  }, [])

  const reset = useCallback(() => setSettingsState(DEFAULT_VOICE_SETTINGS), [])

  return { settings, set, update, reset }
}
