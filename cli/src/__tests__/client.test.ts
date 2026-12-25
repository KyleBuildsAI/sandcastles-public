/**
 * Tests for cli/src/client.ts - the SandCastles API client built on global
 * fetch. Mirrors the node:test + mock.module idiom from the API service tests
 * (skills-lib / wallets-routes): mock every I/O dependency BEFORE a
 * cache-busting dynamic import, then drive each exported method.
 *
 * MOCKED:
 *   - node:fs  (drives token + config file state for loadToken/saveToken/
 *     clearToken AND the config.ts loadConfig() path, which client.ts imports)
 *   - globalThis.fetch  (scripted ok/!ok/throw/json/text per test)
 *   - globalThis.WebSocket  (fake socket capturing handlers)
 *   - process.env  (SANDCASTLES_API_URL / NODE_TLS_REJECT_UNAUTHORIZED)
 *
 * REAL (free coverage): config.ts resolveApiUrl/shouldSkipTlsVerification,
 * URLSearchParams, JSON.stringify. undici is NOT installed, so the
 * installInsecureDispatcher() dynamic import lands in its catch branch.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { homedir } from "node:os";

// ─── In-memory fake filesystem driving node:fs ────────────────────────────────
// client.ts saveToken/loadToken/clearToken and config.ts loadConfig all hit
// node:fs. We back them with a Map keyed by absolute path.

interface FsState {
  files: Map<string, string>;
  mkdirCalls: Array<{ path: string; opts: unknown }>;
  writeCalls: Array<{ path: string; data: string; opts: unknown }>;
  unlinkCalls: string[];
  readThrows: boolean;
  unlinkThrows: boolean;
}

const FS: FsState = {
  files: new Map<string, string>(),
  mkdirCalls: [],
  writeCalls: [],
  unlinkCalls: [],
  readThrows: false,
  unlinkThrows: false,
};

function resetFs(): void {
  FS.files = new Map<string, string>();
  FS.mkdirCalls = [];
  FS.writeCalls = [];
  FS.unlinkCalls = [];
  FS.readThrows = false;
  FS.unlinkThrows = false;
}

mock.module("node:fs", {
  namedExports: {
    existsSync: (p: string): boolean => FS.files.has(String(p)),
    readFileSync: (p: string, _enc?: string): string => {
      if (FS.readThrows) throw new Error("EACCES read");
      const v = FS.files.get(String(p));
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
    writeFileSync: (p: string, data: string, opts: unknown): void => {
      FS.writeCalls.push({ path: String(p), data: String(data), opts });
      FS.files.set(String(p), String(data));
    },
    mkdirSync: (p: string, opts: unknown): void => {
      FS.mkdirCalls.push({ path: String(p), opts });
    },
    unlinkSync: (p: string): void => {
      if (FS.unlinkThrows) throw new Error("EACCES unlink");
      FS.unlinkCalls.push(String(p));
      FS.files.delete(String(p));
    },
  },
});

// ─── Scripted fetch ───────────────────────────────────────────────────────────

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

interface ScriptedResponse {
  ok?: boolean;
  status?: number;
  // json() body; if jsonThrows, json() rejects (simulates non-JSON body)
  json?: unknown;
  jsonThrows?: boolean;
  // when set, fetch() itself rejects (network error)
  networkError?: Error;
}

interface FetchState {
  calls: FetchCall[];
  queue: ScriptedResponse[];
}

const FETCH: FetchState = { calls: [], queue: [] };

function resetFetch(): void {
  FETCH.calls = [];
  FETCH.queue = [];
}

function makeResponse(spec: ScriptedResponse): Response {
  const status = spec.status ?? (spec.ok === false ? 500 : 200);
  const ok = spec.ok ?? (status >= 200 && status < 300);
  const body = {
    ok,
    status,
    json: async (): Promise<unknown> => {
      if (spec.jsonThrows) throw new SyntaxError("Unexpected token < in JSON");
      return spec.json;
    },
  };
  return body as unknown as Response;
}

const fakeFetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
  FETCH.calls.push({ url: String(input), init });
  const spec = FETCH.queue.shift();
  if (!spec) throw new Error(`unexpected fetch (no scripted response) for ${String(input)}`);
  if (spec.networkError) throw spec.networkError;
  return makeResponse(spec);
}) as unknown as typeof fetch;

function enqueue(...specs: ScriptedResponse[]): void {
  FETCH.queue.push(...specs);
}

// ─── Fake WebSocket ─────────────────────────────────────────────────────────--

interface WsState {
  instances: FakeWebSocket[];
  throwOnConstruct: boolean;
}
const WS: WsState = { instances: [], throwOnConstruct: false };

function resetWs(): void {
  WS.instances = [];
  WS.throwOnConstruct = false;
}

class FakeWebSocket {
  url: string;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    if (WS.throwOnConstruct) throw new Error("ws construct boom");
    this.url = url;
    WS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
}

// ─── Globals save/restore ──────────────────────────────────────────────────--

const realFetch = globalThis.fetch;
const realWebSocket = (globalThis as unknown as Record<string, unknown>).WebSocket;
const realApiUrlEnv = process.env.SANDCASTLES_API_URL;
const realTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

function installGlobals(): void {
  globalThis.fetch = fakeFetch;
  (globalThis as unknown as Record<string, unknown>).WebSocket = FakeWebSocket as unknown as typeof WebSocket;
}

function restoreGlobals(): void {
  globalThis.fetch = realFetch;
  (globalThis as unknown as Record<string, unknown>).WebSocket = realWebSocket;
  if (realApiUrlEnv === undefined) delete process.env.SANDCASTLES_API_URL;
  else process.env.SANDCASTLES_API_URL = realApiUrlEnv;
  if (realTlsEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = realTlsEnv;
}

// ─── Cache-busting dynamic import ─────────────────────────────────────────────

type ClientModule = typeof import("../client.js");
async function load(): Promise<ClientModule> {
  return import(`../client.js?t=${Date.now()}-${Math.random()}`) as Promise<ClientModule>;
}

const BASE = "http://api.test:3100";

// Establish a clean baseline before each test body. Returns the loaded module.
async function setup(opts: { tlsEnv?: string } = {}): Promise<ClientModule> {
  resetFs();
  resetFetch();
  resetWs();
  installGlobals();
  // Pin the API URL via env so resolveApiUrl is deterministic and config-file
  // lookups (loadConfig) see an empty fake FS.
  process.env.SANDCASTLES_API_URL = BASE;
  if (opts.tlsEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = opts.tlsEnv;
  return load();
}

// Compute the token path the same way client.ts does:
// join(homedir(), ".sandcastles", "token").
function tokenPath(): string {
  return join(homedir(), ".sandcastles", "token");
}

function seedToken(value: string): void {
  FS.files.set(tokenPath(), value);
}

const lastInit = (): RequestInit => {
  const c = FETCH.calls[FETCH.calls.length - 1];
  return c.init ?? {};
};
const lastHeaders = (): Record<string, string> => (lastInit().headers ?? {}) as Record<string, string>;

// ════════════════════════════════════════════════════════════════════════════
// Token file helpers (saveToken / loadToken / clearToken)
// ════════════════════════════════════════════════════════════════════════════

test("saveToken - mkdir 0700 + write 0600 to ~/.sandcastles/token", async () => {
  const mod = await setup();
  try {
    mod.saveToken("abc123");
    assert.equal(FS.mkdirCalls.length, 1);
    assert.deepEqual(FS.mkdirCalls[0].opts, { recursive: true, mode: 0o700 });
    assert.equal(FS.writeCalls.length, 1);
    assert.equal(FS.writeCalls[0].path, tokenPath());
    assert.equal(FS.writeCalls[0].data, "abc123");
    assert.deepEqual(FS.writeCalls[0].opts, { encoding: "utf-8", mode: 0o600 });
  } finally {
    restoreGlobals();
  }
});

test("loadToken - returns trimmed token when file exists", async () => {
  const mod = await setup();
  try {
    seedToken("  tok-with-space\n");
    assert.equal(mod.loadToken(), "tok-with-space");
  } finally {
    restoreGlobals();
  }
});

test("loadToken - returns null when file absent", async () => {
  const mod = await setup();
  try {
    assert.equal(mod.loadToken(), null);
  } finally {
    restoreGlobals();
  }
});

test("loadToken - swallows read error and returns null", async () => {
  const mod = await setup();
  try {
    seedToken("present");
    FS.readThrows = true; // existsSync true, readFileSync throws → caught
    assert.equal(mod.loadToken(), null);
  } finally {
    restoreGlobals();
  }
});

test("clearToken - unlinks when present", async () => {
  const mod = await setup();
  try {
    seedToken("gone");
    mod.clearToken();
    assert.deepEqual(FS.unlinkCalls, [tokenPath()]);
    assert.equal(FS.files.has(tokenPath()), false);
  } finally {
    restoreGlobals();
  }
});

test("clearToken - no-op when absent (no unlink)", async () => {
  const mod = await setup();
  try {
    mod.clearToken();
    assert.deepEqual(FS.unlinkCalls, []);
  } finally {
    restoreGlobals();
  }
});

test("clearToken - swallows unlink error", async () => {
  const mod = await setup();
  try {
    seedToken("x");
    FS.unlinkThrows = true;
    mod.clearToken(); // must not throw
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Constructor: base-URL resolution + insecure dispatcher branch
// ════════════════════════════════════════════════════════════════════════════

test("constructor - explicit override wins over env", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient("http://override.test:9999");
    enqueue({ json: { status: "ok" } });
    await client.getHealth();
    assert.equal(FETCH.calls[0].url, "http://override.test:9999/health");
  } finally {
    restoreGlobals();
  }
});

test("constructor - falls back to SANDCASTLES_API_URL env", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok" } });
    await client.getHealth();
    assert.equal(FETCH.calls[0].url, `${BASE}/health`);
  } finally {
    restoreGlobals();
  }
});

test("constructor - insecure TLS (env=0) triggers dispatcher install + sets env", async () => {
  const mod = await setup({ tlsEnv: "0" });
  try {
    // undici is not installed → installInsecureDispatcher swallows the import
    // failure. The env var is still set first.
    const client = new mod.SandcastlesClient();
    // allow the fire-and-forget async installer to run
    await new Promise((r) => setImmediate(r));
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
    enqueue({ json: { status: "ok" } });
    await client.getHealth();
    assert.equal(FETCH.calls[0].url, `${BASE}/health`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// GET helper branches via getHealth* (success / non-ok JSON error / non-ok
// text body / 401 / network throw) + auth header construction
// ════════════════════════════════════════════════════════════════════════════

test("getHealth - success returns parsed JSON, no Authorization without token", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", service: "api" } });
    const res = await client.getHealth();
    assert.deepEqual(res, { status: "ok", service: "api" });
    assert.equal(lastHeaders().Authorization, undefined);
  } finally {
    restoreGlobals();
  }
});

test("getHealth - sends Bearer Authorization when token present", async () => {
  const mod = await setup();
  try {
    seedToken("my-token");
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok" } });
    await client.getHealth();
    assert.equal(lastHeaders().Authorization, "Bearer my-token");
  } finally {
    restoreGlobals();
  }
});

test("getHealthDb / getHealthRedis / getHealthLlm - hit their paths", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok" } }, { json: { status: "ok" } }, { json: { status: "ok" } });
    await client.getHealthDb();
    await client.getHealthRedis();
    await client.getHealthLlm();
    assert.deepEqual(
      FETCH.calls.map((c) => c.url),
      [`${BASE}/health/db`, `${BASE}/health/redis`, `${BASE}/health/llm`],
    );
  } finally {
    restoreGlobals();
  }
});

test("getHealth - non-ok with JSON error body throws with that message + statusCode", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 500, json: { error: "boom server" } });
    await assert.rejects(
      () => client.getHealth(),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "boom server");
        assert.equal((err as unknown as Record<string, number>).statusCode, 500);
        return true;
      },
    );
  } finally {
    restoreGlobals();
  }
});

test("getHealth - non-ok with non-JSON body falls back to 'HTTP <status>'", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 503, jsonThrows: true });
    await assert.rejects(
      () => client.getHealth(),
      (err: unknown) => {
        assert.equal((err as Error).message, "HTTP 503");
        assert.equal((err as unknown as Record<string, number>).statusCode, 503);
        return true;
      },
    );
  } finally {
    restoreGlobals();
  }
});

test("getHealth - 401 maps to 'Session expired' with statusCode 401", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 401, json: { error: "nope" } });
    await assert.rejects(
      () => client.getHealth(),
      (err: unknown) => {
        assert.match((err as Error).message, /Session expired/);
        assert.equal((err as unknown as Record<string, number>).statusCode, 401);
        return true;
      },
    );
  } finally {
    restoreGlobals();
  }
});

test("getHealth - fetch network rejection propagates", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ networkError: new Error("ECONNREFUSED") });
    await assert.rejects(() => client.getHealth(), /ECONNREFUSED/);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Auth
// ════════════════════════════════════════════════════════════════════════════

test("login - POST /v1/auth/login with {pin}, JSON content-type", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { token: "t", expires_in: "1h" } });
    const res = await client.login("1234");
    assert.deepEqual(res, { token: "t", expires_in: "1h" });
    const call = FETCH.calls[0];
    assert.equal(call.url, `${BASE}/v1/auth/login`);
    assert.equal((call.init as RequestInit).method, "POST");
    assert.equal(lastHeaders()["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(String((call.init as RequestInit).body)), { pin: "1234" });
  } finally {
    restoreGlobals();
  }
});

test("verifyToken - POST /v1/auth/verify with empty body + Authorization", async () => {
  const mod = await setup();
  try {
    seedToken("tk");
    const client = new mod.SandcastlesClient();
    enqueue({ json: { valid: true, expires_at: "later" } });
    const res = await client.verifyToken();
    assert.equal(res.valid, true);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/auth/verify`);
    assert.equal(lastHeaders().Authorization, "Bearer tk");
    assert.deepEqual(JSON.parse(String(lastInit().body)), {});
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Assistants
// ════════════════════════════════════════════════════════════════════════════

test("getAssistants - no flag omits query string", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { assistants: [] } });
    await client.getAssistants();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/assistants`);
  } finally {
    restoreGlobals();
  }
});

test("getAssistants - includeDisabled adds ?include_disabled=true", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { assistants: [] } });
    await client.getAssistants(true);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/assistants?include_disabled=true`);
  } finally {
    restoreGlobals();
  }
});

test("getAssistant - path includes slug", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { id: "x" } });
    await client.getAssistant("scribe");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/assistants/scribe`);
  } finally {
    restoreGlobals();
  }
});

test("deleteAssistant - DELETE success returns body", async () => {
  const mod = await setup();
  try {
    seedToken("tk");
    const client = new mod.SandcastlesClient();
    enqueue({ json: { deleted: true } });
    const res = await client.deleteAssistant("scribe");
    assert.deepEqual(res, { deleted: true });
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/assistants/scribe`);
    assert.equal(lastInit().method, "DELETE");
    assert.equal(lastHeaders().Authorization, "Bearer tk");
  } finally {
    restoreGlobals();
  }
});

test("deleteAssistant - non-ok JSON error throws message", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 404, json: { error: "no such assistant" } });
    await assert.rejects(() => client.deleteAssistant("ghost"), /no such assistant/);
  } finally {
    restoreGlobals();
  }
});

test("deleteAssistant - non-ok non-JSON body → 'HTTP <status>'", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 500, jsonThrows: true });
    await assert.rejects(() => client.deleteAssistant("x"), /HTTP 500/);
  } finally {
    restoreGlobals();
  }
});

test("deleteAssistant - 401 → Session expired", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 401, jsonThrows: true });
    await assert.rejects(() => client.deleteAssistant("x"), /Session expired/);
  } finally {
    restoreGlobals();
  }
});

test("enableAssistant - postJson to /enable", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { enabled: true } });
    await client.enableAssistant("scribe");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/assistants/scribe/enable`);
    assert.equal(lastInit().method, "POST");
    assert.equal(lastHeaders()["Content-Type"], "application/json");
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Chat - body assembly across all optional fields
// ════════════════════════════════════════════════════════════════════════════

test("chat - minimal body has only message", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { response: "hi" } });
    await client.chat("hello");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/chat`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { message: "hello" });
  } finally {
    restoreGlobals();
  }
});

test("chat - all options populate the wire body", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { response: "hi" } });
    await client.chat("hello", {
      model: "sonnet",
      conversationId: "c1",
      assistant: "scribe",
      mode: "plan",
      privacy: "required",
    });
    assert.deepEqual(JSON.parse(String(lastInit().body)), {
      message: "hello",
      model: "sonnet",
      conversation_id: "c1",
      assistant: "scribe",
      mode: "plan",
      privacy: "required",
    });
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Workstation status
// ════════════════════════════════════════════════════════════════════════════

test("getWorkstationStatus - GET /v1/workstation/status", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { available: true, reason: null, lastChecked: "now", loadedModels: [] } });
    const res = await client.getWorkstationStatus();
    assert.equal(res.available, true);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/workstation/status`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Tasks - including the 202 expected-status branch
// ════════════════════════════════════════════════════════════════════════════

test("submitTask - expects 202; non-default status treated ok", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    // ok:false but status===202 → the expectedStatus branch overrides .ok
    enqueue({ ok: false, status: 202, json: { task_id: "t1", status: "queued" } });
    const res = await client.submitTask("do it", { assistant: "scribe", conversationId: "c1" });
    assert.equal(res.task_id, "t1");
    assert.deepEqual(JSON.parse(String(lastInit().body)), {
      message: "do it",
      assistant: "scribe",
      conversation_id: "c1",
    });
  } finally {
    restoreGlobals();
  }
});

test("submitTask - wrong status (200 not 202) is treated as error", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: true, status: 200, json: { error: "still processing" } });
    await assert.rejects(() => client.submitTask("x"), /still processing/);
  } finally {
    restoreGlobals();
  }
});

test("submitTask - minimal body has only message", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 202, json: { task_id: "t2" } });
    await client.submitTask("plain");
    assert.deepEqual(JSON.parse(String(lastInit().body)), { message: "plain" });
  } finally {
    restoreGlobals();
  }
});

test("getTaskStatus - GET /v1/tasks/:id", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { id: "t1", status: "done" } });
    const res = await client.getTaskStatus("t1");
    assert.equal(res.status, "done");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tasks/t1`);
  } finally {
    restoreGlobals();
  }
});

test("listTasks - no params omits query string", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { tasks: [], total: 0 } });
    await client.listTasks();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tasks`);
  } finally {
    restoreGlobals();
  }
});

test("listTasks - limit + offset build query string", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { tasks: [], total: 0 } });
    await client.listTasks(10, 5);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tasks?limit=10&offset=5`);
  } finally {
    restoreGlobals();
  }
});

test("listTasks - offset only (limit undefined)", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { tasks: [], total: 0 } });
    await client.listTasks(undefined, 3);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tasks?offset=3`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Approvals + PIN + cost/models/integrations
// ════════════════════════════════════════════════════════════════════════════

test("getPendingApprovals - GET pending", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { approvals: [] } });
    await client.getPendingApprovals();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/approvals/pending`);
  } finally {
    restoreGlobals();
  }
});

test("resolveApproval - without pin", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", subtask_id: "s", message: "m" } });
    await client.resolveApproval("a1", "approved");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/approvals/a1`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { decision: "approved" });
  } finally {
    restoreGlobals();
  }
});

test("resolveApproval - with pin includes pin in body", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", subtask_id: "s", message: "m" } });
    await client.resolveApproval("a1", "rejected", "4321");
    assert.deepEqual(JSON.parse(String(lastInit().body)), { decision: "rejected", pin: "4321" });
  } finally {
    restoreGlobals();
  }
});

test("setPin - new pin only", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { message: "set" } });
    await client.setPin("1111");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/config/pin`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { pin: "1111" });
  } finally {
    restoreGlobals();
  }
});

test("setPin - with currentPin sends current_pin + new_pin", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { message: "changed" } });
    await client.setPin("2222", "1111");
    assert.deepEqual(JSON.parse(String(lastInit().body)), { current_pin: "1111", new_pin: "2222" });
  } finally {
    restoreGlobals();
  }
});

test("getPinStatus - GET pin status", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { configured: true } });
    const res = await client.getPinStatus();
    assert.equal(res.configured, true);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/config/pin/status`);
  } finally {
    restoreGlobals();
  }
});

test("getCost - default period day", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.getCost();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/cost?period=day`);
  } finally {
    restoreGlobals();
  }
});

test("getCost - explicit period", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.getCost("week");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/cost?period=week`);
  } finally {
    restoreGlobals();
  }
});

test("getModels - GET /v1/models", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { models: [] } });
    await client.getModels();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/models`);
  } finally {
    restoreGlobals();
  }
});

test("getIntegrations - GET /v1/integrations", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { integrations: [] } });
    await client.getIntegrations();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/integrations`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Facts + Core Memory + Projects
// ════════════════════════════════════════════════════════════════════════════

test("getFacts - default limit query when no q", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { facts: [] } });
    await client.getFacts();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/facts?limit=20`);
  } finally {
    restoreGlobals();
  }
});

test("getFacts - q is URL-encoded", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { facts: [] } });
    await client.getFacts({ q: "a b&c" });
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/facts?q=a%20b%26c`);
  } finally {
    restoreGlobals();
  }
});

test("getCoreMemoryItems - GET /v1/memory/core", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { items: [] } });
    await client.getCoreMemoryItems();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/memory/core`);
  } finally {
    restoreGlobals();
  }
});

test("setCoreMemoryItem - postJson with key/value/category", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.setCoreMemoryItem("k", "v", "cat");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/memory/core`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { key: "k", value: "v", category: "cat" });
  } finally {
    restoreGlobals();
  }
});

test("deleteCoreMemoryItem - success", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { ok: true } });
    await client.deleteCoreMemoryItem("k");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/memory/core/k`);
    assert.equal(lastInit().method, "DELETE");
  } finally {
    restoreGlobals();
  }
});

test("deleteCoreMemoryItem - non-ok JSON error throws message", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 404, json: { error: "no key" } });
    await assert.rejects(() => client.deleteCoreMemoryItem("k"), /no key/);
  } finally {
    restoreGlobals();
  }
});

test("deleteCoreMemoryItem - non-ok non-JSON body → 'HTTP <status>'", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 500, jsonThrows: true });
    await assert.rejects(() => client.deleteCoreMemoryItem("k"), /HTTP 500/);
  } finally {
    restoreGlobals();
  }
});

test("getProjectsList - GET /v1/projects", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { projects: [] } });
    await client.getProjectsList();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/projects`);
  } finally {
    restoreGlobals();
  }
});

test("createProject - postJson body", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.createProject({ name: "P", slug: "p", description: "d" });
    assert.deepEqual(JSON.parse(String(lastInit().body)), { name: "P", slug: "p", description: "d" });
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Observability: logs / metrics / reports
// ════════════════════════════════════════════════════════════════════════════

test("getLogs - default limit only", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { entries: [], total: 0 } });
    await client.getLogs();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/logs?limit=50`);
  } finally {
    restoreGlobals();
  }
});

test("getLogs - all params build the query", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { entries: [], total: 0 } });
    await client.getLogs({ level: "error", component: "core", taskId: "t1", limit: 5 });
    assert.equal(
      FETCH.calls[0].url,
      `${BASE}/v1/logs?level=error&component=core&task_id=t1&limit=5`,
    );
  } finally {
    restoreGlobals();
  }
});

test("getMetrics - default + explicit period", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { period: "day" } }, { json: { period: "month" } });
    await client.getMetrics();
    await client.getMetrics("month");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/metrics?period=day`);
    assert.equal(FETCH.calls[1].url, `${BASE}/v1/metrics?period=month`);
  } finally {
    restoreGlobals();
  }
});

test("getReports - GET /v1/reports", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { reports: [], total: 0 } });
    await client.getReports();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/reports`);
  } finally {
    restoreGlobals();
  }
});

test("generateReport - postJson /v1/reports/generate", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { id: "r1", summary: "s", data: null } });
    await client.generateReport();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/reports/generate`);
    assert.equal(lastInit().method, "POST");
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Experiments
// ════════════════════════════════════════════════════════════════════════════

test("getExperiments - no status omits query", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { experiments: [], total: 0 } });
    await client.getExperiments();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/experiments`);
  } finally {
    restoreGlobals();
  }
});

test("getExperiments - status adds query", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { experiments: [], total: 0 } });
    await client.getExperiments("active");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/experiments?status=active`);
  } finally {
    restoreGlobals();
  }
});

test("getExperiment - by id", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.getExperiment("e1");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/experiments/e1`);
  } finally {
    restoreGlobals();
  }
});

test("promoteExperiment - postJson winner", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", winner: "b" } });
    await client.promoteExperiment("e1", "b");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/experiments/e1/promote`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { winner: "b" });
  } finally {
    restoreGlobals();
  }
});

test("revertExperiment - postJson revert", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok" } });
    await client.revertExperiment("e1");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/experiments/e1/revert`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// AutoSkill
// ════════════════════════════════════════════════════════════════════════════

test("getAutoskillCandidates - no status / with status", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { candidates: [], total: 0 } }, { json: { candidates: [], total: 0 } });
    await client.getAutoskillCandidates();
    await client.getAutoskillCandidates("pending");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/autoskill/candidates`);
    assert.equal(FETCH.calls[1].url, `${BASE}/v1/autoskill/candidates?status=pending`);
  } finally {
    restoreGlobals();
  }
});

test("getAutoskillPatterns - GET patterns", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { patterns: [], total: 0 } });
    await client.getAutoskillPatterns();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/autoskill/patterns`);
  } finally {
    restoreGlobals();
  }
});

test("approveAutoskillCandidate - postJson approve", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", message: "m" } });
    await client.approveAutoskillCandidate("c1");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/autoskill/candidates/c1/approve`);
  } finally {
    restoreGlobals();
  }
});

test("rejectAutoskillCandidate - postJson with reason", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { status: "ok", message: "m" } });
    await client.rejectAutoskillCandidate("c1", "nope");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/autoskill/candidates/c1/reject`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { reason: "nope" });
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Tools
// ════════════════════════════════════════════════════════════════════════════

test("getTools - GET /v1/tools", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { tools: [] } });
    await client.getTools();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tools`);
  } finally {
    restoreGlobals();
  }
});

test("executeTool - postJson input + assistant", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { success: true, result: "r", duration_ms: 1 } });
    await client.executeTool("bash", { cmd: "ls" }, "scribe");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/tools/bash/execute`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { input: { cmd: "ls" }, assistant: "scribe" });
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Skills
// ════════════════════════════════════════════════════════════════════════════

test("getSkills - GET /v1/skills", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { skills: [] } });
    await client.getSkills();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/skills`);
  } finally {
    restoreGlobals();
  }
});

test("getSkillDetail - by slug", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.getSkillDetail("writer");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/skills/writer`);
  } finally {
    restoreGlobals();
  }
});

test("deleteSkill - success", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { deleted: true, slug: "writer" } });
    const res = await client.deleteSkill("writer");
    assert.deepEqual(res, { deleted: true, slug: "writer" });
    assert.equal(lastInit().method, "DELETE");
  } finally {
    restoreGlobals();
  }
});

test("deleteSkill - non-ok JSON error throws", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 404, json: { error: "skill gone" } });
    await assert.rejects(() => client.deleteSkill("x"), /skill gone/);
  } finally {
    restoreGlobals();
  }
});

test("deleteSkill - non-ok non-JSON → HTTP status", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 500, jsonThrows: true });
    await assert.rejects(() => client.deleteSkill("x"), /HTTP 500/);
  } finally {
    restoreGlobals();
  }
});

test("searchSkills - q URL-encoded", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { results: [] } });
    await client.searchSkills("a/b c");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/skills/search?q=a%2Fb%20c`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Schedules
// ════════════════════════════════════════════════════════════════════════════

test("listSchedules - GET /v1/schedules", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { schedules: [] } });
    await client.listSchedules();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/schedules`);
  } finally {
    restoreGlobals();
  }
});

test("getSchedule - by id", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { schedule: {}, recent_runs: [] } });
    await client.getSchedule("s1");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/schedules/s1`);
  } finally {
    restoreGlobals();
  }
});

test("createSchedule - postJson body", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} });
    await client.createSchedule({ name: "n", cron: "* * * * *", prompt: "p" });
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/schedules`);
    assert.deepEqual(JSON.parse(String(lastInit().body)), { name: "n", cron: "* * * * *", prompt: "p" });
  } finally {
    restoreGlobals();
  }
});

test("deleteSchedule - success", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { deleted: true, id: "s1" } });
    const res = await client.deleteSchedule("s1");
    assert.deepEqual(res, { deleted: true, id: "s1" });
    assert.equal(lastInit().method, "DELETE");
  } finally {
    restoreGlobals();
  }
});

test("deleteSchedule - non-ok JSON error throws", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 404, json: { error: "no schedule" } });
    await assert.rejects(() => client.deleteSchedule("x"), /no schedule/);
  } finally {
    restoreGlobals();
  }
});

test("deleteSchedule - non-ok non-JSON → HTTP status", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ ok: false, status: 500, jsonThrows: true });
    await assert.rejects(() => client.deleteSchedule("x"), /HTTP 500/);
  } finally {
    restoreGlobals();
  }
});

test("enableSchedule / disableSchedule / runScheduleNow - postJson paths", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} }, { json: {} }, { json: { ok: true, task_id: "t1" } });
    await client.enableSchedule("s1");
    await client.disableSchedule("s1");
    const run = await client.runScheduleNow("s1");
    assert.equal(run.task_id, "t1");
    assert.deepEqual(
      FETCH.calls.map((c) => c.url),
      [
        `${BASE}/v1/schedules/s1/enable`,
        `${BASE}/v1/schedules/s1/disable`,
        `${BASE}/v1/schedules/s1/run-now`,
      ],
    );
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// Memory search
// ════════════════════════════════════════════════════════════════════════════

test("searchMemory - q only", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { results: [], search_mode: "fts" } });
    await client.searchMemory("hello world");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/memory/search?q=hello+world`);
  } finally {
    restoreGlobals();
  }
});

test("searchMemory - q + limit", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { results: [], search_mode: "fts" } });
    await client.searchMemory("q", 5);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/memory/search?q=q&limit=5`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// MCP
// ════════════════════════════════════════════════════════════════════════════

test("listMcpServers - no filters → empty query string", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { servers: [] } });
    await client.listMcpServers();
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/mcp?`);
  } finally {
    restoreGlobals();
  }
});

test("listMcpServers - category + enabled filters", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: { servers: [] } });
    await client.listMcpServers("dev", false);
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/mcp?category=dev&enabled=false`);
  } finally {
    restoreGlobals();
  }
});

test("enableMcpServer / disableMcpServer - postJson paths", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    enqueue({ json: {} }, { json: {} });
    await client.enableMcpServer("m1");
    await client.disableMcpServer("m1");
    assert.equal(FETCH.calls[0].url, `${BASE}/v1/mcp/m1/enable`);
    assert.equal(FETCH.calls[1].url, `${BASE}/v1/mcp/m1/disable`);
  } finally {
    restoreGlobals();
  }
});

// ════════════════════════════════════════════════════════════════════════════
// WebSocket
// ════════════════════════════════════════════════════════════════════════════

test("connectWebSocket - returns null without a token", async () => {
  const mod = await setup();
  try {
    const client = new mod.SandcastlesClient();
    const handle = client.connectWebSocket(() => {});
    assert.equal(handle, null);
    assert.equal(WS.instances.length, 0);
  } finally {
    restoreGlobals();
  }
});

test("connectWebSocket - connects, sends auth, dispatches events, swallows auth_ok + parse errors", async () => {
  const mod = await setup();
  try {
    seedToken("ws-token");
    const client = new mod.SandcastlesClient();
    const events: Array<Record<string, unknown>> = [];
    const handle = client.connectWebSocket((e) => events.push(e));
    assert.ok(handle);
    assert.equal(WS.instances.length, 1);
    const sock = WS.instances[0];
    // http→ws rewrite + /ws suffix
    assert.equal(sock.url, "ws://api.test:3100/ws");

    // onopen sends the auth frame
    sock.onopen?.();
    assert.equal(sock.sent.length, 1);
    assert.deepEqual(JSON.parse(sock.sent[0]), { type: "auth", token: "ws-token" });

    // auth_ok is swallowed (not forwarded)
    sock.onmessage?.({ data: JSON.stringify({ type: "auth_ok" }) });
    assert.equal(events.length, 0);

    // a real event is forwarded
    sock.onmessage?.({ data: JSON.stringify({ type: "task_update", id: "t1" }) });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], { type: "task_update", id: "t1" });

    // malformed JSON is swallowed
    sock.onmessage?.({ data: "not json{" });
    assert.equal(events.length, 1);

    // onerror is a no-op (must not throw)
    sock.onerror?.();

    // close() delegates to the socket
    handle?.close();
    assert.equal(sock.closed, true);
  } finally {
    restoreGlobals();
  }
});

test("connectWebSocket - returns null if WebSocket constructor throws", async () => {
  const mod = await setup();
  try {
    seedToken("ws-token");
    WS.throwOnConstruct = true;
    const client = new mod.SandcastlesClient();
    const handle = client.connectWebSocket(() => {});
    assert.equal(handle, null);
  } finally {
    restoreGlobals();
  }
});

test("connectWebSocket - https base rewrites to wss", async () => {
  const mod = await setup();
  try {
    seedToken("ws-token");
    const client = new mod.SandcastlesClient("https://secure.test:8443");
    const handle = client.connectWebSocket(() => {});
    assert.ok(handle);
    assert.equal(WS.instances[0].url, "wss://secure.test:8443/ws");
  } finally {
    restoreGlobals();
  }
});
