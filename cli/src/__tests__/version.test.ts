/**
 * Tests for cli/src/version.ts - getCliVersion(), which reads ../package.json
 * (relative to the compiled dist/version.js) and caches the resolved version
 * string for the lifetime of the module instance.
 *
 * Mirrors the node:test + mock.module idiom from the API service tests
 * (skills-lib / wallets-routes) and the sibling config.test.ts: mock every I/O
 * dependency BEFORE a cache-busting dynamic import, then drive the exported
 * function and assert returns + captured mock side-effects.
 *
 * MOCKED:
 *   - node:fs (single readFileSync used to load package.json) - an in-memory
 *     fake whose return value / throw behaviour is driven per test.
 *
 * REAL (free coverage): node:url fileURLToPath, node:path dirname/join,
 * JSON.parse. The module-level `cached` is reset by importing a fresh instance
 * via the cache-busting `?t=` suffix on every load().
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── In-memory fake for node:fs readFileSync ──────────────────────────────────

interface FsState {
  /** Content returned by readFileSync; null → throw (simulates missing file). */
  content: string | null;
  /** Captured paths passed to readFileSync. */
  readCalls: string[];
}

const FS: FsState = {
  content: null,
  readCalls: [],
};

function resetFs(): void {
  FS.content = null;
  FS.readCalls = [];
}

mock.module("node:fs", {
  namedExports: {
    readFileSync: (p: string, _enc?: string): string => {
      FS.readCalls.push(String(p));
      if (FS.content === null) {
        throw new Error("ENOENT: no such file or directory");
      }
      return FS.content;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type VersionModule = typeof import("../version.js");
async function load(): Promise<VersionModule> {
  return import(`../version.js?t=${Date.now()}-${Math.random()}`) as Promise<VersionModule>;
}

// ─── getCliVersion ────────────────────────────────────────────────────────────

test("getCliVersion - returns the version field from package.json", async () => {
  resetFs();
  FS.content = JSON.stringify({ name: "sandcastles-cli", version: "9.8.7" });
  const mod = await load();
  assert.equal(mod.getCliVersion(), "9.8.7");
  // It resolved ../package.json relative to the module dir.
  assert.equal(FS.readCalls.length, 1);
  assert.match(FS.readCalls[0], /package\.json$/);
});

test("getCliVersion - caches: second call does not re-read the filesystem", async () => {
  resetFs();
  FS.content = JSON.stringify({ version: "1.2.3" });
  const mod = await load();
  assert.equal(mod.getCliVersion(), "1.2.3");
  assert.equal(FS.readCalls.length, 1);

  // Mutate the backing content; the cached value must win and no new read fires.
  FS.content = JSON.stringify({ version: "5.5.5" });
  assert.equal(mod.getCliVersion(), "1.2.3");
  assert.equal(FS.readCalls.length, 1);
});

test("getCliVersion - package.json without a version field falls back to 0.0.0", async () => {
  resetFs();
  FS.content = JSON.stringify({ name: "sandcastles-cli" });
  const mod = await load();
  assert.equal(mod.getCliVersion(), "0.0.0");
  assert.equal(FS.readCalls.length, 1);
});

test("getCliVersion - readFileSync throwing falls back to 0.0.0 (caught)", async () => {
  resetFs();
  FS.content = null; // readFileSync throws ENOENT
  const mod = await load();
  assert.equal(mod.getCliVersion(), "0.0.0");
  assert.equal(FS.readCalls.length, 1);
});

test("getCliVersion - invalid JSON falls back to 0.0.0 (JSON.parse throws, caught)", async () => {
  resetFs();
  FS.content = "{ not valid json";
  const mod = await load();
  assert.equal(mod.getCliVersion(), "0.0.0");
  assert.equal(FS.readCalls.length, 1);
});

test("getCliVersion - 0.0.0 fallback is cached too (no re-read on second call)", async () => {
  resetFs();
  FS.content = null; // first call throws → caches "0.0.0"
  const mod = await load();
  assert.equal(mod.getCliVersion(), "0.0.0");
  assert.equal(FS.readCalls.length, 1);
  // Even though "0.0.0" came from the catch path, `cached` is now non-null.
  FS.content = JSON.stringify({ version: "2.0.0" });
  assert.equal(mod.getCliVersion(), "0.0.0");
  assert.equal(FS.readCalls.length, 1);
});
