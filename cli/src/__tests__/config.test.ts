/**
 * Tests for cli/src/config.ts - the SandCastles CLI config-file + env
 * resolution layer. Mirrors the node:test + mock.module idiom from the API
 * service tests (skills-lib / wallets-routes) and the sibling client.test.ts:
 * mock every I/O dependency BEFORE a cache-busting dynamic import, then drive
 * each exported function and assert returns + captured mock side-effects.
 *
 * MOCKED:
 *   - node:fs  (in-memory Map-backed filesystem driving existsSync /
 *     readFileSync / writeFileSync / mkdirSync used by loadConfig + saveConfig)
 *   - process.env  (SANDCASTLES_API_URL / NODE_TLS_REJECT_UNAUTHORIZED),
 *     saved + restored per test.
 *
 * REAL (free coverage): node:path join, node:os homedir, JSON.parse /
 * JSON.stringify. CONFIG_PATH is derived from the real homedir() so we
 * recompute the same value in the test rather than hard-coding it.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { homedir } from "node:os";

// ─── In-memory fake filesystem driving node:fs ────────────────────────────────

interface FsState {
  files: Map<string, string>;
  mkdirCalls: Array<{ path: string; opts: unknown }>;
  writeCalls: Array<{ path: string; data: string; opts: unknown }>;
  readThrows: boolean;
}

const FS: FsState = {
  files: new Map<string, string>(),
  mkdirCalls: [],
  writeCalls: [],
  readThrows: false,
};

function resetFs(): void {
  FS.files = new Map<string, string>();
  FS.mkdirCalls = [];
  FS.writeCalls = [];
  FS.readThrows = false;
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
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type ConfigModule = typeof import("../config.js");
async function load(): Promise<ConfigModule> {
  return import(`../config.js?t=${Date.now()}-${Math.random()}`) as Promise<ConfigModule>;
}

// The module derives CONFIG_PATH from the REAL homedir() at import time, so we
// recompute the same path here to seed/read the fake filesystem.
const CONFIG_DIR = join(homedir(), ".sandcastles");
const EXPECTED_CONFIG_PATH = join(CONFIG_DIR, "config.json");

// ─── process.env save/restore ─────────────────────────────────────────────────

const realApiUrlEnv = process.env.SANDCASTLES_API_URL;
const realTlsEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

function restoreEnv(): void {
  if (realApiUrlEnv === undefined) delete process.env.SANDCASTLES_API_URL;
  else process.env.SANDCASTLES_API_URL = realApiUrlEnv;
  if (realTlsEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = realTlsEnv;
}

function clearEnv(): void {
  delete process.env.SANDCASTLES_API_URL;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
}

// ─── CONFIG_PATH constant ──────────────────────────────────────────────────────

test("CONFIG_PATH is <homedir>/.sandcastles/config.json", async () => {
  resetFs();
  const mod = await load();
  assert.equal(mod.CONFIG_PATH, EXPECTED_CONFIG_PATH);
});

// ─── loadConfig ─────────────────────────────────────────────────────────────────

test("loadConfig - present + valid JSON returns parsed config", async () => {
  resetFs();
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ apiUrl: "https://api.example", insecureTls: true }));
  const mod = await load();
  const cfg = mod.loadConfig();
  assert.deepEqual(cfg, { apiUrl: "https://api.example", insecureTls: true });
});

test("loadConfig - missing file (existsSync false) returns {}", async () => {
  resetFs(); // empty fake fs → existsSync returns false
  const mod = await load();
  const cfg = mod.loadConfig();
  assert.deepEqual(cfg, {});
});

test("loadConfig - present but invalid JSON falls back to {} (catch)", async () => {
  resetFs();
  FS.files.set(EXPECTED_CONFIG_PATH, "{ this is : not json");
  const mod = await load();
  const cfg = mod.loadConfig();
  assert.deepEqual(cfg, {});
});

test("loadConfig - readFileSync throws (unreadable) falls back to {} (catch)", async () => {
  resetFs();
  // existsSync must return true so we enter the try-read path, then read throws.
  FS.files.set(EXPECTED_CONFIG_PATH, "irrelevant");
  FS.readThrows = true;
  const mod = await load();
  const cfg = mod.loadConfig();
  assert.deepEqual(cfg, {});
});

// ─── saveConfig ──────────────────────────────────────────────────────────────────

test("saveConfig - mkdir recursive then writes pretty JSON to CONFIG_PATH", async () => {
  resetFs();
  const mod = await load();
  mod.saveConfig({ apiUrl: "https://saved.example", insecureTls: false });

  assert.equal(FS.mkdirCalls.length, 1);
  assert.equal(FS.mkdirCalls[0].path, CONFIG_DIR);
  assert.deepEqual(FS.mkdirCalls[0].opts, { recursive: true });

  assert.equal(FS.writeCalls.length, 1);
  assert.equal(FS.writeCalls[0].path, EXPECTED_CONFIG_PATH);
  assert.equal(FS.writeCalls[0].opts, "utf-8");
  // 2-space pretty-printed JSON
  assert.equal(FS.writeCalls[0].data, JSON.stringify({ apiUrl: "https://saved.example", insecureTls: false }, null, 2));
  assert.match(FS.writeCalls[0].data, /\n {2}"apiUrl"/);
});

test("saveConfig - round-trips: a saved config is readable by loadConfig", async () => {
  resetFs();
  const mod = await load();
  mod.saveConfig({ apiUrl: "https://roundtrip.example" });
  // The fake fs persisted the written file; loadConfig should read it back.
  const cfg = mod.loadConfig();
  assert.deepEqual(cfg, { apiUrl: "https://roundtrip.example" });
});

// ─── resolveApiUrl ──────────────────────────────────────────────────────────────

test("resolveApiUrl - explicit override wins over everything", async () => {
  resetFs();
  clearEnv();
  process.env.SANDCASTLES_API_URL = "https://env.example";
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ apiUrl: "https://file.example" }));
  try {
    const mod = await load();
    assert.equal(mod.resolveApiUrl("https://override.example"), "https://override.example");
  } finally {
    restoreEnv();
  }
});

test("resolveApiUrl - SANDCASTLES_API_URL env beats config file + fallback", async () => {
  resetFs();
  clearEnv();
  process.env.SANDCASTLES_API_URL = "https://env.example";
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ apiUrl: "https://file.example" }));
  try {
    const mod = await load();
    assert.equal(mod.resolveApiUrl(), "https://env.example");
  } finally {
    restoreEnv();
  }
});

test("resolveApiUrl - no override, no env → config file apiUrl", async () => {
  resetFs();
  clearEnv();
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ apiUrl: "https://file.example" }));
  try {
    const mod = await load();
    assert.equal(mod.resolveApiUrl(), "https://file.example");
  } finally {
    restoreEnv();
  }
});

test("resolveApiUrl - nothing set → localhost:3100 fallback", async () => {
  resetFs(); // no config file
  clearEnv();
  try {
    const mod = await load();
    assert.equal(mod.resolveApiUrl(), "http://localhost:3100");
  } finally {
    restoreEnv();
  }
});

test("resolveApiUrl - config present but no apiUrl key → localhost fallback", async () => {
  resetFs();
  clearEnv();
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: true }));
  try {
    const mod = await load();
    assert.equal(mod.resolveApiUrl(), "http://localhost:3100");
  } finally {
    restoreEnv();
  }
});

// ─── shouldSkipTlsVerification ───────────────────────────────────────────────────

test("shouldSkipTlsVerification - override=true returns true (short-circuit)", async () => {
  resetFs();
  clearEnv();
  // env + config both say "don't skip"; the explicit override must still win.
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: false }));
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(true), true);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - override=false returns false (short-circuit)", async () => {
  resetFs();
  clearEnv();
  // env + config both say "skip"; the explicit false override must still win.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: true }));
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(false), false);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - NODE_TLS_REJECT_UNAUTHORIZED=0 → true", async () => {
  resetFs();
  clearEnv();
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(), true);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - NODE_TLS env present but not '0' → falls to config", async () => {
  resetFs();
  clearEnv();
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1"; // not "0" → not skipped via env
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: true }));
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(), true);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - no override/env, config.insecureTls true → true", async () => {
  resetFs();
  clearEnv();
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: true }));
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(), true);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - config.insecureTls explicitly false → false", async () => {
  resetFs();
  clearEnv();
  FS.files.set(EXPECTED_CONFIG_PATH, JSON.stringify({ insecureTls: false }));
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(), false);
  } finally {
    restoreEnv();
  }
});

test("shouldSkipTlsVerification - nothing set (no file, no env) → false default", async () => {
  resetFs();
  clearEnv();
  try {
    const mod = await load();
    assert.equal(mod.shouldSkipTlsVerification(), false);
  } finally {
    restoreEnv();
  }
});
