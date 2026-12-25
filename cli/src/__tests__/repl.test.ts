/**
 * Tests for cli/src/repl.ts - the interactive readline REPL.
 *
 * repl.ts exports a single async function, startRepl(program), which:
 *   1. hydrates Plan/Act mode (../mode.js loadMode),
 *   2. constructs a SandcastlesClient (../client.js) and verifies/relogs the
 *      stored token (driving a second readline interface's .question for the
 *      PIN re-auth path),
 *   3. prints the banner (../banner.js),
 *   4. loads ~/.sandcastles/history (node:fs),
 *   5. creates the main readline interface and wires `line`/`close` handlers,
 *   6. dispatches each input line: REPL-only commands (exit/quit/clear/help/use),
 *      Plan/Act commands, Privacy commands, slash/known CLI commands (→ commander
 *      program.parseAsync), or free-text chat (→ client.chat).
 *
 * startRepl resolves as soon as the handlers are wired (it does NOT await the
 * readline lifecycle), so the harness captures the registered `line`/`close`
 * listeners from the fake createInterface and drives them synchronously,
 * awaiting each async dispatch.
 *
 * MOCKED before each cache-busting dynamic import (template-literal ?t= suffix,
 * NOT a static string → fresh module instance per test):
 *   - node:readline  - fake createInterface that records on()/question()/etc.;
 *     the FIRST interface created is the PIN-reauth one (output=stderr), the
 *     SECOND is the main REPL interface (output=stdout). We expose both.
 *   - node:fs        - history load/save + mode/banner indirection are all
 *     stubbed so no real filesystem is touched.
 *   - ../client.js   - fake SandcastlesClient with queueable verifyToken/login/
 *     chat behavior + saveToken/loadToken spies.
 *   - ../spinner.js  - thinking()/tooling() reduced to deterministic pass-through
 *     wrappers (no setInterval animation, no process exit/SIGINT handlers).
 *   - ../banner.js   - printBanner captured (no screen clears).
 *   - ../layout.js   - frame/turn helpers captured as call-recorders.
 *   - ../mode.js     - loadMode/getMode/setMode backed by in-memory state.
 *
 * REAL (kept for free coverage): ../colors.js (pure ANSI), the tokenizer and
 * pickPastTenseVerb live inside repl.ts and run for real.
 *
 * process.exit is stubbed to a tagged sentinel so the `close` handler's
 * process.exit(0) is observable without killing the runner. console.log/error
 * and process.stdout.write are captured per test; the real process.stdout
 * resize listener added by startRepl is removed on restore.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { Command } from "commander";

// ─── Shared mutable state driven by the mocks ─────────────────────────────────

interface FakeReadline {
  // recorded listeners by event name
  handlers: Record<string, Array<(arg: string) => void | Promise<void>>>;
  // recorded method calls
  promptCalls: number;
  setPromptCalls: string[];
  closeCalls: number;
  questionAsked: string[];
  // emit a registered listener (awaitable for `line`)
  emit: (event: string, arg?: string) => Promise<void>;
  // the answer the next .question() should resolve with
  questionAnswer: string;
}

interface ChatResult {
  response: string;
  conversation_id: string;
  latency_ms?: number;
  tokens?: { input?: number; output?: number };
}

interface State {
  // node:readline
  interfaces: FakeReadline[];
  // ../client.js spies + behavior
  constructedUrls: Array<string | undefined>;
  verifyShouldThrow: boolean;
  verifyCalls: number;
  loginShouldThrow: boolean;
  loginCalls: string[];
  loginToken: string;
  savedTokens: string[];
  loadTokenValue: string | null;
  chatCalls: Array<{ message: string; options: Record<string, unknown> | undefined }>;
  chatShouldThrow: boolean;
  chatResult: ChatResult;
  // ../banner.js
  bannerCalls: Array<{ authenticated?: boolean; privacyOn?: boolean }>;
  // ../layout.js recorders
  openFrameCalls: number;
  closeFrameCalls: number;
  userTurns: string[];
  assistantTurns: Array<{ text: string; meta: unknown }>;
  errorTurns: string[];
  // ../mode.js state
  mode: "plan" | "act";
  loadModeCalls: number;
  setModeCalls: Array<"plan" | "act">;
  // node:fs
  historyContent: string | null;
  savedHistory: string[];
  // commander program.parseAsync
  parseArgs: string[][];
  parseError: { code?: string; message?: string } | null;
  // captured stdio
  logs: string[];
  errs: string[];
  stdout: string[];
  exitCodes: number[];
}

function freshChatResult(): ChatResult {
  return {
    response: "hi there",
    conversation_id: "conv-1",
    latency_ms: 1500,
    tokens: { input: 12, output: 34 },
  };
}

const S: State = {
  interfaces: [],
  constructedUrls: [],
  verifyShouldThrow: false,
  verifyCalls: 0,
  loginShouldThrow: false,
  loginCalls: [],
  loginToken: "new-token",
  savedTokens: [],
  loadTokenValue: null,
  chatCalls: [],
  chatShouldThrow: false,
  chatResult: freshChatResult(),
  bannerCalls: [],
  openFrameCalls: 0,
  closeFrameCalls: 0,
  userTurns: [],
  assistantTurns: [],
  errorTurns: [],
  mode: "plan",
  loadModeCalls: 0,
  setModeCalls: [],
  historyContent: null,
  savedHistory: [],
  parseArgs: [],
  parseError: null,
  logs: [],
  errs: [],
  stdout: [],
  exitCodes: [],
};

// Side channel for the PIN re-auth interface's .question() answer. The main
// REPL interface never calls .question, so this only affects re-auth tests.
const PIN_ANSWER: { value: string } = { value: "" };

function reset(): void {
  S.interfaces = [];
  S.constructedUrls = [];
  S.verifyShouldThrow = false;
  S.verifyCalls = 0;
  S.loginShouldThrow = false;
  S.loginCalls = [];
  S.loginToken = "new-token";
  S.savedTokens = [];
  S.loadTokenValue = null;
  S.chatCalls = [];
  S.chatShouldThrow = false;
  S.chatResult = freshChatResult();
  S.bannerCalls = [];
  S.openFrameCalls = 0;
  S.closeFrameCalls = 0;
  S.userTurns = [];
  S.assistantTurns = [];
  S.errorTurns = [];
  S.mode = "plan";
  S.loadModeCalls = 0;
  S.setModeCalls = [];
  S.historyContent = null;
  S.savedHistory = [];
  S.parseArgs = [];
  S.parseError = null;
  S.logs = [];
  S.errs = [];
  S.stdout = [];
  S.exitCodes = [];
  PIN_ANSWER.value = "";
}

// ─── node:readline - fake createInterface ─────────────────────────────────────
// Each created interface records its line/close listeners and method calls.
// .question(prompt, cb) invokes cb synchronously with S-driven answer.

function makeFakeReadline(): FakeReadline {
  const rl: FakeReadline = {
    handlers: {},
    promptCalls: 0,
    setPromptCalls: [],
    closeCalls: 0,
    questionAsked: [],
    questionAnswer: "",
    emit: async (event: string, arg?: string): Promise<void> => {
      const list = rl.handlers[event] ?? [];
      for (const fn of list) {
        await fn(arg ?? "");
      }
    },
  };
  return rl;
}

mock.module("node:readline", {
  namedExports: {
    createInterface: (_opts: unknown): unknown => {
      const rl = makeFakeReadline();
      S.interfaces.push(rl);
      // The object the SUT receives: on/question/close/prompt/setPrompt.
      return {
        on(event: string, cb: (arg: string) => void | Promise<void>): unknown {
          (rl.handlers[event] ??= []).push(cb);
          return this;
        },
        question(query: string, cb: (answer: string) => void): void {
          rl.questionAsked.push(query);
          // The PIN re-auth interface answer comes from the PIN_ANSWER side
          // channel (the main REPL interface never calls .question).
          cb(PIN_ANSWER.value || rl.questionAnswer);
        },
        close(): void {
          rl.closeCalls += 1;
        },
        prompt(): void {
          rl.promptCalls += 1;
        },
        setPrompt(p: string): void {
          rl.setPromptCalls.push(p);
        },
      };
    },
  },
});

// ─── node:fs - history file (loadHistory/saveHistory) ─────────────────────────

mock.module("node:fs", {
  namedExports: {
    existsSync: (_p: string): boolean => S.historyContent !== null,
    readFileSync: (_p: string, _enc: string): string => S.historyContent ?? "",
    writeFileSync: (_p: string, data: string): void => {
      S.savedHistory.push(String(data));
    },
    mkdirSync: (_p: string, _opts?: unknown): void => {},
  },
});

// ─── ../client.js ─────────────────────────────────────────────────────────────

class FakeSandcastlesClient {
  constructor(url?: string) {
    S.constructedUrls.push(url);
  }
  async verifyToken(): Promise<{ valid: boolean; expires_at: string }> {
    S.verifyCalls += 1;
    if (S.verifyShouldThrow) throw new Error("token expired");
    return { valid: true, expires_at: "2099-01-01" };
  }
  async login(pin: string): Promise<{ token: string; expires_in: string }> {
    S.loginCalls.push(pin);
    if (S.loginShouldThrow) throw new Error("bad pin");
    return { token: S.loginToken, expires_in: "1h" };
  }
  async chat(
    message: string,
    options?: Record<string, unknown>,
  ): Promise<ChatResult> {
    S.chatCalls.push({ message, options });
    if (S.chatShouldThrow) throw new Error("chat boom");
    return S.chatResult;
  }
}

mock.module("../client.js", {
  namedExports: {
    SandcastlesClient: FakeSandcastlesClient,
    loadToken: (): string | null => S.loadTokenValue,
    saveToken: (token: string): void => {
      S.savedTokens.push(token);
    },
  },
});

// ─── ../spinner.js - deterministic pass-through (no animation/timers) ─────────
// thinking() passes a fake spinner with a mutable `tokens` field; tooling()
// just runs the fn. Both rethrow so error branches are exercised.

mock.module("../spinner.js", {
  namedExports: {
    thinking: async <T>(fn: (s: { tokens: number }) => Promise<T> | T): Promise<T> => {
      return fn({ tokens: 0 });
    },
    tooling: async <T>(fn: (s: { tokens: number }) => Promise<T> | T): Promise<T> => {
      return fn({ tokens: 0 });
    },
  },
});

// ─── ../banner.js ─────────────────────────────────────────────────────────────

mock.module("../banner.js", {
  namedExports: {
    printBanner: (opts: { authenticated?: boolean; privacyOn?: boolean }): void => {
      S.bannerCalls.push(opts);
    },
  },
});

// ─── ../layout.js - call recorders (return values match real signatures) ──────

mock.module("../layout.js", {
  namedExports: {
    rule: (): void => {},
    userTurn: (text: string): void => {
      S.userTurns.push(text);
    },
    assistantTurn: (text: string, meta?: unknown): void => {
      S.assistantTurns.push({ text, meta });
    },
    errorTurn: (text: string): void => {
      S.errorTurns.push(text);
    },
    openInputFrame: (): void => {
      S.openFrameCalls += 1;
    },
    closeInputFrame: (): void => {
      S.closeFrameCalls += 1;
    },
    isInInputFrame: (): boolean => false,
    drawBottomRuleBelow: (): void => {},
  },
});

// ─── ../mode.js - in-memory mode ──────────────────────────────────────────────

mock.module("../mode.js", {
  namedExports: {
    loadMode: (): "plan" | "act" => {
      S.loadModeCalls += 1;
      return S.mode;
    },
    getMode: (): "plan" | "act" => S.mode,
    setMode: (m: "plan" | "act"): "plan" | "act" => {
      S.setModeCalls.push(m);
      S.mode = m;
      return m;
    },
    renderModeBadge: (_m?: "plan" | "act"): string => "[MODE]",
    renderModeLabel: (m?: "plan" | "act"): string => (m ?? S.mode).toUpperCase(),
  },
});

// ─── Cache-busting dynamic import ─────────────────────────────────────────────

type ReplModule = typeof import("../repl.js");
async function load(): Promise<ReplModule> {
  return import(`../repl.js?t=${Date.now()}-${Math.random()}`) as Promise<ReplModule>;
}

// ─── process.exit / console / stdout stubs ────────────────────────────────────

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
  resizeListeners: Array<(...args: unknown[]) => void>;
}

function installStubs(): Saved {
  const saved: Saved = {
    exit: process.exit,
    log: console.log,
    error: console.error,
    out: process.stdout.write.bind(process.stdout),
    resizeListeners: process.stdout.listeners("resize") as Array<(...args: unknown[]) => void>,
  };
  process.exit = ((code?: number): never => {
    const codeNum = typeof code === "number" ? code : 0;
    S.exitCodes.push(codeNum);
    throw new ExitSentinel(codeNum);
  }) as typeof process.exit;
  console.log = (...args: unknown[]): void => {
    S.logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]): void => {
    S.errs.push(args.map(String).join(" "));
  };
  process.stdout.write = ((chunk: unknown): boolean => {
    S.stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  return saved;
}

function restoreStubs(saved: Saved): void {
  process.exit = saved.exit;
  console.log = saved.log;
  console.error = saved.error;
  process.stdout.write = saved.out;
  // Remove any resize listener startRepl added (keep the originals only).
  for (const fn of process.stdout.listeners("resize") as Array<(...args: unknown[]) => void>) {
    if (!saved.resizeListeners.includes(fn)) {
      process.stdout.removeListener("resize", fn);
    }
  }
}

// ─── Fake commander program ───────────────────────────────────────────────────
// startRepl only ever calls program.opts() (once, for apiUrl) and
// program.parseAsync(argv). We record argv and optionally throw a tagged error.

function makeProgram(opts: { apiUrl?: string } = {}): Command {
  const program = {
    opts(): { apiUrl?: string } {
      return opts;
    },
    async parseAsync(argv: string[]): Promise<unknown> {
      S.parseArgs.push(argv);
      if (S.parseError) throw S.parseError;
      return undefined;
    },
  };
  return program as unknown as Command;
}

// ─── Harness: start the REPL and return the main interface ────────────────────
// Index 0 is the PIN-reauth interface IFF re-auth is triggered; the main REPL
// interface is always the LAST one created. mainRl() returns it.

async function startWith(
  mod: ReplModule,
  opts: { apiUrl?: string } = {},
): Promise<void> {
  await mod.startRepl(makeProgram(opts));
}

function mainRl(): FakeReadline {
  assert.ok(S.interfaces.length > 0, "at least one readline interface created");
  return S.interfaces[S.interfaces.length - 1];
}

/** Drive a single input line through the main interface's `line` handler. */
async function feed(line: string): Promise<void> {
  await mainRl().emit("line", line);
}

// ─── Startup / authentication ─────────────────────────────────────────────────

test("startup - no stored token → prompts for PIN; empty answer leaves it unauthenticated", async () => {
  reset();
  S.loadTokenValue = null; // no token → skip verify, go straight to PIN prompt
  const saved = installStubs();
  try {
    const mod = await load();
    // PIN_ANSWER defaults to "" (set in reset()), so the PIN prompt returns an
    // empty answer → no login attempt. The non-empty-PIN path is covered below.
    await startWith(mod);
    // loadMode hydrated, client constructed, banner printed.
    assert.equal(S.loadModeCalls, 1);
    assert.equal(S.constructedUrls.length, 1);
    assert.equal(S.bannerCalls.length, 1);
    // verifyToken never called (no token); a PIN interface was created.
    assert.equal(S.verifyCalls, 0);
    // Empty PIN answer → no login attempt, banner shows not-authenticated.
    assert.equal(S.loginCalls.length, 0);
    assert.equal(S.bannerCalls[0].authenticated, false);
  } finally {
    restoreStubs(saved);
  }
});

test("startup - stored token verifies OK → no PIN prompt, banner authenticated", async () => {
  reset();
  S.loadTokenValue = "stored-token";
  S.verifyShouldThrow = false;
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    assert.equal(S.verifyCalls, 1);
    // Only the main interface was created (no PIN re-auth interface).
    assert.equal(S.interfaces.length, 1);
    assert.equal(S.bannerCalls[0].authenticated, true);
    // Main loop kicked off: opened the input frame and prompted once.
    assert.equal(S.openFrameCalls, 1);
    assert.equal(mainRl().promptCalls, 1);
  } finally {
    restoreStubs(saved);
  }
});

test("startup - stored token invalid + empty PIN → re-auth branch entered, no login", async () => {
  reset();
  S.loadTokenValue = "stale-token";
  S.verifyShouldThrow = true; // verify fails → PIN re-auth path
  const saved = installStubs();
  try {
    // PIN_ANSWER stays "" → the re-auth branch is entered (a PIN interface is
    // created and asked), but the empty answer means no login is attempted.
    // The successful-login path is the next test.
    const mod = await load();
    await startWith(mod);
    assert.equal(S.verifyCalls, 1);
    // A PIN interface plus the main interface = 2 interfaces.
    assert.equal(S.interfaces.length, 2);
    assert.equal(S.interfaces[0].questionAsked.length, 1);
    assert.match(S.interfaces[0].questionAsked[0], /Enter PIN/);
    // Empty PIN → login not attempted; banner not authenticated.
    assert.equal(S.loginCalls.length, 0);
    assert.equal(S.bannerCalls[0].authenticated, false);
  } finally {
    restoreStubs(saved);
  }
});

test("startup - PIN re-auth with a non-empty PIN logs in and saves token", async () => {
  reset();
  S.loadTokenValue = "stale-token";
  S.verifyShouldThrow = true;
  S.loginToken = "fresh-token";
  const saved = installStubs();
  // Arm the next-created interface to answer "4321" to its question. We achieve
  // a non-empty PIN by temporarily overriding the readline mock via a side
  // channel: a module-level flag the createInterface mock honors.
  PIN_ANSWER.value = "4321";
  try {
    const mod = await load();
    await startWith(mod);
    assert.deepEqual(S.loginCalls, ["4321"]);
    assert.deepEqual(S.savedTokens, ["fresh-token"]);
    assert.equal(S.bannerCalls[0].authenticated, true);
  } finally {
    PIN_ANSWER.value = "";
    restoreStubs(saved);
  }
});

test("startup - PIN re-auth login throws → console.error, stays unauthenticated", async () => {
  reset();
  S.loadTokenValue = "stale-token";
  S.verifyShouldThrow = true;
  S.loginShouldThrow = true;
  const saved = installStubs();
  PIN_ANSWER.value = "0000";
  try {
    const mod = await load();
    await startWith(mod);
    assert.deepEqual(S.loginCalls, ["0000"]);
    assert.equal(S.savedTokens.length, 0);
    assert.ok(S.errs.some((e) => /Login failed/.test(e)));
    assert.equal(S.bannerCalls[0].authenticated, false);
  } finally {
    PIN_ANSWER.value = "";
    restoreStubs(saved);
  }
});

test("startup - apiUrl from program.opts() is passed to the client constructor", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod, { apiUrl: "https://api.example.test" });
    assert.deepEqual(S.constructedUrls, ["https://api.example.test"]);
  } finally {
    restoreStubs(saved);
  }
});

test("startup - history is loaded from disk and seeds the interface", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.historyContent = "first\nsecond\n\nthird\n";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    // No assertion on the (opaque) history option, but the load path ran
    // without throwing and the main interface still came up.
    assert.equal(S.interfaces.length, 1);
    assert.equal(mainRl().promptCalls, 1);
  } finally {
    restoreStubs(saved);
  }
});

// ─── Empty line ───────────────────────────────────────────────────────────────

test("line - empty/whitespace input re-opens the frame and re-prompts (no history push)", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    const before = S.savedHistory.length;
    const promptsBefore = mainRl().promptCalls;
    await feed("   ");
    // closeInputFrame is always called first; then because the line is empty
    // we re-open + re-prompt and return early (no saveHistory).
    assert.equal(S.savedHistory.length, before);
    assert.equal(mainRl().promptCalls, promptsBefore + 1);
    assert.equal(S.chatCalls.length, 0);
  } finally {
    restoreStubs(saved);
  }
});

// ─── exit / quit / clear / help ───────────────────────────────────────────────

test("line - 'exit' closes the interface (close handler exits 0)", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("exit");
    assert.equal(mainRl().closeCalls, 1);
    // Now fire the close event and assert process.exit(0).
    await assert.rejects(() => mainRl().emit("close"), (e: unknown) => e instanceof ExitSentinel && e.code === 0);
    assert.deepEqual(S.exitCodes, [0]);
    assert.ok(S.logs.some((l) => /Goodbye/.test(l)));
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'quit' also closes the interface", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("quit");
    assert.equal(mainRl().closeCalls, 1);
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'clear' writes the clear-screen sequence and re-prompts", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    const promptsBefore = mainRl().promptCalls;
    await feed("clear");
    assert.ok(S.stdout.some((s) => s.includes("\x1b[2J\x1b[H")));
    assert.equal(mainRl().promptCalls, promptsBefore + 1);
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'help' prints the REPL help text and re-prompts", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    const promptsBefore = mainRl().promptCalls;
    await feed("help");
    assert.ok(S.logs.some((l) => /REPL commands/.test(l)));
    assert.equal(mainRl().promptCalls, promptsBefore + 1);
  } finally {
    restoreStubs(saved);
  }
});

// ─── use <target> ───────────────────────────────────────────────────────────

test("line - 'use @slug' sets the active assistant + updates the prompt", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("use @ranger");
    assert.ok(S.logs.some((l) => /Active assistant: @ranger/.test(l)));
    assert.ok(mainRl().setPromptCalls.length >= 1);
    // Subsequent chat carries the assistant context.
    await feed("hello world");
    assert.equal(S.chatCalls.length, 1);
    assert.equal(
      (S.chatCalls[0].options as Record<string, unknown>).assistant,
      "ranger",
    );
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'use #slug' sets the active project", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("use #atlas");
    assert.ok(S.logs.some((l) => /Active project: #atlas/.test(l)));
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'use --reset' clears assistant, project, and conversation context", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("use @ranger");
    await feed("use --reset");
    assert.ok(S.logs.some((l) => /Cleared assistant, project, and conversation/.test(l)));
    // After reset, chat carries no assistant.
    await feed("hi");
    assert.equal(
      (S.chatCalls[0].options as Record<string, unknown>).assistant,
      undefined,
    );
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'use' with garbage target prints usage", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("use bogus");
    assert.ok(S.logs.some((l) => /Usage: use @<assistant>/.test(l)));
  } finally {
    restoreStubs(saved);
  }
});

// ─── Plan / Act / mode ─────────────────────────────────────────────────────────

test("line - '/plan' and 'plan' both switch to plan mode", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.mode = "act";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/plan");
    assert.deepEqual(S.setModeCalls, ["plan"]);
    await feed("plan");
    assert.deepEqual(S.setModeCalls, ["plan", "plan"]);
    assert.ok(S.logs.some((l) => /mode/.test(l)));
  } finally {
    restoreStubs(saved);
  }
});

test("line - '/act' and 'act' both switch to act mode", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/act");
    await feed("act");
    assert.deepEqual(S.setModeCalls, ["act", "act"]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - '/mode' and 'mode' show the current mode without setting it", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/mode");
    await feed("mode");
    assert.equal(S.setModeCalls.length, 0);
    assert.ok(S.logs.some((l) => /current mode/.test(l)));
  } finally {
    restoreStubs(saved);
  }
});

// ─── Privacy ───────────────────────────────────────────────────────────────────

test("line - '/private' toggles privacy on then off; chat ships privacy:'required'", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/private");
    assert.ok(S.logs.some((l) => /Private \(local workstation only\)/.test(l)));
    // banner is reprinted only at startup; privacy now drives the chat call.
    await feed("ping");
    assert.equal((S.chatCalls[0].options as Record<string, unknown>).privacy, "required");
    // Toggle back off.
    await feed("/private");
    assert.ok(S.logs.some((l) => /Standard/.test(l)));
    await feed("ping again");
    assert.equal((S.chatCalls[1].options as Record<string, unknown>).privacy, undefined);
  } finally {
    restoreStubs(saved);
  }
});

test("line - '/standard' forces privacy off", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/private"); // on
    await feed("/standard"); // force off
    assert.ok(S.logs.some((l) => /privacy → Standard/.test(l)));
    await feed("ping");
    assert.equal((S.chatCalls[0].options as Record<string, unknown>).privacy, undefined);
  } finally {
    restoreStubs(saved);
  }
});

// ─── CLI command dispatch (commander) ──────────────────────────────────────────

test("line - slash command '/status' is dispatched to commander with the slash stripped", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/status");
    assert.equal(S.parseArgs.length, 1);
    assert.deepEqual(S.parseArgs[0], ["node", "sandcastles", "status"]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - known command 'assistants' (no slash) is dispatched to commander", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("assistants");
    assert.deepEqual(S.parseArgs[0], ["node", "sandcastles", "assistants"]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - 'chat' command injects active assistant + project context", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("use @ranger");
    await feed("use #atlas");
    await feed("chat hello");
    assert.deepEqual(S.parseArgs[0], [
      "node",
      "sandcastles",
      "chat",
      "--assistant",
      "ranger",
      "hello",
      "--project",
      "atlas",
    ]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - quoted CLI args are tokenized (respects double quotes)", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed('task submit "do the thing"');
    assert.deepEqual(S.parseArgs[0], [
      "node",
      "sandcastles",
      "task",
      "submit",
      "do the thing",
    ]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - commander parse error surfaces via errorTurn", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.parseError = { message: "unknown option" };
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/status");
    assert.deepEqual(S.errorTurns, ["unknown option"]);
  } finally {
    restoreStubs(saved);
  }
});

test("line - commander help-display sentinel is swallowed (no errorTurn)", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.parseError = { code: "commander.helpDisplayed", message: "(outputHelp)" };
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("/status");
    assert.equal(S.errorTurns.length, 0);
  } finally {
    restoreStubs(saved);
  }
});

// ─── Free-text chat ─────────────────────────────────────────────────────────

test("line - free text is sent to client.chat and rendered as an assistant turn", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.chatResult = {
    response: "the answer",
    conversation_id: "conv-xyz",
    latency_ms: 2400,
    tokens: { input: 100, output: 250 },
  };
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("what is the meaning of life");
    assert.deepEqual(S.userTurns, ["what is the meaning of life"]);
    assert.equal(S.chatCalls.length, 1);
    assert.equal(S.chatCalls[0].message, "what is the meaning of life");
    assert.equal(S.assistantTurns.length, 1);
    assert.equal(S.assistantTurns[0].text, "the answer");
    const meta = S.assistantTurns[0].meta as {
      elapsed: string;
      inputTokens: number;
      outputTokens: number;
      verb: string;
    };
    assert.equal(meta.elapsed, "2s"); // round(2400/1000)
    assert.equal(meta.inputTokens, 100);
    assert.equal(meta.outputTokens, 250);
    assert.equal(typeof meta.verb, "string");
  } finally {
    restoreStubs(saved);
  }
});

test("line - chat carries conversationId across turns + current mode/privacy", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.mode = "act";
  S.chatResult = { response: "r1", conversation_id: "conv-1", latency_ms: 0, tokens: { input: 0, output: 0 } };
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("first");
    // Second turn should pass the conversationId returned by the first.
    S.chatResult = { response: "r2", conversation_id: "conv-1", latency_ms: 0, tokens: { input: 0, output: 0 } };
    await feed("second");
    assert.equal(S.chatCalls.length, 2);
    assert.equal((S.chatCalls[0].options as Record<string, unknown>).conversationId, undefined);
    assert.equal((S.chatCalls[1].options as Record<string, unknown>).conversationId, "conv-1");
    assert.equal((S.chatCalls[1].options as Record<string, unknown>).mode, "act");
  } finally {
    restoreStubs(saved);
  }
});

test("line - chat failure renders an errorTurn and still re-prompts", async () => {
  reset();
  S.loadTokenValue = "tok";
  S.chatShouldThrow = true;
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    const promptsBefore = mainRl().promptCalls;
    await feed("boom please");
    assert.deepEqual(S.errorTurns, ["chat boom"]);
    assert.equal(mainRl().promptCalls, promptsBefore + 1);
  } finally {
    restoreStubs(saved);
  }
});

test("line - meaningful input is appended to history and persisted", async () => {
  reset();
  S.loadTokenValue = "tok";
  const saved = installStubs();
  try {
    const mod = await load();
    await startWith(mod);
    await feed("remember this");
    // saveHistory wrote the buffer including the new line.
    assert.ok(S.savedHistory.length >= 1);
    assert.ok(S.savedHistory[S.savedHistory.length - 1].includes("remember this"));
  } finally {
    restoreStubs(saved);
  }
});
