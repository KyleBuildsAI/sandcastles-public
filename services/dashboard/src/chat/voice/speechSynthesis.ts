/**
 * Singleton speech-synthesis manager.
 *
 * The Web Speech API exposes ONE global speechSynthesis queue per
 * page. Multiple SpeakerButtons triggering speak() at the same time
 * would interleave - confusing, and the spec doesn't pause-and-resume
 * cleanly across utterances. So we centralize: a single "currently
 * speaking" record (id + state) that React components subscribe to.
 *
 * speakerId: a stable string the caller passes - typically the chat
 * message id - so each SpeakerButton can render its own play/pause/
 * stop state without prop drilling.
 *
 * Voice list: speechSynthesis.getVoices() can return [] on first call
 * because Chrome populates voices asynchronously; we listen to the
 * voiceschanged event and notify subscribers.
 */

export type SynthState = "idle" | "speaking" | "paused"

export interface SynthStatus {
  speakerId: string | null
  state: SynthState
  error: string | null
}

type Listener = (status: SynthStatus) => void
type VoiceListener = (voices: SpeechSynthesisVoice[]) => void

let currentSpeakerId: string | null = null
let currentState: SynthState = "idle"
let currentError: string | null = null
let currentUtter: SpeechSynthesisUtterance | null = null
const listeners = new Set<Listener>()
const voiceListeners = new Set<VoiceListener>()
let voicesCached: SpeechSynthesisVoice[] = []

function notify() {
  const status: SynthStatus = { speakerId: currentSpeakerId, state: currentState, error: currentError }
  for (const l of listeners) l(status)
}

function notifyVoices() { for (const l of voiceListeners) l(voicesCached) }

function refreshVoices() {
  if (typeof window === "undefined" || !window.speechSynthesis) return
  voicesCached = window.speechSynthesis.getVoices()
  notifyVoices()
}

if (typeof window !== "undefined" && window.speechSynthesis) {
  refreshVoices()
  window.speechSynthesis.onvoiceschanged = refreshVoices
}

export function isSynthSupported(): boolean {
  return typeof window !== "undefined" && !!window.speechSynthesis && typeof SpeechSynthesisUtterance !== "undefined"
}

export function getVoices(): SpeechSynthesisVoice[] { return voicesCached }
export function subscribeVoices(l: VoiceListener): () => void {
  voiceListeners.add(l); l(voicesCached); return () => voiceListeners.delete(l)
}

export function subscribe(l: Listener): () => void {
  listeners.add(l); l({ speakerId: currentSpeakerId, state: currentState, error: currentError })
  return () => listeners.delete(l)
}

export function getStatus(): SynthStatus {
  return { speakerId: currentSpeakerId, state: currentState, error: currentError }
}

export interface SpeakOpts {
  speakerId: string
  text: string
  voiceURI?: string | null
  rate?: number
  pitch?: number
  language?: string
}

export function speak(opts: SpeakOpts) {
  if (!isSynthSupported()) {
    currentError = "Speech synthesis is not supported in this browser."
    notify()
    return
  }
  // Only one utterance at a time - if a different one starts, cancel
  // the current. (If the SAME id is replayed, also cancel; the new
  // utterance will start fresh.)
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(opts.text)
  if (opts.voiceURI) {
    const v = voicesCached.find((vv) => vv.voiceURI === opts.voiceURI)
    if (v) u.voice = v
  }
  if (opts.language) u.lang = opts.language
  if (typeof opts.rate === "number") u.rate = clamp(opts.rate, 0.5, 2)
  if (typeof opts.pitch === "number") u.pitch = clamp(opts.pitch, 0, 2)
  u.onstart = () => { currentSpeakerId = opts.speakerId; currentState = "speaking"; currentError = null; notify() }
  u.onpause = () => { currentState = "paused"; notify() }
  u.onresume = () => { currentState = "speaking"; notify() }
  u.onend = () => {
    if (currentSpeakerId === opts.speakerId) {
      currentSpeakerId = null; currentState = "idle"; currentUtter = null; notify()
    }
  }
  u.onerror = (e) => {
    currentError = `Synthesis error: ${e.error}`
    currentSpeakerId = null; currentState = "idle"; currentUtter = null; notify()
  }
  currentUtter = u
  // Some browsers (Chrome) refuse to start if speak() fires
  // synchronously inside cancel()'s callback chain; queue a microtask.
  queueMicrotask(() => window.speechSynthesis.speak(u))
}

export function pause() {
  if (!isSynthSupported()) return
  if (currentState === "speaking") { window.speechSynthesis.pause(); currentState = "paused"; notify() }
}

export function resume() {
  if (!isSynthSupported()) return
  if (currentState === "paused") { window.speechSynthesis.resume(); currentState = "speaking"; notify() }
}

export function stop() {
  if (!isSynthSupported()) return
  window.speechSynthesis.cancel()
  currentSpeakerId = null; currentState = "idle"; currentUtter = null; notify()
}

void currentUtter // referenced by handlers; silence unused-when-typed-narrowly

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n))
}
