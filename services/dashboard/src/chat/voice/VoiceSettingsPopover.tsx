/**
 * VoiceSettingsPopover - the single voice control surface in the
 * composer toolbar. One button (gear-on-mic) opens a popover with:
 *   - Enable readback (master toggle)
 *   - Auto-read AI replies
 *   - Auto-send after voice input
 *   - Voice dropdown (filtered by language)
 *   - Rate slider (0.5 - 2.0)
 *   - Pitch slider (0 - 2)
 *   - Language selector (ties recognition + synthesis)
 *   - Stop all audio button (when something is speaking)
 *
 * Persists via useVoiceSettings (localStorage). Applies live to the
 * shared synth manager.
 */
import { useEffect, useMemo, useRef, useState } from "react"
// useEffect is used twice - once for outside-click handling, once for
// purging non-Google voice selections. The import statement covers both.
import { Settings2, Square, ChevronDown } from "../../components/lucide"
import { useSpeechSynthesis } from "./useSpeechSynthesis"
import type { VoiceSettings } from "./useVoiceSettings"

export interface VoiceSettingsPopoverProps {
  settings: VoiceSettings
  onChange: <K extends keyof VoiceSettings>(key: K, value: VoiceSettings[K]) => void
}

const COMMON_LANGUAGES = [
  ["en-US", "English (US)"],
  ["en-GB", "English (UK)"],
  ["es-ES", "Spanish (ES)"],
  ["es-MX", "Spanish (MX)"],
  ["fr-FR", "French"],
  ["de-DE", "German"],
  ["it-IT", "Italian"],
  ["pt-BR", "Portuguese (BR)"],
  ["ja-JP", "Japanese"],
  ["ko-KR", "Korean"],
  ["zh-CN", "Chinese (Simplified)"],
  ["zh-TW", "Chinese (Traditional)"],
  ["nl-NL", "Dutch"],
  ["sv-SE", "Swedish"],
  ["pl-PL", "Polish"],
  ["ru-RU", "Russian"],
  ["ar-SA", "Arabic"],
  ["hi-IN", "Hindi"],
] as const

export function VoiceSettingsPopover({ settings, onChange }: VoiceSettingsPopoverProps) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const { supported, voices, status, stop } = useSpeechSynthesis()

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false) }
    document.addEventListener("mousedown", onClick); document.addEventListener("keydown", onKey)
    return () => { document.removeEventListener("mousedown", onClick); document.removeEventListener("keydown", onKey) }
  }, [open])

  // Filter voices to Google voices only (drops Microsoft / Apple /
  // other vendor voices), then narrow by the chosen language's primary
  // tag (en-US → "en"). If no Google voices match the language, show
  // all Google voices; if no Google voices exist at all, fall back to
  // the unfiltered list so the dropdown is never empty.
  const filteredVoices = useMemo(() => {
    if (!voices.length) return [] as SpeechSynthesisVoice[]
    const isGoogle = (v: SpeechSynthesisVoice) =>
      /\bgoogle\b/i.test(v.name) || /\bgoogle\b/i.test(v.voiceURI)
    const googleVoices = voices.filter(isGoogle)
    const pool = googleVoices.length > 0 ? googleVoices : voices
    const primary = settings.language.split("-")[0].toLowerCase()
    const matched = pool.filter((v) => v.lang.toLowerCase().startsWith(primary))
    return matched.length > 0 ? matched : pool
  }, [voices, settings.language])

  const speaking = status.state === "speaking" || status.state === "paused"

  // If the persisted voice_uri points at a non-Google voice (e.g.
  // Microsoft from a prior session), clear it so the next utterance
  // picks the browser default Google voice instead of an excluded one.
  useEffect(() => {
    if (!settings.voice_uri || voices.length === 0) return
    const v = voices.find((x) => x.voiceURI === settings.voice_uri)
    if (!v) return
    const isGoogle = /\bgoogle\b/i.test(v.name) || /\bgoogle\b/i.test(v.voiceURI)
    if (!isGoogle) onChange("voice_uri", null)
  }, [voices, settings.voice_uri, onChange])

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="Voice settings"
        aria-label="Voice settings"
        className={`p-1.5 rounded-full transition-colors ${
          open ? "bg-sc-elevated text-sc-text"
            : speaking ? "text-sc-accent"
            : "text-sc-muted hover:text-sc-text"
        }`}
      >
        {open ? <ChevronDown size={18} /> : <Settings2 size={18} />}
      </button>
      {open && (
        <div className="absolute top-full right-0 mt-2 z-50 w-72 rounded-xl border border-sc-border bg-sc-surface shadow-2xl p-3 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-xs font-semibold text-sc-text">Voice</div>
            {speaking && (
              <button onClick={stop}
                className="text-[10px] inline-flex items-center gap-1 px-2 py-1 rounded bg-red-500/15 text-red-300 hover:bg-red-500/25"
                title="Stop all audio"
              ><Square size={10} /> Stop audio</button>
            )}
          </div>

          <Toggle
            label="Enable read-aloud"
            checked={settings.enable_readback}
            onChange={(v) => onChange("enable_readback", v)}
            hint="Show speaker buttons on messages"
          />
          <Toggle
            label="Auto-read AI replies"
            checked={settings.auto_read_replies}
            onChange={(v) => onChange("auto_read_replies", v)}
            disabled={!settings.enable_readback}
            hint="Speak each new assistant message as it arrives"
          />
          <Toggle
            label="Auto-send after voice input"
            checked={settings.auto_send_after_voice}
            onChange={(v) => onChange("auto_send_after_voice", v)}
            hint="Skip the input field - send immediately when you stop talking"
          />

          <div>
            <label className="block text-[10px] uppercase tracking-wide text-sc-dim mb-1">Language</label>
            <select
              value={settings.language}
              onChange={(e) => onChange("language", e.target.value)}
              className="w-full bg-sc-elevated border border-sc-border rounded px-2 py-1 text-xs text-sc-text"
            >
              {COMMON_LANGUAGES.map(([tag, label]) => (
                <option key={tag} value={tag}>{label} ({tag})</option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[10px] uppercase tracking-wide text-sc-dim mb-1">Voice</label>
            <select
              value={settings.voice_uri ?? ""}
              onChange={(e) => onChange("voice_uri", e.target.value || null)}
              disabled={!supported}
              className="w-full bg-sc-elevated border border-sc-border rounded px-2 py-1 text-xs text-sc-text disabled:opacity-50"
            >
              <option value="">Browser default</option>
              {filteredVoices.map((v) => (
                <option key={v.voiceURI} value={v.voiceURI}>
                  {v.name} {v.localService ? "" : "(network)"} - {v.lang}
                </option>
              ))}
            </select>
            {!supported && <p className="text-[10px] text-sc-dim mt-1">Read-aloud isn't supported in this browser.</p>}
          </div>

          <Slider
            label={`Rate · ${settings.rate.toFixed(2)}×`}
            min={0.5} max={2} step={0.05}
            value={settings.rate}
            onChange={(v) => onChange("rate", v)}
          />
          <Slider
            label={`Pitch · ${settings.pitch.toFixed(2)}`}
            min={0} max={2} step={0.05}
            value={settings.pitch}
            onChange={(v) => onChange("pitch", v)}
          />
        </div>
      )}
    </div>
  )
}

function Toggle({ label, checked, onChange, disabled, hint }: {
  label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; hint?: string
}) {
  return (
    <label className={`flex items-start gap-2 cursor-pointer ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 accent-sc-accent"
      />
      <div className="flex-1">
        <div className="text-xs text-sc-text">{label}</div>
        {hint && <div className="text-[10px] text-sc-dim leading-snug">{hint}</div>}
      </div>
    </label>
  )
}

function Slider({ label, min, max, step, value, onChange }: {
  label: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void
}) {
  return (
    <div>
      <label className="block text-[10px] uppercase tracking-wide text-sc-dim mb-1">{label}</label>
      <input
        type="range" min={min} max={max} step={step} value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        className="w-full accent-sc-accent"
      />
    </div>
  )
}
