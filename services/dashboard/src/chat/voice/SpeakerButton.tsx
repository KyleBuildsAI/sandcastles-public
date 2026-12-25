/**
 * SpeakerButton - read-aloud affordance on a chat message.
 *
 * Single button that cycles through play → pause → resume, with a
 * separate stop affordance that appears when active. Visual state
 * mirrors the singleton synth manager so any other speaker that
 * starts speaking auto-pauses this one.
 */
import { Volume2, Pause, Play, Square, AlertCircle, VolumeOff } from "../../components/lucide"
import { useSpeechSynthesis } from "./useSpeechSynthesis"
import type { VoiceSettings } from "./useVoiceSettings"

export interface SpeakerButtonProps {
  speakerId: string
  text: string
  settings: VoiceSettings
  /** Hide the button entirely (e.g. user disabled readback). */
  hidden?: boolean
  /** Smaller variant for user bubbles. */
  small?: boolean
}

export function SpeakerButton({ speakerId, text, settings, hidden, small }: SpeakerButtonProps) {
  const { supported, status, speak, pause, resume, stop } = useSpeechSynthesis()
  if (hidden) return null
  if (!supported) {
    return (
      <button
        disabled
        title="Read-aloud is not supported in this browser."
        className="p-1.5 text-sc-dim opacity-60 cursor-not-allowed"
      ><VolumeOff size={small ? 12 : 14} /></button>
    )
  }

  const isMine = status.speakerId === speakerId
  const speaking = isMine && status.state === "speaking"
  const paused = isMine && status.state === "paused"
  const idle = !isMine

  const onPrimary = () => {
    if (idle) {
      speak({
        speakerId, text,
        voiceURI: settings.voice_uri,
        rate: settings.rate,
        pitch: settings.pitch,
        language: settings.language,
      })
    } else if (speaking) pause()
    else if (paused) resume()
  }
  const onStop = () => stop()

  const sz = small ? 12 : 14
  return (
    <span className="inline-flex items-center">
      <button
        onClick={onPrimary}
        title={speaking ? "Pause" : paused ? "Resume" : "Read aloud"}
        aria-label={speaking ? "Pause read-aloud" : paused ? "Resume read-aloud" : "Read message aloud"}
        className={`p-1.5 rounded-lg transition-colors ${
          isMine ? "text-sc-accent bg-sc-accent/10 hover:bg-sc-accent/20"
                 : "text-sc-muted hover:text-sc-text hover:bg-sc-elevated"
        }`}
      >
        {speaking ? <Pause size={sz} /> : paused ? <Play size={sz} /> : <Volume2 size={sz} />}
      </button>
      {isMine && (
        <button
          onClick={onStop}
          title="Stop"
          aria-label="Stop read-aloud"
          className="p-1.5 rounded-lg text-sc-muted hover:text-sc-text hover:bg-sc-elevated transition-colors"
        ><Square size={sz} /></button>
      )}
      {status.error && isMine && (
        <span className="ml-1 inline-flex items-center text-red-300 text-[10px]" title={status.error}>
          <AlertCircle size={10} />
        </span>
      )}
    </span>
  )
}
