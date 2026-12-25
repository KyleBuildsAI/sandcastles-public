/**
 * Library tests for services/api/src/lib/workflows/sandbox-sweep.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts's startApp), then calls each exported
 * function directly and asserts the SweepResult shape + mocked side-effects.
 *
 * MOCKED I/O: ../db.js (SQL-matching fake feeding the eligible-run query),
 * ../observability/logger.js (logEvent - captured, never hits a real DB),
 * node:fs/promises (readdir / lstat / rm - an in-memory filesystem fake so
 * computeDirSize + rm are exercised without touching disk).
 *
 * REAL (kept for free coverage): node:path (join/resolve/sep) and the module's
 * own internal computeDirSize walker.
 *
 * IMPORTANT module-load-time behavior: WORKSPACE_DIR / SANDBOX_ROOT are read
 * from process.env at import time. The loader sets WORKSPACE_DIR to a fixed
 * root BEFORE every dynamic import so SANDBOX_ROOT is deterministic, and
 * per-test env (SANDBOX_SWEEP_DISABLE / SANDBOX_SWEEP_RETENTION_DAYS) is set
 * before load() too. Each cache-busted import re-evaluates the module, so the
 * env snapshot is taken fresh per test.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Fixed workspace root used for every load ─────────────────────────────────
const WORKSPACE_ROOT = "/test-workspace";
const SANDBOX_ROOT = `${WORKSPACE_ROOT}/workflow-runs`;

// ─── In-memory filesystem fake driven by the node:fs/promises mock ────────────
// Files are a flat map of absolute path → byte size. Directories are inferred
// from the set of file paths (any path that is a strict prefix of a file path,
// at a `/` boundary, is a directory). readdir lists immediate children;
// lstat returns size for files. rm deletes a subtree. Errors are simulated via
// per-path queues keyed by the operation.

interface FsState {
  // absolute file path → byte size
  files: Map<string, number>;
  // db: eligible run ids returned by the SELECT
  eligibleIds: string[];
  // db: throw on the next query call
  dbThrow: boolean;
  // captured db calls
  dbCalls: Array<{ sql: string; params: unknown[] }>;
  // captured logEvent calls
  logCalls: Array<{ level: string; component: string; message: string; options?: { metadata?: Record<string, unknown> } }>;
  // operation → path → error to throw (consumed once)
  readdirErr: Map<string, NodeJS.ErrnoException>;
  lstatErr: Map<string, NodeJS.ErrnoException>;
  rmErr: Map<string, NodeJS.ErrnoException>;
  rmCalls: string[];
}

const S: FsState = {
  files: new Map(),
  eligibleIds: [],
  dbThrow: false,
  dbCalls: [],
  logCalls: [],
  readdirErr: new Map(),
  lstatErr: new Map(),
  rmErr: new Map(),
  rmCalls: [],
};

function reset(): void {
  S.files = new Map();
  S.eligibleIds = [];
  S.dbThrow = false;
  S.dbCalls = [];
  S.logCalls = [];
  S.readdirErr = new Map();
  S.lstatErr = new Map();
  S.rmErr = new Map();
  S.rmCalls = [];
}

function enoent(msg = "ENOENT"): NodeJS.ErrnoException {
  const err = new Error(msg) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  return err;
}

// Build a directory entry list (withFileTypes) for the immediate children of
// `dirPath`, derived from the flat file map.
interface FakeDirent {
  name: string;
  isDirectory: () => boolean;
  isFile: () => boolean;
}

function listChildren(dirPath: string): FakeDirent[] {
  const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
  const childDirs = new Set<string>();
  const childFiles = new Set<string>();
  for (const filePath of S.files.keys()) {
    if (!filePath.startsWith(prefix)) continue;
    const rest = filePath.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash === -1) {
      childFiles.add(rest);
    } else {
      childDirs.add(rest.slice(0, slash));
    }
  }
  const entries: FakeDirent[] = [];
  for (const name of childDirs) {
    entries.push({ name, isDirectory: () => true, isFile: () => false });
  }
  for (const name of childFiles) {
    entries.push({ name, isDirectory: () => false, isFile: () => true });
  }
  return entries;
}

// Does any known file live under this directory path?
function dirExists(dirPath: string): boolean {
  const prefix = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
  for (const filePath of S.files.keys()) {
    if (filePath.startsWith(prefix)) return true;
  }
  return false;
}

mock.module("node:fs/promises", {
  namedExports: {
    readdir: async (dirPath: string, _opts?: unknown): Promise<FakeDirent[]> => {
      const err = S.readdirErr.get(dirPath);
      if (err) {
        S.readdirErr.delete(dirPath);
        throw err;
      }
      if (!dirExists(dirPath)) throw enoent(`ENOENT readdir ${dirPath}`);
      return listChildren(dirPath);
    },
    lstat: async (filePath: string): Promise<{ size: number }> => {
      const err = S.lstatErr.get(filePath);
      if (err) {
        S.lstatErr.delete(filePath);
        throw err;
      }
      const size = S.files.get(filePath);
      if (size === undefined) throw enoent(`ENOENT lstat ${filePath}`);
      return { size };
    },
    rm: async (targetPath: string, _opts?: unknown): Promise<void> => {
      S.rmCalls.push(targetPath);
      const err = S.rmErr.get(targetPath);
      if (err) {
        S.rmErr.delete(targetPath);
        throw err;
      }
      // Remove the directory subtree (and the exact-path file, if any).
      const prefix = targetPath.endsWith("/") ? targetPath : `${targetPath}/`;
      for (const filePath of [...S.files.keys()]) {
        if (filePath === targetPath || filePath.startsWith(prefix)) {
          S.files.delete(filePath);
        }
      }
    },
  },
});

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────
mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: Array<{ id: string }> }> => {
      S.dbCalls.push({ sql, params });
      if (S.dbThrow) {
        S.dbThrow = false;
        throw new Error("boom db");
      }
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("FROM workflow_runs wr") && s.includes("workflow_run_checkpoints cp")) {
        return { rows: S.eligibleIds.map((id) => ({ id })) };
      }
      return { rows: [] };
    },
  },
});

// ─── observability/logger.js - capture logEvent, never touch the real DB ──────
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ): Promise<void> => {
      S.logCalls.push({ level, component, message, options });
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────
// WORKSPACE_DIR is set here so SANDBOX_ROOT is deterministic at module-load.
type SweepModule = typeof import("../lib/workflows/sandbox-sweep.js");
async function load(): Promise<SweepModule> {
  process.env.WORKSPACE_DIR = WORKSPACE_ROOT;
  return import(`../lib/workflows/sandbox-sweep.js?t=${Date.now()}-${Math.random()}`) as Promise<SweepModule>;
}

// Seed a sandbox dir for a run id with a set of relative file → size entries.
function seedSandbox(runId: string, files: Record<string, number>): void {
  for (const [rel, size] of Object.entries(files)) {
    S.files.set(`${SANDBOX_ROOT}/${runId}/${rel}`, size);
  }
}

// Clear sweep-affecting env between tests so each load starts from a clean slate.
function clearEnv(): void {
  delete process.env.SANDBOX_SWEEP_DISABLE;
  delete process.env.SANDBOX_SWEEP_RETENTION_DAYS;
}

// ════════════════════════════════════════════════════════════════════════════
// Exported constant + alias
// ════════════════════════════════════════════════════════════════════════════
test("WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME is the canonical scheduler name", async () => {
  reset();
  clearEnv();
  const mod = await load();
  assert.equal(mod.WORKFLOW_ORPHANED_SANDBOX_SWEEP_NAME, "workflow-orphaned-sandbox-sweep");
});

test("sweepOrphanedSandboxesOnceForTest is the same function reference as sweepOrphanedSandboxes", async () => {
  reset();
  clearEnv();
  const mod = await load();
  assert.equal(mod.sweepOrphanedSandboxesOnceForTest, mod.sweepOrphanedSandboxes);
});

// ════════════════════════════════════════════════════════════════════════════
// Disable kill-switch
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - SANDBOX_SWEEP_DISABLE=true short-circuits before any query", async () => {
  reset();
  clearEnv();
  process.env.SANDBOX_SWEEP_DISABLE = "true";
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result, { swept: [], skipped: [], errors: [], totalBytesFreed: 0 });
  // No DB query and no log emitted on the disabled path.
  assert.equal(S.dbCalls.length, 0);
  assert.equal(S.logCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// Empty eligible set
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - no eligible runs → empty result, still logs summary", async () => {
  reset();
  clearEnv();
  S.eligibleIds = [];
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.errors, []);
  assert.equal(result.totalBytesFreed, 0);
  // The eligible-run SELECT ran with the default 30-day cutoff + batch limit.
  const sel = S.dbCalls.find((c) => c.sql.replace(/\s+/g, " ").includes("FROM workflow_runs wr"));
  assert.ok(sel, "eligible-run SELECT issued");
  assert.ok(sel!.params[0] instanceof Date, "cutoff is a Date");
  assert.equal(sel!.params[1], 100, "batch limit is 100");
  // Summary log emitted with eligibleCount 0.
  const log = S.logCalls.find((l) => l.component === "sandbox-sweep" && l.message === "sweep completed");
  assert.ok(log, "summary log emitted");
  assert.equal(log!.options?.metadata?.eligibleCount, 0);
  assert.equal(log!.options?.metadata?.retentionDays, 30);
});

// ════════════════════════════════════════════════════════════════════════════
// Happy path - sweep a non-empty sandbox (exercises real computeDirSize recursion)
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - sweeps a populated sandbox, sums bytes recursively, rm called", async () => {
  reset();
  clearEnv();
  const runId = "11111111-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  // Nested layout to drive recursion: top file + subdir file + deep file.
  seedSandbox(runId, {
    "a.txt": 100,
    "sub/b.txt": 250,
    "sub/deep/c.txt": 650,
  });
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();

  assert.equal(result.swept.length, 1);
  assert.equal(result.swept[0].runId, runId);
  assert.equal(result.swept[0].bytesFreed, 1000); // 100 + 250 + 650
  assert.equal(result.totalBytesFreed, 1000);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.errors, []);
  // rm targeted the sandbox path and the in-memory fs is now empty for it.
  assert.deepEqual(S.rmCalls, [`${SANDBOX_ROOT}/${runId}`]);
  assert.equal(dirExists(`${SANDBOX_ROOT}/${runId}`), false);
  // Summary reflects 1 swept.
  const log = S.logCalls.find((l) => l.message === "sweep completed");
  assert.equal(log!.options?.metadata?.sweptCount, 1);
  assert.equal(log!.options?.metadata?.totalBytesFreed, 1000);
});

test("sweepOrphanedSandboxes - multiple runs, mixed swept + skipped, totals summed", async () => {
  reset();
  clearEnv();
  const a = "aaaaaaaa-1111-4111-8111-111111111111";
  const b = "bbbbbbbb-1111-4111-8111-111111111111"; // empty (no files) → skipped
  const c = "cccccccc-1111-4111-8111-111111111111";
  S.eligibleIds = [a, b, c];
  seedSandbox(a, { "x.bin": 500 });
  seedSandbox(c, { "y.bin": 1500, "nested/z.bin": 500 });
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();

  assert.equal(result.swept.length, 2);
  assert.equal(result.totalBytesFreed, 2500);
  const sweptIds = result.swept.map((r) => r.runId).sort();
  assert.deepEqual(sweptIds, [a, c].sort());
  // b had no files → computeDirSize 0 → skipped as directory_not_found, no rm.
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].runId, b);
  assert.equal(result.skipped[0].reason, "directory_not_found");
  assert.equal(S.rmCalls.includes(`${SANDBOX_ROOT}/${b}`), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Skip path - empty / missing directory
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - missing sandbox dir → skipped(directory_not_found), no rm", async () => {
  reset();
  clearEnv();
  const runId = "dddddddd-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  // No files seeded → readdir throws ENOENT inside computeDirSize → returns 0.
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "directory_not_found");
  assert.equal(S.rmCalls.length, 0, "rm never attempted for an empty/missing dir");
});

// ════════════════════════════════════════════════════════════════════════════
// computeDirSize tolerance - a file vanishing between readdir and lstat (ENOENT)
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - file vanishing (lstat ENOENT) is tolerated, size excludes it", async () => {
  reset();
  clearEnv();
  const runId = "eeeeeeee-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "present.txt": 300, "ghost.txt": 999 });
  // ghost.txt is listed by readdir but lstat raises ENOENT (race).
  S.lstatErr.set(`${SANDBOX_ROOT}/${runId}/ghost.txt`, enoent("ENOENT lstat ghost"));
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.equal(result.swept.length, 1);
  assert.equal(result.swept[0].bytesFreed, 300, "ghost file excluded from size");
});

// ════════════════════════════════════════════════════════════════════════════
// computeDirSize hard error - non-ENOENT lstat error propagates → recorded in errors[]
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - non-ENOENT lstat error surfaces in errors[], not skipped", async () => {
  reset();
  clearEnv();
  const runId = "ffffffff-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "locked.txt": 42 });
  const eacces = new Error("EACCES denied") as NodeJS.ErrnoException;
  eacces.code = "EACCES";
  S.lstatErr.set(`${SANDBOX_ROOT}/${runId}/locked.txt`, eacces);
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].runId, runId);
  assert.match(result.errors[0].error, /EACCES denied/);
  assert.equal(S.rmCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// rm error branches - ENOENT swallowed to skipped, other errors recorded
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - rm ENOENT (dir vanished post-size) → skipped(directory_not_found)", async () => {
  reset();
  clearEnv();
  const runId = "12121212-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "f.txt": 77 });
  S.rmErr.set(`${SANDBOX_ROOT}/${runId}`, enoent("ENOENT rm"));
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].reason, "directory_not_found");
  assert.deepEqual(result.errors, []);
  assert.equal(S.rmCalls.length, 1, "rm was attempted");
});

test("sweepOrphanedSandboxes - rm non-ENOENT error → recorded in errors[] with message", async () => {
  reset();
  clearEnv();
  const runId = "13131313-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "f.txt": 88 });
  const eperm = new Error("EPERM not permitted") as NodeJS.ErrnoException;
  eperm.code = "EPERM";
  S.rmErr.set(`${SANDBOX_ROOT}/${runId}`, eperm);
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].runId, runId);
  assert.match(result.errors[0].error, /EPERM not permitted/);
});

test("sweepOrphanedSandboxes - rm throwing a non-Error (string) is stringified into errors[]", async () => {
  reset();
  clearEnv();
  const runId = "14141414-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "f.txt": 5 });
  // A thrown value with no `.code` and not an Error instance → String(err).
  const weird = "raw string failure" as unknown as NodeJS.ErrnoException;
  S.rmErr.set(`${SANDBOX_ROOT}/${runId}`, weird);
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].error, "raw string failure");
});

// ════════════════════════════════════════════════════════════════════════════
// computeDirSize readdir hard error (non-ENOENT) propagates to errors[]
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - readdir non-ENOENT error on root → errors[]", async () => {
  reset();
  clearEnv();
  const runId = "15151515-1111-4111-8111-111111111111";
  S.eligibleIds = [runId];
  seedSandbox(runId, { "f.txt": 9 });
  const eio = new Error("EIO disk error") as NodeJS.ErrnoException;
  eio.code = "EIO";
  S.readdirErr.set(`${SANDBOX_ROOT}/${runId}`, eio);
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].error, /EIO disk error/);
  assert.equal(S.rmCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// Path-escape defense - a runId that resolves outside the workspace root
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - runId escaping workspace root → errors[](path escapes), no fs touch", async () => {
  reset();
  clearEnv();
  // A traversal run id: join(SANDBOX_ROOT, "../../etc") resolves outside root.
  const runId = "../../etc";
  S.eligibleIds = [runId];
  const mod = await load();
  const result = await mod.sweepOrphanedSandboxes();
  assert.deepEqual(result.swept, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].runId, runId);
  assert.match(result.errors[0].error, /path escapes workspace root/);
  // Never invoked rm for the escaping path.
  assert.equal(S.rmCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// Retention env override flows into the cutoff Date
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - SANDBOX_SWEEP_RETENTION_DAYS overrides cutoff + log metadata", async () => {
  reset();
  clearEnv();
  process.env.SANDBOX_SWEEP_RETENTION_DAYS = "7";
  S.eligibleIds = [];
  const before = Date.now();
  const mod = await load();
  await mod.sweepOrphanedSandboxes();
  const after = Date.now();
  const sel = S.dbCalls.find((c) => c.sql.replace(/\s+/g, " ").includes("FROM workflow_runs wr"));
  assert.ok(sel);
  const cutoff = sel!.params[0] as Date;
  // cutoff ≈ now - 7 days; assert it falls within the expected window.
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  // Tolerance spans the load()+sweep window (the cutoff is computed at an
  // unobservable instant between `before` and `after`); 5s is still tight
  // enough to distinguish a 7-day cutoff from the 30-day default.
  assert.ok(cutoff.getTime() <= before - sevenDaysMs + 5000);
  assert.ok(cutoff.getTime() >= after - sevenDaysMs - 5000);
  const log = S.logCalls.find((l) => l.message === "sweep completed");
  assert.equal(log!.options?.metadata?.retentionDays, 7);
});

// ════════════════════════════════════════════════════════════════════════════
// Query failure propagates (not swallowed) - the sweep rejects, no summary log
// ════════════════════════════════════════════════════════════════════════════
test("sweepOrphanedSandboxes - eligible-run query throwing rejects the sweep", async () => {
  reset();
  clearEnv();
  S.dbThrow = true;
  const mod = await load();
  await assert.rejects(() => mod.sweepOrphanedSandboxes(), /boom db/);
  // No summary log because the throw happened before logEvent.
  assert.equal(S.logCalls.some((l) => l.message === "sweep completed"), false);
});
