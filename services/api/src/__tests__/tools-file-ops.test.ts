/**
 * file-ops tool tests (services/api/src/lib/tools/file-ops.ts).
 *
 * file-ops is a LIBRARY module (no Express router). It exports three async
 * functions - fileRead / fileWrite / fileList - that perform sandboxed
 * filesystem access confined to WORKSPACE_DIR. All real I/O comes from
 * node:fs/promises (readFile / writeFile / mkdir / readdir / lstat / realpath);
 * node:path is pure and intentionally left REAL so the path-traversal guard
 * (resolve/relative/isAbsolute) is exercised for free.
 *
 * Mocks (registered ONCE, driven by mutable closure state reset per test):
 *   - node:fs/promises → spies for all six fs functions used by the module.
 *     realpath defaults to identity (so resolved paths stay "inside"), but a
 *     per-test override map lets us simulate symlink escapes; lstat returns a
 *     configurable {size,isSymbolicLink()} stat used by both fileList (size)
 *     and the writable-path symlink guard.
 *
 * Each test cache-busts the dynamic import (`?t=...`, mirroring
 * wallets-routes.test.ts / tools-code-execute.test.ts) so the module-level
 * `workspaceRootPromise` memo starts null again every time, and WORKSPACE_DIR
 * is re-read from the environment.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable harness state (mock.module is single-use per path) ────────────────

interface DirentLike {
  name: string;
  isDirectory: () => boolean;
}

interface FsState {
  // readFile
  readFileImpl: (path: string) => Promise<string>;
  // writeFile spy
  writeFileCalls: Array<{ path: string; data: string }>;
  writeFileThrows: boolean;
  // mkdir spy
  mkdirCalls: Array<{ path: string }>;
  mkdirThrows: boolean;
  // readdir
  readdirCalls: string[];
  readdirEntries: DirentLike[];
  readdirThrows: boolean;
  // lstat: shared by fileList (size) and writable symlink guard (isSymbolicLink)
  lstatSize: number;
  lstatIsSymlink: boolean;
  // lstatError, when set, is thrown by lstat (used for ENOENT / EACCES branches)
  lstatError: (Error & { code?: string }) | null;
  // realpath identity override: map input → output (to simulate escapes)
  realpathMap: Record<string, string>;
  realpathCalls: string[];
}

const FS: FsState = {
  readFileImpl: async () => "",
  writeFileCalls: [],
  writeFileThrows: false,
  mkdirCalls: [],
  mkdirThrows: false,
  readdirCalls: [],
  readdirEntries: [],
  readdirThrows: false,
  lstatSize: 0,
  lstatIsSymlink: false,
  lstatError: null,
  realpathMap: {},
  realpathCalls: [],
};

function makeDirent(name: string, isDir: boolean): DirentLike {
  return { name, isDirectory: () => isDir };
}

// mock.module specifiers resolve relative to THIS test file; the module under
// test imports the same builtin, and Node dedupes by resolved specifier.
mock.module("node:fs/promises", {
  namedExports: {
    readFile: async (path: string, _enc?: unknown): Promise<string> => {
      return FS.readFileImpl(String(path));
    },
    writeFile: async (path: string, data: string, _enc?: unknown): Promise<void> => {
      FS.writeFileCalls.push({ path: String(path), data: String(data) });
      if (FS.writeFileThrows) throw new Error("writeFile failed");
    },
    mkdir: async (path: string, _opts?: unknown): Promise<void> => {
      FS.mkdirCalls.push({ path: String(path) });
      if (FS.mkdirThrows) throw new Error("mkdir failed");
    },
    readdir: async (path: string, _opts?: unknown): Promise<DirentLike[]> => {
      FS.readdirCalls.push(String(path));
      if (FS.readdirThrows) throw new Error("readdir failed");
      return FS.readdirEntries;
    },
    lstat: async (_path: string): Promise<{ size: number; isSymbolicLink: () => boolean }> => {
      if (FS.lstatError) throw FS.lstatError;
      return { size: FS.lstatSize, isSymbolicLink: () => FS.lstatIsSymlink };
    },
    realpath: async (path: string): Promise<string> => {
      const p = String(path);
      FS.realpathCalls.push(p);
      return FS.realpathMap[p] ?? p;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ─────────────

type FileOpsModule = typeof import("../lib/tools/file-ops.js");
async function load(): Promise<FileOpsModule> {
  return import(`../lib/tools/file-ops.js?t=${Date.now()}-${Math.random()}`) as Promise<FileOpsModule>;
}

function reset(): void {
  FS.readFileImpl = async () => "";
  FS.writeFileCalls = [];
  FS.writeFileThrows = false;
  FS.mkdirCalls = [];
  FS.mkdirThrows = false;
  FS.readdirCalls = [];
  FS.readdirEntries = [];
  FS.readdirThrows = false;
  FS.lstatSize = 0;
  FS.lstatIsSymlink = false;
  FS.lstatError = null;
  FS.realpathMap = {};
  FS.realpathCalls = [];
  // Deterministic workspace root for every test (read at module load).
  process.env.WORKSPACE_DIR = "/workspace";
}

function enoent(): Error & { code?: string } {
  const e = new Error("ENOENT: no such file or directory") as Error & { code?: string };
  e.code = "ENOENT";
  return e;
}

// ─── fileRead ──────────────────────────────────────────────────────────────────

test("fileRead - success returns content untouched for small files", async () => {
  reset();
  FS.readFileImpl = async () => "hello world";
  const { fileRead } = await load();
  const out = await fileRead({ path: "notes.txt" });
  assert.equal(out.success, true);
  assert.equal(out.result, "hello world");
  assert.equal(out.error, undefined);
  // realpath was called for WORKSPACE_DIR then for the resolved target.
  assert.ok(FS.realpathCalls.includes("/workspace/notes.txt"));
});

test("fileRead - content longer than maxBytes is truncated with marker", async () => {
  reset();
  FS.readFileImpl = async () => "x".repeat(50);
  const { fileRead } = await load();
  const out = await fileRead({ path: "big.txt", maxBytes: 10 });
  assert.equal(out.success, true);
  assert.equal(out.result, "x".repeat(10) + "\n...[truncated]");
});

test("fileRead - default maxBytes (100 KiB) leaves moderate content intact", async () => {
  reset();
  const body = "y".repeat(1024);
  FS.readFileImpl = async () => body;
  const { fileRead } = await load();
  const out = await fileRead({ path: "mid.txt" });
  assert.equal(out.success, true);
  assert.equal(out.result, body);
});

test("fileRead - path traversal (..) rejected before any read", async () => {
  reset();
  FS.readFileImpl = async () => {
    throw new Error("should never read");
  };
  const { fileRead } = await load();
  const out = await fileRead({ path: "../etc/passwd" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.match(out.error ?? "", /must stay within workspace/);
});

test("fileRead - realpath resolving outside workspace is rejected (symlink escape)", async () => {
  reset();
  // The lexical path is inside, but realpath of the target escapes the sandbox.
  FS.realpathMap = { "/workspace/link.txt": "/etc/shadow" };
  const { fileRead } = await load();
  const out = await fileRead({ path: "link.txt" });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /resolved path outside workspace/);
});

test("fileRead - readFile throwing a non-Error is stringified into error", async () => {
  reset();
  FS.readFileImpl = async () => {
    // eslint-disable-next-line @typescript-eslint/no-throw-literal
    throw "disk gone";
  };
  const { fileRead } = await load();
  const out = await fileRead({ path: "a.txt" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.equal(out.error, "disk gone");
});

// ─── fileWrite ──────────────────────────────────────────────────────────────────

test("fileWrite - success writes file and reports byte count", async () => {
  reset();
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "out.txt", content: "café" }); // 5 utf-8 bytes
  assert.equal(out.success, true);
  assert.equal(out.error, undefined);
  assert.equal(out.result, "File written: out.txt (5 bytes)");
  // parent dir created, file written to the resolved path.
  assert.equal(FS.mkdirCalls.length, 1);
  assert.equal(FS.mkdirCalls[0].path, "/workspace");
  assert.equal(FS.writeFileCalls.length, 1);
  assert.equal(FS.writeFileCalls[0].path, "/workspace/out.txt");
  assert.equal(FS.writeFileCalls[0].data, "café");
});

test("fileWrite - nonexistent target (lstat ENOENT) is swallowed and write proceeds", async () => {
  reset();
  FS.lstatError = enoent();
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "new/deep.txt", content: "data" });
  assert.equal(out.success, true);
  assert.equal(FS.writeFileCalls.length, 1);
  assert.equal(FS.writeFileCalls[0].path, "/workspace/new/deep.txt");
});

test("fileWrite - refuses to write through an existing symbolic link", async () => {
  reset();
  FS.lstatIsSymlink = true; // existing target IS a symlink
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "evil-link", content: "x" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.match(out.error ?? "", /Refusing to write through a symbolic link/);
  assert.equal(FS.writeFileCalls.length, 0);
});

test("fileWrite - lstat error other than ENOENT is rethrown into the error result", async () => {
  reset();
  const eacces = new Error("EACCES: permission denied") as Error & { code?: string };
  eacces.code = "EACCES";
  FS.lstatError = eacces;
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "blocked.txt", content: "x" });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /permission denied/);
  assert.equal(FS.writeFileCalls.length, 0);
});

test("fileWrite - path traversal rejected before mkdir/write", async () => {
  reset();
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "../escape.txt", content: "x" });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /must stay within workspace/);
  assert.equal(FS.mkdirCalls.length, 0);
  assert.equal(FS.writeFileCalls.length, 0);
});

test("fileWrite - parent dir realpath outside workspace is rejected after mkdir", async () => {
  reset();
  // Lexical path inside; but realpath of the parent dir escapes.
  FS.realpathMap = { "/workspace/sub": "/var/escaped" };
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "sub/file.txt", content: "x" });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /parent path outside workspace/);
  // mkdir was attempted (recursive) before the realpath check.
  assert.equal(FS.mkdirCalls.length, 1);
  assert.equal(FS.mkdirCalls[0].path, "/workspace/sub");
  assert.equal(FS.writeFileCalls.length, 0);
});

test("fileWrite - writeFile failure surfaces as error result", async () => {
  reset();
  FS.lstatError = enoent(); // target doesn't exist → no symlink concern
  FS.writeFileThrows = true;
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "doomed.txt", content: "x" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.match(out.error ?? "", /writeFile failed/);
});

test("fileWrite - mkdir failure surfaces as error result", async () => {
  reset();
  FS.mkdirThrows = true;
  const { fileWrite } = await load();
  const out = await fileWrite({ path: "x.txt", content: "x" });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /mkdir failed/);
  assert.equal(FS.writeFileCalls.length, 0);
});

// ─── fileList ──────────────────────────────────────────────────────────────────

test("fileList - no path lists the workspace root, formats dirs and files", async () => {
  reset();
  FS.readdirEntries = [makeDirent("src", true), makeDirent("readme.md", false)];
  FS.lstatSize = 42;
  const { fileList } = await load();
  const out = await fileList({});
  assert.equal(out.success, true);
  // readdir was called against the workspace root (no resolveExistingSafePath).
  assert.deepEqual(FS.readdirCalls, ["/workspace"]);
  const lines = (out.result ?? "").split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^d\s+42 src$/);
  assert.match(lines[1], /^-\s+42 readme\.md$/);
});

test("fileList - explicit path resolves through the safe-path guard", async () => {
  reset();
  FS.readdirEntries = [makeDirent("a.txt", false)];
  FS.lstatSize = 7;
  const { fileList } = await load();
  const out = await fileList({ path: "subdir" });
  assert.equal(out.success, true);
  assert.ok(FS.readdirCalls.includes("/workspace/subdir"));
  assert.match(out.result ?? "", /^-\s+7 a\.txt$/);
});

test("fileList - entries starting with .sandbox are skipped", async () => {
  reset();
  FS.readdirEntries = [
    makeDirent(".sandbox", true),
    makeDirent(".sandbox-meta", false),
    makeDirent("keep.txt", false),
  ];
  FS.lstatSize = 1;
  const { fileList } = await load();
  const out = await fileList({});
  assert.equal(out.success, true);
  const lines = (out.result ?? "").split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /keep\.txt$/);
});

test("fileList - empty directory returns the (empty directory) placeholder", async () => {
  reset();
  FS.readdirEntries = [];
  const { fileList } = await load();
  const out = await fileList({});
  assert.equal(out.success, true);
  assert.equal(out.result, "(empty directory)");
});

test("fileList - directory that contains only .sandbox entries is also empty", async () => {
  reset();
  FS.readdirEntries = [makeDirent(".sandbox", true)];
  const { fileList } = await load();
  const out = await fileList({});
  assert.equal(out.success, true);
  assert.equal(out.result, "(empty directory)");
});

test("fileList - readdir failure surfaces as error result", async () => {
  reset();
  FS.readdirThrows = true;
  const { fileList } = await load();
  const out = await fileList({});
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.match(out.error ?? "", /readdir failed/);
});

test("fileList - explicit path traversal rejected", async () => {
  reset();
  const { fileList } = await load();
  const out = await fileList({ path: "../.." });
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /must stay within workspace/);
  assert.equal(FS.readdirCalls.length, 0);
});
