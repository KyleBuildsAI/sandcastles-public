/**
 * Music generation via Suno. Mirrors lib/images/generate.ts: fetch-based,
 * returns raw audio bytes for the caller to persist. Suno has no single
 * official public API, so the endpoint is configurable:
 *   SUNO_API_KEY  - bearer token (required; without it the tool reports unconfigured)
 *   SUNO_API_URL  - base URL (default https://api.sunoapi.org)
 *   SUNO_MODEL    - model/version (default V4)
 * The request/response shape targets the common sunoapi.org v1 contract
 * (generate -> taskId -> poll record-info -> audioUrl) with defensive parsing.
 */

export class MusicProviderError extends Error {
  constructor(public provider: string, public status: number, message: string) {
    super(message);
    this.name = "MusicProviderError";
  }
}

export interface GenerateMusicResult {
  bytes: Buffer;
  mime: string;
  provider: "suno";
  model: string;
  title?: string;
}

const SUNO_API_URL = (process.env.SUNO_API_URL || "https://api.sunoapi.org").replace(/\/+$/, "");
const SUNO_MODEL = (process.env.SUNO_MODEL || "V4").trim();
const POLL_INTERVAL_MS = 6_000;
const MAX_WAIT_MS = 4 * 60 * 1_000;

interface SunoTrack { audioUrl?: string; audio_url?: string; title?: string }

function pickTracks(json: unknown): SunoTrack[] {
  const j = json as Record<string, unknown> | null;
  const data = (j?.data ?? j) as Record<string, unknown> | undefined;
  const candidates: unknown[] = [
    (data?.response as Record<string, unknown> | undefined)?.sunoData,
    (data as Record<string, unknown> | undefined)?.sunoData,
    (data as Record<string, unknown> | undefined)?.data,
    data,
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) return c as SunoTrack[];
  }
  return [];
}

export async function generateMusic(
  prompt: string,
  opts?: { instrumental?: boolean },
): Promise<GenerateMusicResult> {
  const apiKey = process.env.SUNO_API_KEY;
  if (!apiKey) {
    throw new MusicProviderError("suno", 0, "SUNO_API_KEY is not configured. Set SUNO_API_KEY (and optionally SUNO_API_URL) to enable music generation.");
  }
  if (!prompt || prompt.trim().length === 0) throw new MusicProviderError("input", 400, "prompt is required");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` };

  // 1. Start generation.
  const startRes = await fetch(`${SUNO_API_URL}/api/v1/generate`, {
    method: "POST",
    headers,
    body: JSON.stringify({ prompt, customMode: false, instrumental: opts?.instrumental ?? false, model: SUNO_MODEL, callBackUrl: "" }),
  });
  if (!startRes.ok) {
    const t = await startRes.text();
    throw new MusicProviderError("suno", startRes.status, `generate ${startRes.status}: ${t.slice(0, 280)}`);
  }
  const startJson = (await startRes.json()) as Record<string, unknown>;
  const data = startJson.data as Record<string, unknown> | undefined;
  const taskId = (data?.taskId ?? data?.task_id ?? startJson.taskId ?? startJson.id) as string | undefined;
  if (!taskId) throw new MusicProviderError("suno", 200, `no taskId in response: ${JSON.stringify(startJson).slice(0, 200)}`);

  // 2. Poll for the finished track.
  const deadline = Date.now() + MAX_WAIT_MS;
  let track: SunoTrack | null = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const pollRes = await fetch(`${SUNO_API_URL}/api/v1/generate/record-info?taskId=${encodeURIComponent(taskId)}`, { headers });
    if (!pollRes.ok) continue;
    const j = (await pollRes.json()) as Record<string, unknown>;
    const status = String((j.data as Record<string, unknown> | undefined)?.status ?? j.status ?? "");
    const ready = pickTracks(j).find((t) => t.audioUrl ?? t.audio_url);
    if (ready) { track = ready; break; }
    if (/fail|error/i.test(status)) throw new MusicProviderError("suno", 500, `generation ${status}`);
  }
  if (!track) throw new MusicProviderError("suno", 504, "music generation timed out or returned no audio");

  // 3. Download the audio.
  const audioUrl = track.audioUrl ?? track.audio_url!;
  const dl = await fetch(audioUrl);
  if (!dl.ok) throw new MusicProviderError("suno", dl.status, "failed to download generated audio");
  return {
    bytes: Buffer.from(await dl.arrayBuffer()),
    mime: dl.headers.get("content-type") ?? "audio/mpeg",
    provider: "suno",
    model: SUNO_MODEL,
    title: track.title,
  };
}
