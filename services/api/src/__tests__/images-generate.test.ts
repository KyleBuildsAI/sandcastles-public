/**
 * Image generation library tests (services/api/src/lib/images/generate.ts).
 *
 * This is a LIBRARY module - no Express router. It has zero local imports
 * and pulls in no external npm packages; its only I/O is the global
 * `fetch` and reads of process.env (OPENAI_API_KEY / GOOGLE_API_KEY).
 * There are no module-load-time side effects, but we still cache-bust the
 * dynamic import (mirroring wallets-routes.test.ts's startApp) so each
 * test gets a fresh module instance.
 *
 * The public surface is:
 *   - generateImage(req)                  → async, throws ImageProviderError
 *   - ImageProviderError                  → custom error class
 *   - SUPPORTED_PROVIDERS                 → readonly catalog const
 * The private helpers (resolveProvider / callOpenAI / callGemini) are
 * exercised transitively through generateImage.
 *
 * Behavioural notes verified against the source:
 *  - Empty / whitespace-only prompt → throws ImageProviderError("input", 400, "prompt is required").
 *  - prompt.length > 4000          → throws ImageProviderError("input", 400, "prompt too long ...").
 *  - resolveProvider: explicit provider with its key missing → throws (status 0).
 *    Auto prefers gemini when GOOGLE_API_KEY set, else openai, else throws.
 *  - callOpenAI: !ok → throws with r.status + truncated text (max 280 chars).
 *    b64_json present → decodes to bytes (mime image/png). url present → second
 *    fetch; bad second fetch → throws. Neither field → "unrecognized payload".
 *    Empty data array → "returned no image".
 *  - callGemini: !ok → throws. inlineData present → decodes (honors mimeType,
 *    defaults image/png). No inlineData part → "returned no image".
 *  - size defaults to "1024x1024" and is forwarded to the OpenAI body.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ── fetch fake ────────────────────────────────────────────────────────────────
interface FakeResponseSpec {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  headers?: Record<string, string>;
  throws?: Error; // if set, fetch rejects with this for the matched call
}
interface FetchRecord { url: string; init?: RequestInit }

/** Build a globalThis.fetch that returns successive specs (last one repeats). */
function installFetch(specs: FakeResponseSpec[]): { records: FetchRecord[] } {
  const records: FetchRecord[] = [];
  let i = 0;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    records.push({ url: String(url), init });
    const spec = specs[Math.min(i, specs.length - 1)];
    i += 1;
    if (spec.throws) throw spec.throws;
    const headerMap = spec.headers ?? {};
    return {
      ok: spec.ok ?? true,
      status: spec.status ?? 200,
      json: spec.json ?? (async () => ({})),
      text: spec.text ?? (async () => ""),
      arrayBuffer: spec.arrayBuffer ?? (async () => new ArrayBuffer(0)),
      headers: { get: (k: string): string | null => headerMap[k.toLowerCase()] ?? null },
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { records };
}

/** ArrayBuffer of n bytes (so Buffer.from(...).length === n). */
function bufBytes(n: number): ArrayBuffer {
  return new Uint8Array(n).buffer;
}

type GenerateModule = typeof import("../lib/images/generate.js");
async function load(): Promise<GenerateModule> {
  return import(`../lib/images/generate.js?t=${Date.now()}-${Math.random()}`);
}

function setEnv(openai: string | undefined, google: string | undefined): void {
  if (openai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = openai;
  if (google === undefined) delete process.env.GOOGLE_API_KEY;
  else process.env.GOOGLE_API_KEY = google;
}

const PROMPT = "a red cube on a marble table";

// JSON helpers for the two provider payload shapes.
const openaiB64 = (b64: string): (() => Promise<unknown>) =>
  async () => ({ data: [{ b64_json: b64 }] });
const openaiUrl = (url: string): (() => Promise<unknown>) =>
  async () => ({ data: [{ url }] });
const geminiInline = (data: string, mimeType?: string): (() => Promise<unknown>) =>
  async () => ({ candidates: [{ content: { parts: [{ inlineData: mimeType ? { data, mimeType } : { data } }] } }] });

// ── SUPPORTED_PROVIDERS catalog ──────────────────────────────────────────────
test("SUPPORTED_PROVIDERS exposes openai/gemini/auto", async () => {
  const { SUPPORTED_PROVIDERS } = await load();
  assert.deepEqual([...SUPPORTED_PROVIDERS], ["openai", "gemini", "auto"]);
});

// ── ImageProviderError shape ─────────────────────────────────────────────────
test("ImageProviderError carries provider/status/name + is an Error", async () => {
  const { ImageProviderError } = await load();
  const err = new ImageProviderError("openai", 503, "boom");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "ImageProviderError");
  assert.equal(err.provider, "openai");
  assert.equal(err.status, 503);
  assert.equal(err.message, "boom");
});

// ── input validation (no env / no fetch needed) ──────────────────────────────
test("generateImage - empty prompt throws input/400", async () => {
  setEnv("sk-x", undefined);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: "" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "input");
      assert.equal(e.status, 400);
      assert.match(e.message, /prompt is required/);
      return true;
    },
  );
});

test("generateImage - whitespace-only prompt throws input/400", async () => {
  setEnv("sk-x", undefined);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: "   \n\t " }),
    (e: unknown) => e instanceof ImageProviderError && e.message.includes("prompt is required"),
  );
});

test("generateImage - prompt over 4000 chars throws input/400", async () => {
  setEnv("sk-x", undefined);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: "a".repeat(4001) }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.status, 400);
      assert.match(e.message, /prompt too long/);
      return true;
    },
  );
});

// ── resolveProvider branches ─────────────────────────────────────────────────
test("resolveProvider - explicit openai without OPENAI_API_KEY throws (status 0)", async () => {
  setEnv(undefined, "g-key");
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "openai" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "openai");
      assert.equal(e.status, 0);
      assert.match(e.message, /OPENAI_API_KEY is not configured/);
      return true;
    },
  );
});

test("resolveProvider - explicit gemini without GOOGLE_API_KEY throws (status 0)", async () => {
  setEnv("sk-x", undefined);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "gemini" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "gemini");
      assert.equal(e.status, 0);
      assert.match(e.message, /GOOGLE_API_KEY is not configured/);
      return true;
    },
  );
});

test("resolveProvider - auto with no keys at all throws (provider=auto)", async () => {
  setEnv(undefined, undefined);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "auto");
      assert.equal(e.status, 0);
      assert.match(e.message, /No image provider configured/);
      return true;
    },
  );
});

// ── callOpenAI branches ──────────────────────────────────────────────────────
test("openai (explicit) - b64_json success returns png bytes + model gpt-image-1", async () => {
  setEnv("sk-test", undefined);
  const b64 = Buffer.from("PNGDATA-openai").toString("base64");
  const { records } = installFetch([{ ok: true, status: 200, json: openaiB64(b64) }]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "openai" });
  assert.equal(out.provider, "openai");
  assert.equal(out.model, "gpt-image-1");
  assert.equal(out.mime, "image/png");
  assert.equal(out.bytes.toString(), "PNGDATA-openai");
  // exactly one upstream call, to the OpenAI endpoint, carrying the prompt + key
  assert.equal(records.length, 1);
  assert.match(records[0].url, /api\.openai\.com\/v1\/images\/generations/);
  const init = records[0].init as RequestInit & { headers: Record<string, string>; body: string };
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer sk-test");
  const body = JSON.parse(init.body) as { model: string; prompt: string; size: string; n: number };
  assert.equal(body.model, "gpt-image-1");
  assert.equal(body.prompt, PROMPT);
  assert.equal(body.size, "1024x1024"); // default size forwarded
  assert.equal(body.n, 1);
});

test("openai - custom size is forwarded to the request body", async () => {
  setEnv("sk-test", undefined);
  const b64 = Buffer.from("x").toString("base64");
  const { records } = installFetch([{ ok: true, status: 200, json: openaiB64(b64) }]);
  const { generateImage } = await load();
  await generateImage({ prompt: PROMPT, provider: "openai", size: "1792x1024" });
  const init = records[0].init as RequestInit & { body: string };
  const body = JSON.parse(init.body) as { size: string };
  assert.equal(body.size, "1792x1024");
});

test("openai - non-ok response throws ImageProviderError with status + truncated text", async () => {
  setEnv("sk-test", undefined);
  const longText = "E".repeat(400);
  installFetch([{ ok: false, status: 429, text: async () => longText }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "openai" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "openai");
      assert.equal(e.status, 429);
      assert.match(e.message, /^gpt-image-1 429:/);
      // text is sliced to 280 chars in the message
      assert.equal(e.message.includes("E".repeat(280)), true);
      assert.equal(e.message.includes("E".repeat(281)), false);
      return true;
    },
  );
});

test("openai - empty data array → 'returned no image' (status 200)", async () => {
  setEnv("sk-test", undefined);
  installFetch([{ ok: true, status: 200, json: async () => ({ data: [] }) }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "openai" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.status, 200);
      assert.match(e.message, /returned no image/);
      return true;
    },
  );
});

test("openai - url payload triggers a 2nd fetch, returns bytes + content-type", async () => {
  setEnv("sk-test", undefined);
  const { records } = installFetch([
    { ok: true, status: 200, json: openaiUrl("https://img.example/abc.png") },
    { ok: true, status: 200, arrayBuffer: () => Promise.resolve(bufBytes(64)), headers: { "content-type": "image/jpeg" } },
  ]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "openai" });
  assert.equal(out.provider, "openai");
  assert.equal(out.mime, "image/jpeg");
  assert.equal(out.bytes.length, 64);
  assert.equal(records.length, 2);
  assert.equal(records[1].url, "https://img.example/abc.png");
});

test("openai - url payload but image fetch missing content-type → defaults image/png", async () => {
  setEnv("sk-test", undefined);
  installFetch([
    { ok: true, status: 200, json: openaiUrl("https://img.example/x.png") },
    { ok: true, status: 200, arrayBuffer: () => Promise.resolve(bufBytes(10)), headers: {} },
  ]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "openai" });
  assert.equal(out.mime, "image/png");
  assert.equal(out.bytes.length, 10);
});

test("openai - url payload but image fetch not ok → throws 'failed to fetch image url'", async () => {
  setEnv("sk-test", undefined);
  installFetch([
    { ok: true, status: 200, json: openaiUrl("https://img.example/x.png") },
    { ok: false, status: 404, arrayBuffer: () => Promise.resolve(bufBytes(0)) },
  ]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "openai" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.status, 404);
      assert.match(e.message, /failed to fetch image url/);
      return true;
    },
  );
});

test("openai - item with neither b64_json nor url → 'unrecognized payload'", async () => {
  setEnv("sk-test", undefined);
  installFetch([{ ok: true, status: 200, json: async () => ({ data: [{ revised_prompt: "nope" }] }) }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "openai" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.status, 200);
      assert.match(e.message, /unrecognized payload/);
      return true;
    },
  );
});

// ── callGemini branches ──────────────────────────────────────────────────────
test("gemini (explicit) - inlineData success returns bytes + honors mimeType", async () => {
  setEnv(undefined, "g-key");
  const data = Buffer.from("PNGDATA-gemini").toString("base64");
  const { records } = installFetch([{ ok: true, status: 200, json: geminiInline(data, "image/webp") }]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "gemini" });
  assert.equal(out.provider, "gemini");
  assert.equal(out.model, "gemini-2.5-flash-image");
  assert.equal(out.mime, "image/webp");
  assert.equal(out.bytes.toString(), "PNGDATA-gemini");
  assert.equal(records.length, 1);
  assert.match(records[0].url, /gemini-2\.5-flash-image:generateContent\?key=g-key/);
  const init = records[0].init as RequestInit & { body: string };
  const body = JSON.parse(init.body) as { contents: Array<{ parts: Array<{ text: string }> }> };
  assert.equal(body.contents[0].parts[0].text, PROMPT);
});

test("gemini - inlineData without mimeType defaults to image/png", async () => {
  setEnv(undefined, "g-key");
  const data = Buffer.from("y").toString("base64");
  installFetch([{ ok: true, status: 200, json: geminiInline(data) }]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "gemini" });
  assert.equal(out.mime, "image/png");
});

test("gemini - non-ok response throws with status + truncated text", async () => {
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 500, text: async () => "G".repeat(400) }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "gemini" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.provider, "gemini");
      assert.equal(e.status, 500);
      assert.match(e.message, /^gemini-2\.5-flash-image 500:/);
      assert.equal(e.message.includes("G".repeat(280)), true);
      assert.equal(e.message.includes("G".repeat(281)), false);
      return true;
    },
  );
});

test("gemini - response ok but no inlineData part → 'returned no image'", async () => {
  setEnv(undefined, "g-key");
  installFetch([{ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "just words" }] } }] }) }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "gemini" }),
    (e: unknown) => {
      assert.ok(e instanceof ImageProviderError);
      assert.equal(e.status, 200);
      assert.match(e.message, /returned no image/);
      return true;
    },
  );
});

test("gemini - empty candidates → 'returned no image'", async () => {
  setEnv(undefined, "g-key");
  installFetch([{ ok: true, status: 200, json: async () => ({ candidates: [] }) }]);
  const { generateImage, ImageProviderError } = await load();
  await assert.rejects(
    () => generateImage({ prompt: PROMPT, provider: "gemini" }),
    (e: unknown) => e instanceof ImageProviderError && e.message.includes("returned no image"),
  );
});

// ── auto resolution → which provider actually runs ───────────────────────────
test("auto - prefers gemini when GOOGLE_API_KEY present (even if OPENAI also set)", async () => {
  setEnv("sk-test", "g-key");
  const data = Buffer.from("auto-gemini").toString("base64");
  const { records } = installFetch([{ ok: true, status: 200, json: geminiInline(data) }]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT, provider: "auto" });
  assert.equal(out.provider, "gemini");
  assert.match(records[0].url, /generativelanguage\.googleapis\.com/);
});

test("auto (default provider) - falls back to openai when only OPENAI_API_KEY set", async () => {
  setEnv("sk-test", undefined);
  const b64 = Buffer.from("auto-openai").toString("base64");
  const { records } = installFetch([{ ok: true, status: 200, json: openaiB64(b64) }]);
  const { generateImage } = await load();
  const out = await generateImage({ prompt: PROMPT }); // no provider → auto
  assert.equal(out.provider, "openai");
  assert.match(records[0].url, /api\.openai\.com/);
});
