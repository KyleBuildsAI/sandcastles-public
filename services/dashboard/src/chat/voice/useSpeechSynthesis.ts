/**
 * Thin React wrapper around the singleton speech-synthesis manager.
 * Components subscribe to status + voice list updates and call speak/
 * pause/resume/stop helpers without managing their own listeners.
 */
import { useEffect, useState } from "react"
import {
  subscribe, subscribeVoices, getStatus, getVoices, isSynthSupported,
  speak as _speak, pause as _pause, resume as _resume, stop as _stop,
  type SynthStatus, type SpeakOpts,
} from "./speechSynthesis"

export function useSpeechSynthesis() {
  const [status, setStatus] = useState<SynthStatus>(getStatus())
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(getVoices())
  useEffect(() => subscribe(setStatus), [])
  useEffect(() => subscribeVoices(setVoices), [])
  return {
    supported: isSynthSupported(),
    status,
    voices,
    speak: (opts: SpeakOpts) => _speak(opts),
    pause: _pause,
    resume: _resume,
    stop: _stop,
  }
}
