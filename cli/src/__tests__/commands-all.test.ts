/**
 * CLI command-registration tests for cli/src/commands/all.ts.
 *
 * all.ts exports a single function, registerAllCommands(program, getClient,
 * prompt, sleep), which wires ~50 commander subcommands. We exercise it by:
 *   1. mocking the modules it statically imports for side effects -
 *      ../client.js (saveToken/loadToken/clearToken) and ../config.js
 *      (loadConfig/saveConfig/CONFIG_PATH) - so login/logout/configure touch
 *      no filesystem, and node:readline so `chat`'s async-iterable REPL is
 *      driven by queued lines;
 *   2. cache-busting dynamic import of the compiled module (template-literal
 *      ?t= suffix, NOT a static string - fresh instance per test);
 *   3. building a REAL commander Command per test, registering the commands,
 *      injecting a fake SandcastlesClient + fake prompt/sleep, then driving
 *      each command via program.parseAsync(argv, { from: "user" }).
 *
 * process.exit is stubbed to throw a tagged sentinel so we can assert exit
 * codes without killing the runner. console.log/error and
 * process.stdout/stderr.write are captured per test.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Command } from "commander";
import type { SandcastlesClient } from "../client.js";

// ─── Shared mutable state driven by the mocked client + config + io ───────────

interface State {
  // client.js token side-effects
  savedTokens: string[];
  clearTokenCalls: number;
  loadTokenValue: string | null;
  // config.js side-effects
  loadConfigValue: { apiUrl?: string; insecureTls?: boolean };
  savedConfigs: Array<{ apiUrl?: string; insecureTls?: boolean }>;
  // prompt() queue + recorded questions
  promptQueue: string[];
  promptQuestions: string[];
  // sleep() recorded delays
  sleepCalls: number[];
  // chat readline queued lines
  chatLines: string[];
  // captured output
  stdout: string[];
  stderr: string[];
  logs: string[];
  errs: string[];
  // process.exit codes (sentinel-thrown)
  exitCodes: number[];
}

const S: State = {
  savedTokens: [],
  clearTokenCalls: 0,
  loadTokenValue: null,
  loadConfigValue: {},
  savedConfigs: [],
  promptQueue: [],
  promptQuestions: [],
  sleepCalls: [],
  chatLines: [],
  stdout: [],
  stderr: [],
  logs: [],
  errs: [],
  exitCodes: [],
};

function reset(): void {
  S.savedTokens = [];
  S.clearTokenCalls = 0;
  S.loadTokenValue = null;
  S.loadConfigValue = {};
  S.savedConfigs = [];
  S.promptQueue = [];
  S.promptQuestions = [];
  S.sleepCalls = [];
  S.chatLines = [];
  S.stdout = [];
  S.stderr = [];
  S.logs = [];
  S.errs = [];
  S.exitCodes = [];
}

// ─── client.js - token helpers (the SandcastlesClient class is provided as a
// fake instance via getClient, so the real class is never constructed) ────────

class FakeSandcastlesClient {}

mock.module("../client.js", {
  namedExports: {
    SandcastlesClient: FakeSandcastlesClient,
    saveToken: (token: string) => { S.savedTokens.push(token); },
    loadToken: () => S.loadTokenValue,
    clearToken: () => { S.clearTokenCalls += 1; },
  },
});

// ─── config.js ────────────────────────────────────────────────────────────────

mock.module("../config.js", {
  namedExports: {
    CONFIG_PATH: "/fake/home/.sandcastles/config.json",
    loadConfig: () => S.loadConfigValue,
    saveConfig: (config: { apiUrl?: string; insecureTls?: boolean }) => { S.savedConfigs.push(config); },
    resolveApiUrl: (override?: string) => override ?? "http://localhost:3100",
    shouldSkipTlsVerification: () => false,
  },
});

// ─── node:readline - drive `chat`'s `for await (const line of rl)` loop ───────
// createInterface returns an object that is async-iterable (yielding queued
// lines) and exposes a no-op close().

mock.module("node:readline", {
  namedExports: {
    createInterface: () => {
      const lines = [...S.chatLines];
      return {
        close: () => {},
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            next(): Promise<IteratorResult<string>> {
              if (i < lines.length) {
                return Promise.resolve({ value: lines[i++], done: false });
              }
              return Promise.resolve({ value: undefined as unknown as string, done: true });
            },
          };
        },
      };
    },
  },
});

// ─── Cache-busting dynamic import ─────────────────────────────────────────────

type AllModule = typeof import("../commands/all.js");
async function load(): Promise<AllModule> {
  return import(`../commands/all.js?t=${Date.now()}-${Math.random()}`) as Promise<AllModule>;
}

// ─── process.exit / console / stream stubs ────────────────────────────────────

class ExitSentinel extends Error {
  code: number;
  constructor(code: number) {
    super(`__exit__:${code}`);
    this.code = code;
  }
}

interface Saved {
  exit: typeof process.exit;
  log: typeof console.log;
  error: typeof console.error;
  out: typeof process.stdout.write;
  err: typeof process.stderr.write;
}

function installStubs(): Saved {
  const saved: Saved = {
    exit: process.exit,
    log: console.log,
    error: console.error,
    out: process.stdout.write.bind(process.stdout),
    err: process.stderr.write.bind(process.stderr),
  };
  process.exit = ((code?: number): never => {
    const c = typeof code === "number" ? code : 0;
    S.exitCodes.push(c);
    throw new ExitSentinel(c);
  }) as typeof process.exit;
  console.log = (...args: unknown[]): void => { S.logs.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]): void => { S.errs.push(args.map(String).join(" ")); };
  process.stdout.write = ((chunk: unknown): boolean => { S.stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown): boolean => { S.stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  return saved;
}

function restoreStubs(saved: Saved): void {
  process.exit = saved.exit;
  console.log = saved.log;
  console.error = saved.error;
  process.stdout.write = saved.out;
  process.stderr.write = saved.err;
}

// ─── Fake client builder ──────────────────────────────────────────────────────
// Each test supplies only the methods its command(s) need. Cast through unknown
// to SandcastlesClient - registerAllCommands only ever calls methods, never
// inspects the prototype.

function makeClient(overrides: Record<string, unknown>): SandcastlesClient {
  return overrides as unknown as SandcastlesClient;
}

// ─── Harness: register + run one command line ─────────────────────────────────

interface RunOpts {
  client?: SandcastlesClient;
  prompt?: (q: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  globalOpts?: string[]; // e.g. ["--api-url", "X", "--insecure"]
}

interface RunResult {
  error: unknown;
}

async function run(mod: AllModule, args: string[], opts: RunOpts = {}): Promise<RunResult> {
  const program = new Command();
  // Mirror the real entry point's global options so `configure` can read
  // program.opts().apiUrl / .insecure.
  program
    .name("sandcastles")
    .option("--api-url <url>", "API server URL (overrides config)")
    .option("--insecure", "Skip TLS certificate validation");
  // exitOverride so commander surfaces errors as throws instead of process.exit.
  program.exitOverride((err) => { throw err; });

  const defaultPrompt = (q: string): Promise<string> => {
    S.promptQuestions.push(q);
    return Promise.resolve(S.promptQueue.length > 0 ? S.promptQueue.shift()! : "");
  };
  const defaultSleep = (ms: number): Promise<void> => {
    S.sleepCalls.push(ms);
    return Promise.resolve();
  };

  const getClient = (): SandcastlesClient => opts.client ?? makeClient({});

  mod.registerAllCommands(
    program,
    getClient,
    opts.prompt ?? defaultPrompt,
    opts.sleep ?? defaultSleep,
  );

  const argv = [...(opts.globalOpts ?? []), ...args];
  let error: unknown = null;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    error = err;
  }
  return { error };
}

// Convenience: assert an action threw the generic "Command failed" wrapper.
function assertCommandFailed(res: RunResult): void {
  assert.ok(res.error instanceof Error, "expected an Error to be thrown");
  assert.equal((res.error as Error).message, "Command failed");
}

// Convenience: assert process.exit(code) was hit. The stubbed exit records
// the code then throws an ExitSentinel to unwind the stack (and break any
// polling loop). Some commands call process.exit INSIDE their try/catch, so
// the sentinel gets rewrapped as "Command failed" before it reaches the
// harness - meaning res.error is not always the sentinel. The reliable
// signal is the recorded exit code, captured before the throw.
function assertExited(res: RunResult, code: number): void {
  assert.ok(res.error instanceof Error, "expected exit to unwind via a thrown error");
  assert.deepEqual(S.exitCodes, [code]);
}

// Wrap each test body so stubs are always restored.
async function withStubs(fn: (mod: AllModule) => Promise<void>): Promise<void> {
  reset();
  const saved = installStubs();
  try {
    const mod = await load();
    await fn(mod);
  } finally {
    restoreStubs(saved);
  }
}

const joined = (): string => [...S.logs, ...S.stdout, ...S.errs, ...S.stderr].join("\n");

// ════════════════════════════════════════════════════════════════════════════
// login
// ════════════════════════════════════════════════════════════════════════════

test("login - with --pin flag: caches token + prints expiry, no prompt", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ login: async (pin: string) => { assert.equal(pin, "1234"); return { token: "tok-A", expires_in: "24h" }; } });
    const res = await run(mod, ["login", "--pin", "1234"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(S.savedTokens, ["tok-A"]);
    assert.equal(S.promptQuestions.length, 0);
    assert.ok(S.logs.some((l) => l.includes("Logged in") && l.includes("24h")));
  });
});

test("login - no flag prompts for PIN", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["5678"];
    const client = makeClient({ login: async (pin: string) => { assert.equal(pin, "5678"); return { token: "tok-B", expires_in: "1h" }; } });
    const res = await run(mod, ["login"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(S.promptQuestions, ["Enter PIN: "]);
    assert.deepEqual(S.savedTokens, ["tok-B"]);
  });
});

test("login - client.login rejects → prints failure + throws Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ login: async () => { throw new Error("bad pin"); } });
    const res = await run(mod, ["login", "--pin", "0000"], { client });
    assertCommandFailed(res);
    assert.ok(S.errs.some((e) => e.includes("Login failed") && e.includes("bad pin")));
    assert.deepEqual(S.savedTokens, []);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// logout
// ════════════════════════════════════════════════════════════════════════════

test("logout - clears token + prints confirmation", async () => {
  await withStubs(async (mod) => {
    const res = await run(mod, ["logout"]);
    assert.equal(res.error, null);
    assert.equal(S.clearTokenCalls, 1);
    assert.ok(S.logs.some((l) => l.includes("Logged out")));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// configure
// ════════════════════════════════════════════════════════════════════════════

test("configure - global --api-url + --insecure flags saved without prompting", async () => {
  await withStubs(async (mod) => {
    const res = await run(mod, ["configure"], { globalOpts: ["--api-url", "https://host:1/", "--insecure"] });
    assert.equal(res.error, null);
    assert.equal(S.promptQuestions.length, 0);
    assert.equal(S.savedConfigs.length, 1);
    assert.equal(S.savedConfigs[0].apiUrl, "https://host:1/");
    assert.equal(S.savedConfigs[0].insecureTls, true);
    assert.ok(S.logs.some((l) => l.includes("Saved to")));
  });
});

test("configure - interactive: empty answers fall back to defaults (insecure default Y)", async () => {
  await withStubs(async (mod) => {
    S.loadConfigValue = {}; // no apiUrl, insecureTls undefined → default Y
    S.promptQueue = ["", ""]; // url empty → default; tls empty → default Y → true
    const res = await run(mod, ["configure"]);
    assert.equal(res.error, null);
    assert.equal(S.savedConfigs[0].apiUrl, "https://localhost:8443");
    assert.equal(S.savedConfigs[0].insecureTls, true);
    assert.equal(S.promptQuestions.length, 2);
  });
});

test("configure - interactive: explicit url + 'n' for TLS → insecureTls false", async () => {
  await withStubs(async (mod) => {
    S.loadConfigValue = { apiUrl: "https://prev:9", insecureTls: false };
    S.promptQueue = ["https://typed:2", "n"];
    const res = await run(mod, ["configure"]);
    assert.equal(res.error, null);
    assert.equal(S.savedConfigs[0].apiUrl, "https://typed:2");
    assert.equal(S.savedConfigs[0].insecureTls, false);
  });
});

test("configure - interactive: 'yes' answer enables insecure TLS", async () => {
  await withStubs(async (mod) => {
    S.loadConfigValue = { insecureTls: false };
    S.promptQueue = ["", "yes"];
    const res = await run(mod, ["configure"]);
    assert.equal(res.error, null);
    assert.equal(S.savedConfigs[0].insecureTls, true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// status
// ════════════════════════════════════════════════════════════════════════════

test("status - all healthy → exit 0", async () => {
  await withStubs(async (mod) => {
    const ok = async () => ({ status: "ok" as const });
    const client = makeClient({ getHealth: ok, getHealthDb: ok, getHealthRedis: ok, getHealthLlm: ok });
    const res = await run(mod, ["status"], { client });
    assertExited(res, 0);
    assert.ok(S.logs.some((l) => l.includes("All services healthy")));
    assert.equal(S.logs.filter((l) => l.includes("OK")).length >= 4, true);
  });
});

test("status - one check returns non-ok and one throws → exit 1", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getHealth: async () => ({ status: "ok" as const }),
      getHealthDb: async () => ({ status: "error" as const }),
      getHealthRedis: async () => { throw new Error("conn refused"); },
      getHealthLlm: async () => ({ status: "ok" as const }),
    });
    const res = await run(mod, ["status"], { client });
    assertExited(res, 1);
    assert.ok(S.logs.some((l) => l.includes("Some services unhealthy")));
    assert.ok(S.logs.some((l) => l.includes("conn refused")));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// workstation status
// ════════════════════════════════════════════════════════════════════════════

test("workstation status - available with models → exit 0", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getWorkstationStatus: async () => ({ available: true, reason: null, lastChecked: "now", loadedModels: ["m1", "m2"] }),
    });
    const res = await run(mod, ["workstation", "status"], { client });
    assertExited(res, 0);
    assert.ok(joined().includes("- m1"));
    assert.ok(joined().includes("YES"));
  });
});

test("workstation status - unavailable with reason → exit 1", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getWorkstationStatus: async () => ({ available: false, reason: "offline", lastChecked: "now", loadedModels: [] }),
    });
    const res = await run(mod, ["workstation", "status"], { client });
    assertExited(res, 1);
    assert.ok(joined().includes("offline"));
    assert.ok(joined().includes("(none)"));
  });
});

test("workstation status - client throws → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getWorkstationStatus: async () => { throw new Error("boom"); } });
    const res = await run(mod, ["workstation", "status"], { client });
    assertCommandFailed(res);
    assert.ok(S.errs.some((e) => e.includes("boom")));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// assistants (+ show / delete / enable)
// ════════════════════════════════════════════════════════════════════════════

test("assistants - lists, truncates long descriptions, default+disabled markers", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getAssistants: async (all?: boolean) => {
        assert.equal(all, undefined);
        return {
          assistants: [
            { slug: "general", name: "General", model: "gpt", description: "x".repeat(60), is_default: true, enabled: true },
            { slug: "coder", name: "Coder", model: "claude", description: "short", is_default: false, enabled: false },
          ],
        };
      },
    });
    const res = await run(mod, ["assistants"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("..."));
    assert.ok(joined().includes("* = default"));
  });
});

test("assistants --all passes include-disabled flag", async () => {
  await withStubs(async (mod) => {
    let seen: boolean | undefined;
    const client = makeClient({ getAssistants: async (all?: boolean) => { seen = all; return { assistants: [] }; } });
    const res = await run(mod, ["assistants", "--all"], { client });
    assert.equal(res.error, null);
    assert.equal(seen, true);
  });
});

test("assistants - client error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAssistants: async () => { throw new Error("nope"); } });
    const res = await run(mod, ["assistants"], { client });
    assertCommandFailed(res);
  });
});

test("assistants show <slug> - prints full detail", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getAssistant: async (slug: string) => {
        assert.equal(slug, "coder");
        return { name: "Coder", slug: "coder", is_default: false, enabled: true, model: "claude", routing_tier: "balanced", temperature: 0.5, max_tokens: 1000, description: "d", system_prompt: "sp" };
      },
    });
    const res = await run(mod, ["assistants", "show", "coder"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Name: Coder"));
    assert.ok(joined().includes("System prompt:"));
  });
});

test("assistants show - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAssistant: async () => { throw new Error("x"); } });
    const res = await run(mod, ["assistants", "show", "z"], { client });
    assertCommandFailed(res);
  });
});

test("assistants delete <slug> - soft delete confirmation", async () => {
  await withStubs(async (mod) => {
    let deleted = "";
    const client = makeClient({ deleteAssistant: async (slug: string) => { deleted = slug; return {}; } });
    const res = await run(mod, ["assistants", "delete", "old"], { client });
    assert.equal(res.error, null);
    assert.equal(deleted, "old");
    assert.ok(S.logs.some((l) => l.includes("Disabled: old")));
  });
});

test("assistants delete - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ deleteAssistant: async () => { throw new Error("x"); } });
    const res = await run(mod, ["assistants", "delete", "z"], { client });
    assertCommandFailed(res);
  });
});

test("assistants enable <slug>", async () => {
  await withStubs(async (mod) => {
    let enabled = "";
    const client = makeClient({ enableAssistant: async (slug: string) => { enabled = slug; return {}; } });
    const res = await run(mod, ["assistants", "enable", "coder"], { client });
    assert.equal(res.error, null);
    assert.equal(enabled, "coder");
    assert.ok(S.logs.some((l) => l.includes("Enabled: coder")));
  });
});

test("assistants enable - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ enableAssistant: async () => { throw new Error("x"); } });
    const res = await run(mod, ["assistants", "enable", "z"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// ask
// ════════════════════════════════════════════════════════════════════════════

test("ask - prints response + metadata to stderr, exit 0; private flag adds privacy tag", async () => {
  await withStubs(async (mod) => {
    let opts: Record<string, unknown> | undefined;
    const client = makeClient({
      chat: async (p: string, o: Record<string, unknown>) => {
        assert.equal(p, "hi there");
        opts = o;
        return { response: "hello", assistant_slug: "general", model_used: "gpt", tokens: { input: 1, output: 2 }, latency_ms: 50, conversation_id: "c1" };
      },
    });
    const res = await run(mod, ["ask", "hi there", "--private", "-m", "gpt-x", "-a", "coder"], { client });
    assertExited(res, 0);
    assert.ok(S.stdout.some((o) => o.includes("hello")));
    assert.ok(S.stderr.some((e) => e.includes("privacy: Private")));
    assert.equal(opts?.privacy, "required");
    assert.equal(opts?.model, "gpt-x");
    assert.equal(opts?.assistant, "coder");
  });
});

test("ask - no private flag leaves privacy undefined", async () => {
  await withStubs(async (mod) => {
    let opts: Record<string, unknown> | undefined;
    const client = makeClient({
      chat: async (_p: string, o: Record<string, unknown>) => { opts = o; return { response: "r", assistant_slug: "g", model_used: "m", tokens: { input: 0, output: 0 }, latency_ms: 1, conversation_id: "c" }; },
    });
    const res = await run(mod, ["ask", "q"], { client });
    assertExited(res, 0);
    assert.equal(opts?.privacy, undefined);
    assert.ok(!S.stderr.some((e) => e.includes("privacy: Private")));
  });
});

test("ask - client throws → Command failed + stderr error", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ chat: async () => { throw new Error("rate limited"); } });
    const res = await run(mod, ["ask", "q"], { client });
    assertCommandFailed(res);
    assert.ok(S.stderr.some((e) => e.includes("rate limited")));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// chat (interactive REPL via mocked readline)
// ════════════════════════════════════════════════════════════════════════════

test("chat - exit immediately prints Goodbye + exit 0", async () => {
  await withStubs(async (mod) => {
    S.chatLines = ["exit"];
    const client = makeClient({ chat: async () => { throw new Error("should not be called"); } });
    const res = await run(mod, ["chat"], { client });
    assertExited(res, 0);
    assert.ok(S.logs.some((l) => l.includes("Goodbye")));
  });
});

test("chat - sends a line, toggles /private and /standard, blank line, then quit", async () => {
  await withStubs(async (mod) => {
    S.chatLines = ["", "/private", "/standard", "hello world", "quit"];
    let captured: Record<string, unknown> | undefined;
    const client = makeClient({
      chat: async (msg: string, o: Record<string, unknown>) => {
        assert.equal(msg, "hello world");
        captured = o;
        return { response: "hi back", assistant_slug: "general", model_used: "m", tokens: { input: 1, output: 1 }, latency_ms: 10, conversation_id: "conv-1" };
      },
    });
    const res = await run(mod, ["chat"], { client });
    assertExited(res, 0);
    assert.ok(S.logs.some((l) => l.includes("hi back")));
    assert.ok(S.logs.some((l) => l.includes("Standard")));
    // privacy was toggled OFF by /standard before the message, so no privacy field
    assert.equal(captured?.privacy, undefined);
    assert.equal(captured?.conversationId, undefined);
  });
});

test("chat --private - starts private, sends message with privacy required", async () => {
  await withStubs(async (mod) => {
    S.chatLines = ["do it", "exit"];
    let captured: Record<string, unknown> | undefined;
    const client = makeClient({
      chat: async (_msg: string, o: Record<string, unknown>) => { captured = o; return { response: "ok", assistant_slug: "g", model_used: "m", tokens: { input: 0, output: 0 }, latency_ms: 1, conversation_id: "c2" }; },
    });
    const res = await run(mod, ["chat", "--private"], { client });
    assertExited(res, 0);
    assert.equal(captured?.privacy, "required");
  });
});

test("chat - client error mid-session is caught (no throw), loop continues to exit", async () => {
  await withStubs(async (mod) => {
    S.chatLines = ["boom", "exit"];
    const client = makeClient({ chat: async () => { throw new Error("server down"); } });
    const res = await run(mod, ["chat"], { client });
    assertExited(res, 0);
    assert.ok(S.errs.some((e) => e.includes("server down")));
    assert.ok(S.logs.some((l) => l.includes("Goodbye")));
  });
});

// ════════════════════════════════════════════════════════════════════════════
// task run / task status
// ════════════════════════════════════════════════════════════════════════════

test("task run - completes immediately → prints result + exit 0", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      submitTask: async (p: string) => { assert.equal(p, "build me a thing"); return { task_id: "task-12345678", status: "queued" }; },
      getTaskStatus: async () => ({ status: "completed", subtasks: [], approval_pending: null, result: "all done" }),
    });
    const res = await run(mod, ["task", "run", "build me a thing"], { client });
    assertExited(res, 0);
    assert.ok(S.logs.some((l) => l.includes("Task submitted")));
    assert.ok(S.logs.some((l) => l.includes("all done")));
    assert.deepEqual(S.sleepCalls, [2000]);
  });
});

test("task run - renders subtasks then fails → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      submitTask: async () => ({ task_id: "abcdefgh-rest", status: "queued" }),
      getTaskStatus: async () => ({
        status: "failed",
        subtasks: [
          { key: "s1", status: "completed", assistant_slug: "a", depends_on: [], latency_ms: 1500 },
          { key: "s2", status: "executing", assistant_slug: "b", depends_on: ["s1"], latency_ms: null },
        ],
        approval_pending: null,
        result: null,
      }),
    });
    const res = await run(mod, ["task", "run", "x"], { client });
    assertCommandFailed(res);
    assert.ok(S.logs.some((l) => l.includes("subtasks")));
    assert.ok(S.errs.some((e) => e.includes("Task failed")));
  });
});

test("task run - awaiting_input with PIN approval, user approves, then completes", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["4321"]; // PIN entered (not 'n')
    let phase = 0;
    let resolved: { id: string; decision: string; pin?: string } | undefined;
    const client = makeClient({
      submitTask: async () => ({ task_id: "t-pin", status: "queued" }),
      getTaskStatus: async () => {
        phase += 1;
        if (phase === 1) {
          return { status: "awaiting_input", subtasks: [], approval_pending: { id: "ap-1", tier: 3, category: "fs", summary: "write file", pin_required: true }, result: null };
        }
        return { status: "completed", subtasks: [], approval_pending: null, result: "done" };
      },
      resolveApproval: async (id: string, decision: string, pin?: string) => { resolved = { id, decision, pin }; return { status: "approved", message: "ok" }; },
    });
    const res = await run(mod, ["task", "run", "x"], { client });
    assertExited(res, 0);
    assert.deepEqual(resolved, { id: "ap-1", decision: "approved", pin: "4321" });
    assert.ok(S.logs.some((l) => l.includes("Approval required")));
  });
});

test("task run - awaiting_input non-PIN approval rejected by user", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["n"]; // [y/n] → rejected
    let phase = 0;
    let decision = "";
    const client = makeClient({
      submitTask: async () => ({ task_id: "t-rej", status: "queued" }),
      getTaskStatus: async () => {
        phase += 1;
        if (phase === 1) return { status: "awaiting_input", subtasks: [], approval_pending: { id: "ap-2", tier: 1, category: "net", summary: "fetch", pin_required: false }, result: null };
        return { status: "completed", subtasks: [], approval_pending: null, result: null };
      },
      resolveApproval: async (_id: string, dec: string) => { decision = dec; return { status: "rejected", message: "no" }; },
    });
    const res = await run(mod, ["task", "run", "x"], { client });
    assertExited(res, 0);
    assert.equal(decision, "rejected");
    // result null → prints "(no result)"
    assert.ok(S.logs.some((l) => l.includes("(no result)")));
  });
});

test("task run - resolveApproval error is caught, loop continues to completion", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["y"];
    let phase = 0;
    const client = makeClient({
      submitTask: async () => ({ task_id: "t-aerr", status: "queued" }),
      getTaskStatus: async () => {
        phase += 1;
        if (phase === 1) return { status: "awaiting_input", subtasks: [], approval_pending: { id: "ap-3", tier: 1, category: "x", summary: "s", pin_required: false }, result: null };
        return { status: "completed", subtasks: [], approval_pending: null, result: "fin" };
      },
      resolveApproval: async () => { throw new Error("approval boom"); },
    });
    const res = await run(mod, ["task", "run", "x"], { client });
    assertExited(res, 0);
    assert.ok(S.errs.some((e) => e.includes("approval boom")));
  });
});

test("task run - submitTask throws → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ submitTask: async () => { throw new Error("submit fail"); } });
    const res = await run(mod, ["task", "run", "x"], { client });
    assertCommandFailed(res);
  });
});

test("task status <id> - full detail with plan, subtasks, result, pending approval", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getTaskStatus: async (id: string) => {
        assert.equal(id, "task-9");
        return {
          id: "task-9", status: "completed", is_orchestrated: true, message: "msg",
          plan: { reasoning: "because" },
          subtasks: [
            { key: "k1", status: "completed", assistant_slug: "a", latency_ms: 2000 },
            { key: "k2", status: "failed", assistant_slug: "b", latency_ms: null },
          ],
          result: "final result",
          approval_pending: { id: "pa-1", tier: 2 },
        };
      },
    });
    const res = await run(mod, ["task", "status", "task-9"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("Orchestrated: true")));
    assert.ok(S.logs.some((l) => l.includes("because")));
    assert.ok(S.logs.some((l) => l.includes("final result")));
    assert.ok(S.logs.some((l) => l.includes("Pending approval")));
  });
});

test("task status - minimal (no plan/subtasks/result/approval)", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getTaskStatus: async () => ({ id: "t", status: "queued", is_orchestrated: false, message: "m", plan: null, subtasks: [], result: null, approval_pending: null }),
    });
    const res = await run(mod, ["task", "status", "t"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("Status: queued")));
  });
});

test("task status - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getTaskStatus: async () => { throw new Error("x"); } });
    const res = await run(mod, ["task", "status", "t"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// approvals / approve / reject
// ════════════════════════════════════════════════════════════════════════════

test("approvals - none pending", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getPendingApprovals: async () => ({ approvals: [] }) });
    const res = await run(mod, ["approvals"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No pending approvals")));
  });
});

test("approvals - lists pending with PIN marker", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getPendingApprovals: async () => ({ approvals: [{ id: "approval-1234", tier: 3, pin_required: true, category: "fs", summary: "write" }] }),
    });
    const res = await run(mod, ["approvals"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("[PIN]"));
    assert.ok(joined().includes("write"));
  });
});

test("approvals - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getPendingApprovals: async () => { throw new Error("x"); } });
    const res = await run(mod, ["approvals"], { client });
    assertCommandFailed(res);
  });
});

test("approve <id> --pin", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ resolveApproval: async (...a: unknown[]) => { args = a; return { message: "approved!" }; } });
    const res = await run(mod, ["approve", "ap-9", "--pin", "1234"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["ap-9", "approved", "1234"]);
    assert.ok(S.logs.some((l) => l.includes("approved!")));
  });
});

test("approve - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ resolveApproval: async () => { throw new Error("x"); } });
    const res = await run(mod, ["approve", "ap-9"], { client });
    assertCommandFailed(res);
  });
});

test("reject <id>", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ resolveApproval: async (...a: unknown[]) => { args = a; return { message: "rejected!" }; } });
    const res = await run(mod, ["reject", "ap-9"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["ap-9", "rejected"]);
    assert.ok(S.logs.some((l) => l.includes("rejected!")));
  });
});

test("reject - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ resolveApproval: async () => { throw new Error("x"); } });
    const res = await run(mod, ["reject", "ap-9"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// pin set
// ════════════════════════════════════════════════════════════════════════════

test("pin set - configured: prompts current+new+confirm, calls setPin", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["1111", "2222", "2222"];
    let called: { newPin: string; currentPin?: string } | undefined;
    const client = makeClient({
      getPinStatus: async () => ({ configured: true }),
      setPin: async (newPin: string, currentPin?: string) => { called = { newPin, currentPin }; return { message: "PIN updated" }; },
    });
    const res = await run(mod, ["pin", "set"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(called, { newPin: "2222", currentPin: "1111" });
    assert.ok(S.logs.some((l) => l.includes("PIN updated")));
  });
});

test("pin set --initial - skips current PIN prompt", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["3333", "3333"];
    let called: { newPin: string; currentPin?: string } | undefined;
    const client = makeClient({ setPin: async (newPin: string, currentPin?: string) => { called = { newPin, currentPin }; return { message: "set" }; } });
    const res = await run(mod, ["pin", "set", "--initial"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(called, { newPin: "3333", currentPin: undefined });
  });
});

test("pin set - getPinStatus throws → falls back to configured=true (prompts current)", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["1111", "2222", "2222"];
    const client = makeClient({
      getPinStatus: async () => { throw new Error("status down"); },
      setPin: async () => ({ message: "ok" }),
    });
    const res = await run(mod, ["pin", "set"], { client });
    assert.equal(res.error, null);
    // current PIN was prompted (3 prompts total)
    assert.equal(S.promptQuestions.length, 3);
  });
});

test("pin set - invalid current PIN format throws", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["abc"]; // invalid current
    const client = makeClient({ getPinStatus: async () => ({ configured: true }) });
    const res = await run(mod, ["pin", "set"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /Current PIN must be 4-6 digits/);
  });
});

test("pin set - invalid new PIN format throws", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["xx"]; // invalid new (initial mode → no current prompt)
    const client = makeClient({});
    const res = await run(mod, ["pin", "set", "--initial"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /New PIN must be 4-6 digits/);
  });
});

test("pin set - confirm mismatch throws", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["1234", "5678"];
    const client = makeClient({});
    const res = await run(mod, ["pin", "set", "--initial"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /PINs do not match/);
  });
});

test("pin set - new PIN equals current throws", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["1234", "1234", "1234"];
    const client = makeClient({ getPinStatus: async () => ({ configured: true }) });
    const res = await run(mod, ["pin", "set"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /New PIN must differ/);
  });
});

test("pin set - setPin client error → Command failed", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["4444", "4444"];
    const client = makeClient({ setPin: async () => { throw new Error("server"); } });
    const res = await run(mod, ["pin", "set", "--initial"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// tools / exec
// ════════════════════════════════════════════════════════════════════════════

test("tools - lists enabled/disabled", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getTools: async () => ({ tools: [{ name: "bash", description: "shell", enabled: true }, { name: "web", description: "fetch", enabled: false }] }) });
    const res = await run(mod, ["tools"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("ON"));
    assert.ok(joined().includes("OFF"));
  });
});

test("tools - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getTools: async () => { throw new Error("x"); } });
    const res = await run(mod, ["tools"], { client });
    assertCommandFailed(res);
  });
});

test("exec - success writes result to stdout + meta to stderr", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ executeTool: async (...a: unknown[]) => { args = a; return { success: true, result: "42\n", duration_ms: 12 }; } });
    const res = await run(mod, ["exec", "python", "print(42)"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["code_execute", { language: "python", code: "print(42)" }, "coder"]);
    assert.ok(S.stdout.some((o) => o.includes("42")));
    assert.ok(S.stderr.some((e) => e.includes("duration: 12ms")));
  });
});

test("exec - non-success with result + error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ executeTool: async () => ({ success: false, result: "partial\n", error: "Traceback", duration_ms: 5 }) });
    const res = await run(mod, ["exec", "python", "boom"], { client });
    assertCommandFailed(res);
    assert.ok(S.stdout.some((o) => o.includes("partial")));
    assert.ok(S.stderr.some((e) => e.includes("Traceback")));
  });
});

test("exec - client throws → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ executeTool: async () => { throw new Error("sandbox down"); } });
    const res = await run(mod, ["exec", "bash", "ls"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// skills (+ show / delete)
// ════════════════════════════════════════════════════════════════════════════

test("skills - lists with truncation + null category", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getSkills: async () => ({ skills: [{ slug: "s1", description: "y".repeat(50), category: null }, { slug: "s2", description: "ok", category: "code" }] }) });
    const res = await run(mod, ["skills"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("..."));
  });
});

test("skills - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getSkills: async () => { throw new Error("x"); } });
    const res = await run(mod, ["skills"], { client });
    assertCommandFailed(res);
  });
});

test("skills show <slug> - long instructions truncated, null tools handled", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getSkillDetail: async (slug: string) => {
        assert.equal(slug, "deploy");
        return { name: "Deploy", slug: "deploy", category: null, model_tier: "any", version: 2, required_tools: [], file_path: null, description: "d", instructions: "i".repeat(600) };
      },
    });
    const res = await run(mod, ["skills", "show", "deploy"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("(none)"));
    assert.ok(joined().includes("(unknown)"));
    assert.ok(joined().includes("..."));
  });
});

test("skills show - with required tools list", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getSkillDetail: async () => ({ name: "N", slug: "s", category: "cat", model_tier: "sonnet", version: 1, required_tools: ["a", "b"], file_path: "/p.yaml", description: "d", instructions: "short" }),
    });
    const res = await run(mod, ["skills", "show", "s"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("a, b"));
    assert.ok(joined().includes("/p.yaml"));
  });
});

test("skills show - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getSkillDetail: async () => { throw new Error("x"); } });
    const res = await run(mod, ["skills", "show", "z"], { client });
    assertCommandFailed(res);
  });
});

test("skills delete --yes - skips confirmation", async () => {
  await withStubs(async (mod) => {
    let deleted = "";
    const client = makeClient({ deleteSkill: async (slug: string) => { deleted = slug; return { deleted: true, slug }; } });
    const res = await run(mod, ["skills", "delete", "old", "--yes"], { client });
    assert.equal(res.error, null);
    assert.equal(deleted, "old");
    assert.equal(S.promptQuestions.length, 0);
  });
});

test("skills delete - prompt 'n' cancels", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["n"];
    let called = false;
    const client = makeClient({ deleteSkill: async () => { called = true; return { deleted: true, slug: "x" }; } });
    const res = await run(mod, ["skills", "delete", "x"], { client });
    assert.equal(res.error, null);
    assert.equal(called, false);
    assert.ok(S.logs.some((l) => l.includes("Cancelled")));
  });
});

test("skills delete - prompt 'yes' confirms", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["yes"];
    let deleted = "";
    const client = makeClient({ deleteSkill: async (slug: string) => { deleted = slug; return { deleted: true, slug }; } });
    const res = await run(mod, ["skills", "delete", "x"], { client });
    assert.equal(res.error, null);
    assert.equal(deleted, "x");
  });
});

test("skills delete - client error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ deleteSkill: async () => { throw new Error("x"); } });
    const res = await run(mod, ["skills", "delete", "x", "--yes"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// search
// ════════════════════════════════════════════════════════════════════════════

test("search - results with truncation + custom limit", async () => {
  await withStubs(async (mod) => {
    let limit = 0;
    const client = makeClient({
      searchMemory: async (q: string, l: number) => { assert.equal(q, "deploy"); limit = l; return { search_mode: "vector", results: [{ task_id: "task-abc12345", message: "m".repeat(70), score: 0.9876 }] }; },
    });
    const res = await run(mod, ["search", "deploy", "-l", "5"], { client });
    assert.equal(res.error, null);
    assert.equal(limit, 5);
    assert.ok(joined().includes("vector"));
    assert.ok(joined().includes("..."));
  });
});

test("search - no results", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ searchMemory: async () => ({ search_mode: "fts", results: [] }) });
    const res = await run(mod, ["search", "zzz"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No results found")));
  });
});

test("search - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ searchMemory: async () => { throw new Error("x"); } });
    const res = await run(mod, ["search", "q"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// cost
// ════════════════════════════════════════════════════════════════════════════

test("cost - full output with by_model + alerts (default period day)", async () => {
  await withStubs(async (mod) => {
    let period = "";
    const client = makeClient({
      getCost: async (p: string) => {
        period = p;
        return {
          period: "day", total_cost: 1.2345, call_count: 7,
          by_model: [{ model: "gpt", cost: 0.5, calls: 3 }],
          alerts: { daily: { current: 1.2, threshold: 10 }, monthly: { current: 5, threshold: 100 } },
        };
      },
    });
    const res = await run(mod, ["cost"], { client });
    assert.equal(res.error, null);
    assert.equal(period, "day");
    assert.ok(joined().includes("By Model"));
    assert.ok(joined().includes("Alerts"));
  });
});

test("cost week - explicit period, no by_model/alerts", async () => {
  await withStubs(async (mod) => {
    let period = "";
    const client = makeClient({
      getCost: async (p: string) => { period = p; return { period: "week", total_cost: 0, call_count: 0, by_model: [], alerts: null }; },
    });
    const res = await run(mod, ["cost", "week"], { client });
    assert.equal(res.error, null);
    assert.equal(period, "week");
    assert.ok(!joined().includes("By Model:"));
  });
});

test("cost - error rethrows the original error", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getCost: async () => { throw new Error("cost down"); } });
    const res = await run(mod, ["cost"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /cost down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// models / integrations / logs / metrics
// ════════════════════════════════════════════════════════════════════════════

test("models - lists with enabled/disabled icons", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getModels: async () => ({ models: [{ name: "gpt", tier: "fast", input_cost_per_million: 1, output_cost_per_million: 2, enabled: true }, { name: "claude", tier: "smart", input_cost_per_million: 3, output_cost_per_million: 4, enabled: false }] }) });
    const res = await run(mod, ["models"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Pricing"));
  });
});

test("models - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getModels: async () => { throw new Error("m down"); } });
    const res = await run(mod, ["models"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /m down/);
  });
});

test("integrations - connected + not configured", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getIntegrations: async () => ({ integrations: [{ display_name: "GitHub", status: "connected", tools: [{ name: "a" }, { name: "b" }] }, { display_name: "Slack", status: "disconnected", tools: [] }] }) });
    const res = await run(mod, ["integrations"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("2 tools"));
    assert.ok(joined().includes("not configured"));
  });
});

test("integrations - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getIntegrations: async () => { throw new Error("i down"); } });
    const res = await run(mod, ["integrations"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /i down/);
  });
});

test("logs - entries with level coloring + total, custom filters", async () => {
  await withStubs(async (mod) => {
    let params: Record<string, unknown> | undefined;
    const client = makeClient({
      getLogs: async (p: Record<string, unknown>) => {
        params = p;
        return { total: 2, entries: [
          { level: "error", component: "api", message: "z".repeat(90), created_at: "2026-05-01T10:00:00Z" },
          { level: "trace", component: "db", message: "ok", created_at: "2026-05-01T11:00:00Z" },
        ] };
      },
    });
    const res = await run(mod, ["logs", "--level", "error", "--component", "api", "--task", "t1", "-l", "20"], { client });
    assert.equal(res.error, null);
    assert.equal(params?.level, "error");
    assert.equal(params?.component, "api");
    assert.equal(params?.taskId, "t1");
    assert.equal(params?.limit, 20);
    assert.ok(joined().includes("2 total entries"));
  });
});

test("logs - no entries", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getLogs: async () => ({ total: 0, entries: [] }) });
    const res = await run(mod, ["logs"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No log entries found")));
  });
});

test("logs - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getLogs: async () => { throw new Error("l down"); } });
    const res = await run(mod, ["logs"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /l down/);
  });
});

test("metrics - full with models + errors", async () => {
  await withStubs(async (mod) => {
    let period = "";
    const client = makeClient({
      getMetrics: async (p: string) => {
        period = p;
        return {
          period: "week",
          tasks: { total: 10, completed: 8, failed: 2, success_rate: 80, avg_latency_ms: 3000 },
          cost: { total_usd: 1.5, avg_per_task: 0.15 },
          models: [{ name: "gpt", calls: 5, cost_usd: 0.5, avg_latency_ms: 2500 }],
          errors: { total: 3, by_component: { api: 2, db: 1 } },
        };
      },
    });
    const res = await run(mod, ["metrics", "week"], { client });
    assert.equal(res.error, null);
    assert.equal(period, "week");
    assert.ok(joined().includes("Top Models"));
    assert.ok(joined().includes("api: 2"));
  });
});

test("metrics - zero errors, zero latency N/A, no models (default day)", async () => {
  await withStubs(async (mod) => {
    let period = "";
    const client = makeClient({
      getMetrics: async (p: string) => {
        period = p;
        return {
          period: "day",
          tasks: { total: 0, completed: 0, failed: 0, success_rate: 0, avg_latency_ms: 0 },
          cost: { total_usd: 0, avg_per_task: 0 },
          models: [],
          errors: { total: 0, by_component: {} },
        };
      },
    });
    const res = await run(mod, ["metrics"], { client });
    assert.equal(res.error, null);
    assert.equal(period, "day");
    assert.ok(joined().includes("N/A"));
    assert.ok(joined().includes("Errors: 0"));
  });
});

test("metrics - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getMetrics: async () => { throw new Error("met down"); } });
    const res = await run(mod, ["metrics"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /met down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// report (+ generate)
// ════════════════════════════════════════════════════════════════════════════

test("report - shows latest", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getReports: async () => ({ reports: [{ period_start: "2026-05-01", period_end: "2026-05-07", summary: "weekly wrap" }] }) });
    const res = await run(mod, ["report"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("weekly wrap"));
  });
});

test("report - empty", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getReports: async () => ({ reports: [] }) });
    const res = await run(mod, ["report"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No reports yet")));
  });
});

test("report - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getReports: async () => { throw new Error("r down"); } });
    const res = await run(mod, ["report"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /r down/);
  });
});

test("report generate - success", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ generateReport: async () => ({ id: "rep-1", summary: "fresh report" }) });
    const res = await run(mod, ["report", "generate"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("rep-1"));
    assert.ok(joined().includes("fresh report"));
  });
});

test("report generate - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ generateReport: async () => { throw new Error("gen down"); } });
    const res = await run(mod, ["report", "generate"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /gen down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// experiments (+ status / promote / revert)
// ════════════════════════════════════════════════════════════════════════════

test("experiments - active with results + collecting", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getExperiments: async (status?: string) => {
        assert.equal(status, "running");
        return { experiments: [
          { id: "e1", name: "Exp1", experiment_type: "model", target: "gpt", results: { a: { samples: 10, success_rate: 90, avg_cost_usd: 0.001 }, b: { samples: 12, success_rate: 85, avg_cost_usd: 0.002 }, recommendation: "A" } },
          { id: "e2", name: "Exp2", experiment_type: "prompt", target: "x", results: null },
        ], total: 2 };
      },
    });
    const res = await run(mod, ["experiments"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Recommendation: A"));
    assert.ok(joined().includes("Collecting data"));
  });
});

test("experiments - none running falls back to total count", async () => {
  await withStubs(async (mod) => {
    let calls = 0;
    const client = makeClient({
      getExperiments: async (status?: string) => {
        calls += 1;
        if (status === "running") return { experiments: [], total: 0 };
        return { experiments: [], total: 5 };
      },
    });
    const res = await run(mod, ["experiments"], { client });
    assert.equal(res.error, null);
    assert.equal(calls, 2);
    assert.ok(joined().includes("5 total"));
  });
});

test("experiments - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getExperiments: async () => { throw new Error("e down"); } });
    const res = await run(mod, ["experiments"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /e down/);
  });
});

test("experiments status <id> - detail with results", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getExperiment: async (id: string) => {
        assert.equal(id, "e1");
        return { name: "Exp1", experiment_type: "model", target: "gpt", status: "running", traffic_split: 0.5, min_samples: 100, results: { a: { samples: 5, success_rate: 80, avg_cost_usd: 0.001 }, b: { samples: 6, success_rate: 70, avg_cost_usd: 0.002 }, recommendation: "B" } };
      },
    });
    const res = await run(mod, ["experiments", "status", "e1"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Recommendation: B"));
    assert.ok(joined().includes("50%"));
  });
});

test("experiments status - null results path", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getExperiment: async () => ({ name: "E", experiment_type: "t", target: "x", status: "draft", traffic_split: 0.1, min_samples: 10, results: null }) });
    const res = await run(mod, ["experiments", "status", "e2"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Experiment: E"));
  });
});

test("experiments status - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getExperiment: async () => { throw new Error("es down"); } });
    const res = await run(mod, ["experiments", "status", "x"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /es down/);
  });
});

test("experiments promote <id> <winner>", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ promoteExperiment: async (...a: unknown[]) => { args = a; return { winner: "a" }; } });
    const res = await run(mod, ["experiments", "promote", "e1", "a"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["e1", "a"]);
    assert.ok(joined().includes("winner a"));
  });
});

test("experiments promote - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ promoteExperiment: async () => { throw new Error("p down"); } });
    const res = await run(mod, ["experiments", "promote", "e1", "b"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /p down/);
  });
});

test("experiments revert <id>", async () => {
  await withStubs(async (mod) => {
    let reverted = "";
    const client = makeClient({ revertExperiment: async (id: string) => { reverted = id; return { status: "reverted" }; } });
    const res = await run(mod, ["experiments", "revert", "e1"], { client });
    assert.equal(res.error, null);
    assert.equal(reverted, "e1");
    assert.ok(joined().includes("reverted"));
  });
});

test("experiments revert - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ revertExperiment: async () => { throw new Error("rv down"); } });
    const res = await run(mod, ["experiments", "revert", "e1"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /rv down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// autoskill (+ approve / reject / patterns)
// ════════════════════════════════════════════════════════════════════════════

test("autoskill - pending candidates listed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getAutoskillCandidates: async (status?: string) => {
        assert.equal(status, "pending_review");
        return { candidates: [{ id: "cand-1234", name: "C1", slug: "c1", category: null, test_passed: true, description: "desc" }], total: 1 };
      },
    });
    const res = await run(mod, ["autoskill"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Pending Review"));
    assert.ok(joined().includes("PASS"));
    assert.ok(joined().includes("general"));
  });
});

test("autoskill - none pending falls back to total", async () => {
  await withStubs(async (mod) => {
    let calls = 0;
    const client = makeClient({
      getAutoskillCandidates: async (status?: string) => {
        calls += 1;
        if (status === "pending_review") return { candidates: [], total: 0 };
        return { candidates: [], total: 9 };
      },
    });
    const res = await run(mod, ["autoskill"], { client });
    assert.equal(res.error, null);
    assert.equal(calls, 2);
    assert.ok(joined().includes("9 total"));
  });
});

test("autoskill - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAutoskillCandidates: async () => { throw new Error("a down"); } });
    const res = await run(mod, ["autoskill"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /a down/);
  });
});

test("autoskill approve <id>", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ approveAutoskillCandidate: async (id: string) => { assert.equal(id, "c1"); return { status: "approved", message: "added" }; } });
    const res = await run(mod, ["autoskill", "approve", "c1"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("approved: added"));
  });
});

test("autoskill approve - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ approveAutoskillCandidate: async () => { throw new Error("ap down"); } });
    const res = await run(mod, ["autoskill", "approve", "c1"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /ap down/);
  });
});

test("autoskill reject <id> [reason]", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ rejectAutoskillCandidate: async (...a: unknown[]) => { args = a; return { status: "rejected", message: "no" }; } });
    const res = await run(mod, ["autoskill", "reject", "c1", "bad tests"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["c1", "bad tests"]);
    assert.ok(joined().includes("rejected: no"));
  });
});

test("autoskill reject - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ rejectAutoskillCandidate: async () => { throw new Error("rj down"); } });
    const res = await run(mod, ["autoskill", "reject", "c1"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /rj down/);
  });
});

test("autoskill patterns - lists", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAutoskillPatterns: async () => ({ patterns: [{ id: "pat-1234", status: "active", task_count: 4, pattern_description: null }], total: 1 }) });
    const res = await run(mod, ["autoskill", "patterns"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("No description"));
  });
});

test("autoskill patterns - none", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAutoskillPatterns: async () => ({ patterns: [], total: 0 }) });
    const res = await run(mod, ["autoskill", "patterns"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No patterns detected")));
  });
});

test("autoskill patterns - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getAutoskillPatterns: async () => { throw new Error("pat down"); } });
    const res = await run(mod, ["autoskill", "patterns"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /pat down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// facts
// ════════════════════════════════════════════════════════════════════════════

test("facts - with query passes q param", async () => {
  await withStubs(async (mod) => {
    let params: Record<string, unknown> | undefined;
    const client = makeClient({ getFacts: async (p: Record<string, unknown>) => { params = p; return { facts: [{ subject: "S", predicate: "P", object: "O", confidence: 0.95 }] }; } });
    const res = await run(mod, ["facts", "topic"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(params, { q: "topic" });
    assert.ok(joined().includes("S P O"));
  });
});

test("facts - no query → undefined params, empty result", async () => {
  await withStubs(async (mod) => {
    let params: unknown = "sentinel";
    const client = makeClient({ getFacts: async (p?: unknown) => { params = p; return { facts: [] }; } });
    const res = await run(mod, ["facts"], { client });
    assert.equal(res.error, null);
    assert.equal(params, undefined);
    assert.ok(S.logs.some((l) => l.includes("No facts found")));
  });
});

test("facts - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getFacts: async () => { throw new Error("f down"); } });
    const res = await run(mod, ["facts"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /f down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// memory core (+ set / delete)
// ════════════════════════════════════════════════════════════════════════════

test("memory core - lists items", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getCoreMemoryItems: async () => ({ items: [{ key: "name", value: "Alex", category: "profile" }] }) });
    const res = await run(mod, ["memory", "core"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Alex"));
  });
});

test("memory core - empty", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getCoreMemoryItems: async () => ({ items: [] }) });
    const res = await run(mod, ["memory", "core"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No core memory items")));
  });
});

test("memory core - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getCoreMemoryItems: async () => { throw new Error("c down"); } });
    const res = await run(mod, ["memory", "core"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /c down/);
  });
});

test("memory core set <key> <value> - default category preference", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ setCoreMemoryItem: async (...a: unknown[]) => { args = a; } });
    const res = await run(mod, ["memory", "core", "set", "tz", "PST"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["tz", "PST", "preference"]);
    assert.ok(joined().includes("Set: tz = PST"));
  });
});

test("memory core set - custom category + error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ setCoreMemoryItem: async () => { throw new Error("set down"); } });
    const res = await run(mod, ["memory", "core", "set", "k", "v", "-c", "fact"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /set down/);
  });
});

test("memory core delete <key>", async () => {
  await withStubs(async (mod) => {
    let deleted = "";
    const client = makeClient({ deleteCoreMemoryItem: async (k: string) => { deleted = k; } });
    const res = await run(mod, ["memory", "core", "delete", "tz"], { client });
    assert.equal(res.error, null);
    assert.equal(deleted, "tz");
    assert.ok(joined().includes("Deleted: tz"));
  });
});

test("memory core delete - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ deleteCoreMemoryItem: async () => { throw new Error("del down"); } });
    const res = await run(mod, ["memory", "core", "delete", "k"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /del down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// projects (+ create)
// ════════════════════════════════════════════════════════════════════════════

test("projects - lists", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getProjectsList: async () => ({ projects: [{ slug: "p1", name: "Project One", memory_scope: "shared" }] }) });
    const res = await run(mod, ["projects"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Project One"));
  });
});

test("projects - empty", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getProjectsList: async () => ({ projects: [] }) });
    const res = await run(mod, ["projects"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No projects")));
  });
});

test("projects - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getProjectsList: async () => { throw new Error("pr down"); } });
    const res = await run(mod, ["projects"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /pr down/);
  });
});

test("projects create - auto-slugs the name", async () => {
  await withStubs(async (mod) => {
    let body: { name: string; slug: string; description?: string } | undefined;
    const client = makeClient({ createProject: async (b: { name: string; slug: string; description?: string }) => { body = b; } });
    const res = await run(mod, ["projects", "create", "My Cool Project!"], { client });
    assert.equal(res.error, null);
    assert.equal(body?.slug, "my-cool-project");
    assert.ok(joined().includes("Created: my-cool-project"));
  });
});

test("projects create - explicit slug + description", async () => {
  await withStubs(async (mod) => {
    let body: { name: string; slug: string; description?: string } | undefined;
    const client = makeClient({ createProject: async (b: { name: string; slug: string; description?: string }) => { body = b; } });
    const res = await run(mod, ["projects", "create", "Name", "-s", "custom", "-d", "the desc"], { client });
    assert.equal(res.error, null);
    assert.equal(body?.slug, "custom");
    assert.equal(body?.description, "the desc");
  });
});

test("projects create - error rethrows", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ createProject: async () => { throw new Error("cp down"); } });
    const res = await run(mod, ["projects", "create", "X"], { client });
    assert.ok(res.error instanceof Error);
    assert.match((res.error as Error).message, /cp down/);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// schedule (list/show/create/enable/disable/run-now/delete)
// ════════════════════════════════════════════════════════════════════════════

test("schedule list - entries with next-run + flags", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      listSchedules: async () => ({ schedules: [
        { id: "sched-1234", name: "Daily", cron: "0 9 * * *", enabled: true, next_run_at: "2026-06-01T09:00:00Z" },
        { id: "sched-5678", name: "Off", cron: "0 0 * * *", enabled: false, next_run_at: null },
      ] }),
    });
    const res = await run(mod, ["schedule", "list"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Daily"));
    assert.ok(joined().includes("OFF"));
  });
});

test("schedule list - empty", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ listSchedules: async () => ({ schedules: [] }) });
    const res = await run(mod, ["schedule", "list"], { client });
    assert.equal(res.error, null);
    assert.ok(S.logs.some((l) => l.includes("No schedules")));
  });
});

test("schedule list - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ listSchedules: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "list"], { client });
    assertCommandFailed(res);
  });
});

test("schedule show <id> - full detail with recent runs + description", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getSchedule: async (id: string) => {
        assert.equal(id, "sched-9");
        return {
          schedule: { name: "S", cron: "0 9 * * *", timezone: "UTC", enabled: true, run_count: 3, next_run_at: "2026-06-01", last_run_at: "2026-05-28", description: "nightly", prompt: "do thing" },
          recent_runs: [{ id: "run-1234", status: "completed", created_at: "2026-05-28T00:00:00Z" }],
        };
      },
    });
    const res = await run(mod, ["schedule", "show", "sched-9"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("nightly"));
    assert.ok(joined().includes("Recent runs"));
  });
});

test("schedule show - minimal (no description, em-dash run times)", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({
      getSchedule: async () => ({ schedule: { name: "S", cron: "* * * * *", timezone: "UTC", enabled: false, run_count: 0, next_run_at: null, last_run_at: null, description: null, prompt: "p" }, recent_runs: [] }),
    });
    const res = await run(mod, ["schedule", "show", "x"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Run count: 0"));
  });
});

test("schedule show - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ getSchedule: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "show", "x"], { client });
    assertCommandFailed(res);
  });
});

test("schedule create - required options pass through", async () => {
  await withStubs(async (mod) => {
    let body: Record<string, unknown> | undefined;
    const client = makeClient({ createSchedule: async (b: Record<string, unknown>) => { body = b; return { id: "new-sched", next_run_at: "2026-06-01" }; } });
    const res = await run(mod, ["schedule", "create", "--name", "Nightly", "--cron", "0 0 * * *", "--prompt", "run", "--description", "d", "--timezone", "UTC", "--assistant", "a-1", "--project", "p-1"], { client });
    assert.equal(res.error, null);
    assert.equal(body?.name, "Nightly");
    assert.equal(body?.cron, "0 0 * * *");
    assert.equal(body?.prompt, "run");
    assert.equal(body?.assistant_id, "a-1");
    assert.equal(body?.project_id, "p-1");
    assert.ok(joined().includes("new-sched"));
  });
});

test("schedule create - missing required option → commander error", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ createSchedule: async () => ({ id: "x", next_run_at: "y" }) });
    const res = await run(mod, ["schedule", "create", "--name", "X"], { client });
    // commander throws for missing required --cron/--prompt (exitOverride)
    assert.ok(res.error instanceof Error);
  });
});

test("schedule create - client error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ createSchedule: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "create", "--name", "N", "--cron", "* * * * *", "--prompt", "p"], { client });
    assertCommandFailed(res);
  });
});

test("schedule enable <id>", async () => {
  await withStubs(async (mod) => {
    let id = "";
    const client = makeClient({ enableSchedule: async (i: string) => { id = i; return {}; } });
    const res = await run(mod, ["schedule", "enable", "s1"], { client });
    assert.equal(res.error, null);
    assert.equal(id, "s1");
    assert.ok(joined().includes("Enabled: s1"));
  });
});

test("schedule enable - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ enableSchedule: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "enable", "s1"], { client });
    assertCommandFailed(res);
  });
});

test("schedule disable <id>", async () => {
  await withStubs(async (mod) => {
    let id = "";
    const client = makeClient({ disableSchedule: async (i: string) => { id = i; return {}; } });
    const res = await run(mod, ["schedule", "disable", "s1"], { client });
    assert.equal(res.error, null);
    assert.equal(id, "s1");
    assert.ok(joined().includes("Disabled: s1"));
  });
});

test("schedule disable - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ disableSchedule: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "disable", "s1"], { client });
    assertCommandFailed(res);
  });
});

test("schedule run-now <id>", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ runScheduleNow: async (id: string) => { assert.equal(id, "s1"); return { task_id: "t-99" }; } });
    const res = await run(mod, ["schedule", "run-now", "s1"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Task: t-99"));
  });
});

test("schedule run-now - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ runScheduleNow: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "run-now", "s1"], { client });
    assertCommandFailed(res);
  });
});

test("schedule delete --yes - skips confirmation", async () => {
  await withStubs(async (mod) => {
    let id = "";
    const client = makeClient({ deleteSchedule: async (i: string) => { id = i; return { deleted: true, id: i }; } });
    const res = await run(mod, ["schedule", "delete", "s1", "--yes"], { client });
    assert.equal(res.error, null);
    assert.equal(id, "s1");
    assert.equal(S.promptQuestions.length, 0);
  });
});

test("schedule delete - prompt 'n' cancels", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["n"];
    let called = false;
    const client = makeClient({ deleteSchedule: async () => { called = true; return { deleted: true, id: "x" }; } });
    const res = await run(mod, ["schedule", "delete", "s1"], { client });
    assert.equal(res.error, null);
    assert.equal(called, false);
    assert.ok(S.logs.some((l) => l.includes("Cancelled")));
  });
});

test("schedule delete - prompt 'yes' confirms", async () => {
  await withStubs(async (mod) => {
    S.promptQueue = ["yes"];
    let id = "";
    const client = makeClient({ deleteSchedule: async (i: string) => { id = i; return { deleted: true, id: i }; } });
    const res = await run(mod, ["schedule", "delete", "s1"], { client });
    assert.equal(res.error, null);
    assert.equal(id, "s1");
  });
});

test("schedule delete - client error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ deleteSchedule: async () => { throw new Error("x"); } });
    const res = await run(mod, ["schedule", "delete", "s1", "--yes"], { client });
    assertCommandFailed(res);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// mcp (list/enable/disable)
// ════════════════════════════════════════════════════════════════════════════

test("mcp list - servers with filters", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({
      listMcpServers: async (...a: unknown[]) => { args = a; return { servers: [{ name: "fs", category: "files", install_command: "npx fs", enabled: true }, { name: "off", category: "x", install_command: "npx off", enabled: false }] }; },
    });
    const res = await run(mod, ["mcp", "list", "--category", "files", "--enabled"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, ["files", true]);
    assert.ok(joined().includes("MCP Servers"));
  });
});

test("mcp list - no filters → enabled undefined", async () => {
  await withStubs(async (mod) => {
    let args: unknown[] = [];
    const client = makeClient({ listMcpServers: async (...a: unknown[]) => { args = a; return { servers: [] }; } });
    const res = await run(mod, ["mcp", "list"], { client });
    assert.equal(res.error, null);
    assert.deepEqual(args, [undefined, undefined]);
    assert.ok(S.logs.some((l) => l.includes("No MCP servers")));
  });
});

test("mcp list - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ listMcpServers: async () => { throw new Error("x"); } });
    const res = await run(mod, ["mcp", "list"], { client });
    assertCommandFailed(res);
  });
});

test("mcp enable <id> - uses returned name", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ enableMcpServer: async (id: string) => { assert.equal(id, "m1"); return { name: "FileServer" }; } });
    const res = await run(mod, ["mcp", "enable", "m1"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Enabled: FileServer"));
  });
});

test("mcp enable - falls back to id when no name", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ enableMcpServer: async () => ({}) });
    const res = await run(mod, ["mcp", "enable", "m2"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Enabled: m2"));
  });
});

test("mcp enable - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ enableMcpServer: async () => { throw new Error("x"); } });
    const res = await run(mod, ["mcp", "enable", "m1"], { client });
    assertCommandFailed(res);
  });
});

test("mcp disable <id>", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ disableMcpServer: async (id: string) => { assert.equal(id, "m1"); return { name: "FileServer" }; } });
    const res = await run(mod, ["mcp", "disable", "m1"], { client });
    assert.equal(res.error, null);
    assert.ok(joined().includes("Disabled: FileServer"));
  });
});

test("mcp disable - error → Command failed", async () => {
  await withStubs(async (mod) => {
    const client = makeClient({ disableMcpServer: async () => { throw new Error("x"); } });
    const res = await run(mod, ["mcp", "disable", "m1"], { client });
    assertCommandFailed(res);
  });
});
