/**
 * Tests for cli/src/colors.ts - the tiny ANSI color helper.
 *
 * Mirrors the node:test + cache-busting dynamic-import idiom from the API
 * service tests (skills-lib / wallets-routes) and the sibling CLI tests
 * (spinner.test.ts).
 *
 * colors.ts has NO external dependency and NO node-builtin I/O. Its ONLY
 * environment input is captured once, at module-evaluation time:
 *
 *     const isTTY = process.stdout.isTTY;
 *
 * The module does NOT consult NO_COLOR (only `process.stdout.isTTY`), so the
 * tests drive that single flag. Because `isTTY` is read at load time, every
 * test SETS `process.stdout.isTTY` to the desired value BEFORE the
 * cache-busting dynamic import, then restores the original descriptor in a
 * finally block. The `?t=` query suffix (a template literal, NOT a static
 * string) guarantees a fresh module instance per import so the captured flag
 * reflects the value set for that test.
 *
 * The exported surface is a single `c` record of 13 wrappers:
 *   bold dim italic red green yellow blue magenta cyan gray  → wrap()
 *   sand sandDark sandLight                                  → wrap256()
 *
 * Both code branches of wrap()/wrap256() (TTY → escapes, non-TTY → passthrough)
 * are exercised for every key.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const ESC = "\x1b[";

type ColorsModule = typeof import("../colors.js");

// ─── Fresh module instance per import (captures isTTY at eval time) ───────────
async function load(): Promise<ColorsModule> {
  return import(`../colors.js?t=${Date.now()}-${Math.random()}`) as Promise<ColorsModule>;
}

/**
 * Set process.stdout.isTTY, load a fresh colors module, run `fn`, then always
 * restore the original isTTY descriptor. Returns whatever `fn` returns.
 */
async function withTTY<T>(value: boolean | undefined, fn: (mod: ColorsModule) => T | Promise<T>): Promise<T> {
  const stdout = process.stdout as unknown as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(stdout, "isTTY", { value, configurable: true, writable: true, enumerable: true });
  try {
    const mod = await load();
    return await fn(mod);
  } finally {
    if (original) {
      Object.defineProperty(process.stdout, "isTTY", original);
    } else {
      delete stdout.isTTY;
    }
  }
}

// ─── Expected open/close codes per key (mirrors colors.ts source) ─────────────

// Standard wrap() keys → [openCode, closeCode]
const STD: Record<string, [string, string]> = {
  bold: ["1", "22"],
  dim: ["2", "22"],
  italic: ["3", "23"],
  red: ["31", "39"],
  green: ["32", "39"],
  yellow: ["33", "39"],
  blue: ["34", "39"],
  magenta: ["35", "39"],
  cyan: ["36", "39"],
  gray: ["90", "39"],
};

// 256-color wrap256() keys → colorCode (close is always 39)
const C256: Record<string, number> = {
  sand: 222,
  sandDark: 180,
  sandLight: 229,
};

const STD_KEYS = Object.keys(STD) as Array<keyof typeof STD>;
const C256_KEYS = Object.keys(C256) as Array<keyof typeof C256>;
const ALL_KEYS = [...STD_KEYS, ...C256_KEYS];

type Wrapper = (text: string) => string;
const wrapperFor = (mod: ColorsModule, key: string): Wrapper =>
  (mod.c as unknown as Record<string, Wrapper>)[key];

// ══════════════════════════════════════════════════════════════════════════════
// Export shape
// ══════════════════════════════════════════════════════════════════════════════

test("c - exports exactly the 13 expected wrapper keys, all functions", async () => {
  await withTTY(true, (mod) => {
    assert.equal(typeof mod.c, "object");
    assert.deepEqual(Object.keys(mod.c).sort(), [...ALL_KEYS].sort());
    for (const key of ALL_KEYS) {
      assert.equal(typeof wrapperFor(mod, key), "function", `c.${key} is a function`);
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TTY branch - wrap() standard colors emit ESC[<open>m…ESC[<close>m
// ══════════════════════════════════════════════════════════════════════════════

test("wrap (TTY) - every standard color wraps text in its open/close escapes", async () => {
  await withTTY(true, (mod) => {
    for (const key of STD_KEYS) {
      const [open, close] = STD[key];
      const out = wrapperFor(mod, key)("hi");
      assert.equal(out, `${ESC}${open}m hi ${ESC}${close}m`.replace(/ /g, ""), `c.${key} TTY output`);
    }
  });
});

test("wrap (TTY) - bold uses 1/22, gray uses 90/39 (spot-check exact bytes)", async () => {
  await withTTY(true, (mod) => {
    assert.equal(mod.c.bold("X"), "\x1b[1mX\x1b[22m");
    assert.equal(mod.c.gray("X"), "\x1b[90mX\x1b[39m");
    assert.equal(mod.c.red("X"), "\x1b[31mX\x1b[39m");
    assert.equal(mod.c.italic("X"), "\x1b[3mX\x1b[23m");
  });
});

test("wrap (TTY) - empty string still wrapped in escapes", async () => {
  await withTTY(true, (mod) => {
    assert.equal(mod.c.green(""), "\x1b[32m\x1b[39m");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// TTY branch - wrap256() emits ESC[38;5;<n>m…ESC[39m
// ══════════════════════════════════════════════════════════════════════════════

test("wrap256 (TTY) - sand palette emits 38;5;<code> foreground + 39 reset", async () => {
  await withTTY(true, (mod) => {
    for (const key of C256_KEYS) {
      const code = C256[key];
      const out = wrapperFor(mod, key)("grain");
      assert.equal(out, `${ESC}38;5;${code}mgrain${ESC}39m`, `c.${key} TTY 256-color output`);
    }
  });
});

test("wrap256 (TTY) - exact bytes for sand(222), sandDark(180), sandLight(229)", async () => {
  await withTTY(true, (mod) => {
    assert.equal(mod.c.sand("s"), "\x1b[38;5;222ms\x1b[39m");
    assert.equal(mod.c.sandDark("s"), "\x1b[38;5;180ms\x1b[39m");
    assert.equal(mod.c.sandLight("s"), "\x1b[38;5;229ms\x1b[39m");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Non-TTY branch - every wrapper is an identity passthrough (no escapes)
// ══════════════════════════════════════════════════════════════════════════════

test("non-TTY (isTTY=false) - every wrapper returns text unchanged", async () => {
  await withTTY(false, (mod) => {
    for (const key of ALL_KEYS) {
      const out = wrapperFor(mod, key)("plain text");
      assert.equal(out, "plain text", `c.${key} passthrough when not a TTY`);
      assert.equal(out.includes("\x1b["), false, `c.${key} emits no ANSI escape`);
    }
  });
});

test("non-TTY (isTTY=undefined, piped) - wrappers passthrough; isTTY is falsy", async () => {
  // When stdout is piped, Node sets process.stdout.isTTY to `undefined`
  // (not false). The ternary `isTTY ? … : text` treats undefined as falsy,
  // so the passthrough branch is taken.
  await withTTY(undefined, (mod) => {
    assert.equal(mod.c.bold("pipe"), "pipe");
    assert.equal(mod.c.sand("pipe"), "pipe");
    assert.equal(mod.c.cyan(""), "");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Per-import isolation - the captured isTTY differs between two fresh loads
// ══════════════════════════════════════════════════════════════════════════════

test("module re-evaluation - TTY and non-TTY instances coexist with different behavior", async () => {
  // First load with TTY on → escapes. Second load with TTY off → passthrough.
  const ttyOut = await withTTY(true, (mod) => mod.c.blue("z"));
  const plainOut = await withTTY(false, (mod) => mod.c.blue("z"));
  assert.equal(ttyOut, "\x1b[34mz\x1b[39m");
  assert.equal(plainOut, "z");
  assert.notEqual(ttyOut, plainOut);
});

// Keep the linter happy that `mock` is intentionally imported to match the
// shared harness shape even though colors.ts needs no module mocks.
void mock;
