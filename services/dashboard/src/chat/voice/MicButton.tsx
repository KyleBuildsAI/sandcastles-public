/**
 * MicButton - voice input affordance in the chat composer.
 *
 * Click to start; the button pulses while listening and shows a stop
 * icon. Partial transcript is rendered as a subtle hint underneath
 * the textarea (handled by the parent - we just call onTranscript).
 *
 * Errors render as a small inline tooltip above the button.
 */
import { useEffect, useRef, useState } from "react"
import { Mic, MicOff, Square, Loader2, AlertCircle } from "../../components/lucide"
import { useSpeechRecognition } from "./useSpeechRecognition"

export interface MicButtonProps {
  language: string
  /** Called with each result (interim or final). Final after stop. */
  onTranscript: (text: string, isFinal: boolean) => void
  /** Called once with the final transcript when listening ends. */
  onFinal?: (text: string) => void
  disabled?: boolean
  /** When true, MicButton renders nothing (used to hide voice when
   *  user disabled it in settings). */
  hidden?: boolean
}

export function MicButton({ language, onTranscript, onFinal, disabled, hidden }: MicButtonProps) {
  const { capability, listening, transcribing, error, start, stop, reset } = useSpeechRecognition({
    language,
    onResult: (r) => onTranscript(r.text, r.isFinal),
    onFinal: (t) => onFinal?.(t),
  })
  const [showError, setShowError] = useState(false)
  const errTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!error) { setShowError(false); return }
    setShowError(true)
    if (errTimer.current) clearTimeout(errTimer.current)
    errTimer.current = setTimeout(() => setShowError(false), 4500)
    return () => { if (errTimer.current) clearTimeout(errTimer.current) }
  }, [error])

  if (hidden) return null
  if (capability === "unsupported") {
    return (
      <button
        disabled
        title="Voice input is not supported in this browser. Try Chrome, Edge, or Safari."
        className="p-1.5 text-sc-dim opacity-60 cursor-not-allowed"
      >
        <MicOff size={18} />
      </button>
    )
  }

  const onClick = () => {
    reset()
    if (listening) stop()
    else start()
  }

  return (
    <div className="relative">
      <button
        onClick={onClick}
        disabled={disabled || transcribing}
        title={listening ? "Stop recording" : transcribing ? "Transcribing…" : "Voice input"}
        aria-pressed={listening}
        className={`p-1.5 rounded-full transition-colors disabled:opacity-30 ${
          listening
            ? "bg-red-500/15 text-red-300 hover:bg-red-500/25"
            : transcribing
              ? "text-sc-muted"
              : "text-sc-muted hover:text-sc-text"
        }`}
      >
        {transcribing ? <Loader2 size={18} className="animate-spin" />
         : listening ? <Square size={16} className="fill-red-400" />
         : <Mic size={18} />}
      </button>
      {listening && (
        <span aria-hidden className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-red-500 animate-pulse pointer-events-none" />
      )}
      {showError && error && (
        <div role="alert"
             className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 z-30 w-64 px-2.5 py-1.5 rounded-lg bg-red-950/90 border border-red-500/40 text-[11px] text-red-200 shadow-xl flex items-start gap-1.5">
          <AlertCircle size={11} className="shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}
    </div>
  )
}
