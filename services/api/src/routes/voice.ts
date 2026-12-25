/**
 * Voice routes - server-side speech-to-text fallback.
 *
 * /v1/voice/transcribe   accepts an audio/* body (or JSON {text} for
 *                        clients that already transcribed natively
 *                        but want server-side polish later) and
 *                        returns { text } on success or { error,
 *                        hint } when no provider is configured.
 *
 * Provider integration is a deliberate stub. Connect a provider here:
 *   - OpenAI Whisper API (process.env.OPENAI_API_KEY) - see "PROVIDER
 *     EXTENSION POINT #1" below.
 *   - Local whisper.cpp binary at /opt/whisper - extension point #2.
 *   - SandCastles internal LiteLLM if a Whisper-compatible model is
 *     registered there - extension point #3.
 *
 * The current build returns a clear "not configured" response so the
 * UI can surface a useful message rather than fabricating text.
 *
 * SECURITY: this route never exposes API keys to the client; the
 * frontend POSTs raw audio bytes here, the server forwards to
 * whichever provider is configured. The client only ever sees text.
 */
import express from "express";
import { Router } from "express";
import { chatCompletion } from "../lib/llm.js";
import { parseLlmJson, JsonParseError } from "../lib/agents/json-parse.js";

const router = Router();

// System prompt for POST /v1/voice/personas/generate - invents a voice persona
// (display name + a spoken-friendly system prompt) as strict JSON.
const PERSONA_SYSTEM_PROMPT = `You invent voice-assistant personas for a spoken text-to-speech companion.
Return ONLY a JSON object of the form {"label": string, "prompt": string}.
- "label": a short, catchy display name, 2-4 words (e.g. "Pirate Captain", "Noir Detective", "Cheerful Barista").
- "prompt": a second-person system prompt, 2-4 sentences, telling the assistant how to speak and behave as this persona - its voice, tone, quirks, and vocabulary. Keep it spoken-friendly and fun. Do NOT repeat the label verbatim inside the prompt.
No markdown, no commentary, no code fences - the JSON object only.`;

const RAW_LIMIT_MB = 25;

router.post(
  "/v1/voice/transcribe",
  express.raw({ type: (req) => {
    // Accept audio/* and application/octet-stream as raw bodies; let
    // application/json fall through to the default JSON parser so
    // callers can post pre-transcribed text instead.
    const t = req.headers["content-type"] ?? "";
    return typeof t === "string" && (t.startsWith("audio/") || t === "application/octet-stream");
  }, limit: `${RAW_LIMIT_MB}mb` }),
  async (req, res) => {
    const language = (req.headers["x-language"] as string | undefined) ?? "en-US";

    // Path A: client posted JSON {text} (fallback / passthrough).
    if (req.is("application/json")) {
      const body = req.body as { text?: unknown };
      if (typeof body?.text === "string" && body.text.trim()) {
        res.json({ text: body.text.trim(), provider: "passthrough", language });
        return;
      }
      res.status(400).json({ error: "JSON body must include text" });
      return;
    }

    // Path B: audio bytes. Right now we have no transcription provider
    // wired in - return a clear not-configured response so the UI can
    // tell the user instead of hanging or faking results.
    const buf = req.body as Buffer | undefined;
    const size = Buffer.isBuffer(buf) ? buf.length : 0;

    // ── PROVIDER EXTENSION POINT #1: OpenAI Whisper API ────────────
    // const apiKey = process.env.OPENAI_API_KEY;
    // if (apiKey) {
    //   const fd = new FormData();
    //   fd.append("file", new Blob([buf!]), "audio.webm");
    //   fd.append("model", "whisper-1");
    //   fd.append("language", language.split("-")[0]);
    //   const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    //     method: "POST",
    //     headers: { Authorization: `Bearer ${apiKey}` },
    //     body: fd,
    //   });
    //   if (r.ok) {
    //     const j = await r.json() as { text: string };
    //     res.json({ text: j.text, provider: "openai-whisper", language });
    //     return;
    //   }
    //   const errBody = await r.text();
    //   res.status(502).json({ error: `Whisper API error: ${r.status}`, hint: errBody.slice(0, 200) });
    //   return;
    // }

    // ── PROVIDER EXTENSION POINT #2: local whisper.cpp ─────────────
    // Spawn /opt/whisper/main with the audio buffer piped in, parse
    // stdout. Requires the binary + a model file to be deployed in
    // the API container.

    // ── PROVIDER EXTENSION POINT #3: LiteLLM-routed ────────────────
    // If sandcastles-litellm has a Whisper-compatible model
    // registered, forward there using process.env.LITELLM_URL.

    res.status(501).json({
      error: "Server-side transcription is not configured.",
      hint: "Use Chrome/Edge/Safari for native browser transcription, or wire up OpenAI Whisper / whisper.cpp / LiteLLM in services/api/src/routes/voice.ts.",
      audio_bytes_received: size,
    });
  },
);

// POST /v1/voice/personas/generate - invent a voice persona (label + prompt)
// from an optional short description. Personas themselves live client-side
// (localStorage); this only does the one-shot LLM authoring. Mirrors the
// generate-background flow: chatCompletion → parseLlmJson → validate, retry once.
router.post("/v1/voice/personas/generate", async (req, res) => {
  const body = (req.body ?? {}) as { description?: unknown };
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 300) : "";

  let lastReason = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const base = description
      ? `Invent a persona based on this idea: ${description}`
      : `Invent a fun, surprising, original persona.`;
    const retry = attempt === 0 ? "" : `\n\nYour previous reply could not be parsed (${lastReason}). Return ONLY the JSON object.`;
    let content = "";
    try {
      const response = await chatCompletion(
        [{ role: "system", content: PERSONA_SYSTEM_PROMPT }, { role: "user", content: base + retry }],
        undefined,
        { routingContext: { assistantTier: "balanced", context: "voice-persona-generation" }, maxTokens: 400, temperature: 0.9, costContext: "voice-persona-generation" },
      );
      content = response.content;
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "the model call failed" });
    }
    let parsed: unknown;
    try {
      parsed = parseLlmJson(content);
    } catch (err) {
      lastReason = err instanceof JsonParseError ? "the model returned malformed JSON" : (err instanceof Error ? err.message : String(err));
      continue;
    }
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 60) : "";
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim().slice(0, 2000) : "";
    if (!label || !prompt) { lastReason = "the model omitted a label or prompt"; continue; }
    return res.json({ label, prompt });
  }
  return res.status(422).json({ error: `could not generate a persona: ${lastReason}. Try again.` });
});

router.get("/v1/voice/capabilities", (_req, res) => {
  res.json({
    server_transcription: false,
    providers: [],
    note: "Native browser SpeechRecognition is the primary path. Server-side is a stub - wire a provider in voice.ts.",
  });
});

export default router;
