/**
 * useSandyProvider - dispatches to either useSandyVoice (realtime
 * bidirectional WS, for both Gemini Live and OpenAI Realtime) or
 * useSandyPipeline (STT+chat+TTS, for WebSpeech and ElevenLabs)
 * based on the persisted provider id.
 *
 * Public surface matches useSandyVoice - overlay treats all four
 * identically. Switching providers cleanly tears down the active
 * session (see SandyOverlay.useEffect on `provider`).
 *
 * Realtime backends share the SAME client wire protocol - the only
 * difference is the WS endpoint:
 *   gemini-live      → /v1/voice/live          (Gemini Live SDK upstream)
 *   openai-realtime  → /v1/voice/openai-live   (OpenAI Realtime WS upstream)
 *
 * Pipeline backends share useSandyPipeline's STT→chat→TTS flow:
 *   webspeech   → speechSynthesis (browser TTS)
 *   elevenlabs  → server streams ElevenLabs audio/mpeg
 */
import { useEffect, useRef } from "react"
import { useSandyVoice } from "./useSandyVoice"
import { useSandyPipeline, type PipelineProvider } from "./useSandyPipeline"

export type SandyProviderId = "gemini-live" | "openai-realtime" | "grok-realtime" | "elevenlabs" | "webspeech"

const REALTIME_PATHS: Record<"gemini-live" | "openai-realtime" | "grok-realtime", string> = {
  "gemini-live": "/v1/voice/live",
  "openai-realtime": "/v1/voice/openai-live",
  "grok-realtime": "/v1/voice/grok-live",
}

export interface UseSandyProviderOpts {
  /** Active conversation_id. Null = start fresh; server returns the
   *  newly-minted id via the response/auth_ok. */
  conversationId?: string | null
  /** Notified when the server reports the conversation id (echo on
   *  resume or fresh-mint on first turn). */
  onConversationId?: (cid: string) => void
  /** Notified by the pipeline path when a deep_task was fired. Overlay
   *  appends an immediate "task_started" tile. (Realtime hooks ignore.) */
  onTaskStarted?: (info: { task_id: string; summary: string; conversation_id: string }) => void
  /** Visual-model override from the Sandy menu "Visual model" selector.
   *  Threaded to the pipeline tts POST + the realtime auth frame so the
   *  smart-visual model is the operator's choice (else env default). */
  visualModel?: string
  /** Intelligence level (Sandy menu) - authentic reasoning effort for
   *  smart/visual turns. Threaded to both backends. */
  effort?: string
  /** Operator persona overrides (Sandy menu): custom system prompt +
   *  concise-replies toggle. Threaded to both backends; realtime
   *  applies them at the next session open. */
  systemPrompt?: string
  concise?: boolean
  /** Voice selection (Sandy menu). `voice` is the named preset for the
   *  realtime providers (auth frame); `voiceId` is the ElevenLabs
   *  account voice ID (tts POST). Both apply on the next session. */
  voice?: string
  voiceId?: string
  /** Voice playback speed multiplier (0.5-2, default 1). Applied client-side
   *  to the TTS output (realtime path) so it works across every provider;
   *  live-adjustable without reconnecting. */
  speed?: number
}

export function useSandyProvider(provider: SandyProviderId, opts: UseSandyProviderOpts = {}) {
  // Both hooks must be called unconditionally to keep React's hook
  // order stable across provider switches. The unused hook is dormant
  // (no connect() called) so it costs ~nothing.
  const isRealtime = provider === "gemini-live" || provider === "openai-realtime" || provider === "grok-realtime"
  const livePath = isRealtime ? REALTIME_PATHS[provider] : REALTIME_PATHS["gemini-live"]
  const live = useSandyVoice(livePath, opts)
  const pipe = useSandyPipeline((provider === "elevenlabs" ? "elevenlabs" : "webspeech") as PipelineProvider, opts)

  // ── Complete teardown of the OUTGOING provider on switch ──────────
  // Both hooks are always mounted (stable hook order). The PREVIOUS
  // bug lived in SandyOverlay: it disconnected `voiceRef.current`,
  // which the `voiceRef.current = voice` effect had already repointed
  // to the NEW hook - so a realtime↔pipeline switch never closed the
  // OLD provider's WS / mic / audio (it leaked: hot mic, open WS,
  // audio still playing). Server gateways DO end the upstream on
  // socket close, so the only thing missing was actually closing the
  // outgoing socket / releasing the outgoing mic.
  //
  // Fix: disconnect the hook that WAS active - `live` when the prior
  // provider was realtime, else `pipe` - keyed off `prevWasRealtime`,
  // NOT the freshly-returned hook. Covers all four switch directions
  // (rt→rt, rt→pipe, pipe→rt, pipe→pipe). Refs hold the latest hook
  // objects so the teardown never targets a stale closure.
  const liveRef = useRef(live)
  const pipeRef = useRef(pipe)
  useEffect(() => { liveRef.current = live })
  useEffect(() => { pipeRef.current = pipe })
  const prevProviderRef = useRef(provider)
  const prevWasRealtimeRef = useRef(isRealtime)
  useEffect(() => {
    if (prevProviderRef.current === provider) return
    // The outgoing provider is whichever class was active BEFORE this
    // change. Disconnect that specific hook completely.
    const outgoing = prevWasRealtimeRef.current ? liveRef.current : pipeRef.current
    try { outgoing.disconnect("provider-switch") } catch { /* fire-and-forget */ }
    prevProviderRef.current = provider
    prevWasRealtimeRef.current = isRealtime
    // NOTE: no auto-reconnect of the new provider - the overlay stays
    // idle on the new voice; one tap starts a clean session. This
    // avoids the hot-swap race where the new provider begins
    // capturing before the old teardown finishes.
  }, [provider, isRealtime])

  return isRealtime ? live : pipe
}
