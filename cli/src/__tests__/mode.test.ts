/**
 * Tests for cli/src/mode.ts - Plan/Act mode state persisted to
 * ~/.sandcastles/mode.json.
 *
 * mode.ts statically imports the named exports { readFileSync, writeFileSync,
 * mkdirSync, existsSync } from node:fs, plus pure { join } from node:path and
 * { homedir } from node:os. The ONLY I/O is that fs layer, so we mock.module
 * "node:fs" with a fully in-memory fake driven by mutable shared state. join()
 * and homedir() stay REAL (pure) so the module's CONFIG_PATH constant is built
 * for free. Everything else (loadMode/getMode/setMode/renderModeBadge/
 * renderModeLabel + the colour/label constants and the private fgHex helper) is
 * exercised directly.
 *
 * The module holds a load-time mutable `cachedMode` (default "plan"), so each
 * test re-imports a fresh instance via the cache-busting `?t=` dynamic-import
 * suffix (template literal, NOT a static string - mirrors skills-lib /
 * wallets-routes). The fs state is reset per test. setMode stamps lastChanged
 * with `new Date().toISOString()`; we assert against the captured write rather
 * than freezing the clock.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

type ModeModule = typeof import("../mode.js");

// ─── In-memory fs fake state ──────────────────────────────────────────────────

interface FsState {
  // path → file contents; absence means existsSync(path) === false
  files: Record<string, string>;
  // recorded writeFileSync calls
  writes: Array<{ path: string; data: string; enc: string }>;
  // recorded mkdirSync calls
  mkdirs: Array<{ path: string; recursive: boolean | undefined }>;
  // when set, readFileSync throws (exercise loadMode catch)
  readThrows: boolean;
  // when set, writeFileSync throws (exercise setMode catch)
  writeThrows: boolean;
  // when set, mkdirSync throws (also exercises setMode catch)
  mkdirThrows: boolean;
}

const S: FsState = {
  files: {},
  writes: [],
  mkdirs: [],
  readThrows: false,
  writeThrows: false,
  mkdirThrows: false,
};

function reset(): void {
  S.files = {};
  S.writes = [];
  S.mkdirs = [];
  S.readThrows = false;
  S.writeThrows = false;
  S.mkdirThrows = false;
}

mock.module("node:fs", {
  namedExports: {
    existsSync: (p: string): boolean =>
      Object.prototype.hasOwnProperty.call(S.files, p),
    readFileSync: (p: string, _enc?: string): string => {
      if (S.readThrows) throw new Error("EIO read boom");
      const v = S.files[p];
      if (v === undefined) {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return v;
    },
    writeFileSync: (p: string, data: string, enc?: string): void => {
      if (S.writeThrows) throw new Error("EACCES write boom");
      S.writes.push({ path: p, data, enc: enc ?? "" });
      S.files[p] = data;
    },
    mkdirSync: (p: string, opts?: { recursive?: boolean }): void => {
      if (S.mkdirThrows) throw new Error("EACCES mkdir boom");
      S.mkdirs.push({ path: p, recursive: opts?.recursive });
    },
  },
});

// ─── Cache-busting dynamic import (fresh `cachedMode` per test) ───────────────

async function load(): Promise<ModeModule> {
  return import(`../mode.js?t=${Date.now()}-${Math.random()}`) as Promise<ModeModule>;
}

// The CONFIG_PATH the module builds: homedir()/.sandcastles/mode.json. We rebuild
// it the same way (real join + real homedir) so the fs fake keys line up.
import { join } from "node:path";
import { homedir } from "node:os";
const CONFIG_DIR = join(homedir(), ".sandcastles");
const CONFIG_PATH = join(CONFIG_DIR, "mode.json");

// ANSI fragments the module emits (kept in sync with mode.ts source).
const META_GRAY = "\x1b[38;2;102;102;102m";
const RESET = "\x1b[0m";
// fgHex("#6BA4C9") and fgHex("#E89B3F"): 0x6B=107 0xA4=164 0xC9=201; 0xE8=232 0x9B=155 0x3F=63
const PLAN_FG = "\x1b[38;2;107;164;201m";
const ACT_FG = "\x1b[38;2;232;155;63m";

// ─── constants ────────────────────────────────────────────────────────────────

test("MODE_COLORS / MODE_LABELS expose the documented palette and padded labels", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.MODE_COLORS.plan, "#6BA4C9");
  assert.equal(mod.MODE_COLORS.act, "#E89B3F");
  assert.equal(mod.MODE_LABELS.plan, "PLAN");
  // [PLAN] and [ACT ] occupy the same width → "ACT " has a trailing space.
  assert.equal(mod.MODE_LABELS.act, "ACT ");
  assert.equal(mod.MODE_LABELS.act.length, mod.MODE_LABELS.plan.length);
});

// ─── getMode (default cache) ──────────────────────────────────────────────────

test("getMode - defaults to 'plan' before any load/set", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.getMode(), "plan");
});

// ─── loadMode ─────────────────────────────────────────────────────────────────

test("loadMode - missing config file → 'plan' and caches it", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.loadMode(), "plan");
  assert.equal(mod.getMode(), "plan");
});

test("loadMode - file with mode 'act' → 'act' and updates cache", async () => {
  reset();
  S.files[CONFIG_PATH] = JSON.stringify({ mode: "act", lastChanged: "2026-05-01T00:00:00.000Z" });
  const mod = await load();
  assert.equal(mod.loadMode(), "act");
  assert.equal(mod.getMode(), "act");
});

test("loadMode - file with mode 'plan' → 'plan'", async () => {
  reset();
  S.files[CONFIG_PATH] = JSON.stringify({ mode: "plan", lastChanged: "2026-05-01T00:00:00.000Z" });
  const mod = await load();
  assert.equal(mod.loadMode(), "plan");
});

test("loadMode - unrecognised mode value falls back to 'plan' (only 'act' is honoured)", async () => {
  reset();
  S.files[CONFIG_PATH] = JSON.stringify({ mode: "bogus" });
  const mod = await load();
  assert.equal(mod.loadMode(), "plan");
  assert.equal(mod.getMode(), "plan");
});

test("loadMode - malformed JSON is caught → 'plan'", async () => {
  reset();
  S.files[CONFIG_PATH] = "{ not valid json";
  const mod = await load();
  assert.equal(mod.loadMode(), "plan");
});

test("loadMode - readFileSync throwing is caught → 'plan'", async () => {
  reset();
  // existsSync true (file key present) but the read itself blows up.
  S.files[CONFIG_PATH] = "{}";
  S.readThrows = true;
  const mod = await load();
  assert.equal(mod.loadMode(), "plan");
});

// ─── setMode ──────────────────────────────────────────────────────────────────

test("setMode - 'act' updates cache, mkdirs recursively, and persists JSON", async () => {
  reset();
  const mod = await load();
  const returned = mod.setMode("act");
  assert.equal(returned, "act");
  assert.equal(mod.getMode(), "act");

  // directory created recursively
  assert.equal(S.mkdirs.length, 1);
  assert.equal(S.mkdirs[0].path, CONFIG_DIR);
  assert.equal(S.mkdirs[0].recursive, true);

  // file written to CONFIG_PATH with utf-8 and trailing newline
  assert.equal(S.writes.length, 1);
  assert.equal(S.writes[0].path, CONFIG_PATH);
  assert.equal(S.writes[0].enc, "utf-8");
  assert.ok(S.writes[0].data.endsWith("\n"), "trailing newline appended");

  const parsed = JSON.parse(S.writes[0].data) as { mode: string; lastChanged: string };
  assert.equal(parsed.mode, "act");
  // lastChanged is a valid ISO timestamp
  assert.equal(typeof parsed.lastChanged, "string");
  assert.equal(Number.isNaN(Date.parse(parsed.lastChanged)), false);
});

test("setMode - 'plan' round-trips through the persisted file", async () => {
  reset();
  const mod = await load();
  mod.setMode("act");
  const returned = mod.setMode("plan");
  assert.equal(returned, "plan");
  assert.equal(mod.getMode(), "plan");
  const last = S.writes[S.writes.length - 1];
  assert.equal((JSON.parse(last.data) as { mode: string }).mode, "plan");
});

test("setMode - writeFileSync failure is non-fatal; in-memory cache still updates", async () => {
  reset();
  S.writeThrows = true;
  const mod = await load();
  const returned = mod.setMode("act");
  // persistence threw and was swallowed, but cache + return reflect the new mode
  assert.equal(returned, "act");
  assert.equal(mod.getMode(), "act");
  assert.equal(S.writes.length, 0);
});

test("setMode - mkdirSync failure is non-fatal; cache still updates", async () => {
  reset();
  S.mkdirThrows = true;
  const mod = await load();
  const returned = mod.setMode("act");
  assert.equal(returned, "act");
  assert.equal(mod.getMode(), "act");
  // mkdir threw before write was reached
  assert.equal(S.writes.length, 0);
});

test("loadMode then setMode then getMode - cache reflects the latest set", async () => {
  reset();
  S.files[CONFIG_PATH] = JSON.stringify({ mode: "act" });
  const mod = await load();
  assert.equal(mod.loadMode(), "act");
  mod.setMode("plan");
  assert.equal(mod.getMode(), "plan");
});

// ─── renderModeBadge ──────────────────────────────────────────────────────────

test("renderModeBadge - explicit 'plan': dim brackets, blue PLAN label", async () => {
  reset();
  const mod = await load();
  const badge = mod.renderModeBadge("plan");
  const expected = `${META_GRAY}[${RESET}${PLAN_FG}PLAN${RESET}${META_GRAY}]${RESET}`;
  assert.equal(badge, expected);
});

test("renderModeBadge - explicit 'act': amber 'ACT ' label keeps the padded space", async () => {
  reset();
  const mod = await load();
  const badge = mod.renderModeBadge("act");
  const expected = `${META_GRAY}[${RESET}${ACT_FG}ACT ${RESET}${META_GRAY}]${RESET}`;
  assert.equal(badge, expected);
});

test("renderModeBadge - defaults to the cached mode when no arg given", async () => {
  reset();
  const mod = await load();
  // default cache is 'plan'
  assert.equal(mod.renderModeBadge(), mod.renderModeBadge("plan"));
  mod.setMode("act");
  assert.equal(mod.renderModeBadge(), mod.renderModeBadge("act"));
});

// ─── renderModeLabel ──────────────────────────────────────────────────────────

test("renderModeLabel - 'plan': blue PLAN, no brackets", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.renderModeLabel("plan"), `${PLAN_FG}PLAN${RESET}`);
});

test("renderModeLabel - 'act': amber ACT with the padding trimmed", async () => {
  reset();
  const mod = await load();
  // label is "ACT " in MODE_LABELS but renderModeLabel .trim()s it → "ACT"
  assert.equal(mod.renderModeLabel("act"), `${ACT_FG}ACT${RESET}`);
});

test("renderModeLabel - defaults to the cached mode when no arg given", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.renderModeLabel(), `${PLAN_FG}PLAN${RESET}`);
  mod.setMode("act");
  assert.equal(mod.renderModeLabel(), `${ACT_FG}ACT${RESET}`);
});
