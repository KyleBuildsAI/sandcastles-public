/**
 * Transcription adapter - converts an audio file path into text.
 *
 * First-pass: returns a structured "not configured" error so the
 * Meeting recorder UI can clearly tell the user that automatic
 * transcription is unavailable, and direct them to paste a transcript
 * manually. The shape is stable so a real provider can be dropped in
 * later without changing callers.
 *
 * Adding a real provider:
 *   1. Implement a function with the same return shape.
 *   2. Branch on `provider` below to dispatch.
 *   3. Surface configuration errors as { error } - never throw to
 *      callers; transcription is best-effort.
 */

export type TranscriptionProvider = "auto" | "openai-whisper" | "browser-speech" | "manual";

export interface TranscribeRequest {
  audioPath: string;
  provider?: TranscriptionProvider;
  language?: string;
}

export interface TranscribeOk {
  text: string;
  provider: TranscriptionProvider;
  duration_s?: number;
}

export interface TranscribeErr {
  error: string;
  provider: TranscriptionProvider;
  hint?: string;
}

export type TranscribeResult = TranscribeOk | TranscribeErr;

export async function transcribeAudio(req: TranscribeRequest): Promise<TranscribeResult> {
  const provider: TranscriptionProvider = req.provider ?? "auto";

  // No provider is wired up yet. We deliberately return a clear
  // not-configured message rather than silently dropping the request
  // - the Meeting UI uses this to render the manual-paste affordance.
  return {
    error: "Automatic transcription is not configured.",
    provider,
    hint: "Paste a transcript into the editor below, or wire up an OpenAI Whisper-compatible provider in services/api/src/lib/artifacts/transcription.ts.",
  };
}

export function isTranscribeErr(r: TranscribeResult): r is TranscribeErr {
  return (r as TranscribeErr).error !== undefined;
}
