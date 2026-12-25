/**
 * Video generation. Two providers, chosen at call time:
 *   - Higgsfield (preferred when HIGGSFIELD_API_KEY_ID/SECRET are set): a
 *     two-step text->image (soul) then image->video (DoP) pipeline on
 *     platform.higgsfield.ai, polled via /v1/job-sets/{id}.
 *   - Google Veo (fallback): Gemini long-running predict. Requires a
 *     GOOGLE_API_KEY with Veo access (often 404s without the right tier).
 * Both return raw bytes for the caller to persist into the files store.
 */

export class VideoProviderError extends Error {
  constructor(public provider: string, public status: number, message: string) {
    super(message);
    this.name = "VideoProviderError";
  }
}

export interface GenerateVideoResult {
  bytes: Buffer;
  mime: string;
  provider: "gemini" | "higgsfield";
  model: string;
}

const VEO_MODEL = (process.env.VEO_MODEL || "veo-3.0-fast-generate-001").trim();
const POLL_INTERVAL_MS = 8_000;
const MAX_WAIT_MS = 5 * 60 * 1_000; // hard cap so a stuck job can't hang the turn forever
const BASE = "https://generativelanguage.googleapis.com/v1beta";

interface VeoOperation {
  name?: string;
  done?: boolean;
  error?: unknown;
  response?: {
    generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string; videoBytes?: string } }> };
    generatedVideos?: Array<{ video?: { uri?: string }; uri?: string }>;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface VideoOpts {
  aspectRatio?: "16:9" | "9:16";
  /** Higgsfield image2video model slug: dop | kling | seedance | minimax.
   *  Ignored for the Veo provider. Defaults to dop. */
  model?: string;
  /** Force a provider; defaults to Higgsfield when configured, else Veo. */
  provider?: "higgsfield" | "gemini";
}

// The four models Higgsfield's /v1/image2video/{model} API actually accepts
// (verified live: 422 = valid, 404 = unknown). dop takes an input_images
// array; kling/seedance/minimax take a single input_image object.
export const HF_VIDEO_MODELS = new Set(["dop", "kling", "seedance", "minimax"]);

/** Dispatcher: Higgsfield when configured/selected (Veo commonly lacks access), else Veo. */
export async function generateVideo(
  prompt: string,
  opts?: VideoOpts,
): Promise<GenerateVideoResult> {
  const hfConfigured = Boolean(process.env.HIGGSFIELD_API_KEY_ID && process.env.HIGGSFIELD_API_KEY_SECRET);
  const useHiggsfield = hfConfigured && opts?.provider !== "gemini";
  if (useHiggsfield) return generateHiggsfieldVideo(prompt, opts);
  return generateVeoVideo(prompt, opts);
}

// ─── Higgsfield: text2image (soul) → image2video (DoP) ───────────────────────
const HF_BASE = "https://platform.higgsfield.ai";
function hfAuth(): string {
  return `Key ${process.env.HIGGSFIELD_API_KEY_ID}:${process.env.HIGGSFIELD_API_KEY_SECRET}`;
}
interface HfJobSet { id?: string; jobs?: Array<{ status?: string; results?: { raw?: { url?: string }; min?: { url?: string } } }> }

async function hfStart(endpoint: string, params: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${HF_BASE}${endpoint}`, {
    method: "POST",
    headers: { Authorization: hfAuth(), "Content-Type": "application/json" },
    body: JSON.stringify({ params }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new VideoProviderError("higgsfield", res.status, `${endpoint} ${res.status}: ${t.slice(0, 240)}`);
  }
  const d = (await res.json()) as HfJobSet;
  if (!d.id) throw new VideoProviderError("higgsfield", 200, "no job id returned");
  return d.id;
}

async function hfPollResultUrl(jobSetId: string): Promise<string> {
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const res = await fetch(`${HF_BASE}/v1/job-sets/${jobSetId}`, { headers: { Authorization: hfAuth() } });
    if (!res.ok) continue;
    const d = (await res.json()) as HfJobSet;
    const job = d.jobs?.[0];
    if (!job) continue;
    if (job.status === "completed") {
      const url = job.results?.raw?.url ?? job.results?.min?.url;
      if (!url) throw new VideoProviderError("higgsfield", 200, "job completed with no result URL");
      return url;
    }
    if (job.status === "failed" || job.status === "nsfw") {
      throw new VideoProviderError("higgsfield", 500, `job ${job.status}`);
    }
  }
  throw new VideoProviderError("higgsfield", 504, `timed out after ${MAX_WAIT_MS / 1000}s`);
}

export async function generateHiggsfieldVideo(
  prompt: string,
  opts?: VideoOpts,
): Promise<GenerateVideoResult> {
  if (!prompt || prompt.trim().length === 0) throw new VideoProviderError("input", 400, "prompt is required");
  const p = prompt.trim().slice(0, 2000);
  const wh = opts?.aspectRatio === "9:16" ? "1152x2048" : "2048x1152";
  const model = opts?.model && HF_VIDEO_MODELS.has(opts.model) ? opts.model : "dop";
  // 1. Text → still image (Soul). This is what makes the whole flow a
  //    text→video pipeline even though Higgsfield's video models are all
  //    image→video.
  const imageJob = await hfStart("/v1/text2image/soul", { prompt: p, width_and_height: wh });
  const imageUrl = await hfPollResultUrl(imageJob);
  // 2. Image → video with the selected model. dop wants an input_images
  //    array; kling / seedance / minimax want a single input_image object.
  const imageObj = { type: "image_url", image_url: imageUrl };
  const videoParams: Record<string, unknown> = model === "dop"
    ? { prompt: p, input_images: [imageObj] }
    : { prompt: p, input_image: imageObj };
  const videoJob = await hfStart(`/v1/image2video/${model}`, videoParams);
  const videoUrl = await hfPollResultUrl(videoJob);
  // 3. Download the MP4.
  const dl = await fetch(videoUrl);
  if (!dl.ok) throw new VideoProviderError("higgsfield", dl.status, "failed to download the generated video");
  return {
    bytes: Buffer.from(await dl.arrayBuffer()),
    mime: dl.headers.get("content-type") ?? "video/mp4",
    provider: "higgsfield",
    model: `higgsfield-${model}`,
  };
}

// ─── Google Veo (fallback) ───────────────────────────────────────────────────
async function generateVeoVideo(
  prompt: string,
  opts?: { aspectRatio?: "16:9" | "9:16" },
): Promise<GenerateVideoResult> {
  const apiKey = process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new VideoProviderError("gemini", 0, "GOOGLE_API_KEY is not configured");
  if (!prompt || prompt.trim().length === 0) throw new VideoProviderError("input", 400, "prompt is required");
  if (prompt.length > 4000) throw new VideoProviderError("input", 400, "prompt too long (max 4000 chars)");

  // 1. Start the long-running operation.
  const startRes = await fetch(`${BASE}/models/${VEO_MODEL}:predictLongRunning?key=${apiKey}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instances: [{ prompt }], parameters: { aspectRatio: opts?.aspectRatio ?? "16:9" } }),
  });
  if (!startRes.ok) {
    const t = await startRes.text();
    throw new VideoProviderError("gemini", startRes.status, `${VEO_MODEL} start ${startRes.status}: ${t.slice(0, 280)}`);
  }
  const op = (await startRes.json()) as VeoOperation;
  if (!op.name) throw new VideoProviderError("gemini", 200, "no operation name returned");

  // 2. Poll until done (or the cap is hit).
  const deadline = Date.now() + MAX_WAIT_MS;
  let finished: VeoOperation | null = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const pollRes = await fetch(`${BASE}/${op.name}?key=${apiKey}`);
    if (!pollRes.ok) continue;
    const o = (await pollRes.json()) as VeoOperation;
    if (o.done) { finished = o; break; }
  }
  if (!finished) throw new VideoProviderError("gemini", 504, `video generation timed out after ${MAX_WAIT_MS / 1000}s`);
  if (finished.error) throw new VideoProviderError("gemini", 500, `generation error: ${JSON.stringify(finished.error).slice(0, 280)}`);

  // 3. Extract + download the video (URI form) or decode inline bytes.
  const resp = finished.response;
  const sample = resp?.generateVideoResponse?.generatedSamples?.[0];
  const uri = sample?.video?.uri ?? resp?.generatedVideos?.[0]?.video?.uri ?? resp?.generatedVideos?.[0]?.uri;
  if (uri) {
    const sep = uri.includes("?") ? "&" : "?";
    const dl = await fetch(uri.includes("key=") ? uri : `${uri}${sep}key=${apiKey}`);
    if (!dl.ok) throw new VideoProviderError("gemini", dl.status, "failed to download generated video");
    return { bytes: Buffer.from(await dl.arrayBuffer()), mime: dl.headers.get("content-type") ?? "video/mp4", provider: "gemini", model: VEO_MODEL };
  }
  if (sample?.video?.videoBytes) {
    return { bytes: Buffer.from(sample.video.videoBytes, "base64"), mime: "video/mp4", provider: "gemini", model: VEO_MODEL };
  }
  throw new VideoProviderError("gemini", 200, "no video in the completed operation response");
}
