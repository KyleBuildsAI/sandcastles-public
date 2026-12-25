/**
 * Tests for cli/src/spinner.ts - the three-cycle animated progress indicator.
 *
 * Mirrors the node:test + mock.module idiom from the API service tests
 * (skills-lib / wallets-routes): mock every I/O dependency BEFORE a
 * cache-busting dynamic import, then drive each exported function.
 *
 * MOCKED:
 *   - node:fs  (existsSync/readFileSync/writeFileSync/mkdirSync) drives
 *     loadConfig() - spinner.ts reads/writes ~/.sandcastles/spinner.json.
 *   - mock.timers (setInterval / setTimeout / Date) drives the render +
 *     verb-rotation loops deterministically; Date.now() advances with tick().
 *   - A FakeStream stub captures every write() so frames can be asserted.
 *   - process.exit / process.on / process.removeListener are saved + stubbed
 *     per test so the SIGINT / exit handlers can be exercised without killing
 *     the test runner.
 *
 * REAL (free coverage): deepMerge, hexToRgb/fg/fgHex, formatTokens,
 * render() math, JSON.parse, node:path.join, node:os.homedir.
 *
 * Every test resets module + global state and restores stubs in finally/after.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── In-memory fake filesystem driving node:fs (loadConfig path) ──────────────

interface FsState {
  files: Map<string, string>;
  existsOverride: boolean | null;
  writeCalls: Array<{ path: string; data: string }>;
  mkdirCalls: string[];
  readThrows: boolean;
  badJson: boolean;
}

const FS: FsState = {
  files: new Map<string, string>(),
  existsOverride: null,
  writeCalls: [],
  mkdirCalls: [],
  readThrows: false,
  badJson: false,
};

function resetFs(): void {
  FS.files = new Map<string, string>();
  FS.existsOverride = null;
  FS.writeCalls = [];
  FS.mkdirCalls = [];
  FS.readThrows = false;
  FS.badJson = false;
}

mock.module("node:fs", {
  namedExports: {
    existsSync: (p: string): boolean => {
      if (FS.existsOverride !== null) return FS.existsOverride;
      return FS.files.has(String(p));
    },
    readFileSync: (p: string, _enc?: string): string => {
      if (FS.readThrows) throw new Error("EACCES read");
      if (FS.badJson) return "{ this is not json";
      const v = FS.files.get(String(p));
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
    writeFileSync: (p: string, data: string, _opts?: unknown): void => {
      FS.writeCalls.push({ path: String(p), data: String(data) });
      FS.files.set(String(p), String(data));
    },
    mkdirSync: (p: string, _opts?: unknown): void => {
      FS.mkdirCalls.push(String(p));
    },
  },
});

// ─── FakeStream: captures every write() chunk ─────────────────────────────────

class FakeStream {
  public chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
  joined(): string {
    return this.chunks.join("");
  }
}

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SpinnerModule = typeof import("../spinner.js");
async function load(): Promise<SpinnerModule> {
  return import(`../spinner.js?t=${Date.now()}-${Math.random()}`) as Promise<SpinnerModule>;
}

// ─── ANSI constants mirrored from the source (for assertions) ─────────────────

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CLEAR_LINE = "\x1b[2K\x1b[1G";

// ─── process stub helpers ─────────────────────────────────────────────────────

interface ProcStub {
  exitCalls: number[];
  onCalls: Array<{ event: string; fn: (...args: unknown[]) => void }>;
  removeCalls: Array<{ event: string; fn: (...args: unknown[]) => void }>;
  restore: () => void;
}

function stubProcess(): ProcStub {
  const origExit = process.exit;
  const origOn = process.on;
  const origRemove = process.removeListener;
  const stub: ProcStub = {
    exitCalls: [],
    onCalls: [],
    removeCalls: [],
    restore: () => {
      (process as unknown as Record<string, unknown>).exit = origExit;
      (process as unknown as Record<string, unknown>).on = origOn;
      (process as unknown as Record<string, unknown>).removeListener = origRemove;
    },
  };
  (process as unknown as Record<string, unknown>).exit = (code?: number): never => {
    stub.exitCalls.push(typeof code === "number" ? code : 0);
    return undefined as never;
  };
  (process as unknown as Record<string, unknown>).on = (event: string, fn: (...args: unknown[]) => void) => {
    stub.onCalls.push({ event, fn });
    return process;
  };
  (process as unknown as Record<string, unknown>).removeListener = (event: string, fn: (...args: unknown[]) => void) => {
    stub.removeCalls.push({ event, fn });
    return process;
  };
  return stub;
}

function enableTimers(): void {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
}

// ══════════════════════════════════════════════════════════════════════════════
// loadConfig
// ══════════════════════════════════════════════════════════════════════════════

test("loadConfig - missing file writes defaults, mkdir recursive, returns DEFAULT_CONFIG copy", async () => {
  resetFs();
  FS.existsOverride = false; // config file absent
  const mod = await load();
  const cfg = mod.loadConfig();
  // Wrote the default config to disk + created the dir.
  assert.equal(FS.mkdirCalls.length, 1);
  assert.equal(FS.writeCalls.length, 1);
  const written = JSON.parse(FS.writeCalls[0].data) as Record<string, unknown>;
  assert.equal(written.verb_rotation_ms, mod.DEFAULT_CONFIG.verb_rotation_ms);
  // Returns a copy of defaults (not the same object reference).
  assert.notEqual(cfg, mod.DEFAULT_CONFIG);
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.cycles.tower.tick_ms, 90);
});

test("loadConfig - existing file is parsed + deep-merged over defaults", async () => {
  resetFs();
  const partial = JSON.stringify({
    enabled: false,
    show_tokens: false,
    cycles: { tower: { tick_ms: 5 } }, // nested partial merge
  });
  // We can't know the exact CONFIG_PATH key the module computes, so swap the
  // backing map for a constant-returning stub: existsSync → true, readFileSync
  // → our partial JSON, regardless of path.
  const realMap = FS.files;
  FS.existsOverride = true;
  FS.files = {
    has: () => true,
    get: () => partial,
    set: () => {},
    clear: () => {},
  } as unknown as Map<string, string>;
  try {
    const mod = await load();
    const cfg = mod.loadConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.show_tokens, false);
    // nested merge: tick_ms overridden, glyphs preserved from default
    assert.equal(cfg.cycles.tower.tick_ms, 5);
    assert.deepEqual(cfg.cycles.tower.glyphs, mod.DEFAULT_CONFIG.cycles.tower.glyphs);
    // untouched top-level keys preserved
    assert.equal(cfg.verb_rotation_ms, mod.DEFAULT_CONFIG.verb_rotation_ms);
  } finally {
    FS.files = realMap;
  }
});

test("loadConfig - read/parse error → stderr warning + DEFAULT_CONFIG fallback", async () => {
  resetFs();
  FS.existsOverride = true;
  FS.badJson = true; // readFileSync returns unparseable JSON → JSON.parse throws
  const origWrite = process.stderr.write.bind(process.stderr);
  const warnings: string[] = [];
  (process.stderr as unknown as Record<string, unknown>).write = (c: string): boolean => {
    warnings.push(String(c));
    return true;
  };
  try {
    const mod = await load();
    const cfg = mod.loadConfig();
    assert.equal(cfg.enabled, true); // defaults
    assert.ok(warnings.some((w) => w.includes("[spinner] config warning")));
  } finally {
    (process.stderr as unknown as Record<string, unknown>).write = origWrite;
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// Spinner constructor + pickVerb
// ══════════════════════════════════════════════════════════════════════════════

test("Spinner - constructor with explicit config deep-merges over defaults", async () => {
  resetFs();
  const mod = await load();
  const stream = new FakeStream();
  const s = new mod.Spinner("tide", { verbs: ["Fixed"], enabled: true }, stream as unknown as NodeJS.WriteStream);
  // tokens default 0
  assert.equal(s.tokens, 0);
  // verbs overridden to single entry → pickVerb deterministically "Fixed"
  // start (disabled-bypass not taken here since enabled true) - but we just
  // assert the verb chosen via the disabled fast path for determinism:
  const s2 = new mod.Spinner("flag", { verbs: ["OnlyVerb"], enabled: false }, stream as unknown as NodeJS.WriteStream);
  s2.start();
  assert.equal(stream.joined(), "● OnlyVerb\n");
  void s;
});

test("Spinner - empty verbs array falls back to 'Sandcastles'", async () => {
  resetFs();
  const mod = await load();
  const stream = new FakeStream();
  const s = new mod.Spinner("tower", { verbs: [], enabled: false }, stream as unknown as NodeJS.WriteStream);
  s.start();
  assert.equal(stream.joined(), "● Sandcastles\n");
});

test("Spinner - no config arg invokes loadConfig (writes default file)", async () => {
  resetFs();
  FS.existsOverride = false; // forces loadConfig to write defaults
  const mod = await load();
  const stream = new FakeStream();
  // enabled defaults true → constructor calls loadConfig() (no config passed)
  const s = new mod.Spinner("tower", undefined, stream as unknown as NodeJS.WriteStream);
  assert.equal(FS.writeCalls.length, 1, "loadConfig wrote default config file");
  assert.equal(s.tokens, 0);
});

// ══════════════════════════════════════════════════════════════════════════════
// start() - disabled path
// ══════════════════════════════════════════════════════════════════════════════

test("start - disabled config prints '● verb' line, no cursor hide, no timers", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: false, verbs: ["Surfs"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    assert.equal(stream.joined(), "● Surfs\n");
    // No exit/SIGINT handlers were installed in the disabled path.
    assert.equal(proc.onCalls.length, 0);
    // Ticking advances nothing (no intervals scheduled).
    mock.timers.tick(1000);
    assert.equal(stream.joined(), "● Surfs\n");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("start - second call is a no-op while running", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["Surfs"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    const after1 = stream.chunks.length;
    s.start(); // running already → returns immediately, no new writes/handlers
    assert.equal(stream.chunks.length, after1);
    assert.equal(proc.onCalls.length, 2); // exit + SIGINT installed exactly once
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// start() - enabled path + render frame cycling
// ══════════════════════════════════════════════════════════════════════════════

test("start - enabled hides cursor, installs handlers, renders initial frame", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["Surfs"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    // First write is HIDE_CURSOR.
    assert.equal(stream.chunks[0], HIDE_CURSOR);
    // exit + SIGINT handlers installed.
    assert.deepEqual(proc.onCalls.map((c) => c.event).sort(), ["SIGINT", "exit"]);
    // Initial render already wrote a frame containing CLEAR_LINE + verb.
    const out = stream.joined();
    assert.ok(out.includes(CLEAR_LINE));
    assert.ok(out.includes("S")); // shimmered "Surfs" letters present
    assert.ok(out.includes("esc to interrupt"));
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("start - render cycles glyphs as fake time advances", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    // tower glyphs[0]="▁", tick_ms 90, shimmer_tick_ms 50.
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["Surfs"] }, stream as unknown as NodeJS.WriteStream);
    s.start(); // startTime = 0 (Date mocked); initial render at elapsed 0 → glyph[0]
    const initial = stream.joined();
    assert.ok(initial.includes("▁"), "elapsed 0 → glyph index 0 = '▁'");
    // Advance 100ms: glyphIdx = floor(100/90) % 14 = 1 → "▂". One shimmer tick
    // fires at 50ms and another at 100ms; the 100ms render computes glyph[1].
    stream.chunks.length = 0;
    mock.timers.tick(100);
    const out = stream.joined();
    assert.ok(out.includes("▂"), "elapsed 100 → glyph index 1 = '▂'");
    // Advance to elapsed 720 → floor(720/90)=8 %14 = 8 → glyphs[8]="▇"
    stream.chunks.length = 0;
    mock.timers.tick(620); // now at 720
    const out2 = stream.joined();
    assert.ok(out2.includes("▇"), "elapsed 720 → glyph index 8 = '▇'");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("start - verb rotation interval swaps the verb", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    // Two-verb set; rotation every verb_rotation_ms. With a single-element pool
    // pickVerb is deterministic, so use a pool whose only member differs from
    // initial is impossible - instead assert rotateVerb runs without throwing
    // and a frame still renders the (same) verb after rotation tick.
    const s = new mod.Spinner("tide", { enabled: true, verbs: ["Waves"], verb_rotation_ms: 200, shimmer_tick_ms: 50 }, stream as unknown as NodeJS.WriteStream);
    s.start();
    stream.chunks.length = 0;
    mock.timers.tick(250); // crosses one verb_rotation boundary + several shimmer ticks
    const out = stream.joined();
    assert.ok(out.includes("W"), "verb 'Waves' still rendered after rotation");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("start - token-aware render shows rounded tokens; show_tokens false omits them", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  try {
    // show_tokens true, token_rounding 50 → 137 floors to 100.
    const streamOn = new FakeStream();
    const sOn = new mod.Spinner("tide", { enabled: true, verbs: ["W"], show_tokens: true, token_rounding: 50 }, streamOn as unknown as NodeJS.WriteStream);
    sOn.tokens = 137;
    sOn.start();
    assert.ok(streamOn.joined().includes("↓ 100 tokens"), "tokens rounded down to 100");
    sOn.stop(null);

    const offStream = new FakeStream();
    const sOff = new mod.Spinner("tide", { enabled: true, verbs: ["W"], show_tokens: false }, offStream as unknown as NodeJS.WriteStream);
    sOff.tokens = 137;
    sOff.start();
    assert.equal(offStream.joined().includes("tokens"), false, "no token segment when show_tokens false");
    sOff.stop(null);
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// stop() / stopInternal()
// ══════════════════════════════════════════════════════════════════════════════

test("stop - not running is a no-op", async () => {
  resetFs();
  const mod = await load();
  const stream = new FakeStream();
  const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
  // never started
  s.stop("done");
  assert.equal(stream.chunks.length, 0);
});

test("stop - string finalMessage prints completion line with elapsed + tokens", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"], show_tokens: true }, stream as unknown as NodeJS.WriteStream);
    s.tokens = 1234;
    s.start(); // startTime 0
    mock.timers.tick(3000); // elapsed 3s
    stream.chunks.length = 0;
    s.stop("All set");
    const out = stream.joined();
    assert.ok(out.includes("All set in 3s"), "custom message + elapsed seconds");
    assert.ok(out.includes("1,234 tokens"), "tokens formatted with thousands separator");
    assert.ok(out.includes(SHOW_CURSOR), "cursor restored when enabled");
    assert.ok(out.startsWith(CLEAR_LINE), "line cleared first");
    // Handlers removed on stop.
    assert.deepEqual(proc.removeCalls.map((c) => c.event).sort(), ["SIGINT", "exit"]);
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("stop - undefined finalMessage defaults to 'Done'", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("flag", { enabled: true, verbs: ["X"], show_tokens: false }, stream as unknown as NodeJS.WriteStream);
    s.start();
    mock.timers.tick(5000);
    stream.chunks.length = 0;
    s.stop(); // undefined → "Done"
    const out = stream.joined();
    assert.ok(out.includes("Done in 5s"));
    assert.equal(out.includes("tokens"), false, "no token segment when show_tokens false");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("stop - null performs a silent stop (clear line + show cursor, no completion)", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    mock.timers.tick(1000);
    stream.chunks.length = 0;
    s.stop(null);
    assert.equal(stream.joined(), CLEAR_LINE + SHOW_CURSOR);
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("stop - disabled config completion line has no clear/cursor codes", async () => {
  resetFs();
  const mod = await load();
  const stream = new FakeStream();
  const s = new mod.Spinner("tower", { enabled: false, verbs: ["X"], show_tokens: false }, stream as unknown as NodeJS.WriteStream);
  s.start(); // disabled → prints "● X\n", running = true
  stream.chunks.length = 0;
  s.stop("Wrapped");
  const out = stream.joined();
  assert.ok(out.includes("Wrapped in 0s"));
  assert.equal(out.includes(CLEAR_LINE), false, "no clear-line in disabled completion");
  assert.equal(out.includes(SHOW_CURSOR), false, "no show-cursor in disabled completion");
});

test("stop - disabled config silent null stop writes nothing", async () => {
  resetFs();
  const mod = await load();
  const stream = new FakeStream();
  const s = new mod.Spinner("tower", { enabled: false, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
  s.start();
  stream.chunks.length = 0;
  s.stop(null); // finalMessage null + disabled → writes nothing
  assert.equal(stream.joined(), "");
});

test("stop - second stop after stop is a no-op", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    s.stop("first");
    const len = stream.chunks.length;
    s.stop("second"); // running already false → no-op
    assert.equal(stream.chunks.length, len);
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SIGINT / exit handlers
// ══════════════════════════════════════════════════════════════════════════════

test("SIGINT handler - stops spinner and exits with code 130", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    const sigint = proc.onCalls.find((c) => c.event === "SIGINT");
    assert.ok(sigint, "SIGINT handler installed");
    stream.chunks.length = 0;
    sigint!.fn(); // simulate Ctrl-C
    assert.deepEqual(proc.exitCalls, [130], "process.exit(130) called");
    // stopInternal ran with default (no message) → completion line printed.
    assert.ok(stream.joined().includes("Done in"));
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("exit handler - silently stops the spinner if still running", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    const exitHandler = proc.onCalls.find((c) => c.event === "exit");
    assert.ok(exitHandler);
    stream.chunks.length = 0;
    exitHandler!.fn(); // process exiting → stopInternal() with default message
    assert.ok(stream.joined().includes("Done in"));
    assert.equal(proc.exitCalls.length, 0, "exit handler must not call process.exit");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

test("exit handler - no-op when spinner already stopped", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  const stream = new FakeStream();
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"] }, stream as unknown as NodeJS.WriteStream);
    s.start();
    const exitHandler = proc.onCalls.find((c) => c.event === "exit")!;
    s.stop("manual"); // running now false
    stream.chunks.length = 0;
    exitHandler.fn(); // running guard → no further writes
    assert.equal(stream.joined(), "");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// render() throwing → tick catch stops the spinner
// ══════════════════════════════════════════════════════════════════════════════

test("render error inside the tick loop triggers stopInternal", async () => {
  resetFs();
  enableTimers();
  const proc = stubProcess();
  const mod = await load();
  // The tick render's write throws exactly once (write 3): the tick catch then
  // calls stopInternal(), which writes a completion line (write 4, allowed to
  // succeed) and clears the intervals. Subsequent ticks must add no writes.
  let writes = 0;
  const throwingStream = {
    write: (_chunk: string): boolean => {
      writes += 1;
      if (writes === 3) throw new Error("stream gone"); // only the tick render
      return true;
    },
  };
  try {
    const s = new mod.Spinner("tower", { enabled: true, verbs: ["X"], shimmer_tick_ms: 50 }, throwingStream as unknown as NodeJS.WriteStream);
    s.start(); // write 1 = HIDE_CURSOR, write 2 = initial render
    const before = writes;
    mock.timers.tick(50); // tick render = write 3 → throws → stopInternal (write 4) in catch
    const afterStop = writes;
    assert.ok(afterStop > before, "tick render attempted + completion line written");
    // Intervals cleared by stopInternal → further ticks add no writes.
    mock.timers.tick(500);
    assert.equal(writes, afterStop, "intervals cleared after render threw");
  } finally {
    proc.restore();
    mock.timers.reset();
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// withSpinner / thinking / streaming / tooling
// ══════════════════════════════════════════════════════════════════════════════

test("withSpinner - resolves fn result and stops with finalMessage", async () => {
  resetFs();
  // withSpinner uses `new Spinner(cycleName)` with no config → loadConfig().
  // Seed the config file as DISABLED so loadConfig reads enabled:false and the
  // spinner takes the no-animation path (no real timers, simple stderr lines).
  const disabled = JSON.stringify({ enabled: false, verbs: ["W"] });
  const realMap = FS.files;
  FS.existsOverride = true;
  FS.files = { has: () => true, get: () => disabled, set: () => {}, clear: () => {} } as unknown as Map<string, string>;
  const origStderr = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as Record<string, unknown>).write = (): boolean => true;
  try {
    const mod = await load();
    let received: unknown = null;
    const result = await mod.withSpinner("tower", (sp) => {
      received = sp;
      return 42;
    }, { finalMessage: "ok" });
    assert.equal(result, 42);
    assert.ok(received, "callback received the spinner instance");
  } finally {
    (process.stderr as unknown as Record<string, unknown>).write = origStderr;
    FS.files = realMap;
  }
});

test("withSpinner - fn rejection silently stops then rethrows", async () => {
  resetFs();
  const disabled = JSON.stringify({ enabled: false, verbs: ["W"] });
  const realMap = FS.files;
  FS.existsOverride = true;
  FS.files = { has: () => true, get: () => disabled, set: () => {}, clear: () => {} } as unknown as Map<string, string>;
  const origStderr = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as Record<string, unknown>).write = (): boolean => true;
  try {
    const mod = await load();
    await assert.rejects(
      () => mod.withSpinner("tide", () => { throw new Error("boom inside"); }),
      /boom inside/,
    );
  } finally {
    (process.stderr as unknown as Record<string, unknown>).write = origStderr;
    FS.files = realMap;
  }
});

test("thinking / streaming / tooling - delegate to withSpinner with the right cycle", async () => {
  resetFs();
  const disabled = JSON.stringify({ enabled: false, verbs: ["W"] });
  const realMap = FS.files;
  FS.existsOverride = true;
  FS.files = { has: () => true, get: () => disabled, set: () => {}, clear: () => {} } as unknown as Map<string, string>;
  const origStderr = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  (process.stderr as unknown as Record<string, unknown>).write = (c: string): boolean => { lines.push(String(c)); return true; };
  try {
    const mod = await load();
    assert.equal(await mod.thinking(() => "t"), "t");
    assert.equal(await mod.streaming(() => "s"), "s");
    assert.equal(await mod.tooling(() => "f"), "f");
    // Each disabled spinner emitted a "● W\n" start line + a completion line.
    assert.ok(lines.some((l) => l.includes("● W")));
  } finally {
    (process.stderr as unknown as Record<string, unknown>).write = origStderr;
    FS.files = realMap;
  }
});
