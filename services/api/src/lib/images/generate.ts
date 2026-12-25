/**
 * Image generation - provider-agnostic wrapper around the OpenAI
 * gpt-image-1 ("DALL-E 3-class") and Google gemini-2.5-flash-image
 * ("Nano Banana") APIs. Returns raw PNG bytes so the caller can
 * persist into the files table or pipe to a response.
 *
 * The avatar-generator (lib/avatar-gen.ts) used these same provider
 * APIs but wrote directly into a slug-named file under the avatar
 * directory. This module returns the bytes instead, leaving storage
 * to the caller - chat-level image generation puts them in the
 * generic `files` table so each image gets a stable URL and message
 * attachment.
 */

export type ImageProvider = "openai" | "gemini" | "auto";

export interface GenerateImageRequest {
  prompt: string;
  provider?: ImageProvider;
  size?: "1024x1024" | "1792x1024" | "1024x1792";
}

export interface GenerateImageResult {
  bytes: Buffer;
  mime: string;
  provider: "openai" | "gemini";
  model: string;
}

export class ImageProviderError extends Error {
  constructor(public provider: string, public status: number, message: string) {
    super(message);
    this.name = "ImageProviderError";
  }
}

/** Pick a provider based on the user's choice + which API keys exist. */
function resolveProvider(req: GenerateImageRequest): "openai" | "gemini" {
  const wantOpenai = req.provider === "openai";
  const wantGemini = req.provider === "gemini";
  const hasOpenai = !!process.env.OPENAI_API_KEY;
  const hasGemini = !!process.env.GOOGLE_API_KEY;
  if (wantOpenai) {
    if (!hasOpenai) throw new ImageProviderError("openai", 0, "OPENAI_API_KEY is not configured");
    return "openai";
  }
  if (wantGemini) {
    if (!hasGemini) throw new ImageProviderError("gemini", 0, "GOOGLE_API_KEY is not configured");
    return "gemini";
  }
  // Auto: prefer Gemini (Nano Banana) - faster + cheaper for casual
  // generation. Fall back to OpenAI when Google's key is missing.
  if (hasGemini) return "gemini";
  if (hasOpenai) return "openai";
  throw new ImageProviderError("auto", 0, "No image provider configured. Set OPENAI_API_KEY or GOOGLE_API_KEY.");
}

async function callOpenAI(prompt: string, size: string): Promise<GenerateImageResult> {
  const apiKey = process.env.OPENAI_API_KEY!;
  const r = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: "gpt-image-1",
      prompt,
      size,
      n: 1,
      // gpt-image-1 returns base64 by default - we want the bytes
      // directly so we don't have to fetch a URL we just got.
    }),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new ImageProviderError("openai", r.status, `gpt-image-1 ${r.status}: ${text.slice(0, 280)}`);
  }
  const data = await r.json() as { data?: Array<{ b64_json?: string; url?: string }> };
  const item = data.data?.[0];
  if (!item) throw new ImageProviderError("openai", 200, "gpt-image-1 returned no image");
  if (item.b64_json) {
    return { bytes: Buffer.from(item.b64_json, "base64"), mime: "image/png", provider: "openai", model: "gpt-image-1" };
  }
  if (item.url) {
    const imgRes = await fetch(item.url);
    if (!imgRes.ok) throw new ImageProviderError("openai", imgRes.status, "failed to fetch image url");
    const buf = Buffer.from(await imgRes.arrayBuffer());
    return { bytes: buf, mime: imgRes.headers.get("content-type") ?? "image/png", provider: "openai", model: "gpt-image-1" };
  }
  throw new ImageProviderError("openai", 200, "gpt-image-1 returned unrecognized payload");
}

async function callGemini(prompt: string): Promise<GenerateImageResult> {
  const apiKey = process.env.GOOGLE_API_KEY!;
  // gemini-2.5-flash-image is the model OpenRouter / Google market
  // as "Nano Banana" - fast, cheap, good general image quality.
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${apiKey}`;
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new ImageProviderError("gemini", r.status, `gemini-2.5-flash-image ${r.status}: ${text.slice(0, 280)}`);
  }
  const data = await r.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data: string; mimeType?: string } }> } }>;
  };
  const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part?.inlineData?.data) throw new ImageProviderError("gemini", 200, "gemini-2.5-flash-image returned no image");
  return {
    bytes: Buffer.from(part.inlineData.data, "base64"),
    mime: part.inlineData.mimeType ?? "image/png",
    provider: "gemini",
    model: "gemini-2.5-flash-image",
  };
}

export async function generateImage(req: GenerateImageRequest): Promise<GenerateImageResult> {
  if (!req.prompt || req.prompt.trim().length === 0) {
    throw new ImageProviderError("input", 400, "prompt is required");
  }
  if (req.prompt.length > 4000) {
    throw new ImageProviderError("input", 400, "prompt too long (max 4000 chars)");
  }
  const provider = resolveProvider(req);
  const size = req.size ?? "1024x1024";
  if (provider === "openai") return callOpenAI(req.prompt, size);
  return callGemini(req.prompt);
}

export const SUPPORTED_PROVIDERS = ["openai", "gemini", "auto"] as const;
