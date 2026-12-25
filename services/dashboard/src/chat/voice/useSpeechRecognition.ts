/**
 * useSpeechRecognition - wraps the Web Speech API with a clean state
 * machine. Falls back to MediaRecorder + /v1/voice/transcribe for
 * browsers without SpeechRecognition (Firefox, some mobile).
 *
 * State:
 *   capability  - 'native' | 'fallback' | 'unsupported'
 *   listening   - true while audio is actively flowing
 *   interim     - partial transcript shown while the user speaks
 *   final       - committed transcript (also returned via onResult)
 *   error       - last error message (permission, no-speech, network)
 *
 * The native path streams partial results and is free / on-device.
 * The fallback path records ~30s max into a Blob and POSTs to the
 * server-side transcribe stub; if the stub returns "not configured"
 * we surface that to the user rather than silently failing.
 */
import { useCallback, useEffect, useRef, useState } from "react"

export type RecognitionCapability = "native" | "fallback" | "unsupported"

interface SRConstructor {
  new (): SpeechRecognitionLike
}
interface SpeechRecognitionLike extends EventTarget {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onstart: ((this: SpeechRecognitionLike, ev: Event) => unknown) | null
  onerror: ((this: SpeechRecognitionLike, ev: { error: string; message?: string }) => unknown) | null
  onresult: ((this: SpeechRecognitionLike, ev: {
    resultIndex: number
    results: ArrayLike<{
      isFinal: boolean
      0: { transcript: string; confidence: number }
    }>
  }) => unknown) | null
  onend: ((this: SpeechRecognitionLike, ev: Event) => unknown) | null
  start(): void
  stop(): void
  abort(): void
}

function getSRConstructor(): SRConstructor | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as { SpeechRecognition?: SRConstructor; webkitSpeechRecognition?: SRConstructor }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

function detectCapability(): RecognitionCapability {
  if (getSRConstructor()) return "native"
  if (typeof MediaRecorder !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function") return "fallback"
  return "unsupported"
}

export interface SpeechRecognitionResult {
  text: string
  isFinal: boolean
}

export interface UseSpeechRecognitionOpts {
  language: string
  onResult?: (r: SpeechRecognitionResult) => void
  /** Called with the final transcript when listening stops cleanly. */
  onFinal?: (text: string) => void
}

export function useSpeechRecognition(opts: UseSpeechRecognitionOpts) {
  const [capability] = useState<RecognitionCapability>(() => detectCapability())
  const [listening, setListening] = useState(false)
  const [interim, setInterim] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [transcribing, setTranscribing] = useState(false)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const finalTextRef = useRef("")
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<BlobPart[]>([])
  const fallbackStreamRef = useRef<MediaStream | null>(null)
  // Keep latest callbacks in a ref so the SR/MR handlers never close
  // over a stale `language` or `onResult`.
  const optsRef = useRef(opts)
  useEffect(() => { optsRef.current = opts }, [opts])

  const stopNative = useCallback(() => {
    const r = recognitionRef.current
    if (!r) return
    try { r.stop() } catch { /* may already be stopped */ }
  }, [])

  const startNative = useCallback(() => {
    const Ctor = getSRConstructor()
    if (!Ctor) { setError("Speech recognition unavailable"); return }
    finalTextRef.current = ""
    setInterim("")
    setError(null)
    const r = new Ctor()
    r.lang = optsRef.current.language || "en-US"
    r.continuous = true
    r.interimResults = true
    r.maxAlternatives = 1
    r.onstart = () => setListening(true)
    r.onerror = (ev) => {
      const m = friendlyError(ev.error, ev.message)
      setError(m)
      setListening(false)
    }
    r.onresult = (ev) => {
      let interimText = ""
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i]
        const txt = res[0]?.transcript ?? ""
        if (res.isFinal) {
          finalTextRef.current = (finalTextRef.current + " " + txt).trim()
          optsRef.current.onResult?.({ text: finalTextRef.current, isFinal: true })
        } else {
          interimText += txt
        }
      }
      setInterim(interimText)
      if (interimText) optsRef.current.onResult?.({ text: interimText, isFinal: false })
    }
    r.onend = () => {
      setListening(false)
      setInterim("")
      const final = finalTextRef.current.trim()
      if (final) optsRef.current.onFinal?.(final)
    }
    recognitionRef.current = r
    try { r.start() }
    catch (err) { setError(err instanceof Error ? err.message : "Failed to start recognition"); setListening(false) }
  }, [])

  const startFallback = useCallback(async () => {
    setError(null); setInterim(""); finalTextRef.current = ""
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      fallbackStreamRef.current = stream
      const mr = new MediaRecorder(stream)
      chunksRef.current = []
      mr.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        fallbackStreamRef.current = null
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || "audio/webm" })
        if (blob.size === 0) { setListening(false); return }
        setTranscribing(true)
        try {
          const r = await fetch("/v1/voice/transcribe", {
            method: "POST",
            headers: { "Content-Type": blob.type || "audio/webm", "X-Language": optsRef.current.language || "en-US" },
            body: await blob.arrayBuffer(),
            credentials: "include",
          })
          if (!r.ok) {
            const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
            throw new Error((data.error ?? "Transcription failed") + (data.hint ? ` - ${data.hint}` : ""))
          }
          const data = await r.json() as { text?: string; error?: string; hint?: string }
          if (data.text) {
            finalTextRef.current = data.text
            optsRef.current.onResult?.({ text: data.text, isFinal: true })
            optsRef.current.onFinal?.(data.text)
          } else if (data.error) {
            setError(data.error + (data.hint ? ` - ${data.hint}` : ""))
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setTranscribing(false)
          setListening(false)
        }
      }
      recorderRef.current = mr
      mr.start()
      setListening(true)
    } catch (err) {
      setError(friendlyError("not-allowed", err instanceof Error ? err.message : undefined))
      setListening(false)
    }
  }, [])

  const stopFallback = useCallback(() => {
    const mr = recorderRef.current
    if (!mr) return
    if (mr.state !== "inactive") mr.stop()
  }, [])

  const start = useCallback(() => {
    if (listening || transcribing) return
    if (capability === "native") startNative()
    else if (capability === "fallback") startFallback()
    else setError("Speech recognition is not supported in this browser. Try Chrome, Edge, or Safari.")
  }, [capability, listening, transcribing, startNative, startFallback])

  const stop = useCallback(() => {
    if (capability === "native") stopNative()
    else if (capability === "fallback") stopFallback()
  }, [capability, stopNative, stopFallback])

  const reset = useCallback(() => {
    setError(null); setInterim(""); finalTextRef.current = ""
  }, [])

  // Cleanup: stop streams + recognition when the component unmounts.
  useEffect(() => () => {
    try { recognitionRef.current?.abort() } catch { /* */ }
    try { recorderRef.current?.stop() } catch { /* */ }
    fallbackStreamRef.current?.getTracks().forEach((t) => t.stop())
  }, [])

  return { capability, listening, interim, error, transcribing, start, stop, reset }
}

function friendlyError(code: string, message?: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone permission denied. Allow microphone access in your browser settings."
    case "no-speech":
      return "No speech detected. Try again."
    case "audio-capture":
      return "No microphone detected."
    case "network":
      return "Network error during recognition. Check your connection."
    case "aborted":
      return "Recording was canceled."
    default:
      return message ? `${code}: ${message}` : `Recognition error: ${code}`
  }
}
