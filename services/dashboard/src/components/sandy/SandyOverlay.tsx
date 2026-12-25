import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Menu, X, Square, Mic, MicOff, MessageSquarePlus, History, Hourglass, CheckCircle2, XCircle, AlertTriangle } from "../../components/lucide"
import { useIsMobile } from "../../hooks/useIsMobile"
import { useSandyProvider, type SandyProviderId } from "../../chat/voice/useSandyProvider"
import { useSandyTheme } from "../../chat/voice/useSandyTheme"
import SandyCircle, { type SandyCircleStyle } from "../../chat/voice/SandyCircle"
import SandyInputWave from "../../chat/voice/SandyInputWave"
import SandyMenu, { SANDY_VOICE_MODELS, SANDY_VISUAL_MODELS, SANDY_DEFAULT_MODELS, type ProviderRow } from "../../chat/voice/SandyMenu"
import SandyDebugHUD from "../../chat/voice/SandyDebugHUD"
import SandyThinkingBar from "./SandyThinkingBar"
import SandyApprovalsBell from "./SandyApprovalsBell"
import { defaultVoiceFor } from "../../chat/voice/voicePresets"
import { DEFAULT_PERSONA_ID, resolvePersonaPrompt, type CustomPersona } from "../../chat/voice/personaPresets"
import SandyArtifactPanel from "../../chat/voice/SandyArtifactPanel"
import SandyArtifactStage, { type SandyVisualStyle } from "../../chat/voice/SandyArtifactStage"
import SandyWaveReveal from "../../chat/voice/SandyWaveReveal"
import { artifactSignature } from "../../chat/voice/sandy-logic"

interface SandyOverlayProps {
  onClose: () => void
}

const DEBUG_KEY = "sandy-debug-mode"
const TRANSCRIPT_KEY = "sandy-show-transcript"
const MODEL_KEY = "sandy-voice-model"
const PROVIDER_KEY = "sandy-provider"
const READY_CHIME_KEY = "sandy-ready-chime"
const SHOW_HISTORY_KEY = "sandy-show-history"
const WAVE_SOUND_KEY = "sandy-wave-sound"
const MODEL_INFO_KEY = "sandy-show-model-info"
const SHOW_THINKING_KEY = "sandy-show-thinking"
const WAVE_SPEED_KEY = "sandy-wave-speed"
const WAVE_COLOR_KEY = "sandy-wave-color"
const VOICE_SPEED_KEY = "sandy-voice-speed"
const SYSTEM_PROMPT_KEY = "sandy-system-prompt" // legacy free-form prompt (migrated to a custom persona)
const PERSONA_KEY = "sandy-persona-id"
const CUSTOM_PERSONAS_KEY = "sandy-custom-personas"
const VOICE_MAP_KEY = "sandy-voices" // JSON map: providerId → chosen voice id
const VISUAL_MODEL_KEY = "sandy-visual-model"
const CIRCLE_STYLE_KEY = "sandy-circle-style"
const VISUAL_STYLE_KEY = "sandy-visual-style"

/**
 * Play a soft two-note ready chime via Web Audio. Self-contained:
 * creates a transient AudioContext that doesn't touch the voice
 * hook's mic-bound context, runs ~350 ms of oscillator+gain, then
 * closes the context. No new dep, no asset.
 */
/**
 * Soft two-note descending notification chime (E6 → A5). Played when a
 * deep-task completes (or fails). Distinct from the start-of-session
 * ready chime (which is ascending) so the operator can audibly tell
 * "session started" vs "task finished" apart.
 */
function playTaskCompleteChime(): void {
  try {
    const AC = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
    const Ctor = AC.AudioContext ?? AC.webkitAudioContext
    if (!Ctor) return
    const ctx = new Ctor()
    const t0 = ctx.currentTime
    const playNote = (freq: number, start: number, duration: number, peak = 0.05) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "sine"
      osc.frequency.value = freq
      const begin = t0 + start
      gain.gain.setValueAtTime(0, begin)
      gain.gain.linearRampToValueAtTime(peak, begin + 0.02)
      gain.gain.linearRampToValueAtTime(0, begin + duration)
      osc.connect(gain).connect(ctx.destination)
      osc.start(begin)
      osc.stop(begin + duration + 0.02)
    }
    playNote(1320, 0, 0.18)
    playNote(880, 0.15, 0.22)
    setTimeout(() => { ctx.close().catch(() => undefined) }, 700)
  } catch { /* non-critical */ }
}

function playReadyChime(): void {
  try {
    const AC = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
    const Ctor = AC.AudioContext ?? AC.webkitAudioContext
    if (!Ctor) return
    const ctx = new Ctor()
    const t0 = ctx.currentTime
    const playNote = (freq: number, start: number, duration: number, peak = 0.06) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = "sine"
      osc.frequency.value = freq
      // Short attack + linear decay so the chime fades softly and
      // doesn't pop the speakers.
      const begin = t0 + start
      gain.gain.setValueAtTime(0, begin)
      gain.gain.linearRampToValueAtTime(peak, begin + 0.015)
      gain.gain.linearRampToValueAtTime(0, begin + duration)
      osc.connect(gain).connect(ctx.destination)
      osc.start(begin)
      osc.stop(begin + duration + 0.02)
    }
    // Two-note rising fifth: A5 → E6.
    playNote(880, 0, 0.15)
    playNote(1320, 0.13, 0.20)
    setTimeout(() => { ctx.close().catch(() => undefined) }, 700)
  } catch {
    // AudioContext may be unavailable without a user gesture in some
    // browsers; the chime is non-critical, so swallow.
  }
}

/**
 * Synthesized ocean "whoosh" synced to the full-screen wave reveal
 * (SandyWaveReveal). Same transient-AudioContext approach as the
 * chimes - NO asset file, NO new dep. A short white-noise buffer runs
 * through a lowpass filter whose cutoff sweeps UP as the wave descends
 * (building, ~0→48%), gives a gentle crash near the bottom, then sweeps
 * back DOWN for a softer receding hiss as the wave recedes (~48→100%).
 * The gain envelope mirrors the two phases. Gentle peak (~0.13) and
 * lowpass-muffled so it never overpowers Sandy's TTS. Caller gates on
 * the "Wave sound" toggle + prefers-reduced-motion.
 */
function playOceanWave(soundOn: boolean): void {
  if (!soundOn) return
  try {
    const AC = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext })
    const Ctor = AC.AudioContext ?? AC.webkitAudioContext
    if (!Ctor) return
    const ctx = new Ctor()
    const t0 = ctx.currentTime
    const dur = 2.0
    // White-noise source - one-shot buffer the length of the sweep.
    const frames = Math.max(1, Math.floor(ctx.sampleRate * dur))
    const buffer = ctx.createBuffer(1, frames, ctx.sampleRate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1
    const src = ctx.createBufferSource()
    src.buffer = buffer
    // Lowpass cutoff sweep: low → high (building, descend) → low (recede).
    const lp = ctx.createBiquadFilter()
    lp.type = "lowpass"
    lp.Q.value = 0.7
    lp.frequency.setValueAtTime(280, t0)
    lp.frequency.linearRampToValueAtTime(1500, t0 + dur * 0.48)   // building as it descends
    lp.frequency.exponentialRampToValueAtTime(420, t0 + dur)      // softer receding hiss
    // Gain envelope: swell into a gentle crash near the bottom (~50%),
    // then ebb away on the recede. Peak stays low so TTS sits on top.
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.linearRampToValueAtTime(0.11, t0 + dur * 0.40)
    gain.gain.linearRampToValueAtTime(0.13, t0 + dur * 0.50)      // gentle crash
    gain.gain.linearRampToValueAtTime(0.05, t0 + dur * 0.72)
    gain.gain.linearRampToValueAtTime(0.0001, t0 + dur)
    src.connect(lp).connect(gain).connect(ctx.destination)
    src.start(t0)
    src.stop(t0 + dur + 0.05)
    setTimeout(() => { ctx.close().catch(() => undefined) }, (dur + 0.25) * 1000)
  } catch { /* non-critical - wave is silent if Web Audio is unavailable */ }
}

function loadBool(key: string, def: boolean): boolean {
  if (typeof window === "undefined") return def
  const v = window.localStorage.getItem(key)
  return v === null ? def : v === "1"
}
function loadString(key: string, def: string): string {
  if (typeof window === "undefined") return def
  return window.localStorage.getItem(key) ?? def
}

const PROVIDER_IDS: ReadonlyArray<SandyProviderId> = ["gemini-live", "openai-realtime", "grok-realtime", "elevenlabs", "webspeech"]

interface Turn {
  role: "user" | "assistant" | "system"
  text: string
  id: number
  /** Persisted Sandy visual artifact. When present the turn renders the
   *  sandboxed SandyArtifactPanel instead of a text bubble, so visuals
   *  generated during a voice chat re-appear when it is reopened. */
  visual?: { format: "html" | "markdown" | "svg"; content: string; model?: string }
  /** Deep-task system marker. When present, the chat bubble renders
   *  as a distinct TaskTile (Phase 2). Populated by the server's
   *  task_started insertMessage and by the client-side WS listener
   *  appending task_complete / task_failed tiles. */
  task?: {
    task_id: string
    status: "planning" | "executing" | "completed" | "failed"
    summary?: string
    result_preview?: string
    error?: string
    requires_approval?: boolean
  }
  /** Live narration marker (Piece Live-Narrate). When set, the bubble
   *  renders as an italic dim system-narration line instead of a
   *  regular bubble or task tile. */
  narration?: "normal" | "high"
}

export default function SandyOverlay({ onClose }: SandyOverlayProps) {
  const isMobile = useIsMobile()
  const [provider, setProviderState] = useState<SandyProviderId>(() => {
    const stored = loadString(PROVIDER_KEY, "openai-realtime")
    return (PROVIDER_IDS as ReadonlyArray<string>).includes(stored) ? (stored as SandyProviderId) : "openai-realtime"
  })
  // Visual-model selector (Piece visual-model+activity). Default fast
  // (claude-haiku); persisted. Declared before useSandyProvider so it
  // can be threaded into the opts (pipeline POST + realtime auth frame).
  const [visualModel, setVisualModelState] = useState<string>(() => {
    const stored = loadString(VISUAL_MODEL_KEY, "claude-haiku")
    return (SANDY_VISUAL_MODELS as ReadonlyArray<{ id: string }>).some((m) => m.id === stored) ? stored : "claude-haiku"
  })
  // Intelligence level for smart/visual turns - authentic reasoning effort.
  // Empty = provider default (fastest); persisted like the visual model.
  const [voiceEffort, setVoiceEffortState] = useState<string>(() => {
    const stored = loadString("sandy-effort", "")
    return ["", "medium", "high", "max"].includes(stored) ? stored : ""
  })
  const setVoiceEffort = (v: string) => {
    setVoiceEffortState(v)
    try { window.localStorage.setItem("sandy-effort", v) } catch { /* ignore */ }
  }
  // Voice-circle visual style (Piece circle-styles). Default Liquid Orb;
  // persisted; live-swappable from the menu (no reload).
  // Only Aurora Flow is offered now; any legacy stored value migrates to it.
  // Circle style + visual presentation are fixed now (Aurora Flow / Ambient
  // Bleed); the pickers were removed. Kept as state so any legacy stored value
  // migrates to the current single option on load.
  const [circleStyle] = useState<SandyCircleStyle>(() => {
    const stored = loadString(CIRCLE_STYLE_KEY, "aurora-flow")
    return (["aurora-flow"].includes(stored) ? stored : "aurora-flow") as SandyCircleStyle
  })
  const [visualStyle] = useState<SandyVisualStyle>(() => {
    const stored = loadString(VISUAL_STYLE_KEY, "ambient-bleed")
    return (["ambient-bleed"].includes(stored) ? stored : "ambient-bleed") as SandyVisualStyle
  })
  // Operator persona overrides (declared before useSandyProvider so
  // they thread into the opts): a custom system prompt that replaces
  // Sandy's base persona, and a concise-replies toggle. Both persisted;
  // realtime sessions apply them at the next connect.
  // Voice PERSONALITY. A chosen preset or a user-authored custom persona
  // drives the systemPrompt actually sent to the server; personaId is the
  // source of truth and systemPrompt is derived from it. A legacy free-form
  // prompt (pre-personas) is migrated into a "My persona" custom entry.
  const [customPersonas, setCustomPersonas] = useState<CustomPersona[]>(() => {
    let list: CustomPersona[] = []
    try { list = JSON.parse(loadString(CUSTOM_PERSONAS_KEY, "[]")) as CustomPersona[] } catch { list = [] }
    const legacy = loadString(SYSTEM_PROMPT_KEY, "").trim()
    if (legacy && !list.some((c) => c.prompt.trim() === legacy)) {
      list = [...list, { id: "custom:legacy", label: "My persona", prompt: legacy }]
    }
    return list
  })
  const [personaId, setPersonaIdState] = useState<string>(() => {
    const stored = loadString(PERSONA_KEY, "")
    if (stored) return stored
    return loadString(SYSTEM_PROMPT_KEY, "").trim() ? "custom:legacy" : DEFAULT_PERSONA_ID
  })
  // Derived - the prompt sent to the server for the active persona.
  const systemPrompt = resolvePersonaPrompt(personaId, customPersonas)
  const persistPersonas = (id: string, list: CustomPersona[]): void => {
    try {
      window.localStorage.setItem(PERSONA_KEY, id)
      window.localStorage.setItem(CUSTOM_PERSONAS_KEY, JSON.stringify(list))
    } catch { /* ignore */ }
  }
  const selectPersona = (id: string): void => { setPersonaIdState(id); persistPersonas(id, customPersonas) }
  const createCustomPersona = (label: string, prompt: string): string => {
    const id = "custom:" + Date.now().toString(36)
    const list = [...customPersonas, { id, label: label.trim() || "My persona", prompt }]
    setCustomPersonas(list); setPersonaIdState(id); persistPersonas(id, list)
    return id
  }
  const updateCustomPersona = (id: string, patch: Partial<CustomPersona>): void => {
    const list = customPersonas.map((c) => (c.id === id ? { ...c, ...patch } : c))
    setCustomPersonas(list); persistPersonas(personaId, list)
  }
  const deleteCustomPersona = (id: string): void => {
    const list = customPersonas.filter((c) => c.id !== id)
    const nextId = id === personaId ? DEFAULT_PERSONA_ID : personaId
    setCustomPersonas(list); setPersonaIdState(nextId); persistPersonas(nextId, list)
  }
  // Per-provider voice choice (Sandy menu). Persisted as a provider→id
  // map so each backend remembers its own selection; applied at the
  // next session open. Empty for a provider = its server default voice.
  const [voiceByProvider, setVoiceByProvider] = useState<Record<string, string>>(() => {
    try { return JSON.parse(loadString(VOICE_MAP_KEY, "{}")) as Record<string, string> } catch { return {} }
  })
  // Piece F - active conversation_id (Sandy memory). null = "start
  // fresh next turn"; the server mints an id and reports it back via
  // onConversationId. Used by the history rail to highlight the
  // current conversation and by all voice paths to thread context.
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [historyRefreshTick, setHistoryRefreshTick] = useState(0)
  // Deep-task tile feed. Keyed by task_id so WS completion events can
  // upgrade the existing "planning" tile to "completed" in-place.
  const [, setTaskRefresh] = useState(0)  // forces re-render on tile mutation
  const taskTilesRef = useRef<Map<string, Turn>>(new Map())
  // Active provider's chosen voice (empty = provider default). Realtime
  // hooks read `voice` (named preset), the ElevenLabs pipeline reads
  // `voiceId`; only the active hook consumes its field.
  const currentVoice = voiceByProvider[provider] ?? defaultVoiceFor(provider)
  // Voice playback speed (0.5-2×). Client-side playback rate; persisted.
  const [voiceSpeed, setVoiceSpeedState] = useState<number>(() => {
    const parsed = parseFloat(loadString(VOICE_SPEED_KEY, "1"))
    return Number.isFinite(parsed) ? Math.min(2, Math.max(0.5, parsed)) : 1
  })
  const voice = useSandyProvider(provider, {
    conversationId,
    // Visual-model selection → pipeline POST + realtime auth frame.
    visualModel,
    // Intelligence level → pipeline POST + realtime auth frame.
    effort: voiceEffort || undefined,
    // Persona overrides → pipeline POST + realtime auth frame. (Concise is now
    // a selectable persona, not a flag.)
    systemPrompt,
    // Voice selection → realtime auth frame (voice) + ElevenLabs POST (voiceId).
    voice: currentVoice,
    voiceId: currentVoice,
    // Playback speed (client-side, live-adjustable).
    speed: voiceSpeed,
    onConversationId: useCallback((cid: string) => {
      setConversationId((prev) => (prev === cid ? prev : cid))
      // Bump the rail's refresh tick so the new (or updated) row appears.
      setHistoryRefreshTick((t) => t + 1)
    }, []),
    onTaskStarted: useCallback((info: { task_id: string; summary: string; conversation_id: string }) => {
      // Pipeline just fired a deep-task. Append an immediate task tile
      // so the operator sees the kick-off without waiting for the WS
      // task_complete frame minutes from now.
      const tile: Turn = {
        role: "system",
        text: info.summary,
        id: -2_000_000 - taskTilesRef.current.size,
        task: { task_id: info.task_id, status: "planning", summary: info.summary },
      }
      taskTilesRef.current.set(info.task_id, tile)
      setTurns((prev) => [...prev, tile])
      setHistoryRefreshTick((t) => t + 1)
    }, []),
  })
  const { theme, setTheme, tokens } = useSandyTheme()

  const [menuOpen, setMenuOpen] = useState(false)
  const [debugMode, setDebugMode] = useState<boolean>(() => loadBool(DEBUG_KEY, false))
  const [showTranscript, setShowTranscript] = useState<boolean>(() => loadBool(TRANSCRIPT_KEY, true))
  const [readyChime, setReadyChime] = useState<boolean>(() => loadBool(READY_CHIME_KEY, true))
  // Chat-history rail (Piece F) is now HIDDEN by default - the operator
  // opts in via the menu. Persisted; governs the desktop left rail only
  // (mobile is always single-column regardless).
  const [showHistory, setShowHistory] = useState<boolean>(() => loadBool(SHOW_HISTORY_KEY, false))
  // Wave sound (Piece fullscreen-wave) - soft synthesized ocean whoosh
  // synced to the full-screen reveal. Default ON, persisted; gated by
  // prefers-reduced-motion at fire time.
  const [waveSound, setWaveSound] = useState<boolean>(() => loadBool(WAVE_SOUND_KEY, true))
  // Model-info caption (model · latency · intent) on artifacts is
  // developer telemetry - HIDDEN by default, opt-in via the menu.
  const [showModelInfo, setShowModelInfo] = useState<boolean>(() => loadBool(MODEL_INFO_KEY, false))
  // Developer "show thinking": surfaces the visual-layer reasoning under the
  // thinking bar (phase · intent · step). Default OFF, persisted.
  const [showThinking, setShowThinking] = useState<boolean>(() => loadBool(SHOW_THINKING_KEY, false))
  // Wave reveal dev knobs: sweep speed multiplier + water color
  // override ("" = theme accent). Menu section also offers a Preview.
  const [waveSpeed, setWaveSpeedState] = useState<number>(() => {
    const parsed = parseFloat(loadString(WAVE_SPEED_KEY, "1"))
    return Number.isFinite(parsed) ? Math.min(3, Math.max(0.25, parsed)) : 1
  })
  const [waveColor, setWaveColorState] = useState<string>(() => loadString(WAVE_COLOR_KEY, ""))
  const [voiceModel, setVoiceModelState] = useState<string>(() => {
    const stored = loadString(MODEL_KEY, SANDY_VOICE_MODELS[0])
    return (SANDY_VOICE_MODELS as readonly string[]).includes(stored) ? stored : SANDY_VOICE_MODELS[0]
  })

  useEffect(() => {
    try { window.localStorage.setItem(DEBUG_KEY, debugMode ? "1" : "0") } catch { /* ignore */ }
  }, [debugMode])
  useEffect(() => {
    try { window.localStorage.setItem(TRANSCRIPT_KEY, showTranscript ? "1" : "0") } catch { /* ignore */ }
  }, [showTranscript])
  useEffect(() => {
    try { window.localStorage.setItem(READY_CHIME_KEY, readyChime ? "1" : "0") } catch { /* ignore */ }
  }, [readyChime])
  useEffect(() => {
    try { window.localStorage.setItem(SHOW_HISTORY_KEY, showHistory ? "1" : "0") } catch { /* ignore */ }
  }, [showHistory])
  useEffect(() => {
    try { window.localStorage.setItem(WAVE_SOUND_KEY, waveSound ? "1" : "0") } catch { /* ignore */ }
  }, [waveSound])
  useEffect(() => {
    try { window.localStorage.setItem(MODEL_INFO_KEY, showModelInfo ? "1" : "0") } catch { /* ignore */ }
  }, [showModelInfo])
  useEffect(() => {
    try { window.localStorage.setItem(SHOW_THINKING_KEY, showThinking ? "1" : "0") } catch { /* ignore */ }
  }, [showThinking])
  useEffect(() => {
    try { window.localStorage.setItem(WAVE_SPEED_KEY, String(waveSpeed)) } catch { /* ignore */ }
  }, [waveSpeed])
  useEffect(() => {
    try { window.localStorage.setItem(WAVE_COLOR_KEY, waveColor) } catch { /* ignore */ }
  }, [waveColor])
  useEffect(() => {
    try { window.localStorage.setItem(VOICE_SPEED_KEY, String(voiceSpeed)) } catch { /* ignore */ }
  }, [voiceSpeed])

  // ─── Ready chime ─────────────────────────────────────────────────
  // Fires once per session, on the transition from `connecting` to
  // ANY non-error non-idle state (typically `listening`; can be
  // `speaking` if the model replies immediately). Reset on `idle` so
  // the next session start re-arms.
  const prevStateRef = useRef(voice.state)
  const playedChimeRef = useRef(false)
  useEffect(() => {
    const prev = prevStateRef.current
    const cur = voice.state
    prevStateRef.current = cur
    if (cur === "idle") {
      playedChimeRef.current = false
      return
    }
    if (!playedChimeRef.current
        && prev === "connecting"
        && cur !== "connecting"
        && cur !== "error") {
      playedChimeRef.current = true
      if (readyChime) playReadyChime()
    }
  }, [voice.state, readyChime])
  const setVoiceModel = useCallback((m: string) => {
    setVoiceModelState(m)
    try { window.localStorage.setItem(MODEL_KEY, m) } catch { /* ignore */ }
  }, [])
  // Set the chosen voice for the ACTIVE provider (persist the whole map).
  const setVoice = useCallback((id: string) => {
    setVoiceByProvider((prev) => {
      const next = { ...prev, [provider]: id }
      try { window.localStorage.setItem(VOICE_MAP_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  }, [provider])
  const setVisualModel = useCallback((m: string) => {
    setVisualModelState(m)
    try { window.localStorage.setItem(VISUAL_MODEL_KEY, m) } catch { /* ignore */ }
  }, [])

  // ─── Full-screen wave reveal trigger (Piece fullscreen-wave) ──────
  // When a NEW artifact arrives - keyed off artifactSignature, the same
  // signal the old panel-scoped wave used, now full-screen - mount
  // SandyWaveReveal and play the synced ocean whoosh. `waveKey` bumps
  // so the component remounts + replays per distinct artifact (and
  // re-fires after a dismiss + new arrival). prefers-reduced-motion
  // skips BOTH the full-screen animation AND the sound; the artifact
  // panel's own quiet fade-in covers the reveal instead.
  const [waveKey, setWaveKey] = useState(0)
  const [waveActive, setWaveActive] = useState(false)
  const lastWaveSigRef = useRef<string>("")
  const waveSoundRef = useRef(waveSound)
  useEffect(() => { waveSoundRef.current = waveSound })
  useEffect(() => {
    const sig = artifactSignature(voice.visual ?? null)
    if (sig && sig !== lastWaveSigRef.current) {
      lastWaveSigRef.current = sig
      const reduce = typeof window !== "undefined"
        && typeof window.matchMedia === "function"
        && window.matchMedia("(prefers-reduced-motion: reduce)").matches
      if (reduce) return
      setWaveKey((k) => k + 1)
      setWaveActive(true)
      playOceanWave(waveSoundRef.current)
    } else if (!sig) {
      // Dismiss / cleared → re-arm so the next arrival re-fires.
      lastWaveSigRef.current = ""
    }
  }, [voice.visual])

  // Menu "Preview" for the wave-reveal dev knobs: close the menu
  // (z-60, above the wave) first so the sweep is actually visible,
  // then fire the same key-bump + sound path a real artifact uses.
  // Reduced-motion is honored the same way - the component blanks
  // itself under that media query regardless.
  const previewWave = useCallback(() => {
    setMenuOpen(false)
    window.setTimeout(() => {
      setWaveKey((k) => k + 1)
      setWaveActive(true)
      playOceanWave(waveSoundRef.current)
    }, 150)
  }, [])

  // Provider model rows for the menu's flat-list dot health, fetched
  // from /v1/voice/providers (env-driven; never from a key-paste).
  const [models, setModels] = useState<ReadonlyArray<ProviderRow>>(SANDY_DEFAULT_MODELS)
  const refreshProviders = useCallback(async () => {
    try {
      const token = localStorage.getItem("sandcastles_token")
      const resp = await fetch("/v1/voice/providers", {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!resp.ok) return
      const data = await resp.json() as { providers: ProviderRow[] }
      if (Array.isArray(data.providers)) setModels(data.providers)
    } catch { /* ignore */ }
  }, [])
  useEffect(() => { void refreshProviders() }, [refreshProviders])
  useEffect(() => {
    if (!menuOpen) return
    void refreshProviders()
    const id = window.setInterval(() => void refreshProviders(), 10000)
    return () => window.clearInterval(id)
  }, [menuOpen, refreshProviders])

  // Stable refs for connect/disconnect handlers so re-renders don't
  // tear down listeners (see proof/p3/debug3.md for the prior
  // self-disconnect bug - keep the ref pattern intact).
  const voiceRef = useRef(voice)
  useEffect(() => { voiceRef.current = voice })

  // Provider switch teardown of the OUTGOING voice hook now lives in
  // useSandyProvider (it owns BOTH hooks and disconnects the one that
  // was actually active - the old overlay effect here disconnected
  // voiceRef.current, which had already been repointed to the NEW
  // hook, leaking the old provider's WS / mic / audio on a
  // realtime↔pipeline switch). What remains overlay-side: cancel the
  // narration side-channel (Web Speech lives at the overlay level,
  // not inside either hook) so a switch silences any in-flight
  // narration too. Defined after the narration refs below.

  const setProvider = useCallback((p: SandyProviderId) => {
    setProviderState(p)
    try { window.localStorage.setItem(PROVIDER_KEY, p) } catch { /* ignore */ }
  }, [])

  // Escape handler - uses ref, not voice in deps.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (menuOpen) return
        voiceRef.current.disconnect("escape-key")
        onClose()
      }
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    window.addEventListener("keydown", onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener("keydown", onKey)
    }
  }, [menuOpen, onClose])

  // ─── Turn history ────────────────────────────────────────────────
  // The voice hooks expose only the CURRENT user/assistantText (reset
  // to "" on each turn's final). We capture the value just before the
  // reset by tracking the last non-empty value via a ref, then push
  // to the chat-bubble history on the non-empty → empty transition.
  // History clears at the start of each new session (state →
  // "connecting"), so each session has its own visible thread.
  const [turns, setTurns] = useState<Turn[]>([])
  const lastUserRef = useRef<string>("")
  const lastAsstRef = useRef<string>("")
  const turnIdRef = useRef<number>(0)

  // Three transition cases the flush handler covers, in each role:
  // (1) "" → non-empty            : new turn is starting; just track.
  // (2) prev → prev+more chunks   : continuation (current.startsWith(prev));
  //                                 keep extending the tracker, no flush.
  // (3) prev → "" OR prev → diff  : turn ended (final reset) or replaced
  //                                 by a new turn (pipeline POSTs replace
  //                                 the prior value). Flush prev, then
  //                                 start tracking current.
  const flushOnChange = useCallback(
    (role: "user" | "assistant", lastRef: React.MutableRefObject<string>, current: string) => {
      const prev = lastRef.current
      if (current === prev) return
      if (current && prev && current.startsWith(prev)) {
        lastRef.current = current
        return
      }
      if (prev) {
        turnIdRef.current += 1
        const id = turnIdRef.current
        setTurns((t) => [...t, { role, text: prev, id }])
      }
      lastRef.current = current
    },
    [],
  )
  useEffect(() => { flushOnChange("user",      lastUserRef, voice.userText) },      [voice.userText, flushOnChange])
  useEffect(() => { flushOnChange("assistant", lastAsstRef, voice.assistantText) }, [voice.assistantText, flushOnChange])
  useEffect(() => {
    // Fresh session → fresh history.
    if (voice.state === "connecting") {
      setTurns([])
      lastUserRef.current = ""
      lastAsstRef.current = ""
    }
  }, [voice.state])

  // ─── Auto-scroll the conversation pane (scroll-aware) ──────────
  // Previously yanked to bottom on every chunk update which made the
  // pane "shake" any time the operator had scrolled up to re-read.
  // New behavior: snap to bottom only while the operator is AT (or
  // within 80 px of) the bottom. If they've scrolled up, leave the
  // viewport alone and surface a "Jump to latest" pill instead.
  const convoRef = useRef<HTMLDivElement | null>(null)
  const SCROLL_STICK_PX = 80
  const isAtBottomRef = useRef(true)
  const [pillVisible, setPillVisible] = useState(false)

  const onConvoScroll = useCallback(() => {
    const el = convoRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distFromBottom <= SCROLL_STICK_PX
    isAtBottomRef.current = atBottom
    if (atBottom && pillVisible) setPillVisible(false)
  }, [pillVisible])

  const scrollToLatest = useCallback((smooth = true) => {
    const el = convoRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" })
    isAtBottomRef.current = true
    setPillVisible(false)
  }, [])

  // On every turn / streaming-chunk update: snap to bottom IF the
  // operator is already there; otherwise reveal the pill.
  useEffect(() => {
    const el = convoRef.current
    if (!el) return
    if (isAtBottomRef.current) {
      el.scrollTop = el.scrollHeight
    } else {
      setPillVisible(true)
    }
  }, [turns, voice.userText, voice.assistantText])

  // Layout sizing
  const circlePx = isMobile ? 208 : 192
  const waveWidth = isMobile ? 280 : 320
  const isActive = voice.state !== "idle"
  const showDebugRail = debugMode  // gate; placement varies by isMobile below
  const twoColumn = !isMobile && debugMode
  // Piece F - history rail is desktop-only (collapse/hide on mobile)
  // AND now opt-in via the menu (default hidden). Visible regardless
  // of Debug Mode when the operator turns it on.
  const showHistoryRail = !isMobile && showHistory

  // ─── Conversation switch ─────────────────────────────────────────
  // Disconnect any live session, clear local turns, set the new id
  // (or null for a fresh chat). The next user tap starts a new session
  // that auths with the new conversation_id.
  const switchConversation = useCallback(async (cid: string | null) => {
    try { voiceRef.current.disconnect("conversation-switch") } catch { /* ignore */ }
    setConversationId(cid)
    setTurns([])
    lastUserRef.current = ""
    lastAsstRef.current = ""
    voice.clearVisual?.()
    if (cid) {
      // Load prior messages so the bubble pane shows the loaded thread
      // immediately. Uses the existing /v1/conversations/:id/messages
      // endpoint - no new server work.
      try {
        const token = localStorage.getItem("sandcastles_token")
        const resp = await fetch(`/v1/conversations/${cid}/messages`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        })
        if (resp.ok) {
          const data = await resp.json() as { messages?: Array<{ role: string; content: string; id?: string }> }
          if (Array.isArray(data.messages)) {
            const loaded: Turn[] = data.messages
              .filter((m) => m.role === "user" || m.role === "assistant" || m.role === "system")
              .map((m, i) => {
                // Parse system task envelopes so loaded threads show
                // task tiles in their original position.
                if (m.role === "system" && m.content.startsWith("{")) {
                  try {
                    const env = JSON.parse(m.content) as { type?: string; task_id?: string; summary?: string; format?: string; content?: string; model?: string }
                    if (env.type === "task_started" && env.task_id) {
                      return {
                        role: "system" as const,
                        text: env.summary ?? "",
                        id: -1000 - i,
                        task: { task_id: env.task_id, status: "planning" as const, summary: env.summary },
                      }
                    }
                    // Persisted visual artifact - re-render it in its original
                    // position so generated visuals survive a reopen.
                    if (env.type === "visual" && typeof env.content === "string" &&
                        (env.format === "html" || env.format === "markdown" || env.format === "svg")) {
                      return {
                        role: "system" as const,
                        text: "",
                        id: -1000 - i,
                        visual: { format: env.format, content: env.content, model: env.model },
                      }
                    }
                  } catch { /* fall through to plain system bubble */ }
                }
                return {
                  role: m.role as "user" | "assistant" | "system",
                  text: m.content,
                  id: -1000 - i,
                }
              })
            setTurns(loaded)
            // Reserve an id range below the live turnIdRef so
            // resumed turns + new live turns don't collide.
            turnIdRef.current = 0
          }
        }
      } catch { /* ignore - empty rail still works */ }
    }
  }, [voice])

  const startNewConversation = useCallback(() => {
    void switchConversation(null)
  }, [switchConversation])

  // Switching the voice (provider OR model) starts a FRESH chat: the
  // old thread was spoken with a different voice/brain, and continuing
  // it confuses both the operator and the resumed-context injection.
  // switchConversation(null) already disconnects any live session and
  // clears turns; the next tap connects under the new voice.
  const prevVoiceKeyRef = useRef(`${provider}|${voiceModel}`)
  useEffect(() => {
    const key = `${provider}|${voiceModel}`
    if (prevVoiceKeyRef.current === key) return
    prevVoiceKeyRef.current = key
    void switchConversation(null)
  }, [provider, voiceModel, switchConversation])

  // ─── Live narration side-channel TTS queue (Piece Live-Narrate) ──
  // Server broadcasts {type:"narrate", text, priority} frames. We
  // speak them via window.speechSynthesis (Web Speech) - independent
  // of the active voice path's TTS so it CANNOT break the realtime
  // SDKs' audio mixing. Three rules:
  //   - never speak while the user is currently speaking (mic RMS
  //     above the existing barge-in threshold) - defer + retry
  //   - never overlap two narrations (Web Speech's own queue handles
  //     this, but we still hold a single pending utterance ref so
  //     the chime doesn't intersect)
  //   - priority="high" can preempt a queued "normal" (rare in
  //     practice; today the broker rarely interleaves)
  const NARRATION_RMS_THRESHOLD = 0.06   // matches BARGE_RMS_THRESHOLD ish
  const NARRATION_RECHECK_MS = 500
  const narrationQueueRef = useRef<{ text: string; priority: "normal" | "high" }[]>([])
  const narrationTimerRef = useRef<number | null>(null)
  // Overlap guard (one-voice): mirrors the ACTIVE voice's speaking state
  // so any remaining narration (e.g. deep-task status) NEVER overlaps it.
  const activeSpeakingRef = useRef(false)
  useEffect(() => { activeSpeakingRef.current = voice.state === "speaking" }, [voice.state])

  const speakNow = useCallback((text: string) => {
    try {
      const u = new SpeechSynthesisUtterance(text)
      u.rate = 1.02
      u.volume = 0.85
      window.speechSynthesis.speak(u)
    } catch { /* non-critical */ }
  }, [])

  const tickNarrationQueue = useCallback(() => {
    if (narrationTimerRef.current !== null) {
      window.clearTimeout(narrationTimerRef.current)
      narrationTimerRef.current = null
    }
    const q = narrationQueueRef.current
    if (q.length === 0) return
    // Mic-RMS gate: don't talk over the operator.
    const rms = voice.levelsRef.current?.levels?.micRms ?? 0
    if (rms > NARRATION_RMS_THRESHOLD) {
      narrationTimerRef.current = window.setTimeout(tickNarrationQueue, NARRATION_RECHECK_MS)
      return
    }
    // Active-voice gate (one-voice rule): NEVER speak a narration while
    // the active voice is mid-utterance - gate on its speaking STATE and
    // its live playback level (covers ElevenLabs / Pocket / realtime /
    // pipeline TTS), not just mic RMS.
    const playback = voice.levelsRef.current?.levels?.playbackLevel ?? 0
    if (activeSpeakingRef.current || playback > 0.02) {
      narrationTimerRef.current = window.setTimeout(tickNarrationQueue, NARRATION_RECHECK_MS)
      return
    }
    // Web Speech is also a busy resource; if it's still speaking the
    // last utterance, defer so we don't pile up.
    if (typeof window !== "undefined" && window.speechSynthesis && window.speechSynthesis.speaking) {
      narrationTimerRef.current = window.setTimeout(tickNarrationQueue, NARRATION_RECHECK_MS)
      return
    }
    const next = q.shift()
    if (!next) return
    speakNow(next.text)
    // Pump the next item shortly after; speechSynthesis.speaking
    // becomes true synchronously after speak().
    narrationTimerRef.current = window.setTimeout(tickNarrationQueue, NARRATION_RECHECK_MS)
  }, [speakNow, voice.levelsRef])

  const enqueueNarration = useCallback((text: string, priority: "normal" | "high") => {
    if (!text) return
    const q = narrationQueueRef.current
    if (priority === "high") {
      // High-priority jumps the queue (still waits for the current
      // utterance to finish - we don't yank speechSynthesis.cancel()
      // because that would clobber a regular voice reply).
      q.unshift({ text, priority })
    } else {
      // Drop stale normals if we're piling up (broker shouldn't ever
      // do this, but be defensive).
      if (q.filter((n) => n.priority === "normal").length >= 3) return
      q.push({ text, priority })
    }
    tickNarrationQueue()
  }, [tickNarrationQueue])

  // Cancel pending narrations on disconnect / unmount so an old item
  // doesn't fire mid-fresh-session.
  useEffect(() => () => {
    if (narrationTimerRef.current !== null) window.clearTimeout(narrationTimerRef.current)
    narrationQueueRef.current = []
    try { window.speechSynthesis.cancel() } catch { /* ignore */ }
  }, [])

  // Provider switch - silence the narration side-channel too. The
  // outgoing voice hook's own teardown (useSandyProvider) closes its
  // WS / mic / audio, but the Web-Speech narration channel lives here
  // at the overlay level, so cancel it explicitly on any provider
  // change so a half-spoken narration from the old voice doesn't
  // carry into the new (idle) selection.
  const prevProviderForNarrationRef = useRef(provider)
  useEffect(() => {
    if (prevProviderForNarrationRef.current === provider) return
    prevProviderForNarrationRef.current = provider
    if (narrationTimerRef.current !== null) {
      window.clearTimeout(narrationTimerRef.current)
      narrationTimerRef.current = null
    }
    narrationQueueRef.current = []
    try { window.speechSynthesis.cancel() } catch { /* ignore */ }
  }, [provider])

  // ─── Deep-task WS subscription (Piece E Phase 2) ─────────────────
  // Listens on the dashboard's main /ws for task_complete / task_failed
  // events emitted by lib/executor.ts. When a frame arrives for a task
  // we know about (one we fired from this overlay, OR one already
  // showing in the bubble pane via the loaded thread), upgrade its
  // tile in place + play the soft completion chime + speak a brief
  // notice. Voice does NOT auto-approve - approval banners surface
  // through the existing dashboard UI.
  useEffect(() => {
    // Token is OPTIONAL: with the login PIN disabled there is no token in
    // storage and the server auths /ws connections on arrival.
    const token = localStorage.getItem("sandcastles_token")
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
    const url = `${protocol}//${window.location.host}/ws`
    let closed = false
    let ws: WebSocket | null = null
    const connect = () => {
      if (closed) return
      ws = new WebSocket(url)
      ws.onopen = () => { if (token) ws?.send(JSON.stringify({ type: "auth", token })) }
      ws.onmessage = (ev) => {
        let msg: { type?: string; task_id?: string; data?: Record<string, unknown> }
        try { msg = JSON.parse(ev.data) } catch { return }
        if (!msg || typeof msg !== "object") return
        if (msg.type === "task_complete" && typeof msg.task_id === "string") {
          const tid = msg.task_id
          const preview = String((msg.data as { result_preview?: string } | undefined)?.result_preview ?? "")
          const existing = taskTilesRef.current.get(tid)
          if (existing) {
            // Upgrade the existing planning tile in-place.
            const upgraded: Turn = {
              ...existing,
              task: { ...(existing.task ?? { task_id: tid, status: "planning" }), status: "completed", result_preview: preview },
            }
            taskTilesRef.current.set(tid, upgraded)
            setTurns((prev) => prev.map((t) => (t.task?.task_id === tid ? upgraded : t)))
          } else {
            // We don't have a tile for this task locally (loaded from a
            // different conversation, or this Sandy was just opened
            // mid-completion). Append a fresh completion tile only if
            // it belongs to OUR current conversation context - every
            // other dashboard tab already handles its own task UI.
            // Without a conversation_id in the event we can't reliably
            // filter; check the task's conversation via /v1/tasks/:id.
            void (async () => {
              try {
                const r = await fetch(`/v1/tasks/${tid}`, {
                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                })
                if (!r.ok) return
                const t = await r.json() as { conversation_id?: string; status?: string; result?: string; approval_pending?: { id: string; tier: number; summary: string } | null }
                if (t.conversation_id && t.conversation_id === conversationId) {
                  const tile: Turn = {
                    role: "system",
                    text: preview || (t.result ?? "").slice(0, 200),
                    id: -3_000_000 - taskTilesRef.current.size,
                    task: {
                      task_id: tid,
                      status: "completed",
                      result_preview: preview || (t.result ?? "").slice(0, 1500),
                      requires_approval: Boolean(t.approval_pending),
                    },
                  }
                  taskTilesRef.current.set(tid, tile)
                  setTurns((prev) => [...prev, tile])
                }
              } catch { /* network blip; skip */ }
            })()
          }
          // Soft completion chime + bump history rail.
          playTaskCompleteChime()
          setHistoryRefreshTick((t) => t + 1)
          setTaskRefresh((n) => n + 1)
          return
        }
        if (msg.type === "task_failed" && typeof msg.task_id === "string") {
          const tid = msg.task_id
          const error = String((msg.data as { error?: string } | undefined)?.error ?? "Task failed")
          const existing = taskTilesRef.current.get(tid)
          if (existing) {
            const upgraded: Turn = {
              ...existing,
              task: { ...(existing.task ?? { task_id: tid, status: "planning" }), status: "failed", error },
            }
            taskTilesRef.current.set(tid, upgraded)
            setTurns((prev) => prev.map((t) => (t.task?.task_id === tid ? upgraded : t)))
            playTaskCompleteChime()
            setHistoryRefreshTick((tt) => tt + 1)
          }
          return
        }
        // ── Piece Live-Narrate: server-pushed narrations ─────────
        // {type:"narrate", task_id, data:{text, priority, conversation_id?}}
        // Side-channel TTS via Web Speech (independent of the active
        // voice path's TTS - never interferes with realtime SDKs).
        // Filter by conversation_id when present so a narration for a
        // different conversation doesn't spill into this overlay.
        if (msg.type === "narrate" && msg.data && typeof msg.data === "object") {
          const d = msg.data as { text?: string; priority?: string; conversation_id?: string }
          const text = typeof d.text === "string" ? d.text.trim() : ""
          if (!text) return
          if (d.conversation_id && conversationId && d.conversation_id !== conversationId) return
          const priority = d.priority === "high" ? "high" : "normal"
          enqueueNarration(text, priority)
          // Also append an italic system-narration line to the bubbles
          // so the operator sees a written transcript of what was
          // spoken.
          const narrId = -4_000_000 - Math.floor(Math.random() * 1_000_000)
          setTurns((prev) => [...prev, {
            role: "system",
            text,
            id: narrId,
            narration: priority === "high" ? "high" : "normal",
          }])
          setHistoryRefreshTick((t) => t + 1)
          return
        }
      }
      ws.onclose = () => { if (!closed) setTimeout(connect, 2000) }
      ws.onerror = () => { /* handled by onclose */ }
    }
    connect()
    return () => { closed = true; ws?.close() }
  }, [conversationId])

  // ─── Gesture handling (tap vs hold) ─────────────────────────────
  //
  // Press timer ~300 ms disambiguates quick TAP from sustained HOLD.
  // Behavior matrix:
  //   IDLE  + TAP  → connect (start session)
  //   IDLE  + HOLD → connect on pointerdown, enter hold-mode at 300 ms,
  //                  release flushes accumulated speech to the brain
  //   ACTIVE + TAP  → disconnect("user-tap")
  //   ACTIVE + HOLD → enter hold-mode at 300 ms, release flushes
  //                   accumulated turn (does NOT stop session)
  //
  // The button uses pointer events + setPointerCapture so a hold that
  // drifts slightly off the circle still gets its pointerup delivered.
  // pointercancel and pointerleave are both treated as release.
  const HOLD_THRESHOLD_MS = 300
  const pressTimerRef = useRef<number | null>(null)
  const wasActiveOnDownRef = useRef(false)
  const pointerIdRef = useRef<number | null>(null)
  const isHoldingRef = useRef(false)
  const [isHolding, setIsHolding] = useState(false)

  // ─── Mute-mic ────────────────────────────────────────────────────
  // Per-session ephemeral state - resets to unmuted whenever a new
  // session begins (state → "connecting"). The voice hooks gate
  // mic input client-side; the WS / SR / playback stay alive while
  // muted so Sandy can still finish her current reply.
  const [muted, setMuted] = useState(false)
  useEffect(() => {
    if (voice.state === "connecting") setMuted(false)
  }, [voice.state])
  const onToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev
      voiceRef.current.setMuted?.(next)
      return next
    })
  }, [])

  const clearPressTimer = useCallback(() => {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current)
      pressTimerRef.current = null
    }
  }, [])

  const onCirclePointerDown = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    // Primary button only (left mouse / first touch / pen tip).
    if (e.button !== undefined && e.button !== 0) return
    // Ignore additional pointers while one is already tracked (prevents
    // a second touch from stealing the gesture and stranding state).
    if (pointerIdRef.current !== null) return
    pointerIdRef.current = e.pointerId
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId) } catch { /* ignore */ }

    const wasActive = isActive
    wasActiveOnDownRef.current = wasActive
    console.log("sandy: pointerdown", { wasActive, provider })

    // Start the session on pointerdown from idle. Mic prompt + WS open
    // happens immediately - quick-tap-from-idle keeps the session;
    // hold-from-idle enters hold-mode at the timer fire and the
    // pipeline's holdingRef is already true by the time the SR
    // produces its first final.
    if (!wasActive) {
      const v = voiceRef.current
      void v.connect(provider === "gemini-live" ? { model: voiceModel } : undefined)
    }

    clearPressTimer()
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = null
      // Pointer still down? Promote to HOLD.
      if (pointerIdRef.current === null) return
      isHoldingRef.current = true
      setIsHolding(true)
      const v = voiceRef.current
      v.setHolding?.(true)
    }, HOLD_THRESHOLD_MS)
  }, [clearPressTimer, isActive, provider, voiceModel])

  const onCirclePointerUp = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    if (pointerIdRef.current !== e.pointerId) return
    pointerIdRef.current = null
    clearPressTimer()
    try { (e.currentTarget as Element).releasePointerCapture(e.pointerId) } catch { /* ignore */ }

    if (isHoldingRef.current) {
      // Hold release: flush accumulated turn. Do NOT disconnect.
      isHoldingRef.current = false
      setIsHolding(false)
      const v = voiceRef.current
      v.setHolding?.(false)
      console.log("sandy: hold release (flush)")
      return
    }
    // Quick tap path.
    if (wasActiveOnDownRef.current) {
      const v = voiceRef.current
      console.log("sandy: quick tap on active → stop", { state: v.state, provider })
      v.disconnect("user-tap")
      return
    }
    // Quick tap on idle: connect() already fired on pointerdown.
    console.log("sandy: quick tap on idle → start (already firing)")
  }, [clearPressTimer])

  const onCirclePointerCancel = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    // System cancelled the gesture (scroll started, tab lost focus, …).
    // Treat like a release: never strand the user in hold-mode.
    if (pointerIdRef.current !== e.pointerId) return
    pointerIdRef.current = null
    clearPressTimer()
    if (isHoldingRef.current) {
      isHoldingRef.current = false
      setIsHolding(false)
      const v = voiceRef.current
      v.setHolding?.(false)
    }
    // No disconnect here - a cancelled gesture is not a stop signal.
  }, [clearPressTimer])

  // Cleanup pending press timer on unmount so a tab-close mid-press
  // doesn't fire a stray callback against a torn-down React tree.
  useEffect(() => () => clearPressTimer(), [clearPressTimer])

  const stateLabel: Record<typeof voice.state, string> = {
    idle: "Tap to talk",
    connecting: "Connecting…",
    listening: "Listening",
    thinking: "Thinking…",
    speaking: "Speaking",
    error: voice.error ?? "Error",
  }

  const onTestGreeting = useCallback(async () => {
    const v = voiceRef.current
    if (v.state === "idle") {
      await v.connect(provider === "gemini-live" ? { model: voiceModel } : undefined)
    }
    for (let i = 0; i < 30; i++) {
      if (voiceRef.current.state !== "idle" && voiceRef.current.state !== "connecting") break
      await new Promise((r) => setTimeout(r, 100))
    }
    voiceRef.current.sendText("Hi! Sandy here - testing audio output.")
  }, [provider, voiceModel])

  // Live partial bubbles - render the in-flight chunks so the operator
  // sees their utterance + Sandy's reply forming in real time, then
  // they get committed to `turns` on the next final transition.
  const livePartials = useMemo(() => {
    const out: Turn[] = []
    if (voice.userText) out.push({ role: "user", text: voice.userText, id: -1 })
    if (voice.assistantText) out.push({ role: "assistant", text: voice.assistantText, id: -2 })
    return out
  }, [voice.userText, voice.assistantText])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Sandy"
      style={{
        ["--sandy-glow" as string]: tokens.glow,
        ["--sandy-core" as string]: tokens.core,
        ["--sandy-ring" as string]: tokens.ring,
        ["--sandy-accent" as string]: tokens.accent,
      }}
      className="fixed inset-0 z-50 min-h-dvh flex flex-col bg-sc-bg pl-safe pr-safe"
    >
      {/* Header bar - always full width across all columns */}
      <div className="flex items-center justify-between px-4 py-3 pt-safe shrink-0 border-b border-sc-border/60">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setMenuOpen(true)}
            aria-label="Sandy menu"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Menu"
            className="w-10 h-10 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover transition-colors"
          >
            <Menu size={20} />
          </button>
        </div>
        <div className="text-xs sm:text-[10px] uppercase tracking-wide text-sc-meta">
          Sandy · {provider}
          {debugMode ? <span className="ml-2 text-[var(--sandy-accent)]">· debug</span> : null}
        </div>
        <div className="flex items-center gap-1">
          {/* Pending approvals - Sandy narrates "N approvals pending in
              the dashboard", but the overlay hides the dashboard's own
              banners; this bell surfaces + resolves them in place. */}
          <SandyApprovalsBell />
          <button
            type="button"
            onClick={() => { voiceRef.current.disconnect("close-x"); onClose() }}
            aria-label="Close Sandy"
            title="Close"
            className="w-10 h-10 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover transition-colors"
          >
            <X size={20} />
          </button>
        </div>
      </div>

      {/* BODY - desktop: 2- or 3-column flex-row (history | convo | debug?).
                  mobile: single flex-col (history rail hidden). */}
      <div className={`flex-1 flex ${!isMobile ? "flex-row" : "flex-col"} overflow-hidden min-h-0`}>

        {/* LEFTMOST - chat-history rail (desktop only). */}
        {showHistoryRail ? (
          <ChatHistoryRail
            activeId={conversationId}
            refreshTick={historyRefreshTick}
            onPick={(cid) => void switchConversation(cid)}
            onNewChat={startNewConversation}
          />
        ) : null}

        {/* CENTER - conversation column (always present). border-r only
            when the debug rail sits to its right (twoColumn); otherwise
            no stray edge line when history + debug rails are both off. */}
        <div className={`flex-1 ${!isMobile ? "min-w-0" : ""} ${twoColumn ? "border-r border-sc-border/60" : ""} flex flex-col overflow-hidden min-h-0`}>
          {/* Top region: circle + state. Doesn't scroll. */}
          <div className="flex flex-col items-center pt-4 px-4 gap-2 shrink-0">
            {/* The circle is the ONLY click target. SandyCircle's SVG
                and every child paint pointer-events:none, and the
                stop / hold glyph overlay below is wrapped in a
                pointer-events:none div so it can never steal a tap
                from the button. Gestures handled via pointer events
                so TAP and HOLD can be disambiguated by press duration. */}
            <button
              type="button"
              onPointerDown={onCirclePointerDown}
              onPointerUp={onCirclePointerUp}
              onPointerCancel={onCirclePointerCancel}
              aria-label={
                isHolding
                  ? "Holding: release to send"
                  : isActive
                    ? "Stop Sandy voice session (or hold to keep listening)"
                    : "Start Sandy voice session"
              }
              aria-pressed={isActive}
              title={
                isHolding
                  ? "Release to send"
                  : isActive
                    ? "Tap to stop · hold to keep listening"
                    : "Tap to talk · hold to ramble"
              }
              className="relative rounded-full transition-transform active:scale-95 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0a0a]"
              style={{
                width: circlePx,
                height: circlePx,
                boxShadow: isHolding
                  ? `0 0 40px 8px ${tokens.glow}99`
                  : isActive
                    ? `0 0 28px 4px ${tokens.glow}66`
                    : `0 0 12px 2px ${tokens.glow}33`,
                // While holding, switch the touch behavior to "none"
                // so iOS Safari doesn't fire a context menu on a long
                // press of the button.
                touchAction: "none",
                // Make sure the system doesn't treat the long press
                // as a text-selection gesture.
                userSelect: "none",
                WebkitUserSelect: "none",
                WebkitTouchCallout: "none",
              }}
            >
              <SandyCircle state={voice.state} levelsRef={voice.levelsRef} tokens={tokens} size={circlePx} variant={circleStyle} />
              {/* Affordance glyph - varies by gesture mode.
                  Hold mode  → Mic icon, brighter accent border.
                  Active+tap → Square stop glyph (existing affordance).
                  Idle       → no overlay (circle is the start target). */}
              {isActive ? (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 flex items-center justify-center"
                  style={{ pointerEvents: "none" }}
                >
                  <div
                    className="flex items-center justify-center rounded-full"
                    style={{
                      width: Math.round(circlePx * (isHolding ? 0.34 : 0.28)),
                      height: Math.round(circlePx * (isHolding ? 0.34 : 0.28)),
                      background: isHolding
                        ? "rgba(10, 10, 10, 0.70)"
                        : "rgba(10, 10, 10, 0.55)",
                      border: `${isHolding ? 2 : 1}px solid var(--sandy-accent)`,
                      color: "var(--sandy-accent)",
                      transition: "all 120ms ease-out",
                    }}
                  >
                    {isHolding ? (
                      <Mic
                        size={Math.round(circlePx * 0.16)}
                        strokeWidth={2.25}
                      />
                    ) : (
                      <Square
                        size={Math.round(circlePx * 0.14)}
                        strokeWidth={2.5}
                        fill="currentColor"
                      />
                    )}
                  </div>
                </div>
              ) : null}
            </button>

            <SandyInputWave levelsRef={voice.levelsRef} tokens={tokens} width={waveWidth} />

            <div className="text-lg sm:text-sm text-sc-muted" aria-live="polite">{stateLabel[voice.state]}</div>
            {/* Smart-Sandy thinking subtitle. When the turn is in the
                "thinking" state (router classified the turn + we're
                waiting on the LLM / tool loop) show a faint cue so the
                operator knows the silence is intentional. Smart turns
                can take 5-15 s depending on tool rounds; the hint
                avoids the "did it freeze?" reaction. */}
            {voice.state === "thinking" ? (
              <div className="text-xs sm:text-[10px] text-sc-dim italic tracking-wide"
                   aria-live="polite">
                Working on it - this may take a few seconds
              </div>
            ) : null}
            {/* Parallel-visual progress (realtime providers): the
                session stays "listening" while the smart loop builds
                a visual in background, so this bar is the operator's
                only signal that work is happening. Streams per-tool
                labels ("Finding photos…") off visual_layer frames. */}
            <SandyThinkingBar status={voice.visualLayerStatus} verbose={showThinking} />
            {/* Gesture hint under the state label.
                  Holding → "Hold to keep listening - release to send"
                  Active  → "Tap circle to stop"
                  Idle    → no caption (state label already reads "Tap to talk") */}
            {isHolding ? (
              <div className="text-[10px] uppercase tracking-wide text-[var(--sandy-accent)]"
                   aria-live="polite">
                Hold to keep listening - release to send
              </div>
            ) : isActive ? (
              <div className="text-[10px] uppercase tracking-wide text-[var(--sandy-accent)]"
                   aria-hidden="true">
                Tap circle to stop
              </div>
            ) : null}

            {/* Mute toggle - shown only while a session is active.
                Clicking flips the per-session mute flag and calls the
                voice hook's setMuted (pipeline pauses SR; realtime
                gates outgoing PCM). The session stays connected; Sandy
                can still talk. Reset to unmuted on the next session
                start (state → connecting). */}
            {isActive ? (
              <button
                type="button"
                onClick={onToggleMute}
                role="switch"
                aria-checked={muted}
                aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                title={muted ? "Mic muted - click to unmute" : "Mute mic (session stays alive)"}
                className={`mt-1 px-2.5 py-1 rounded-full text-[11px] flex items-center gap-1.5 border transition-colors ${
                  muted
                    ? "border-rose-500/70 text-rose-200 bg-rose-950/40 hover:bg-rose-900/50"
                    : "border-sc-border-strong text-sc-muted bg-sc-bg-raised/40 hover:bg-sc-hover hover:text-white"
                }`}
              >
                {muted ? <MicOff size={12} /> : <Mic size={12} />}
                <span className="tracking-wide">{muted ? "MIC MUTED" : "Mute mic"}</span>
              </button>
            ) : null}

            {voice.error ? (
              <div
                role="alert"
                className="text-sm sm:text-xs text-sc-error bg-sc-error/10 border border-sc-error/40 rounded-md px-3 py-2 max-w-md text-center"
                style={{ pointerEvents: "auto" }}
              >
                {voice.error}
              </div>
            ) : null}

            {/* Visual artifact (sandboxed). Capped width so it never
                blows out the column on a wide window; sits between
                the circle and the bubble thread. */}
            <div className="w-full max-w-5xl">
              {visualStyle === "standardized" ? (
                <SandyArtifactPanel
                  visual={voice.visual}
                  intent={showModelInfo ? voice.intent : null}
                  onDismiss={voice.clearVisual}
                  meta={showModelInfo ? voice.visualMeta : null}
                />
              ) : null}
            </div>
          </div>

          {/* Bottom region: chat bubbles (scrollable, fills remaining
              vertical space). Hidden when "Show Transcript" toggle is
              off (the menu's existing knob) so a clean tap-to-talk
              mode stays accessible. */}
          {showTranscript ? (
            <div className="flex-1 min-h-0 relative">
              <div
                ref={convoRef}
                onScroll={onConvoScroll}
                aria-live="polite"
                aria-atomic="false"
                className="absolute inset-0 overflow-y-auto px-4 pt-3 pb-safe space-y-3"
                style={{ pointerEvents: "auto" }}
              >
                {turns.length === 0 && livePartials.length === 0 ? (
                  <div className="text-center text-sc-meta text-base sm:text-xs mt-6">
                    {isActive ? "Listening…" : "Tap the circle to start a conversation."}
                  </div>
                ) : null}
                {turns.map((t) => {
                  if (t.task) return <TaskTile key={t.id} task={t.task} />
                  if (t.narration) return <NarrationLine key={t.id} text={t.text} priority={t.narration} />
                  if (t.visual) return (
                    <div key={t.id} className="w-full max-w-5xl mx-auto">
                      <SandyArtifactPanel visual={t.visual} meta={showModelInfo && t.visual.model ? { model: t.visual.model } : null} />
                    </div>
                  )
                  if (t.role === "system") return null  // unknown system row - skip
                  return <ChatBubble key={t.id} role={t.role} text={t.text} />
                })}
                {livePartials.map((t) => (
                  <ChatBubble key={t.id} role={t.role} text={t.text} pending />
                ))}
              </div>
              {/* Jump-to-latest pill: appears when the operator has
                  scrolled up AND new content has arrived. Click to
                  snap back to bottom + re-enable auto-scroll. */}
              {pillVisible ? (
                <button
                  type="button"
                  onClick={() => scrollToLatest(true)}
                  aria-label="Jump to latest messages"
                  className="absolute left-1/2 -translate-x-1/2 bottom-3 px-3 py-1.5 rounded-full text-[11px] uppercase tracking-wide
                             border border-[var(--sandy-accent)]/60 bg-sc-bg-raised/90 text-[var(--sandy-accent)]
                             shadow-lg hover:bg-[var(--sandy-accent)]/15 transition-colors"
                  style={{ pointerEvents: "auto" }}
                >
                  ↓ Jump to latest
                </button>
              ) : null}
            </div>
          ) : (
            <div className="flex-1" />
          )}
        </div>

        {/* RIGHT - debug rail (desktop + debug ON only) */}
        {twoColumn ? (
          <DebugRail voice={voice} />
        ) : null}
      </div>

      {/* Mobile debug: stack the rail BELOW the conversation area so
          the operator can scroll into it. Single column always on
          mobile per the goal's responsive rule. */}
      {showDebugRail && !twoColumn ? (
        <div className="border-t border-sc-border max-h-[55vh] overflow-y-auto">
          <DebugRail voice={voice} compact />
        </div>
      ) : null}

      {/* Blended visual presentation (non-standardized) - a majority-
          screen, edge-feathered overlay. z-40: above body content, below
          the wave (z-55) so the wave reveals INTO it, and below the menu. */}
      {visualStyle !== "standardized" && voice.visual ? (
        <SandyArtifactStage
          visual={voice.visual}
          meta={showModelInfo ? voice.visualMeta : null}
          intent={showModelInfo ? voice.intent : null}
          style={visualStyle as Exclude<SandyVisualStyle, "standardized">}
          tokens={tokens}
          onDismiss={voice.clearVisual}
        />
      ) : null}

      {/* Full-screen wave reveal - covers the whole overlay (z-55: above
          the body content, below the menu z-60). pointer-events:none;
          keyed so it remounts + replays per distinct artifact;
          self-unmounts via onDone. Not mounted under reduced-motion. */}
      {waveActive ? (
        <SandyWaveReveal
          key={waveKey}
          onDone={() => setWaveActive(false)}
          speed={waveSpeed}
          color={waveColor || undefined}
        />
      ) : null}

      <SandyMenu
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        debugMode={debugMode}
        onToggleDebugMode={() => setDebugMode((p) => !p)}
        showTranscript={showTranscript}
        onToggleShowTranscript={() => setShowTranscript((p) => !p)}
        readyChime={readyChime}
        onToggleReadyChime={() => setReadyChime((p) => !p)}
        showHistory={showHistory}
        onToggleShowHistory={() => setShowHistory((p) => !p)}
        waveSound={waveSound}
        onToggleWaveSound={() => setWaveSound((p) => !p)}
        showModelInfo={showModelInfo}
        onToggleShowModelInfo={() => setShowModelInfo((p) => !p)}
        showThinking={showThinking}
        onToggleShowThinking={() => setShowThinking((p) => !p)}
        personaId={personaId}
        customPersonas={customPersonas}
        onSelectPersona={selectPersona}
        onCreateCustomPersona={createCustomPersona}
        onUpdateCustomPersona={updateCustomPersona}
        onDeleteCustomPersona={deleteCustomPersona}
        waveSpeed={waveSpeed}
        onSetWaveSpeed={(s) => setWaveSpeedState(Math.min(3, Math.max(0.25, s)))}
        waveColor={waveColor}
        onSetWaveColor={setWaveColorState}
        onPreviewWave={previewWave}
        provider={provider}
        onSetProvider={setProvider}
        models={models}
        voice={currentVoice}
        onSetVoice={setVoice}
        voiceSpeed={voiceSpeed}
        onSetVoiceSpeed={(s) => setVoiceSpeedState(Math.min(2, Math.max(0.5, s)))}
        voiceModel={voiceModel}
        onSetVoiceModel={setVoiceModel}
        visualModel={visualModel}
        onSetVisualModel={setVisualModel}
        voiceEffort={voiceEffort}
        onSetVoiceEffort={setVoiceEffort}
        onTestGreeting={onTestGreeting}
        theme={theme}
        onSetTheme={setTheme}
        onExit={() => { voiceRef.current.disconnect("exit-menu"); onClose() }}
      />
    </div>
  )
}

// ─── Chat bubble ──────────────────────────────────────────────────────
//
// User turns: right-aligned, accent-tinted. Sandy theme tokens
// (var(--sandy-accent)) drive the user color so gold/blue themes
// flow through without component-level branching.
//
// Assistant turns: left-aligned, neutral charcoal. White text reads
// against the dashboard's near-black background.

function ChatBubble({ role, text, pending }: { role: "user" | "assistant" | "system"; text: string; pending?: boolean }) {
  const isUser = role === "user"
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"} w-full`}>
      <div
        className={[
          "max-w-[85%] sm:max-w-[80%] px-3.5 py-2.5 text-[16px] sm:text-[13.5px] leading-relaxed rounded-2xl",
          isUser
            ? "rounded-br-sm text-white border bg-[var(--sandy-accent)]/12 border-[var(--sandy-accent)]/30"
            : "rounded-bl-sm text-sc-text-bright bg-sc-surface border border-sc-border",
          pending ? "opacity-70" : "",
        ].join(" ")}
        style={isUser ? { backgroundColor: "color-mix(in srgb, var(--sandy-accent) 12%, transparent)" } : undefined}
      >
        <div className="text-[9px] uppercase tracking-wide mb-0.5"
             style={{ color: isUser ? "var(--sandy-accent)" : "#71717a" }}>
          {isUser ? "You" : "Sandy"}{pending ? " · …" : ""}
        </div>
        <div className="whitespace-pre-wrap break-words">{text}</div>
      </div>
    </div>
  )
}

// ─── Debug rail (right column on desktop, stacked bottom on mobile) ───
//
// Hosts the dev-only Thinking panel + the persistent SandyDebugHUD
// (sticky telemetry + scrolling event log + Copy debug log). On
// desktop this lives in a fixed-width sidebar; on mobile it stacks
// below the conversation and is scrollable up to ~55vh.

function DebugRail({ voice, compact }: { voice: ReturnType<typeof useSandyProvider>; compact?: boolean }) {
  return (
    <aside
      role="region"
      aria-label="Sandy debug rail"
      className={[
        "flex flex-col gap-3 p-3 overflow-y-auto",
        compact ? "" : "w-[440px] lg:w-[480px] xl:w-[520px] shrink-0",
        "bg-sc-bg",
      ].join(" ")}
      style={{ pointerEvents: "auto" }}
    >
      {/* Thinking panel - dev-only signal of how the model is
          structuring its reply (or "no thinking exposed" label). */}
      <div
        role="region"
        aria-label="Sandy thinking (dev)"
        className="rounded-lg border border-sc-border bg-sc-bg-raised/90 p-3 text-xs text-sc-text-secondary font-mono"
      >
        <div className="flex items-center justify-between mb-1">
          <span className="text-sc-muted uppercase tracking-wide text-[10px]">Thinking (dev-only)</span>
          <span className="text-[10px] text-sc-meta">
            {voice.thinking ? (voice.thinking.exposed ? "exposed" : "label only") : "-"}
          </span>
        </div>
        {voice.thinking ? (
          <>
            <div className="text-[10px] text-sc-dim">source: {voice.thinking.source}</div>
            <div className={`mt-1 whitespace-pre-wrap break-words ${voice.thinking.exposed ? "text-white" : "text-sc-muted italic"}`}>
              {voice.thinking.text}
            </div>
          </>
        ) : (
          <div className="text-sc-meta italic">no thinking received yet - connect a session to see status</div>
        )}
      </div>

      {/* Sticky HUD - fields + scrolling event log + Copy button. */}
      <SandyDebugHUD
        state={voice.state}
        levelsRef={voice.levelsRef}
        telemetryRef={voice.telemetryRef}
        eventsRef={voice.eventsRef}
        visualLayerStatus={voice.visualLayerStatus}
        visualMeta={voice.visualMeta}
      />
    </aside>
  )
}

// ─── Task tile (Piece E Phase 2 - deep-task lifecycle) ──────────────
//
// Visual marker for a deep-task fired from a Sandy voice turn. Three
// states: planning (just kicked off), completed (WS task_complete
// arrived), failed (WS task_failed arrived). When `requires_approval`
// is set we surface a small banner pointing the operator at the
// existing approval banner in the dashboard - Sandy does NOT
// auto-approve.

function TaskTile({ task }: { task: NonNullable<Turn["task"]> }) {
  const [expanded, setExpanded] = useState(false)
  const status = task.status
  const planning = status === "planning"
  const completed = status === "completed"
  const failed = status === "failed"
  const accent =
    failed ? "border-rose-500/60 bg-rose-950/30 text-rose-100" :
    completed ? "border-[var(--sandy-accent)]/50 bg-[var(--sandy-accent)]/10 text-white" :
    "border-sc-border-strong bg-sc-row text-sc-text-secondary"
  const label = failed ? "Task failed" : completed ? "Task complete" : "Task started"
  const detail = failed ? task.error : (task.result_preview ?? task.summary ?? "")
  const truncated = detail && detail.length > 240 && !expanded ? detail.slice(0, 240) + "…" : detail

  return (
    <div className={`w-full max-w-[88%] mx-auto my-2 rounded-lg border px-3 py-2 text-[14px] sm:text-[12.5px] ${accent}`}
         role="region"
         aria-label={`${label}: ${task.summary ?? ""}`}>
      <div className="flex items-center justify-between mb-1">
        <span className="text-[10px] uppercase tracking-wider font-mono opacity-80 inline-flex items-center gap-1">
          {planning ? <Hourglass size={11} /> : completed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
          {label}
        </span>
        <span className="text-[9px] opacity-50 font-mono">
          {task.task_id.slice(0, 8)}…
        </span>
      </div>
      {task.summary ? (
        <div className="text-[13px] sm:text-[11px] opacity-70 mb-1 line-clamp-2">{task.summary}</div>
      ) : null}
      {truncated ? (
        <div className="text-[14px] sm:text-[12px] whitespace-pre-wrap break-words">
          {truncated}
        </div>
      ) : planning ? (
        <div className="text-[13px] sm:text-[11px] italic opacity-60">
          Sandy handed this to the orchestrator - you'll see results here when it's done.
        </div>
      ) : null}
      {detail && detail.length > 240 ? (
        <button
          type="button"
          onClick={() => setExpanded((p) => !p)}
          className="mt-1 text-[10px] uppercase tracking-wide opacity-70 hover:opacity-100"
        >
          {expanded ? "Show less" : "Show full result"}
        </button>
      ) : null}
      {task.requires_approval ? (
        <div className="mt-2 px-2 py-1 rounded border border-amber-500/60 bg-amber-950/40 text-[11px] text-amber-100 flex items-center gap-1.5">
          <AlertTriangle size={12} className="shrink-0" />
          Approval required - confirm in the dashboard's approval banner.
        </div>
      ) : null}
    </div>
  )
}

// ─── Narration line (Piece Live-Narrate) ────────────────────────────
//
// Italic, dim, centered system line for server-pushed task narrations
// ("Working on: research X", "Approval needed", "Done with the X").
// Distinct from chat bubbles + task tiles. high-priority narrations
// (completion / approval) get the accent border so the operator can
// scan the thread and pick them out.

function NarrationLine({ text, priority }: { text: string; priority: "normal" | "high" }) {
  const accent = priority === "high"
    ? "border-[var(--sandy-accent)]/60 text-[var(--sandy-accent)] bg-[var(--sandy-accent)]/10"
    : "border-sc-border text-sc-muted bg-sc-bg-raised/40"
  return (
    <div className={`w-full max-w-[88%] mx-auto my-1.5 px-3 py-1 rounded-md border italic text-[13.5px] sm:text-[11.5px] leading-relaxed text-center ${accent}`}
         role="status"
         aria-label="Sandy narration">
      {priority === "high" ? "✦ " : "… "}{text}
    </div>
  )
}

// ─── Chat history rail (Piece F - conversation memory) ───────────────
//
// Lists this dashboard's recent conversations (desktop only). Reuses
// the existing /v1/conversations endpoint - no new server work. Rows
// show the conversation title (server-truncates to 100 chars from the
// first user transcript) + a relative timestamp. Clicking a row
// switches the active conversation; "New chat" clears the id so the
// next turn starts a fresh row.

interface ConversationListItem {
  id: string
  title: string | null
  updated_at: string
  metadata?: Record<string, unknown> | null
  /** The voice model used (latest message's model_used), surfaced so the
   *  history rail shows which model produced each conversation. */
  voice_model?: string | null
}

function relativeTime(iso: string): string {
  const t = new Date(iso).getTime()
  if (!Number.isFinite(t)) return ""
  const secs = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (secs < 60) return `${secs}s ago`
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`
  if (secs < 86_400) return `${Math.round(secs / 3600)}h ago`
  return `${Math.round(secs / 86_400)}d ago`
}

function ChatHistoryRail({
  activeId, refreshTick, onPick, onNewChat,
}: {
  activeId: string | null
  refreshTick: number
  onPick: (cid: string) => void
  onNewChat: () => void
}) {
  const [list, setList] = useState<ConversationListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setError(null)
      try {
        const token = localStorage.getItem("sandcastles_token")
        const resp = await fetch("/v1/conversations?limit=40&source=voice", {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        })
        if (!resp.ok) {
          if (!cancelled) setError(`load failed: HTTP ${resp.status}`)
          return
        }
        const data = await resp.json() as { conversations?: ConversationListItem[] } | ConversationListItem[]
        const rows = Array.isArray(data) ? data : data.conversations ?? []
        if (!cancelled) setList(rows.slice(0, 40))
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [refreshTick])

  return (
    <aside
      role="region"
      aria-label="Sandy chat history"
      className="w-[260px] xl:w-[280px] shrink-0 border-r border-sc-border/60 bg-sc-bg flex flex-col overflow-hidden"
    >
      <div className="px-3 py-2 border-b border-sc-border/60 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-sc-dim">
          <History size={12} />
          Chat history
        </div>
        <button
          type="button"
          onClick={onNewChat}
          aria-label="Start a new conversation"
          title="New chat"
          className="px-2 py-1 rounded text-[10px] text-[var(--sandy-accent)] border border-[var(--sandy-accent)]/40 hover:bg-[var(--sandy-accent)]/10 flex items-center gap-1"
        >
          <MessageSquarePlus size={12} />
          New chat
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-1.5 py-1 space-y-0.5" style={{ pointerEvents: "auto" }}>
        {loading ? (
          <div className="text-[10px] text-sc-meta italic px-2 py-3">loading…</div>
        ) : error ? (
          <div className="text-[10px] text-sc-error px-2 py-3">{error}</div>
        ) : list.length === 0 ? (
          <div className="text-[10px] text-sc-meta italic px-2 py-3">
            No conversations yet. Tap the circle to start one.
          </div>
        ) : list.map((c) => {
          const active = c.id === activeId
          const title = (c.title && c.title.trim()) || "(untitled)"
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => onPick(c.id)}
              className={`w-full text-left px-2 py-1.5 rounded text-[12px] leading-snug transition-colors ${
                active
                  ? "bg-[var(--sandy-accent)]/15 border border-[var(--sandy-accent)]/40 text-white"
                  : "border border-transparent text-sc-text-secondary hover:bg-sc-hover"
              }`}
              title={title}
            >
              <div className="line-clamp-2 break-words">{title}</div>
              <div className="text-[9px] text-sc-dim mt-0.5 flex items-center gap-1.5">
                <span className="shrink-0">{relativeTime(c.updated_at)}</span>
                {c.voice_model ? (
                  <span
                    className="px-1 py-px rounded bg-sc-hover text-sc-muted truncate"
                    title={`Voice model: ${c.voice_model}`}
                  >
                    {c.voice_model}
                  </span>
                ) : null}
              </div>
            </button>
          )
        })}
      </div>
    </aside>
  )
}
