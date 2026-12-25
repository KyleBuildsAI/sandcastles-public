/**
 * Library tests for services/api/src/lib/backup.ts.
 *
 * Not a route - there is no Express router. Every I/O dependency is mocked
 * BEFORE a cache-busting dynamic import (the `?t=` template-literal technique
 * from wallets-routes.test.ts's startApp / skills-lib.test.ts's load), then
 * each exported function is called directly and return shapes + mocked
 * side-effects are asserted.
 *
 * MOCKED (all have module-load-time side effects or are pure I/O):
 *   ../lib/docker.js              → default export with getContainer()
 *   ../lib/queue.js               → taskQueue (real module does `new Queue`
 *                                    at load via bullmq → must be replaced)
 *   ../lib/observability/logger.js → logEvent (captured)
 *   ../lib/time-utils.js          → getNextPacificHour (deterministic)
 *   node:fs/promises              → mkdir/writeFile/readdir/unlink/stat
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface StatLike {
  size: number;
  mtimeMs: number;
}

interface State {
  // docker exec wiring
  containerName: string | null;
  execCmd: unknown;
  execStartArgs: unknown;
  // The exec stream emits these data chunks then "end" (unless streamError set).
  streamChunks: Buffer[];
  streamError: Error | null;
  // exec.start / container.exec throwers
  execThrows: boolean;

  // fs/promises sinks
  mkdirCalls: Array<{ path: string; opts: unknown }>;
  writeFileCalls: Array<{ path: string; data: Buffer }>;
  unlinkCalls: string[];
  readdirResult: string[] | (() => string[]);
  readdirThrows: boolean;
  // path → stat; falls back to defaultStat
  statByPath: Record<string, StatLike>;
  defaultStat: StatLike;
  statThrows: boolean;

  // logger sink
  logEvents: Array<{ level: string; component: string; message: string; metadata?: Record<string, unknown> }>;

  // queue wiring
  queueAddCalls: Array<{ name: string; data: unknown; opts: unknown }>;
  existingJob: { remove: () => Promise<void> } | null;
  getJobThrows: boolean;
  jobRemoveThrows: boolean;
  jobRemoveCalls: number;
  syncRepeatableCronCalls: Array<{ jobName: string; pattern: string }>;

  // time-utils
  nextPacificHourValue: number;
}

const S: State = {
  containerName: null,
  execCmd: null,
  execStartArgs: null,
  streamChunks: [],
  streamError: null,
  execThrows: false,
  mkdirCalls: [],
  writeFileCalls: [],
  unlinkCalls: [],
  readdirResult: [],
  readdirThrows: false,
  statByPath: {},
  defaultStat: { size: 0, mtimeMs: 0 },
  statThrows: false,
  logEvents: [],
  queueAddCalls: [],
  existingJob: null,
  getJobThrows: false,
  jobRemoveThrows: false,
  jobRemoveCalls: 0,
  syncRepeatableCronCalls: [],
  nextPacificHourValue: 0,
};

function reset(): void {
  S.containerName = null;
  S.execCmd = null;
  S.execStartArgs = null;
  S.streamChunks = [];
  S.streamError = null;
  S.execThrows = false;
  S.mkdirCalls = [];
  S.writeFileCalls = [];
  S.unlinkCalls = [];
  S.readdirResult = [];
  S.readdirThrows = false;
  S.statByPath = {};
  S.defaultStat = { size: 0, mtimeMs: 0 };
  S.statThrows = false;
  S.logEvents = [];
  S.queueAddCalls = [];
  S.existingJob = null;
  S.getJobThrows = false;
  S.jobRemoveThrows = false;
  S.jobRemoveCalls = 0;
  S.syncRepeatableCronCalls = [];
  S.nextPacificHourValue = 0;
}

// ─── ../lib/docker.js - default export fake ───────────────────────────────────
// runBackup calls docker.getContainer(name).exec({...}).start({}) which yields a
// stream emitting "data" chunks + "end" (or "error"). We model a minimal
// EventEmitter-like stream.

interface FakeStream {
  on(event: string, cb: (arg?: unknown) => void): FakeStream;
}

function makeFakeStream(): FakeStream {
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  // Defer emission to a macrotask so runBackup's awaited continuation has
  // registered its data/end/error handlers before we fire them. (A microtask
  // can run before that continuation, leaving handlers empty → the consumer's
  // Promise never settles and the test hangs.)
  setImmediate(() => {
    if (S.streamError) {
      for (const cb of handlers["error"] ?? []) cb(S.streamError);
      return;
    }
    for (const chunk of S.streamChunks) {
      for (const cb of handlers["data"] ?? []) cb(chunk);
    }
    for (const cb of handlers["end"] ?? []) cb();
  });
  const stream: FakeStream = {
    on(event: string, cb: (arg?: unknown) => void): FakeStream {
      (handlers[event] ??= []).push(cb);
      return stream;
    },
  };
  return stream;
}

const dockerFake = {
  getContainer(name: string): { exec: (cmd: unknown) => Promise<{ start: (opts: unknown) => Promise<FakeStream> }> } {
    S.containerName = name;
    return {
      exec: async (cmd: unknown): Promise<{ start: (opts: unknown) => Promise<FakeStream> }> => {
        if (S.execThrows) throw new Error("exec boom");
        S.execCmd = cmd;
        return {
          start: async (opts: unknown): Promise<FakeStream> => {
            S.execStartArgs = opts;
            return makeFakeStream();
          },
        };
      },
    };
  },
};

mock.module("../lib/docker.js", {
  defaultExport: dockerFake,
});

// ─── ../lib/queue.js - taskQueue fake (real module does new Queue at load) ────

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      getJob: async (_id: string): Promise<{ remove: () => Promise<void> } | null> => {
        if (S.getJobThrows) throw new Error("getJob boom");
        return S.existingJob;
      },
      add: async (name: string, data: unknown, opts: unknown): Promise<void> => {
        S.queueAddCalls.push({ name, data, opts });
      },
    },
    syncRepeatableCron: async (jobName: string, pattern: string): Promise<void> => {
      S.syncRepeatableCronCalls.push({ jobName, pattern });
    },
    connection: { host: "localhost", port: 6379 },
    kairosQueue: {},
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
  },
});

// ─── ../lib/observability/logger.js ───────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ): void => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── ../lib/time-utils.js ─────────────────────────────────────────────────────

mock.module("../lib/time-utils.js", {
  namedExports: {
    getNextPacificHour: (_hour: number): number => S.nextPacificHourValue,
    getPacificOffset: (): number => 7,
    getNextOccurrenceDST: (): number => 0,
  },
});

// ─── node:fs/promises ─────────────────────────────────────────────────────────

mock.module("node:fs/promises", {
  namedExports: {
    mkdir: async (path: string, opts?: unknown): Promise<void> => {
      S.mkdirCalls.push({ path, opts });
    },
    writeFile: async (path: string, data: Buffer): Promise<void> => {
      S.writeFileCalls.push({ path, data });
    },
    readdir: async (_path: string): Promise<string[]> => {
      if (S.readdirThrows) throw new Error("readdir boom");
      return typeof S.readdirResult === "function" ? S.readdirResult() : S.readdirResult;
    },
    unlink: async (path: string): Promise<void> => {
      S.unlinkCalls.push(path);
    },
    stat: async (path: string): Promise<StatLike> => {
      if (S.statThrows) throw new Error("stat boom");
      return S.statByPath[path] ?? S.defaultStat;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type BackupModule = typeof import("../lib/backup.js");
async function load(): Promise<BackupModule> {
  return import(`../lib/backup.js?t=${Date.now()}-${Math.random()}`) as Promise<BackupModule>;
}

const BACKUP_DIR = "/workspace/backups";

// Build a Docker multiplexed frame: [type(1) pad(3) size(4)] [payload].
function frame(payload: string, type = 1): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// ─── runBackup ────────────────────────────────────────────────────────────────

test("runBackup - happy path: dumps, strips frame headers, writes, logs, returns", async () => {
  reset();
  const dump = "SELECT 1;\n";
  S.streamChunks = [frame(dump)];
  const date = new Date().toISOString().split("T")[0];
  const filename = `sandcastles-${date}.sql`;
  const filepath = `${BACKUP_DIR}/${filename}`;
  S.statByPath[filepath] = { size: 2048, mtimeMs: Date.now() };

  const mod = await load();
  const result = await mod.runBackup();

  assert.equal(result.filename, filename);
  assert.equal(result.size, 2048);

  // mkdir was recursive on the backup dir
  assert.deepEqual(S.mkdirCalls[0], { path: BACKUP_DIR, opts: { recursive: true } });

  // default container name from env fallback
  assert.equal(S.containerName, "sandcastles-postgres");

  // pg_dump command assembled correctly
  assert.deepEqual(S.execCmd, {
    Cmd: ["pg_dump", "-U", "sandcastles", "-d", "sandcastles", "--clean", "--if-exists"],
    AttachStdout: true,
    AttachStderr: true,
  });

  // the written payload is the de-framed dump (header stripped)
  assert.equal(S.writeFileCalls.length, 1);
  assert.equal(S.writeFileCalls[0].path, filepath);
  assert.equal(S.writeFileCalls[0].data.toString("utf8"), dump);

  // logged the backup-created event with metadata
  const ev = S.logEvents.find((e) => e.message.startsWith("Backup created:"));
  assert.ok(ev);
  assert.equal(ev!.level, "info");
  assert.equal(ev!.component, "backup");
  assert.deepEqual(ev!.metadata, { filename, size: 2048 });
});

test("runBackup - honors POSTGRES_CONTAINER env override", async () => {
  reset();
  const prev = process.env.POSTGRES_CONTAINER;
  process.env.POSTGRES_CONTAINER = "my-pg";
  try {
    S.streamChunks = [frame("X")];
    const mod = await load();
    await mod.runBackup();
    assert.equal(S.containerName, "my-pg");
  } finally {
    if (prev === undefined) delete process.env.POSTGRES_CONTAINER;
    else process.env.POSTGRES_CONTAINER = prev;
  }
});

test("runBackup - multi-frame stream concatenates de-framed payloads", async () => {
  reset();
  S.streamChunks = [frame("AAA"), frame("BBB", 2)];
  const mod = await load();
  await mod.runBackup();
  assert.equal(S.writeFileCalls[0].data.toString("utf8"), "AAABBB");
});

test("runBackup - truncated frame header (<8 bytes) breaks loop, writes empty", async () => {
  reset();
  // Only 5 bytes total: offset+8 > length on first iteration → break, nothing cleaned.
  S.streamChunks = [Buffer.from([1, 0, 0, 0, 5])];
  const mod = await load();
  await mod.runBackup();
  assert.equal(S.writeFileCalls[0].data.length, 0);
});

test("runBackup - frame claiming more than available pushes the remainder tail", async () => {
  reset();
  // header declares size 100 but only 3 payload bytes follow → tail-push branch.
  const header = Buffer.alloc(8);
  header.writeUInt8(1, 0);
  header.writeUInt32BE(100, 4);
  S.streamChunks = [Buffer.concat([header, Buffer.from("XYZ", "utf8")])];
  const mod = await load();
  await mod.runBackup();
  assert.equal(S.writeFileCalls[0].data.toString("utf8"), "XYZ");
});

test("runBackup - stream error rejects the promise", async () => {
  reset();
  S.streamError = new Error("stream exploded");
  const mod = await load();
  await assert.rejects(() => mod.runBackup(), /stream exploded/);
  // never wrote a file
  assert.equal(S.writeFileCalls.length, 0);
});

test("runBackup - container.exec throwing propagates", async () => {
  reset();
  S.execThrows = true;
  const mod = await load();
  await assert.rejects(() => mod.runBackup(), /exec boom/);
});

// ─── pruneBackups ─────────────────────────────────────────────────────────────

test("pruneBackups - deletes only stale sandcastles-*.sql files past cutoff", async () => {
  reset();
  const now = Date.now();
  S.readdirResult = [
    "sandcastles-2020-01-01.sql", // old → deleted
    "sandcastles-2099-01-01.sql", // fresh → kept
    "notes.txt", // wrong ext → skipped
    "other-2020-01-01.sql", // wrong prefix → skipped
  ];
  S.statByPath[`${BACKUP_DIR}/sandcastles-2020-01-01.sql`] = { size: 1, mtimeMs: now - 100 * 86400000 };
  S.statByPath[`${BACKUP_DIR}/sandcastles-2099-01-01.sql`] = { size: 1, mtimeMs: now };

  const mod = await load();
  const deleted = await mod.pruneBackups(30);

  assert.equal(deleted, 1);
  assert.deepEqual(S.unlinkCalls, [`${BACKUP_DIR}/sandcastles-2020-01-01.sql`]);
});

test("pruneBackups - default retention of 30 days applies", async () => {
  reset();
  const now = Date.now();
  S.readdirResult = ["sandcastles-2000-01-01.sql"];
  S.statByPath[`${BACKUP_DIR}/sandcastles-2000-01-01.sql`] = { size: 1, mtimeMs: now - 40 * 86400000 };
  const mod = await load();
  const deleted = await mod.pruneBackups();
  assert.equal(deleted, 1);
});

test("pruneBackups - nothing stale → 0 deleted", async () => {
  reset();
  S.readdirResult = ["sandcastles-2099-12-31.sql"];
  S.statByPath[`${BACKUP_DIR}/sandcastles-2099-12-31.sql`] = { size: 1, mtimeMs: Date.now() };
  const mod = await load();
  assert.equal(await mod.pruneBackups(30), 0);
  assert.deepEqual(S.unlinkCalls, []);
});

test("pruneBackups - readdir error is swallowed → returns 0", async () => {
  reset();
  S.readdirThrows = true;
  const mod = await load();
  assert.equal(await mod.pruneBackups(30), 0);
});

// ─── listBackups ──────────────────────────────────────────────────────────────

test("listBackups - lists matching files sorted by date desc, parses date from name", async () => {
  reset();
  S.readdirResult = [
    "sandcastles-2026-01-01.sql",
    "sandcastles-2026-03-15.sql",
    "ignore.txt",
    "sandcastles-2026-02-10.sql",
  ];
  S.statByPath[`${BACKUP_DIR}/sandcastles-2026-01-01.sql`] = { size: 10, mtimeMs: 1 };
  S.statByPath[`${BACKUP_DIR}/sandcastles-2026-03-15.sql`] = { size: 30, mtimeMs: 3 };
  S.statByPath[`${BACKUP_DIR}/sandcastles-2026-02-10.sql`] = { size: 20, mtimeMs: 2 };

  const mod = await load();
  const list = await mod.listBackups();

  assert.equal(list.length, 3);
  assert.deepEqual(list.map((b) => b.date), ["2026-03-15", "2026-02-10", "2026-01-01"]);
  assert.equal(list[0].filename, "sandcastles-2026-03-15.sql");
  assert.equal(list[0].size, 30);
  // mkdir is ensured before listing
  assert.deepEqual(S.mkdirCalls[0], { path: BACKUP_DIR, opts: { recursive: true } });
});

test("listBackups - name not matching the date regex falls back to mtime-derived date", async () => {
  reset();
  // starts with sandcastles- and ends with .sql but no YYYY-MM-DD → regex miss
  const fname = "sandcastles-weird.sql";
  S.readdirResult = [fname];
  const mtimeMs = Date.parse("2026-04-20T12:00:00Z");
  S.statByPath[`${BACKUP_DIR}/${fname}`] = { size: 5, mtimeMs };
  const mod = await load();
  const list = await mod.listBackups();
  assert.equal(list.length, 1);
  assert.equal(list[0].date, "2026-04-20");
});

test("listBackups - empty dir returns empty array", async () => {
  reset();
  S.readdirResult = [];
  const mod = await load();
  assert.deepEqual(await mod.listBackups(), []);
});

test("listBackups - readdir error is swallowed → returns empty array", async () => {
  reset();
  S.readdirThrows = true;
  const mod = await load();
  assert.deepEqual(await mod.listBackups(), []);
});

// ─── scheduleDailyBackup ──────────────────────────────────────────────────────

test("scheduleDailyBackup - registers the 4 AM Pacific repeatable cron and logs", async () => {
  reset();
  const mod = await load();
  await mod.scheduleDailyBackup();

  assert.deepEqual(S.syncRepeatableCronCalls, [{ jobName: "backup-db", pattern: "0 4 * * *" }]);

  const ev = S.logEvents.find((e) => e.message.startsWith("Daily backup scheduled"));
  assert.ok(ev);
  assert.equal(ev!.level, "info");
  assert.equal(ev!.component, "backup");
});
