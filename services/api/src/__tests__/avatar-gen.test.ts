/**
 * avatar-gen library tests (services/api/src/lib/avatar-gen.ts).
 *
 * This is a LIBRARY module - no Express router. The harness mocks every
 * I/O dependency (fs, the observability logger) BEFORE a cache-busted
 * dynamic import, then calls the single async export `generateAvatar`
 * with crafted inputs while overriding globalThis.fetch per-test to
 * drive each provider/error branch. We also assert the exported
 * AVATAR_MODELS catalog shape.
 *
 * The private helpers (generateWithPollinations / generateWithOpenAI /
 * generateWithGeminiFlashOnly / downloadAndSave / humanizeError /
 * truncate) are exercised transitively through generateAvatar. The
 * dead helpers (generateWithImagen4 / generateWithGemini) are never
 * referenced by the public API and are therefore not reachable.
 *
 * Behavioural notes verified against the source:
 *  - chatgpt/gemini with the relevant env key unset → THROWS the
 *    "not set up" message (not a {success:false} return).
 *  - On any provider failure, generateAvatar re-throws a NEW Error whose
 *    message is humanizeError(provider, err) - so we assert on the
 *    humanized text, not the raw provider error.
 *  - Pollinations only sleeps (2/4/8s backoff) on HTTP 429. Every other
 *    branch (ok, non-429 !ok → break, <1024 empty → continue, thrown
 *    "aborted" → break) is delay-free, so the tests stay fast and never
 *    hit a real 429.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ── In-memory fs sink + fetch script ──────────────────────────────────────────
interface WriteCall { path: string; bytes: Buffer }
interface FsSink {
  writes: WriteCall[];
  mkdirs: string[];
  existing: boolean; // existsSync(AVATAR_DIR) → controls whether mkdir runs
}
const fsSink: FsSink = { writes: [], mkdirs: [], existing: false };

interface LogCall { level: string; component: string; message: string }
const logSink: { calls: LogCall[] } = { calls: [] };

function resetSinks(): void {
  fsSink.writes = [];
  fsSink.mkdirs = [];
  fsSink.existing = false;
  logSink.calls = [];
}

// fs is a built-in; mock just the three named functions the module imports.
mock.module("fs", {
  namedExports: {
    existsSync: (_p: string): boolean => fsSink.existing,
    mkdirSync: (p: string): void => { fsSink.mkdirs.push(String(p)); },
    writeFileSync: (p: string, data: Buffer): void => {
      fsSink.writes.push({ path: String(p), bytes: Buffer.isBuffer(data) ? data : Buffer.from(String(data)) });
    },
  },
});

// The logger pulls in db.js; mock both so the module loads with no real I/O.
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string): Promise<void> => {
      logSink.calls.push({ level, component, message });
      return Promise.resolve();
    },
  },
});
mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (): Promise<{ rows: unknown[] }> => ({ rows: [] }),
  },
});

// ── fetch fake ────────────────────────────────────────────────────────────────
interface FakeResponseSpec {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  arrayBuffer?: () => Promise<ArrayBuffer>;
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
    return {
      ok: spec.ok ?? true,
      status: spec.status ?? 200,
      json: spec.json ?? (async () => ({})),
      text: spec.text ?? (async () => ""),
      arrayBuffer: spec.arrayBuffer ?? (async () => new ArrayBuffer(0)),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { records };
}

/** ArrayBuffer of n bytes (so Buffer.from(...).length === n). */
function bufBytes(n: number): ArrayBuffer {
  return new Uint8Array(n).buffer;
}

type AvatarGenModule = typeof import("../lib/avatar-gen.js");
async function load(): Promise<AvatarGenModule> {
  return import(`../lib/avatar-gen.js?t=${Date.now()}-${Math.random()}`);
}

const SLUG = "acme-bot";
const PROMPT = "a friendly robot mascot";

function setEnv(openai: string | undefined, google: string | undefined): void {
  if (openai === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = openai;
  if (google === undefined) delete process.env.GOOGLE_API_KEY;
  else process.env.GOOGLE_API_KEY = google;
}

// ── AVATAR_MODELS catalog ──────────────────────────────────────────────────────
test("AVATAR_MODELS exposes fast/gemini/chatgpt with key requirements", async () => {
  resetSinks();
  const { AVATAR_MODELS } = await load();
  assert.deepEqual(AVATAR_MODELS.map((m) => m.id), ["fast", "gemini", "chatgpt"]);
  const fast = AVATAR_MODELS.find((m) => m.id === "fast");
  const gemini = AVATAR_MODELS.find((m) => m.id === "gemini");
  const chatgpt = AVATAR_MODELS.find((m) => m.id === "chatgpt");
  assert.ok(fast && gemini && chatgpt);
  assert.equal(fast.requiresKey, undefined);
  assert.equal(gemini.requiresKey, "google");
  assert.equal(chatgpt.requiresKey, "openai");
  assert.ok(AVATAR_MODELS.every((m) => m.promptAware === true));
});

// ── ensureDir branch ────────────────────────────────────────────────────────────
test("creates AVATAR_DIR when it does not exist (fast success)", async () => {
  resetSinks();
  fsSink.existing = false; // dir missing → mkdirSync called
  installFetch([{ ok: true, status: 200, arrayBuffer: async () => bufBytes(2048) }]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT, "fast");
  assert.equal(out.provider, "fast");
  assert.equal(fsSink.mkdirs.length, 1);
  assert.equal(fsSink.mkdirs[0], "/workspace/avatars");
});

test("skips mkdir when AVATAR_DIR already exists", async () => {
  resetSinks();
  fsSink.existing = true; // dir present → no mkdir
  installFetch([{ ok: true, status: 200, arrayBuffer: async () => bufBytes(2048) }]);
  const { generateAvatar } = await load();
  await generateAvatar(SLUG, PROMPT, "fast");
  assert.equal(fsSink.mkdirs.length, 0);
});

// ── fast / Pollinations ─────────────────────────────────────────────────────────
test("fast: success writes png and returns provider=fast + logs", async () => {
  resetSinks();
  fsSink.existing = true;
  const { records } = installFetch([{ ok: true, status: 200, arrayBuffer: async () => bufBytes(4096) }]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT, "fast");
  assert.deepEqual(out, { url: `/avatars/${SLUG}.png`, path: `/workspace/avatars/${SLUG}.png`, provider: "fast" });
  assert.equal(fsSink.writes.length, 1);
  assert.equal(fsSink.writes[0].path, `/workspace/avatars/${SLUG}.png`);
  assert.equal(fsSink.writes[0].bytes.length, 4096);
  // Built the Pollinations Flux URL with the encoded full prompt.
  assert.match(records[0].url, /^https:\/\/image\.pollinations\.ai\/prompt\//);
  assert.match(records[0].url, /model=flux/);
  assert.match(records[0].url, /Subject%3A%20a%20friendly%20robot%20mascot/);
  const logged = logSink.calls.find((c) => c.component === "avatar");
  assert.ok(logged && /Pollinations \(Fast\)/.test(logged.message));
});

test("fast: default model (no 3rd arg) routes to Pollinations", async () => {
  resetSinks();
  fsSink.existing = true;
  installFetch([{ ok: true, status: 200, arrayBuffer: async () => bufBytes(2048) }]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT); // default = "fast"
  assert.equal(out.provider, "fast");
});

test("fast: empty image (<1024 bytes) exhausts both models → humanized 'empty' error", async () => {
  resetSinks();
  fsSink.existing = true;
  // Every attempt returns ok but a tiny buffer → continue → after 3 attempts on
  // both flux and turbo, throws lastError "...returned empty image".
  const { records } = installFetch([{ ok: true, status: 200, arrayBuffer: async () => bufBytes(10) }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "fast"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fast image generation returned an empty result/);
      return true;
    },
  );
  assert.equal(fsSink.writes.length, 0);
  // 3 flux attempts + 3 turbo attempts = 6 fetches, no file written.
  assert.equal(records.length, 6);
});

test("fast: non-429 !ok (503) breaks each model → humanized 5xx unavailable error", async () => {
  resetSinks();
  fsSink.existing = true;
  const { records } = installFetch([{ ok: false, status: 503, arrayBuffer: async () => bufBytes(0) }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "fast"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fast image service is temporarily unavailable/);
      return true;
    },
  );
  // Non-429 → break per model → exactly one fetch per model (flux, turbo).
  assert.equal(records.length, 2);
});

test("fast: thrown 'aborted' (timeout) breaks each model → humanized timeout error", async () => {
  resetSinks();
  fsSink.existing = true;
  const { records } = installFetch([{ throws: new Error("The operation was aborted") }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "fast"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fast image generation timed out/);
      return true;
    },
  );
  // "aborted" → break per model → one fetch each (flux, turbo), no backoff delay.
  assert.equal(records.length, 2);
});

test("fast: generic thrown error (non-aborted) falls through to default humanized text", async () => {
  resetSinks();
  fsSink.existing = true;
  // A thrown error without "aborted": loops all 3 attempts on flux then 3 on turbo
  // (no sleep because the sleep only fires on the 429 branch), then default text.
  const { records } = installFetch([{ throws: new Error("socket hang up") }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "fast"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fast image generation failed\. Try again/);
      assert.match(err.message, /socket hang up/);
      return true;
    },
  );
  assert.equal(records.length, 6);
});

// ── chatgpt ──────────────────────────────────────────────────────────────────────
test("chatgpt: missing OPENAI_API_KEY throws 'not set up' before any fetch", async () => {
  resetSinks();
  setEnv(undefined, undefined);
  const calledFetch = { n: 0 };
  globalThis.fetch = (async () => { calledFetch.n += 1; return {} as Response; }) as unknown as typeof fetch;
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ChatGPT is not set up\. Add an OPENAI_API_KEY/);
      return true;
    },
  );
  assert.equal(calledFetch.n, 0);
});

test("chatgpt: OpenAI returns url → downloadAndSave fetches it → provider=chatgpt", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  const imgUrl = "https://cdn.openai.example/img.png";
  const { records } = installFetch([
    { ok: true, status: 200, json: async () => ({ data: [{ url: imgUrl }] }) }, // generations
    { ok: true, status: 200, arrayBuffer: async () => bufBytes(3000) },          // downloadAndSave
  ]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT, "chatgpt");
  assert.deepEqual(out, { url: `/avatars/${SLUG}.png`, path: `/workspace/avatars/${SLUG}.png`, provider: "chatgpt" });
  assert.equal(records[0].url, "https://api.openai.com/v1/images/generations");
  // Authorization header carries the env key.
  const headers = (records[0].init?.headers ?? {}) as Record<string, string>;
  assert.equal(headers["Authorization"], "Bearer sk-test");
  assert.equal(records[1].url, imgUrl); // second fetch downloads the image
  assert.equal(fsSink.writes.length, 1);
  assert.equal(fsSink.writes[0].bytes.length, 3000);
});

test("chatgpt: OpenAI returns b64_json → downloadAndSave decodes data URI (no 2nd fetch)", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  const b64 = Buffer.from("PNGDATA").toString("base64");
  const { records } = installFetch([
    { ok: true, status: 200, json: async () => ({ data: [{ b64_json: b64 }] }) },
  ]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT, "chatgpt");
  assert.equal(out.provider, "chatgpt");
  // data: URI path → only the generations fetch happened.
  assert.equal(records.length, 1);
  assert.equal(fsSink.writes.length, 1);
  assert.equal(fsSink.writes[0].bytes.toString("utf8"), "PNGDATA");
});

test("chatgpt: download step !ok → humanized generic chatgpt error", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([
    { ok: true, status: 200, json: async () => ({ data: [{ url: "https://x/y.png" }] }) },
    { ok: false, status: 500, arrayBuffer: async () => bufBytes(0) }, // download fails
  ]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ChatGPT couldn't generate this image/);
      return true;
    },
  );
});

test("chatgpt: API 429 → humanized rate-limit message", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: false, status: 429, text: async () => "Too many requests, rate limit" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /ChatGPT is rate-limited right now/);
      return true;
    },
  );
});

test("chatgpt: insufficient_quota → humanized 'no remaining credits'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: false, status: 400, text: async () => "insufficient_quota: you ran out" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /ChatGPT has no remaining credits/.test((err as Error).message),
  );
});

test("chatgpt: billing_hard_limit → humanized billing message", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: false, status: 400, text: async () => "billing_hard_limit reached" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /over its billing hard limit/.test((err as Error).message),
  );
});

test("chatgpt: invalid_api_key → humanized key message", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: false, status: 401, text: async () => "invalid_api_key supplied" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /API key is invalid or revoked/.test((err as Error).message),
  );
});

test("chatgpt: content_policy → humanized 'rejected as unsafe'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: false, status: 400, text: async () => "content_policy violation" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /rejected this prompt as unsafe/.test((err as Error).message),
  );
});

test("chatgpt: empty data array → 'OpenAI returned no image' → humanized generic", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: true, status: 200, json: async () => ({ data: [] }) }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /ChatGPT couldn't generate this image/.test((err as Error).message),
  );
});

test("chatgpt: item present but neither url nor b64 → 'unrecognized image format' humanized", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv("sk-test", undefined);
  installFetch([{ ok: true, status: 200, json: async () => ({ data: [{}] }) }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "chatgpt"),
    (err: unknown) => /ChatGPT couldn't generate this image/.test((err as Error).message),
  );
});

// ── gemini ─────────────────────────────────────────────────────────────────────
test("gemini: missing GOOGLE_API_KEY throws 'not set up' before any fetch", async () => {
  resetSinks();
  setEnv(undefined, undefined);
  const calledFetch = { n: 0 };
  globalThis.fetch = (async () => { calledFetch.n += 1; return {} as Response; }) as unknown as typeof fetch;
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Gemini is not set up\. Add a GOOGLE_API_KEY/);
      return true;
    },
  );
  assert.equal(calledFetch.n, 0);
});

test("gemini: inlineData present → writes decoded png, provider=gemini + logs", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  const data = Buffer.from("GEMINIPNG").toString("base64");
  const { records } = installFetch([
    { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { data, mimeType: "image/png" } }] } }] }) },
  ]);
  const { generateAvatar } = await load();
  const out = await generateAvatar(SLUG, PROMPT, "gemini");
  assert.deepEqual(out, { url: `/avatars/${SLUG}.png`, path: `/workspace/avatars/${SLUG}.png`, provider: "gemini" });
  assert.match(records[0].url, /gemini-2\.5-flash-image:generateContent\?key=g-key/);
  assert.equal(fsSink.writes.length, 1);
  assert.equal(fsSink.writes[0].bytes.toString("utf8"), "GEMINIPNG");
  const logged = logSink.calls.find((c) => c.component === "avatar");
  assert.ok(logged && /via Gemini/.test(logged.message));
});

test("gemini: response ok but no inlineData → 'no image data' → humanized generic", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{}] } }] }) }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /Gemini couldn't generate this image/.test((err as Error).message),
  );
  assert.equal(fsSink.writes.length, 0);
});

test("gemini: 429 quota → humanized 'free tier quota is exhausted'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 429, text: async () => "exceeded your current quota" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /free tier quota is exhausted/.test((err as Error).message),
  );
});

test("gemini: 'paid plan' → humanized 'requires a paid Gemini API plan'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 400, text: async () => "this model is only available on paid plan" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /requires a paid Gemini API plan/.test((err as Error).message),
  );
});

test("gemini: 403 api key not valid → humanized key message", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 403, text: async () => "API key not valid. Please pass a valid API key." }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /Gemini API key is invalid or has insufficient permissions/.test((err as Error).message),
  );
});

test("gemini: safety block → humanized 'blocked this prompt for safety'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 400, text: async () => "request blocked by safety filters" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /blocked this prompt for safety reasons/.test((err as Error).message),
  );
});

test("gemini: 404 not found → humanized 'isn't available on this account or region'", async () => {
  resetSinks();
  fsSink.existing = true;
  setEnv(undefined, "g-key");
  installFetch([{ ok: false, status: 404, text: async () => "model not found" }]);
  const { generateAvatar } = await load();
  await assert.rejects(
    () => generateAvatar(SLUG, PROMPT, "gemini"),
    (err: unknown) => /isn't available on this account or region/.test((err as Error).message),
  );
});
