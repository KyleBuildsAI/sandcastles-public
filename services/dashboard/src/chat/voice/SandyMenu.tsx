/**
 * SandyMenu - slide-in panel triggered by the hamburger button.
 *
 * Voice provider section (P11b): renders a FLAT list of voice models
 * fetched from `GET /v1/voice/providers`. Each row shows:
 *   - a green or red health dot (server-reported `healthy` + `reason`)
 *   - the model label + modelId (small)
 *   - an active-border highlight when this is the selected model
 *
 * Selecting an unhealthy (red-dot) model is allowed - the connection
 * attempt surfaces the same `reason` in the error banner so the
 * operator sees exactly which key/env is missing. No popup, no nag.
 *
 * Key fields (ElevenLabs + OpenAI) appear under the list when the
 * active model needs a key. Both POST to /v1/voice/config - server
 * holds the key in memory only (never disk; rotated on api restart).
 *
 * Other functional items (unchanged from P11):
 *   - Debug Mode toggle  (persisted localStorage["sandy-debug-mode"])
 *   - Show Transcript    (persisted localStorage["sandy-show-transcript"])
 *   - Gemini Live model variant dropdown (only when gemini-live active)
 *   - Test greeting / Test my mic / Theme Gold / Blue / Exit Sandy
 */
import { useEffect, useRef, useState } from "react"
import { X, Sparkles, Gauge, HeartHandshake, BookOpen, Moon, Trophy, Wind, Flame, Feather, Laugh, Scale, Zap, Plus, Trash2, Check, User, Loader2, type LucideIcon } from "../../components/lucide"
import type { SandyTheme } from "./useSandyTheme"
import type { SandyProviderId } from "./useSandyProvider"
import { voicesFor } from "./voicePresets"
import { PERSONA_PRESETS, type CustomPersona } from "./personaPresets"
import { apiFetch } from "../../lib/api"

// Map persona `icon` names → components (personaPresets stores names as strings).
const PERSONA_ICONS: Record<string, LucideIcon> = {
  Sparkles, Gauge, HeartHandshake, BookOpen, Moon, Trophy, Wind, Flame, Feather, Laugh, Scale, Zap,
}
// Note: useState is still used by ThemePill / MicTestButton below;
// the APIKeyField that previously used it was removed in
// P12-keys-backend.

export const SANDY_VOICE_MODELS = [
  "gemini-2.5-flash-native-audio-preview-12-2025",
  "gemini-2.5-flash-native-audio-latest",
  "gemini-2.5-flash-native-audio-preview-09-2025",
  "gemini-3.1-flash-live-preview",
] as const

// Smart "Visual model" selector - verified tool-capable + enabled rows
// from model_registry. Drives the visual_assist + realtime parallel
// visual smart loop. Default is a FAST one (claude-haiku); Sonnet stays
// available for quality. Server allowlists these exact names.
export const SANDY_VISUAL_MODELS = [
  { id: "claude-haiku",     label: "Claude Haiku 4.5 (fast)" },
  { id: "gemini-3.5-flash", label: "Gemini 3.5 Flash (fast)" },
  { id: "claude-sonnet",    label: "Claude Sonnet (quality)" },
  { id: "chatjimmy-nano",   label: "ChatJimmy Nano (experimental)" },
] as const

export type ProviderRow = {
  id: SandyProviderId
  label: string
  modelId: string
  type: "realtime" | "pipeline"
  backend: string
  distinctive: "low" | "med" | "high"
  cost_tier: "free" | "paid"
  latency_tier: "lowest" | "low" | "med" | "high"
  healthy: boolean
  reason: string
  keySet: boolean
  defaults?: { voiceId?: string; model?: string }
}

// Baseline shown before /v1/voice/providers replies. Keeps the menu
// non-empty on first paint; the server response replaces it.
export const SANDY_DEFAULT_MODELS: ReadonlyArray<ProviderRow> = [
  {
    id: "gemini-live", label: "Gemini Live",
    modelId: "gemini-2.5-flash-native-audio-preview-12-2025",
    type: "realtime", backend: "gemini-live",
    distinctive: "med", cost_tier: "paid", latency_tier: "lowest",
    healthy: false, reason: "loading…", keySet: false,
  },
  {
    id: "openai-realtime", label: "OpenAI GPT-Realtime-2",
    modelId: "gpt-realtime",
    type: "realtime", backend: "openai-live",
    distinctive: "med", cost_tier: "paid", latency_tier: "low",
    healthy: false, reason: "loading…", keySet: false,
  },
  {
    id: "grok-realtime", label: "Grok Voice",
    modelId: "grok-voice-latest",
    type: "realtime", backend: "grok-live",
    distinctive: "high", cost_tier: "paid", latency_tier: "lowest",
    healthy: false, reason: "loading…", keySet: false,
  },
  {
    id: "elevenlabs", label: "ElevenLabs",
    modelId: "eleven_flash_v2_5",
    type: "pipeline", backend: "elevenlabs",
    distinctive: "high", cost_tier: "paid", latency_tier: "low",
    healthy: false, reason: "loading…", keySet: false,
  },
  {
    id: "webspeech", label: "Browser Web Speech",
    modelId: "browser-native",
    type: "pipeline", backend: "webspeech",
    distinctive: "low", cost_tier: "free", latency_tier: "med",
    healthy: true, reason: "browser-native, always available", keySet: true,
  },
]

interface Props {
  open: boolean
  onClose: () => void
  debugMode: boolean
  onToggleDebugMode: () => void
  showTranscript: boolean
  onToggleShowTranscript: () => void
  // Ready chime - one soft two-note tone on session-ready. Default ON,
  // persisted in localStorage["sandy-ready-chime"] by the overlay.
  readyChime: boolean
  onToggleReadyChime: () => void
  // Chat-history rail (desktop) - default OFF, persisted by the overlay
  // in localStorage["sandy-show-history"].
  showHistory: boolean
  onToggleShowHistory: () => void
  // Wave sound - soft synthesized ocean whoosh synced to the full-screen
  // artifact reveal. Default ON, persisted by the overlay in
  // localStorage["sandy-wave-sound"].
  waveSound: boolean
  onToggleWaveSound: () => void
  // Model-info caption (model · latency · intent) on visual artifacts.
  // Developer telemetry - default OFF, persisted by the overlay in
  // localStorage["sandy-show-model-info"].
  showModelInfo: boolean
  onToggleShowModelInfo: () => void
  // Developer "show thinking" - surfaces the visual-layer reasoning under the
  // thinking bar. Default OFF, persisted by the overlay.
  showThinking: boolean
  onToggleShowThinking: () => void
  // Personality - a preset or user-authored custom persona whose prompt
  // REPLACES Sandy's base persona (server keeps its architecture suffixes).
  // personaId is the active id; customPersonas are the user's own. Applied at
  // the next session start.
  personaId: string
  customPersonas: CustomPersona[]
  onSelectPersona: (id: string) => void
  onCreateCustomPersona: (label: string, prompt: string) => string
  onUpdateCustomPersona: (id: string, patch: Partial<CustomPersona>) => void
  onDeleteCustomPersona: (id: string) => void
  // Wave-reveal dev knobs: sweep speed multiplier (0.25-3, default 1),
  // water color override ("" = theme accent), and an on-demand preview
  // (closes the menu, then plays the sweep). Persisted by the overlay.
  waveSpeed: number
  onSetWaveSpeed: (s: number) => void
  waveColor: string
  onSetWaveColor: (c: string) => void
  onPreviewWave: () => void
  provider: SandyProviderId
  onSetProvider: (p: SandyProviderId) => void
  models: ReadonlyArray<ProviderRow>
  // Voice (timbre) selection for the active provider. `voice` is the
  // chosen preset id (or ElevenLabs voice ID), "" = provider default.
  // Applied at the next session start.
  voice: string
  onSetVoice: (id: string) => void
  /** Voice playback speed multiplier (0.5-2). Live-adjustable. */
  voiceSpeed: number
  onSetVoiceSpeed: (s: number) => void
  voiceModel: string
  onSetVoiceModel: (m: string) => void
  /** Smart "Visual model" selector - drives the visual_assist + realtime
   *  visual smart loop (default fast = claude-haiku). Persisted by overlay. */
  visualModel: string
  onSetVisualModel: (m: string) => void
  /** Intelligence level for smart/visual turns ("" = fastest default). */
  voiceEffort: string
  onSetVoiceEffort: (v: string) => void
  onTestGreeting: () => void
  theme: SandyTheme
  onSetTheme: (t: SandyTheme) => void
  onExit: () => void
}

// NOTE: P12-keys-backend removed the ElevenLabs / OpenAI key input
// fields from this menu. Keys come from container env only; pasting
// in the UI was a dev-mode foot-gun (the in-memory store would
// override env and lie about provider health). Operators now set keys
// in /opt/sandcastles/.env and restart the api container - the dot
// goes green on next /v1/voice/providers fetch.

export default function SandyMenu({
  open, onClose, debugMode, onToggleDebugMode, showTranscript, onToggleShowTranscript,
  readyChime, onToggleReadyChime,
  showHistory, onToggleShowHistory,
  waveSound, onToggleWaveSound,
  showModelInfo, onToggleShowModelInfo,
  showThinking, onToggleShowThinking,
  personaId, customPersonas, onSelectPersona, onCreateCustomPersona, onUpdateCustomPersona, onDeleteCustomPersona,
  waveSpeed, onSetWaveSpeed, waveColor, onSetWaveColor, onPreviewWave,
  provider, onSetProvider, models,
  voice, onSetVoice, voiceSpeed, onSetVoiceSpeed,
  voiceModel, onSetVoiceModel, visualModel, onSetVisualModel, voiceEffort, onSetVoiceEffort, onTestGreeting, theme, onSetTheme, onExit,
}: Props) {
  const voicePresets = voicesFor(provider)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); onClose() }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [onClose, open])

  if (!open) return null

  return (
    <div className="fixed inset-0 z-[60] flex" role="presentation">
      <button
        type="button"
        aria-label="Close menu"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 cursor-default"
      />
      <aside
        role="menu"
        aria-label="Sandy menu"
        className="relative w-80 max-w-[90vw] h-full bg-sc-bg-raised border-r border-sc-border pl-safe pr-2 py-3 pt-safe flex flex-col gap-1 overflow-y-auto"
      >
        <div className="flex items-center justify-between px-2 pb-2 border-b border-sc-border">
          <div className="flex items-center gap-2 text-sm text-white">
            <Sparkles size={16} /> Sandy
          </div>
          <button
            type="button" onClick={onClose} aria-label="Close menu"
            className="w-9 h-9 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover"
          >
            <X size={18} />
          </button>
        </div>

        <MenuToggleRow label="Debug Mode" checked={debugMode} onChange={onToggleDebugMode} />
        <MenuToggleRow label="Show Transcript" checked={showTranscript} onChange={onToggleShowTranscript} />
        <MenuToggleRow label="Ready chime" checked={readyChime} onChange={onToggleReadyChime} />
        <MenuToggleRow label="Chat history panel" checked={showHistory} onChange={onToggleShowHistory} />
        <MenuToggleRow label="Wave sound" checked={waveSound} onChange={onToggleWaveSound} />
        <MenuToggleRow label="Show model info" checked={showModelInfo} onChange={onToggleShowModelInfo} />
        <MenuToggleRow label="Show thinking (dev)" checked={showThinking} onChange={onToggleShowThinking} />

        {/* Personality - presets + user-authored custom personas. The chosen
            persona's prompt replaces Sandy's base persona server-side (the
            architecture suffixes stay appended). */}
        <PersonalityPicker
          personaId={personaId}
          customPersonas={customPersonas}
          onSelectPersona={onSelectPersona}
          onCreateCustomPersona={onCreateCustomPersona}
          onUpdateCustomPersona={onUpdateCustomPersona}
          onDeleteCustomPersona={onDeleteCustomPersona}
        />

        {/* Wave-reveal dev knobs: preview the sweep on demand, scale its
            speed, and recolor the water to check it against the page. */}
        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Wave reveal</div>
        <button
          type="button"
          onClick={onPreviewWave}
          className="mx-2 px-3 py-2 rounded-md text-sm text-white text-left bg-sc-row hover:bg-sc-elevated border border-sc-border"
        >
          Preview wave <span className="text-sc-dim text-[11px]">(plays the reveal sweep)</span>
        </button>
        <div className="px-3 pt-2 flex items-center gap-2">
          <label htmlFor="sandy-wave-speed" className="text-xs text-sc-muted w-14 shrink-0">Speed</label>
          <input
            id="sandy-wave-speed"
            type="range"
            min={0.25}
            max={3}
            step={0.05}
            value={waveSpeed}
            onChange={(e) => onSetWaveSpeed(parseFloat(e.target.value))}
            className="flex-1 accent-[var(--sandy-accent)]"
          />
          <span className="text-xs text-sc-dim w-10 text-right tabular-nums">{waveSpeed.toFixed(2)}×</span>
        </div>
        <div className="px-3 pt-1 pb-1 flex items-center gap-2">
          <label htmlFor="sandy-wave-color" className="text-xs text-sc-muted w-14 shrink-0">Color</label>
          <input
            id="sandy-wave-color"
            type="color"
            // A color input needs a concrete hex; when following the
            // theme we show a neutral sea-blue as the pick-from point.
            value={waveColor || "#38bdf8"}
            onChange={(e) => onSetWaveColor(e.target.value)}
            className="h-7 w-10 rounded border border-sc-border bg-transparent cursor-pointer"
          />
          <span className="text-[11px] text-sc-dim flex-1 truncate">{waveColor || "Theme accent"}</span>
          {waveColor ? (
            <button
              type="button"
              onClick={() => onSetWaveColor("")}
              className="px-2 py-1 rounded text-[11px] text-sc-muted hover:text-white hover:bg-sc-hover border border-sc-border"
            >
              Theme
            </button>
          ) : null}
        </div>

        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Voice model</div>
        <div className="px-2 flex flex-col gap-1" role="radiogroup" aria-label="Voice model">
          {models.map((m) => {
            const active = provider === m.id
            const dotColor = m.healthy ? "bg-emerald-500" : "bg-rose-500"
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onSetProvider(m.id)}
                className={`text-left px-3 py-2 rounded-md border text-sm flex items-start gap-2 ${active ? "border-white bg-sc-row text-white" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}
                title={m.reason}
              >
                <span
                  className={`mt-1.5 w-2.5 h-2.5 rounded-full shrink-0 ${dotColor}`}
                  aria-label={m.healthy ? "healthy" : "unhealthy"}
                />
                <span className="flex-1 min-w-0">
                  <div className="text-white truncate">{m.label}</div>
                  <div className="text-[10px] text-sc-dim truncate">{m.modelId}</div>
                  <div className="text-[10px] text-sc-meta truncate">{m.reason}</div>
                </span>
              </button>
            )
          })}
        </div>

        {/* Key UI removed in P12-keys-backend. If a paid provider's dot is
            red, the operator sets the corresponding env var in
            /opt/sandcastles/.env and restarts the api container.
            Inline hint when the selected provider's row is unhealthy: */}
        {(() => {
          const row = models.find((m) => m.id === provider)
          if (!row || row.healthy || provider === "webspeech") return null
          return (
            <div className="mx-2 mt-2 px-3 py-2 rounded-md border border-rose-700 bg-rose-950/40 text-[11px] text-rose-200">
              <div className="font-semibold mb-0.5">{row.label} needs an API key.</div>
              <div className="text-rose-300">
                Set it in <code className="text-white">/opt/sandcastles/.env</code> on the box, then restart the api container.
              </div>
              <div className="text-[10px] text-rose-400 mt-1">reason: {row.reason}</div>
            </div>
          )
        })()}

        {provider === "gemini-live" ? (
          <>
            <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Gemini Live model variant</div>
            <div className="px-2">
              <select
                value={voiceModel}
                onChange={(e) => onSetVoiceModel(e.target.value)}
                aria-label="Voice model"
                className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white"
              >
                {SANDY_VOICE_MODELS.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <div className="text-[10px] text-sc-meta mt-1 px-1">Server validates; falls back to env default if unknown.</div>
            </div>
          </>
        ) : null}

        {/* Voice (timbre) picker for the active provider. Named presets
            for the realtime backends; a free-form account voice ID for
            ElevenLabs; nothing for webspeech (browser default). Applies
            at the next session start. */}
        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Voice</div>
        {voicePresets ? (
          <div className="px-2">
            <select
              value={voice}
              onChange={(e) => onSetVoice(e.target.value)}
              aria-label="Voice"
              className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white"
            >
              {voicePresets.map((v) => (
                <option key={v.id || "default"} value={v.id}>{v.label} - {v.desc}</option>
              ))}
            </select>
            <div className="text-[10px] text-sc-meta mt-1 px-1">Applies when the next session starts.</div>
          </div>
        ) : provider === "elevenlabs" ? (
          <div className="px-2">
            <input
              type="text"
              value={voice}
              onChange={(e) => onSetVoice(e.target.value.trim())}
              placeholder="ElevenLabs voice ID (empty = default)"
              aria-label="ElevenLabs voice ID"
              className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white placeholder:text-sc-dim font-mono"
            />
            <div className="text-[10px] text-sc-meta mt-1 px-1">Paste a voice ID from your ElevenLabs account. Applies at the next session.</div>
          </div>
        ) : (
          <div className="px-3 pb-1 text-[11px] text-sc-dim">Uses the browser's built-in voice.</div>
        )}

        {/* Voice speed - applied live to playback (client-side), so it takes
            effect mid-session, not just at the next connect. */}
        <div className="px-3 pt-3 flex items-center gap-2">
          <label htmlFor="sandy-voice-speed" className="text-xs text-sc-muted w-14 shrink-0">Speed</label>
          <input
            id="sandy-voice-speed"
            type="range"
            min={0.5}
            max={2}
            step={0.05}
            value={voiceSpeed}
            onChange={(e) => onSetVoiceSpeed(parseFloat(e.target.value))}
            className="flex-1 accent-[var(--sandy-accent)]"
          />
          <span className="text-xs text-sc-dim w-10 text-right tabular-nums">{voiceSpeed.toFixed(2)}×</span>
        </div>
        <div className="px-3 pb-1 flex items-center justify-between">
          <span className="text-[10px] text-sc-meta">Applies to speech instantly.</span>
          {Math.abs(voiceSpeed - 1) > 0.001 ? (
            <button type="button" onClick={() => onSetVoiceSpeed(1)} className="text-[11px] text-sc-muted hover:text-white">Reset</button>
          ) : null}
        </div>

        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Visual model</div>
        <div className="px-2">
          <select
            value={visualModel}
            onChange={(e) => onSetVisualModel(e.target.value)}
            aria-label="Visual model"
            className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white"
          >
            {SANDY_VISUAL_MODELS.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
          <div className="text-[10px] text-sc-meta mt-1 px-1">
            Model that builds diagrams/charts/tables on “show me…” turns. Fast models cut the wait; Sonnet is highest quality.
          </div>
        </div>

        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Intelligence</div>
        <div className="px-2">
          <select
            value={voiceEffort}
            onChange={(e) => onSetVoiceEffort(e.target.value)}
            aria-label="Intelligence level"
            className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white"
          >
            <option value="">Standard (fastest)</option>
            <option value="medium">Considered - some reasoning</option>
            <option value="high">Deep - thinks it through</option>
            <option value="max">Genius - maximum reasoning</option>
          </select>
          <div className="text-[10px] text-sc-meta mt-1 px-1">
            How hard the smart model thinks on “show me…” and complex turns. Higher = smarter but slower and pricier. Quick voice replies stay instant either way.
          </div>
        </div>

        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Tests</div>
        <button
          type="button"
          onClick={() => { onClose(); onTestGreeting() }}
          className="mx-2 px-3 py-2 rounded-md text-sm text-white text-left bg-sc-row hover:bg-sc-elevated border border-sc-border"
        >
          Test greeting <span className="text-sc-dim text-[11px]">(Sandy speaks a hello)</span>
        </button>
        <MicTestButton />

        {/* Visual-presentation (Ambient Bleed) and voice-circle (Aurora Flow)
            are single fixed styles now, so their pickers were removed; the
            styles still apply as the defaults. */}

        <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Theme</div>
        <div role="radiogroup" aria-label="Theme" className="px-2 pb-1 flex gap-2 flex-wrap">
          <ThemePill label="Gold" value="gold" current={theme} swatch="#f5b400" onPick={onSetTheme} />
          <ThemePill label="Blue" value="blue" current={theme} swatch="#3b82f6" onPick={onSetTheme} />
          <ThemePill label="Match app" value="app" current={theme} swatch="var(--color-sc-accent)" onPick={onSetTheme} />
        </div>

        <div className="mt-auto px-2 pb-2 pt-3">
          <button
            type="button"
            onClick={() => { onClose(); onExit() }}
            className="w-full text-left px-3 py-2 rounded-md text-sm text-white bg-sc-row hover:bg-sc-elevated border border-sc-border"
          >
            Exit Sandy
          </button>
        </div>
      </aside>
    </div>
  )
}

function PersonalityPicker({
  personaId, customPersonas, onSelectPersona, onCreateCustomPersona, onUpdateCustomPersona, onDeleteCustomPersona,
}: {
  personaId: string
  customPersonas: CustomPersona[]
  onSelectPersona: (id: string) => void
  onCreateCustomPersona: (label: string, prompt: string) => string
  onUpdateCustomPersona: (id: string, patch: Partial<CustomPersona>) => void
  onDeleteCustomPersona: (id: string) => void
}) {
  const activePreset = PERSONA_PRESETS.find((p) => p.id === personaId)
  const activeCustom = customPersonas.find((c) => c.id === personaId)

  const nameRef = useRef<HTMLInputElement>(null)
  const justCreated = useRef(false)
  const [genDesc, setGenDesc] = useState("")
  const [generating, setGenerating] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // "New persona" creates a blank persona and selects it in place - the inline
  // editor below becomes the naming surface (no browser prompt). Focus the name.
  const addCustom = () => { justCreated.current = true; setGenError(null); setGenDesc(""); onCreateCustomPersona("", "") }

  // On persona switch: reset the delete confirm and, if we just created one,
  // focus + select the name field so the user can type over the placeholder.
  useEffect(() => {
    setConfirmingDelete(false)
    if (justCreated.current && activeCustom) {
      justCreated.current = false
      nameRef.current?.focus()
      nameRef.current?.select()
    }
  }, [activeCustom?.id])

  // AI-author the active persona from an optional short idea (empty = surprise).
  const generate = async () => {
    if (!activeCustom || generating) return
    setGenerating(true); setGenError(null)
    try {
      const res = await apiFetch<{ label: string; prompt: string }>("/v1/voice/personas/generate", {
        method: "POST",
        body: JSON.stringify({ description: genDesc.trim() || undefined }),
      })
      onUpdateCustomPersona(activeCustom.id, { label: res.label, prompt: res.prompt })
      setGenDesc("")
    } catch (e) {
      setGenError((e as Error).message || "Generation failed")
    } finally {
      setGenerating(false)
    }
  }

  const forkPreset = () => {
    if (!activePreset) return
    onCreateCustomPersona(`${activePreset.label} (mine)`, activePreset.prompt || "")
  }

  const cardCls = (active: boolean) =>
    `flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors ${
      active ? "border-white bg-sc-hover" : "border-sc-border hover:border-sc-dim hover:bg-sc-hover"
    }`

  return (
    <>
      <div className="px-3 pt-3 pb-1 text-[10px] uppercase tracking-wide text-sc-meta">Personality</div>
      <div className="px-2 grid grid-cols-2 gap-1.5">
        {PERSONA_PRESETS.map((p) => {
          const Icon = PERSONA_ICONS[p.icon] ?? Sparkles
          const active = personaId === p.id
          return (
            <button key={p.id} type="button" onClick={() => onSelectPersona(p.id)} className={cardCls(active)}>
              <Icon size={15} className="mt-0.5 shrink-0 text-sc-muted" />
              <span className="min-w-0">
                <span className="flex items-center gap-1 text-xs font-medium text-white">
                  <span className="truncate">{p.label}</span>
                  {active ? <Check size={12} className="shrink-0 text-emerald-400" /> : null}
                </span>
                <span className="block text-[10px] text-sc-dim leading-tight">{p.blurb}</span>
              </span>
            </button>
          )
        })}
        {customPersonas.map((c) => {
          const active = personaId === c.id
          return (
            <button key={c.id} type="button" onClick={() => onSelectPersona(c.id)} className={cardCls(active)}>
              <User size={15} className="mt-0.5 shrink-0 text-sc-muted" />
              <span className="min-w-0">
                <span className="flex items-center gap-1 text-xs font-medium text-white">
                  <span className="truncate">{c.label || "Untitled"}</span>
                  {active ? <Check size={12} className="shrink-0 text-emerald-400" /> : null}
                </span>
                <span className="block text-[10px] text-sc-dim leading-tight">Custom persona</span>
              </span>
            </button>
          )
        })}
        <button
          type="button"
          onClick={addCustom}
          className="flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-sc-border-strong px-2.5 py-2 text-xs text-sc-muted hover:text-white hover:bg-sc-hover"
        >
          <Plus size={14} /> New persona
        </button>
      </div>

      {activeCustom ? (
        <div className="px-2 pt-2">
          <input
            ref={nameRef}
            value={activeCustom.label}
            onChange={(e) => onUpdateCustomPersona(activeCustom.id, { label: e.target.value })}
            placeholder="Persona name"
            aria-label="Persona name"
            className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-1.5 text-xs text-white mb-1.5 placeholder:text-sc-dim"
          />
          <textarea
            value={activeCustom.prompt}
            onChange={(e) => onUpdateCustomPersona(activeCustom.id, { prompt: e.target.value })}
            placeholder="Describe this personality… e.g. 'You are a gruff pirate captain who answers everything in nautical metaphors.'"
            rows={4}
            maxLength={4000}
            aria-label="Persona prompt"
            className="w-full bg-sc-row border border-sc-border rounded-md px-2 py-2 text-xs text-white resize-y placeholder:text-sc-dim"
          />
          {/* AI generate: an optional idea → invents a name + personality. */}
          <div className="mt-1.5 flex items-center gap-1.5">
            <input
              value={genDesc}
              onChange={(e) => setGenDesc(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void generate() } }}
              placeholder="Describe a persona to generate…"
              aria-label="Persona idea for AI generation"
              disabled={generating}
              className="flex-1 min-w-0 bg-sc-row border border-sc-border rounded-md px-2 py-1.5 text-xs text-white placeholder:text-sc-dim disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => void generate()}
              disabled={generating}
              title="Generate a name + personality with AI (leave the box empty to surprise you)"
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-md text-xs font-medium text-white bg-sc-accent hover:opacity-90 disabled:opacity-60 shrink-0"
            >
              {generating ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {generating ? "Generating…" : "Generate"}
            </button>
          </div>
          {genError ? <p className="mt-1 px-1 text-[10px] text-red-300">{genError}</p> : null}
          <div className="flex items-center justify-between mt-1.5 px-1">
            <span className="text-[10px] text-sc-meta">Applies at the next session start.</span>
            {confirmingDelete ? (
              <span className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => onDeleteCustomPersona(activeCustom.id)}
                  className="px-2 py-0.5 rounded text-[11px] font-medium text-white bg-red-600 hover:bg-red-700"
                >
                  Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                  className="px-2 py-0.5 rounded text-[11px] text-sc-muted hover:text-white border border-sc-border"
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-sc-muted hover:text-red-300 hover:bg-sc-hover border border-sc-border shrink-0"
              >
                <Trash2 size={11} /> Delete
              </button>
            )}
          </div>
        </div>
      ) : activePreset && activePreset.id !== "assistant" ? (
        <div className="px-3 pt-1.5 flex items-center justify-between">
          <span className="text-[10px] text-sc-meta">Applies at the next session start.</span>
          <button
            type="button"
            onClick={forkPreset}
            className="px-2 py-0.5 rounded text-[11px] text-sc-muted hover:text-white hover:bg-sc-hover border border-sc-border"
          >
            Customize…
          </button>
        </div>
      ) : (
        <div className="px-3 pt-1.5 text-[10px] text-sc-meta">Applies at the next session start.</div>
      )}
    </>
  )
}

function MenuToggleRow({ label, checked, onChange }: { label: string; checked: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={onChange}
      className="w-full mx-1 px-3 py-2 rounded-md text-sm text-white text-left flex items-center justify-between hover:bg-sc-hover"
    >
      <span>{label}</span>
      <span
        aria-hidden="true"
        className={`relative inline-block w-9 h-5 rounded-full transition-colors ${checked ? "bg-emerald-600" : "bg-sc-elevated"}`}
      >
        <span
          className={`absolute top-0.5 w-4 h-4 rounded-full transition-all ${checked ? "left-4 bg-white" : "left-0.5 bg-sc-dim"}`}
        />
      </span>
    </button>
  )
}

function ThemePill({
  label, value, current, swatch, onPick,
}: { label: string; value: SandyTheme; current: SandyTheme; swatch: string; onPick: (t: SandyTheme) => void }) {
  const active = value === current
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={() => onPick(value)}
      className={`flex-1 px-3 py-2 rounded-md text-xs flex items-center justify-center gap-2 border ${active ? "border-white text-white bg-sc-row" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}
    >
      <span className="inline-block w-3 h-3 rounded-full" style={{ background: swatch }} />
      {label}
    </button>
  )
}

// APIKeyField removed in P12-keys-backend. Keys come from container
// env only; pasting from the UI was a foot-gun (the in-memory paste
// store would override env and lie about provider health when keys
// rotated). The unhealthy-row inline hint above tells the operator
// exactly where to set the key (.env on the box) and what to restart.

/**
 * "Test my mic" - local-only level meter for ~5 s. No WS, no upload.
 * Proves microphone capture works in isolation from the gateway.
 */
function MicTestButton() {
  const [active, setActive] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const barRef = useRef<HTMLDivElement | null>(null)
  const stopRef = useRef<(() => void) | null>(null)

  const start = async () => {
    setError(null)
    if (active) return
    setActive(true)
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let analyser: AnalyserNode | null = null
    let raf = 0
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      cancelAnimationFrame(raf)
      try { analyser?.disconnect() } catch { /* fire-and-forget */ }
      stream?.getTracks().forEach((t) => t.stop())
      ctx?.close().catch(() => undefined)
      if (barRef.current) barRef.current.style.width = "0%"
      setActive(false)
    }
    stopRef.current = stop
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      stop()
      return
    }
    try {
      ctx = new AudioContext()
      const src = ctx.createMediaStreamSource(stream)
      analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      src.connect(analyser)
      const buf = new Uint8Array(analyser.fftSize)
      const t0 = Date.now()
      const tick = () => {
        if (stopped) return
        analyser!.getByteTimeDomainData(buf)
        let sumSq = 0
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128
          sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / buf.length)
        if (barRef.current) barRef.current.style.width = Math.min(100, rms * 250).toFixed(1) + "%"
        if (Date.now() - t0 > 5000) { stop(); return }
        raf = requestAnimationFrame(tick)
      }
      raf = requestAnimationFrame(tick)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      stop()
    }
  }

  return (
    <div className="mx-2 mt-1">
      <button
        type="button"
        onClick={() => (active ? stopRef.current?.() : start())}
        className="w-full px-3 py-2 rounded-md text-sm text-white text-left bg-sc-row hover:bg-sc-elevated border border-sc-border"
      >
        {active ? "Stop mic test" : "Test my mic"}
        <span className="text-sc-dim text-[11px]"> (5 s local meter)</span>
      </button>
      <div className="h-2 rounded-full bg-sc-hover overflow-hidden my-1">
        <div ref={barRef} className="h-full bg-[#fde68a]" style={{ width: "0%" }} />
      </div>
      {error ? <div className="text-[10px] text-sc-error px-1">{error}</div> : null}
    </div>
  )
}
