/**
 * Integration tests for the opportunistic WorkstationManager + llm.ts hook.
 *
 * Hermetic: stands up fake LM Studio and LiteLLM HTTP servers on loopback,
 * writes a temporary workstation.json, then drives chatCompletion through
 * each scenario.
 *
 * Run from services/api with:  npm run test:workstation
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmpDir = mkdtempSync(join(tmpdir(), "sandcastles-wstest-"));

// Pinned ports so the singleton's cached config remains valid across tests.
// If these collide with a real listener the suite fails loudly - pick high
// numbers that aren't typical service ports.
const LM_STUDIO_PORT = 39_234;
const LITELLM_PORT = 39_235;

function startFakeLmStudio(port: number, ok: { value: boolean }): Server {
  const srv = createServer((req, res) => {
    if (!ok.value) {
      res.socket?.destroy();
      return;
    }
    if (req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "liquid/lfm2-1.2b", object: "model" }] }));
      return;
    }
    if (req.url?.startsWith("/api/v0/models")) {
      // LM Studio native API - includes per-row `state` so we can
      // distinguish loaded vs downloaded.
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        data: [
          { id: "liquid/lfm2-1.2b", state: "loaded" },
          { id: "qwen/qwen3-4b-2507", state: "not-loaded" },
        ],
      }));
      return;
    }
    if (req.url?.startsWith("/v1/chat/completions")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "OK from local" } }],
        model: "local-lfm2-1.2b",
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      }));
      return;
    }
    res.writeHead(404); res.end();
  });
  srv.listen(port, "127.0.0.1");
  return srv;
}

function startFakeLiteLLM(port: number, calls: Array<{ model: string }>): Server {
  const srv = createServer((req, res) => {
    if (req.url?.startsWith("/v1/chat/completions")) {
      let body = "";
      req.on("data", (c) => body += c);
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { model: string };
        calls.push({ model: parsed.model });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { role: "assistant", content: `OK from ${parsed.model}` } }],
          model: parsed.model,
          usage: { prompt_tokens: 5, completion_tokens: 3 },
        }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  srv.listen(port, "127.0.0.1");
  return srv;
}

function closeServer(srv: Server): Promise<void> {
  return new Promise((resolve) => {
    srv.closeAllConnections?.();
    srv.close(() => resolve());
  });
}

async function setup() {
  const lmOk = { value: true };
  const lmSrv = startFakeLmStudio(LM_STUDIO_PORT, lmOk);
  const litellmCalls: Array<{ model: string }> = [];
  const litellmSrv = startFakeLiteLLM(LITELLM_PORT, litellmCalls);

  // Wait for both to be listening
  await new Promise<void>((r) => lmSrv.listening ? r() : lmSrv.once("listening", () => r()));
  await new Promise<void>((r) => litellmSrv.listening ? r() : litellmSrv.once("listening", () => r()));

  const cfgPath = join(tmpDir, "workstation.json");
  writeFileSync(cfgPath, JSON.stringify({
    workstation: { tailscale_hostname: "fake.local", tailscale_ipv4: "127.0.0.1", lm_studio_port: LM_STUDIO_PORT },
    lm_studio: { default_model: "local-lfm2-1.2b", available_models: [] },
  }));

  process.env.WORKSTATION_CONFIG_PATH = cfgPath;
  process.env.LITELLM_URL = `http://127.0.0.1:${LITELLM_PORT}`;
  process.env.LITELLM_API_KEY = "test";

  return { lmOk, lmSrv, litellmSrv, litellmCalls };
}

interface RouterStubs {
  getModelMetadata: (name: string) => Promise<unknown>;
  resolveModel: (ctx: unknown) => Promise<unknown>;
  calculateCost: (a: number, b: number, c: number, d: number) => number;
  logCost: (...args: unknown[]) => Promise<void>;
}

// Shared stub state - tests mutate `routerStubs.*` between runs because
// mock.module() can only be installed once per path.
const routerStubs: RouterStubs = {
  getModelMetadata: async (name: string) => {
    if (name === "local-lfm2-1.2b") return { name, requiresWorkstation: true, privacyTier: "local", provider: "lm_studio" };
    if (name === "claude-haiku-4-5") return { name, requiresWorkstation: false, privacyTier: "cloud", provider: "anthropic" };
    return null;
  },
  resolveModel: async () => { throw new Error("resolveModel not stubbed for this test"); },
  calculateCost: () => 0,
  logCost: async () => {},
};

function resetRouterStubs(): void {
  routerStubs.getModelMetadata = async (name: string) => {
    if (name === "local-lfm2-1.2b") return { name, requiresWorkstation: true, privacyTier: "local", provider: "lm_studio" };
    if (name === "claude-haiku-4-5") return { name, requiresWorkstation: false, privacyTier: "cloud", provider: "anthropic" };
    return null;
  };
  routerStubs.resolveModel = async () => { throw new Error("resolveModel not stubbed for this test"); };
  routerStubs.calculateCost = () => 0;
  routerStubs.logCost = async () => {};
}

// Install module mocks ONCE at file load time. The stubs forward to
// routerStubs.* so individual tests can swap behavior without re-mocking.
mock.module("../lib/router.js", {
  namedExports: {
    getModelMetadata: ((name: string) => routerStubs.getModelMetadata(name)) as RouterStubs["getModelMetadata"],
    resolveModel: ((ctx: unknown) => routerStubs.resolveModel(ctx)) as RouterStubs["resolveModel"],
    calculateCost: ((a, b, c, d) => routerStubs.calculateCost(a, b, c, d)) as RouterStubs["calculateCost"],
    logCost: ((...args: unknown[]) => routerStubs.logCost(...args)) as RouterStubs["logCost"],
  },
});
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

async function importFresh(): Promise<{
  WorkstationManager: typeof import("../lib/workstation-manager.js").WorkstationManager;
  chatCompletion: typeof import("../lib/llm.js").chatCompletion;
}> {
  const stamp = Date.now() + Math.random();
  const wm = await import(`../lib/workstation-manager.js?t=${stamp}`);
  const llm = await import(`../lib/llm.js?t=${stamp}`);
  return { WorkstationManager: wm.WorkstationManager, chatCompletion: llm.chatCompletion };
}

test("workstation reachable → call succeeds against local model", async () => {
  resetRouterStubs();
  const { lmSrv, litellmSrv, litellmCalls } = await setup();
  const { WorkstationManager, chatCompletion } = await importFresh();

  const wm = new WorkstationManager();
  await wm.initialize();
  assert.equal(wm.isAvailable(), true);

  const res = await chatCompletion(
    [{ role: "user", content: "ping" }],
    "local-lfm2-1.2b",
    { maxTokens: 8 }
  );
  assert.equal(res.content, "OK from local-lfm2-1.2b");
  assert.equal(litellmCalls.at(-1)?.model, "local-lfm2-1.2b");

  await closeServer(lmSrv); await closeServer(litellmSrv); wm.shutdown();
});

test("workstation off + Private Mode → fails fast within timeout", async () => {
  resetRouterStubs();
  const { lmOk, lmSrv, litellmSrv, litellmCalls } = await setup();
  lmOk.value = false;
  const { chatCompletion } = await importFresh();
  // The chatCompletion path uses the singleton - force a fresh ping so it
  // sees the now-down LM Studio rather than a stale AVAILABLE from a
  // prior test run.
  const wmModule = await import("../lib/workstation-manager.js");
  await wmModule.getWorkstationManager().refreshAvailability();

  const before = Date.now();
  await assert.rejects(
    chatCompletion(
      [{ role: "user", content: "ping" }],
      "local-lfm2-1.2b",
      { maxTokens: 8, privacy: "required" }
    ),
    /Local inference unavailable/
  );
  const elapsed = Date.now() - before;
  assert.ok(elapsed < 8_000, `expected fail-fast under 8s, got ${elapsed}ms`);
  assert.equal(litellmCalls.length, 0, "LiteLLM must not be called when workstation is off in Private Mode");

  await closeServer(lmSrv); await closeServer(litellmSrv);
});

test("workstation off + non-Private → falls back to cloud transparently", async () => {
  resetRouterStubs();
  const { lmOk, lmSrv, litellmSrv, litellmCalls } = await setup();
  lmOk.value = false;

  // Force singleton to re-ping so it reflects the down workstation.
  const wmModule = await import("../lib/workstation-manager.js");
  await wmModule.getWorkstationManager().refreshAvailability();

  // Route through resolveModel so chatCompletion has a fallback chain.
  routerStubs.resolveModel = async () => ({
    modelName: "local-lfm2-1.2b",
    litellmModel: "local-lfm2-1.2b",
    provider: "lm_studio",
    reason: "test",
    fallbackChain: ["claude-haiku-4-5"],
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
    requiresWorkstation: true,
    privacyTier: "local",
  });
  const { chatCompletion } = await importFresh();

  const res = await chatCompletion(
    [{ role: "user", content: "ping" }],
    undefined,
    { maxTokens: 8, routingContext: { context: "test" } }
  );
  assert.equal(res.content, "OK from claude-haiku-4-5");
  assert.equal(litellmCalls.at(-1)?.model, "claude-haiku-4-5");

  await closeServer(lmSrv); await closeServer(litellmSrv);
});

test("workstation comes online mid-session → next call routes locally", async () => {
  resetRouterStubs();
  const { lmOk, lmSrv, litellmSrv, litellmCalls } = await setup();
  lmOk.value = false;
  const { chatCompletion } = await importFresh();

  // Use the same singleton chatCompletion uses, and force it to reflect
  // the workstation being off at the start of the session.
  const wmModule = await import("../lib/workstation-manager.js");
  const wm = wmModule.getWorkstationManager();
  await wm.refreshAvailability();
  assert.equal(wm.isAvailable(), false);

  // Workstation comes online mid-session.
  lmOk.value = true;

  const ok = await wm.waitForAvailable(5_000);
  assert.equal(ok, true);
  assert.equal(wm.isAvailable(), true);

  const res = await chatCompletion(
    [{ role: "user", content: "ping" }],
    "local-lfm2-1.2b",
    { maxTokens: 8 }
  );
  assert.equal(res.content, "OK from local-lfm2-1.2b");
  assert.equal(litellmCalls.at(-1)?.model, "local-lfm2-1.2b");

  await closeServer(lmSrv); await closeServer(litellmSrv);
});

test("warnAtStartup emits models-resident-at-startup when LM Studio has loaded models", async () => {
  resetRouterStubs();
  const { lmSrv, litellmSrv } = await setup();
  const { WorkstationManager } = await importFresh();

  const wm = new WorkstationManager();
  let captured: { models: string[] } | null = null;
  wm.on("models-resident-at-startup", (p: { models: string[] }) => { captured = p; });

  // Drive warnAtStartup directly so the assertion isn't racing initialize()'s
  // fire-and-forget. (Production code path: initialize → warnAtStartup as
  // fire-and-forget; tested in isolation here.)
  // Brief retry to absorb any port-rebind race from the prior test's setup().
  let ready = false;
  for (let i = 0; i < 5 && !ready; i++) {
    await wm.refreshAvailability();
    ready = wm.isAvailable();
    if (!ready) await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(wm.isAvailable(), true);
  await wm.warnAtStartup();
  assert.ok(captured, "warnAtStartup should have emitted when LM Studio reports a loaded model");
  if (captured) assert.ok((captured as { models: string[] }).models.includes("liquid/lfm2-1.2b"));

  await closeServer(lmSrv); await closeServer(litellmSrv); wm.shutdown();
});
