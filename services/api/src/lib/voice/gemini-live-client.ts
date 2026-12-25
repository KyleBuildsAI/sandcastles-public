/**
 * Thin Gemini Live session wrapper. One instance per active voice
 * session. Bridges raw PCM frames in (from the client mic) to a
 * Live API session and emits transcripts + audio frames back via
 * callbacks. Designed so the WS route handler stays small and
 * imperative; this file owns the SDK shape.
 *
 * Audio format on the wire (per Google's Live API docs):
 *   - input:  16-bit signed PCM, mono, 16 kHz (LINEAR16)
 *   - output: 16-bit signed PCM, mono, 24 kHz (LINEAR16)
 *
 * Voice model is configurable via SANDY_VOICE_MODEL (env). The
 * realtime-audio model is a SEPARATE model id from the chat text
 * model (gemini-3.x-flash) - confirm the current id at deploy time
 * via the @google/genai SDK release notes.
 */
import { GoogleGenAI, Modality } from "@google/genai"
import { logEvent } from "../observability/logger.js"
import { getSandyPersona } from "./persona.js"

export interface GeminiLiveCallbacks {
  /** Final user transcript (best-effort; Gemini Live emits chunks). */
  onUserTranscript(text: string, isFinal: boolean): void
  /** Raw PCM audio bytes from the model (LINEAR16 24 kHz mono). */
  onAudioChunk(pcm: Buffer): void
  /** Plain-text assistant reply (when text modality is enabled). */
  onAssistantText(text: string, isFinal: boolean): void
  /** Generation interrupted by the user starting to talk (barge-in). */
  onInterrupted(): void
  /** Session ended (normal or error). */
  onClose(reason: string): void
  /** Hard error from the SDK. */
  onError(err: Error): void
}

export interface GeminiLiveOpts {
  /** Realtime-audio model id, e.g. "gemini-live-2.5-flash-preview". */
  model: string
  /** What modalities the model should produce. Default: ["AUDIO", "TEXT"]. */
  responseModalities?: Array<"AUDIO" | "TEXT">
  /** Optional system instruction prefix for THIS session only. */
  systemInstruction?: string
  /** Prebuilt voice name (Puck, Charon, Kore, …). Undefined = model
   *  default. Applied via speechConfig.voiceConfig. */
  voiceName?: string
  callbacks: GeminiLiveCallbacks
}

export class GeminiLiveSession {
  private session: Awaited<ReturnType<GoogleGenAI["live"]["connect"]>> | null = null
  private closed = false
  private readonly callbacks: GeminiLiveCallbacks
  private readonly model: string
  private readonly systemInstruction: string
  private readonly voiceName: string | undefined

  constructor(opts: GeminiLiveOpts) {
    this.callbacks = opts.callbacks
    this.model = opts.model
    this.voiceName = opts.voiceName && opts.voiceName.trim() ? opts.voiceName.trim() : undefined
    // Persona resolution order: explicit per-session string > config file
    // > built-in default. Whatever we pick is sent verbatim as the Live
    // session's systemInstruction so the model knows it IS Sandy, not the
    // user. Without this, native-audio Gemini Live drifts into roleplaying
    // the user (greets back as "hi Sandy") because the only prior context
    // is the user's first utterance.
    this.systemInstruction = (opts.systemInstruction && opts.systemInstruction.trim())
      ? opts.systemInstruction.trim()
      : getSandyPersona()
  }

  async open(): Promise<void> {
    const apiKey = process.env.GOOGLE_API_KEY
    if (!apiKey) throw new Error("GOOGLE_API_KEY is not set")

    const ai = new GoogleGenAI({ apiKey })

    this.session = await ai.live.connect({
      model: this.model,
      config: {
        // Native-audio Live models (gemini-2.5-flash-native-audio-*)
        // require AUDIO-only response modality - combining AUDIO+TEXT
        // is rejected with "Request contains an invalid argument."
        // Text comes back via input/output audio transcription blocks
        // instead of the TEXT modality. Both halves enabled so we
        // surface what the user said AND what the model said in the
        // existing user_transcript / assistant_text WS frames.
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // Operator-selected prebuilt voice (Sandy menu). Omitted when
        // unset so the model keeps its default timbre.
        ...(this.voiceName
          ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voiceName } } } }
          : {}),
        // Persona / identity - see this.systemInstruction. The Live SDK
        // accepts either a plain string or the structured Content shape;
        // use the structured shape so it's unambiguous which role this
        // belongs to.
        systemInstruction: { parts: [{ text: this.systemInstruction }] },
        // No tools wired here - Sandy routes tool/agent decisions through
        // the existing /v1/chat path. Gemini Live here is STT+TTS only.
      },
      callbacks: {
        onopen: () => {
          logEvent("info", "voice", "gemini-live: session opened", {
            metadata: { model: this.model },
          })
        },
        onmessage: (msg) => this.handleMessage(msg),
        onerror: (e: ErrorEvent) => {
          const err = new Error(String((e as { message?: unknown }).message ?? "live error"))
          logEvent("warn", "voice", `gemini-live: error: ${err.message}`)
          this.callbacks.onError(err)
        },
        onclose: (e: CloseEvent) => {
          if (this.closed) return
          this.closed = true
          const reason = String((e as { reason?: unknown }).reason ?? "remote-closed")
          logEvent("info", "voice", `gemini-live: closed (${reason})`)
          this.callbacks.onClose(reason)
        },
      },
    })
  }

  /** Forward a PCM16 16 kHz mono chunk from the client mic. */
  sendAudio(pcm: Buffer): void {
    if (!this.session || this.closed) return
    this.session.sendRealtimeInput({
      audio: {
        data: pcm.toString("base64"),
        mimeType: "audio/pcm;rate=16000",
      },
    })
  }

  /** Inject a text turn into the session (e.g. assistant reply text to speak). */
  sendText(text: string, role: "user" | "model" = "user"): void {
    if (!this.session || this.closed) return
    this.session.sendClientContent({
      turns: [{ role, parts: [{ text }] }],
      turnComplete: true,
    })
  }

  /** End-of-turn marker for streaming audio input. */
  endTurn(): void {
    if (!this.session || this.closed) return
    this.session.sendRealtimeInput({ audioStreamEnd: true })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.session?.close()
    } catch {
      // best-effort
    }
  }

  private handleMessage(msg: unknown): void {
    if (typeof msg !== "object" || msg === null) return
    const m = msg as Record<string, unknown>

    // Server content carries text + audio fragments and turn-complete marker.
    const sc = m.serverContent as Record<string, unknown> | undefined
    if (sc) {
      // Barge-in: model marks the previous generation as interrupted.
      if (sc.interrupted === true) {
        this.callbacks.onInterrupted()
      }

      const modelTurn = sc.modelTurn as { parts?: unknown[] } | undefined
      if (modelTurn && Array.isArray(modelTurn.parts)) {
        for (const partUnknown of modelTurn.parts) {
          if (typeof partUnknown !== "object" || partUnknown === null) continue
          const part = partUnknown as Record<string, unknown>

          // Inline audio (LINEAR16 PCM, base64)
          const inline = part.inlineData as { data?: string; mimeType?: string } | undefined
          if (inline?.data && typeof inline.data === "string") {
            this.callbacks.onAudioChunk(Buffer.from(inline.data, "base64"))
          }

          // Plain text from the model (sentence fragments)
          if (typeof part.text === "string") {
            this.callbacks.onAssistantText(part.text, false)
          }
        }
      }

      // Live API emits inputTranscription / outputTranscription when enabled.
      const inputTr = sc.inputTranscription as { text?: string } | undefined
      if (inputTr?.text) {
        this.callbacks.onUserTranscript(inputTr.text, false)
      }
      const outputTr = sc.outputTranscription as { text?: string } | undefined
      if (outputTr?.text) {
        this.callbacks.onAssistantText(outputTr.text, false)
      }

      if (sc.turnComplete === true) {
        // Use empty-string final markers so handlers can flush buffers.
        this.callbacks.onUserTranscript("", true)
        this.callbacks.onAssistantText("", true)
      }
    }
  }
}
