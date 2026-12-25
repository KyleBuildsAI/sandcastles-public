import { writeFileSync, mkdirSync, existsSync } from "fs";
import { logEvent } from "./observability/logger.js";

const AVATAR_DIR = "/workspace/avatars";

function ensureDir(): void {
  if (!existsSync(AVATAR_DIR)) mkdirSync(AVATAR_DIR, { recursive: true });
}

export type AvatarModel = "fast" | "gemini" | "chatgpt";

export interface AvatarModelInfo {
  id: AvatarModel;
  name: string;
  description: string;
  promptAware: boolean;
  speed: "fast" | "medium" | "slow";
  requiresKey?: "openai" | "google";
}

export const AVATAR_MODELS: AvatarModelInfo[] = [
  { id: "fast",    name: "Fast",    description: "Free Pollinations Flux model - no key required, takes 20-60s", promptAware: true, speed: "slow" },
  { id: "gemini",  name: "Gemini",  description: "Google Gemini 2.5 Flash Image (Nano Banana) - paid Gemini API plan required", promptAware: true, speed: "fast", requiresKey: "google" },
  { id: "chatgpt", name: "ChatGPT", description: "OpenAI gpt-image-1 - highest quality, requires OpenAI billing", promptAware: true, speed: "medium", requiresKey: "openai" },
];

/** Generate an avatar image. Three options: fast (Pollinations), gemini, chatgpt. */
export async function generateAvatar(slug: string, prompt: string, model: AvatarModel = "fast"): Promise<{ url: string; path: string; provider: string }> {
  ensureDir();

  const fullPrompt = `Square 1:1 profile avatar, flat illustration style with soft gradients, friendly and professional. Subject: ${prompt}. Tightly framed close-up that fills the entire square canvas edge to edge - the subject spans the full frame with no empty margins, no padding, and no border, so it fully fills a circular crop. Simple cohesive background, no text, no watermark.`;

  switch (model) {
    case "chatgpt": {
      if (!process.env.OPENAI_API_KEY) throw new Error("ChatGPT is not set up. Add an OPENAI_API_KEY in the .env to enable it.");
      try {
        const url = await generateWithOpenAI(fullPrompt);
        const path = await downloadAndSave(url, slug);
        logEvent("info", "avatar", `Generated avatar for ${slug} via ChatGPT`);
        return { url: `/avatars/${slug}.png`, path, provider: "chatgpt" };
      } catch (err) {
        throw new Error(humanizeError("chatgpt", err));
      }
    }

    case "gemini": {
      if (!process.env.GOOGLE_API_KEY) throw new Error("Gemini is not set up. Add a GOOGLE_API_KEY in the .env to enable it.");
      try {
        const path = await generateWithGeminiFlashOnly(fullPrompt, slug);
        logEvent("info", "avatar", `Generated avatar for ${slug} via Gemini`);
        return { url: `/avatars/${slug}.png`, path, provider: "gemini" };
      } catch (err) {
        throw new Error(humanizeError("gemini", err));
      }
    }

    case "fast":
    default: {
      try {
        const path = await generateWithPollinations(fullPrompt, slug);
        logEvent("info", "avatar", `Generated avatar for ${slug} via Pollinations (Fast)`);
        return { url: `/avatars/${slug}.png`, path, provider: "fast" };
      } catch (err) {
        throw new Error(humanizeError("fast", err));
      }
    }
  }
}

/** Translate provider error messages into user-friendly, actionable text. */
function humanizeError(provider: "chatgpt" | "gemini" | "fast", err: unknown): string {
  const raw = (err instanceof Error ? err.message : String(err)).toLowerCase();

  if (provider === "chatgpt") {
    if (raw.includes("billing_hard_limit") || raw.includes("billing hard limit")) {
      return "ChatGPT is over its billing hard limit. Raise it at platform.openai.com/account/limits or top up credits, then try again. In the meantime, switch to Fast.";
    }
    if (raw.includes("insufficient_quota") || raw.includes("you exceeded your current quota")) {
      return "ChatGPT has no remaining credits. Top up at platform.openai.com/account/billing, then try again. In the meantime, switch to Fast.";
    }
    if (raw.includes("rate limit") || raw.includes("429")) {
      return "ChatGPT is rate-limited right now. Wait ~30 seconds and try again, or switch to Fast.";
    }
    if (raw.includes("invalid_api_key") || raw.includes("incorrect api key") || raw.includes("401")) {
      return "ChatGPT API key is invalid or revoked. Check OPENAI_API_KEY in the .env.";
    }
    if (raw.includes("content_policy") || raw.includes("safety system")) {
      return "ChatGPT rejected this prompt as unsafe. Try rewording it or switch to Fast.";
    }
    return `ChatGPT couldn't generate this image. Try Fast instead. (Details: ${truncate(raw, 120)})`;
  }

  if (provider === "gemini") {
    if (raw.includes("exceeded your current quota") || raw.includes("429")) {
      return "Gemini's free tier quota is exhausted. Wait ~24 hours for it to reset, upgrade to a paid plan at ai.google.dev/projects, or switch to Fast.";
    }
    if (raw.includes("paid plan") || raw.includes("only available on paid")) {
      return "This Gemini image model requires a paid Gemini API plan. Upgrade at ai.google.dev/projects or switch to Fast.";
    }
    if (raw.includes("api key not valid") || raw.includes("api_key_invalid") || raw.includes("403")) {
      return "Gemini API key is invalid or has insufficient permissions. Check GOOGLE_API_KEY in the .env.";
    }
    if (raw.includes("safety") || raw.includes("blocked")) {
      return "Gemini blocked this prompt for safety reasons. Try rewording it or switch to Fast.";
    }
    if (raw.includes("404") || raw.includes("not found")) {
      return "Gemini's image model isn't available on this account or region. Switch to Fast.";
    }
    return `Gemini couldn't generate this image. Try Fast instead. (Details: ${truncate(raw, 120)})`;
  }

  // Fast (Pollinations)
  if (raw.includes("429") || raw.includes("rate limit")) {
    return "The free Fast service is overloaded right now (rate-limited across both Flux and Turbo models). Wait 1-2 minutes and try again, or use ChatGPT/Gemini if you have them set up.";
  }
  if (raw.includes("aborted") || raw.includes("timeout")) {
    return "Fast image generation timed out - the free service is busy. Wait a moment and try again, or use a different model.";
  }
  if (raw.includes("empty") || raw.includes("invalid image")) {
    return "Fast image generation returned an empty result. Try a slightly different prompt or try again.";
  }
  if (raw.includes("502") || raw.includes("503") || raw.includes("504")) {
    return "Fast image service is temporarily unavailable. Try again in a minute, or use a different model.";
  }
  return `Fast image generation failed. Try again or use a different prompt. (Details: ${truncate(raw, 120)})`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

async function generateWithPollinations(prompt: string, slug: string): Promise<string> {
  // Pollinations.ai - free prompt-based image generation via Flux model.
  // Tries the Flux model first, falls back to the Turbo model if rate-limited.
  const models: string[] = ["flux", "turbo"];
  let lastError = "";

  for (const model of models) {
    // Up to 3 attempts per model with exponential backoff on 429
    for (let attempt = 0; attempt < 3; attempt++) {
      const seed = Date.now() + attempt * 7919;
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&seed=${seed}&nologo=true&model=${model}`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 90000);

      try {
        const res = await fetch(url, { signal: controller.signal });
        if (res.status === 429) {
          lastError = `Pollinations ${model} rate limit (429)`;
          clearTimeout(timeoutId);
          // Backoff: 2s, 4s, 8s
          await new Promise((r) => setTimeout(r, 2000 * Math.pow(2, attempt)));
          continue;
        }
        if (!res.ok) {
          lastError = `Pollinations ${model} failed: ${res.status}`;
          clearTimeout(timeoutId);
          break; // Non-429 error - try next model immediately
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 1024) {
          lastError = `Pollinations ${model} returned empty image`;
          clearTimeout(timeoutId);
          continue;
        }
        const filePath = `${AVATAR_DIR}/${slug}.png`;
        writeFileSync(filePath, buf);
        clearTimeout(timeoutId);
        return filePath;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        clearTimeout(timeoutId);
        if (lastError.includes("aborted")) break; // timeout - try next model
      }
    }
  }

  throw new Error(lastError || "Pollinations API failed");
}

async function generateWithGeminiFlashOnly(prompt: string, slug: string): Promise<string> {
  const apiKey = process.env.GOOGLE_API_KEY;
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    }
  );
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini Flash Image failed (${response.status}): ${errorText.slice(0, 200)}`);
  }
  const data = await response.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data: string; mimeType: string } }> } }>;
  };
  const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (!part?.inlineData) throw new Error("Gemini returned no image data");
  const filePath = `${AVATAR_DIR}/${slug}.png`;
  writeFileSync(filePath, Buffer.from(part.inlineData.data, "base64"));
  return filePath;
}

async function generateWithImagen4(prompt: string, slug: string): Promise<string> {
  const apiKey = process.env.GOOGLE_API_KEY;
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-fast-generate-001:predict?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instances: [{ prompt }],
        parameters: { sampleCount: 1, aspectRatio: "1:1" },
      }),
    }
  );
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Imagen 4 failed (${response.status}): ${errorText.slice(0, 200)}`);
  }
  const data = await response.json() as { predictions?: Array<{ bytesBase64Encoded?: string }> };
  const pred = data.predictions?.[0];
  if (!pred?.bytesBase64Encoded) throw new Error("Imagen 4 returned no image");
  const filePath = `${AVATAR_DIR}/${slug}.png`;
  writeFileSync(filePath, Buffer.from(pred.bytesBase64Encoded, "base64"));
  return filePath;
}

async function generateWithOpenAI(prompt: string): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/images/generations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: "gpt-image-1",
      prompt,
      size: "1024x1024",
      n: 1,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI image API failed (${response.status}): ${errorText.slice(0, 200)}`);
  }

  const data = await response.json() as { data: Array<{ url?: string; b64_json?: string }> };
  const item = data.data?.[0];
  if (!item) throw new Error("OpenAI returned no image");

  if (item.url) return item.url;
  if (item.b64_json) return `data:image/png;base64,${item.b64_json}`;
  throw new Error("OpenAI returned unrecognized image format");
}

async function generateWithGemini(prompt: string, slug: string): Promise<string> {
  const apiKey = process.env.GOOGLE_API_KEY;
  const filePath = `${AVATAR_DIR}/${slug}.png`;
  const errors: string[] = [];

  // Try Gemini 2.5 Flash Image (Nano Banana) first
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      }
    );
    if (response.ok) {
      const data = await response.json() as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data: string; mimeType: string } }> } }>;
      };
      const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
      if (part?.inlineData) {
        writeFileSync(filePath, Buffer.from(part.inlineData.data, "base64"));
        return filePath;
      }
      errors.push("gemini-2.5-flash-image: no image in response");
    } else {
      const errorText = await response.text();
      errors.push(`gemini-2.5-flash-image (${response.status}): ${errorText.slice(0, 150)}`);
    }
  } catch (err) {
    errors.push(`gemini-2.5-flash-image: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Fallback to Imagen 4 Fast via :predict
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-fast-generate-001:predict?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { sampleCount: 1, aspectRatio: "1:1" },
        }),
      }
    );
    if (response.ok) {
      const data = await response.json() as {
        predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
      };
      const pred = data.predictions?.[0];
      if (pred?.bytesBase64Encoded) {
        writeFileSync(filePath, Buffer.from(pred.bytesBase64Encoded, "base64"));
        return filePath;
      }
      errors.push("imagen-4-fast: no image in response");
    } else {
      const errorText = await response.text();
      errors.push(`imagen-4-fast (${response.status}): ${errorText.slice(0, 150)}`);
    }
  } catch (err) {
    errors.push(`imagen-4-fast: ${err instanceof Error ? err.message : String(err)}`);
  }

  throw new Error(`Gemini image API failed: ${errors.join(" | ")}`);
}

async function downloadAndSave(urlOrDataUri: string, slug: string): Promise<string> {
  const filePath = `${AVATAR_DIR}/${slug}.png`;

  if (urlOrDataUri.startsWith("data:")) {
    const base64 = urlOrDataUri.split(",")[1];
    writeFileSync(filePath, Buffer.from(base64, "base64"));
    return filePath;
  }

  const res = await fetch(urlOrDataUri);
  if (!res.ok) throw new Error(`Failed to download image: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(filePath, buf);
  return filePath;
}
