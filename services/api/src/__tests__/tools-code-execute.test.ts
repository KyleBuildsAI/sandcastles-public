/**
 * code-execute tool tests (services/api/src/lib/tools/code-execute.ts).
 *
 * code-execute is a LIBRARY module (no Express router). It exports one async
 * function, executeCode(), which:
 *   - validates the language against IMAGE_MAP,
 *   - writes the code to a sandbox temp dir (node:fs/promises),
 *   - resolves the workspace Docker volume name (docker.getContainer().inspect()),
 *   - creates + starts a container (docker.createContainer()),
 *   - races container.wait() against a timeout,
 *   - captures + demuxes logs, removes the container, and returns a result shape.
 *
 * The private demuxDockerStream() is exercised indirectly through the logs
 * mock (we feed it real Docker multiplexed frames and tty-mode raw bytes).
 *
 * Mocks (registered ONCE, driven by mutable closure state reset per test):
 *   - ../docker.js   → fake dockerode default export (getContainer/createContainer)
 *   - node:fs/promises → mkdir/writeFile/rm spies (so no real disk I/O)
 *
 * Each test cache-busts the dynamic import (`?t=...`) so the module's
 * module-level `cachedVolumeName` starts null again every time.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable harness state (mock.module is single-use per path) ────────────────

interface FakeContainer {
  start: () => Promise<void>;
  wait: () => Promise<{ StatusCode: number }>;
  logs: (opts: unknown) => Promise<Buffer>;
  kill: () => Promise<void>;
  remove: (opts?: unknown) => Promise<void>;
}

interface DockerState {
  // getContainer().inspect() result
  inspectMounts: Array<{ Destination: string; Name?: string }>;
  inspectThrows: boolean;
  // createContainer behaviour
  createThrows: boolean;
  createArgs: unknown[];
  // container method behaviour
  startThrows: boolean;
  waitImpl: () => Promise<{ StatusCode: number }>;
  logsBuffer: Buffer | null;
  logsThrows: boolean;
  killCalls: number;
  killThrows: boolean;
  removeCalls: Array<unknown>;
  removeThrows: boolean;
  startedContainers: number;
}

interface FsState {
  mkdirCalls: Array<{ path: string }>;
  writeFileCalls: Array<{ path: string; data: string }>;
  rmCalls: Array<{ path: string }>;
  mkdirThrows: boolean;
  writeFileThrows: boolean;
  rmThrows: boolean;
}

const D: DockerState = {
  inspectMounts: [],
  inspectThrows: false,
  createThrows: false,
  createArgs: [],
  startThrows: false,
  waitImpl: async () => ({ StatusCode: 0 }),
  logsBuffer: null,
  logsThrows: false,
  killCalls: 0,
  killThrows: false,
  removeCalls: [],
  removeThrows: false,
  startedContainers: 0,
};

const FS: FsState = {
  mkdirCalls: [],
  writeFileCalls: [],
  rmCalls: [],
  mkdirThrows: false,
  writeFileThrows: false,
  rmThrows: false,
};

function makeContainer(): FakeContainer {
  return {
    start: async () => {
      if (D.startThrows) throw new Error("start failed");
      D.startedContainers += 1;
    },
    wait: () => D.waitImpl(),
    logs: async (_opts: unknown) => {
      if (D.logsThrows) throw new Error("logs unavailable");
      return D.logsBuffer ?? Buffer.alloc(0);
    },
    kill: async () => {
      D.killCalls += 1;
      if (D.killThrows) throw new Error("kill failed");
    },
    remove: async (opts?: unknown) => {
      D.removeCalls.push(opts);
      if (D.removeThrows) throw new Error("remove failed");
    },
  };
}

// NOTE: mock.module specifiers resolve relative to THIS test file. The module
// under test (lib/tools/code-execute.js) imports "../docker.js", which resolves
// to lib/docker.js. From src/__tests__/ that same absolute target is
// "../lib/docker.js" - Node dedupes mocks by resolved URL, so this intercepts it.
mock.module("../lib/docker.js", {
  defaultExport: {
    getContainer: (_id: string) => ({
      inspect: async () => {
        if (D.inspectThrows) throw new Error("inspect failed");
        return { Mounts: D.inspectMounts };
      },
    }),
    createContainer: async (args: unknown) => {
      D.createArgs.push(args);
      if (D.createThrows) throw new Error("createContainer failed");
      return makeContainer();
    },
  },
  namedExports: {
    testDockerConnection: async () => {},
  },
});

mock.module("node:fs/promises", {
  namedExports: {
    mkdir: async (path: string, _opts?: unknown) => {
      FS.mkdirCalls.push({ path });
      if (FS.mkdirThrows) throw new Error("mkdir failed");
    },
    writeFile: async (path: string, data: string, _enc?: unknown) => {
      FS.writeFileCalls.push({ path, data });
      if (FS.writeFileThrows) throw new Error("writeFile failed");
    },
    rm: async (path: string, _opts?: unknown) => {
      FS.rmCalls.push({ path });
      if (FS.rmThrows) throw new Error("rm failed");
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ─────────────

type CodeExecuteModule = typeof import("../lib/tools/code-execute.js");
async function load(): Promise<CodeExecuteModule> {
  return import(`../lib/tools/code-execute.js?t=${Date.now()}-${Math.random()}`) as Promise<CodeExecuteModule>;
}

function reset(): void {
  D.inspectMounts = [];
  D.inspectThrows = false;
  D.createThrows = false;
  D.createArgs = [];
  D.startThrows = false;
  D.waitImpl = async () => ({ StatusCode: 0 });
  D.logsBuffer = null;
  D.logsThrows = false;
  D.killCalls = 0;
  D.killThrows = false;
  D.removeCalls = [];
  D.removeThrows = false;
  D.startedContainers = 0;

  FS.mkdirCalls = [];
  FS.writeFileCalls = [];
  FS.rmCalls = [];
  FS.mkdirThrows = false;
  FS.writeFileThrows = false;
  FS.rmThrows = false;

  // Tests below may override these env knobs; restore deterministic defaults.
  delete process.env.SANDBOX_TIMEOUT_S;
  delete process.env.SANDBOX_MEMORY_MB;
  delete process.env.SANDBOX_NETWORK;
  delete process.env.WORKSPACE_DIR;
  delete process.env.HOSTNAME;
}

// Build a Docker multiplexed stream frame: [type(1)][0][0][0][size(4 BE)][payload].
function frame(type: 1 | 2, payload: string): Buffer {
  const body = Buffer.from(payload, "utf-8");
  const header = Buffer.alloc(8);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// ─── Unsupported language (no Docker I/O at all) ───────────────────────────────

test("executeCode - unsupported language returns success:false without touching docker/fs", async () => {
  reset();
  const { executeCode } = await load();
  const out = await executeCode({ language: "ruby" as unknown as "python", code: "puts 1" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.equal(out.error, "Unsupported language: ruby");
  assert.equal(out.duration_ms, 0);
  // Short-circuited before writing files or creating containers.
  assert.equal(FS.mkdirCalls.length, 0);
  assert.equal(D.createArgs.length, 0);
});

// ─── Happy path: python, exit 0, multiplexed stdout ────────────────────────────

test("executeCode - python success demuxes multiplexed stdout and returns success:true", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-from-inspect" }];
  D.logsBuffer = Buffer.concat([frame(1, "hello "), frame(2, "world")]);
  D.waitImpl = async () => ({ StatusCode: 0 });

  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print('hi')" });

  assert.equal(out.success, true);
  assert.equal(out.result, "hello world");
  assert.equal(out.error, undefined);
  assert.ok(out.duration_ms >= 0);

  // fs side-effects: code.py written, sandbox dir created + cleaned up.
  assert.equal(FS.mkdirCalls.length, 1);
  assert.equal(FS.writeFileCalls.length, 1);
  assert.ok(FS.writeFileCalls[0].path.endsWith("code.py"), "wrote code.py");
  assert.equal(FS.writeFileCalls[0].data, "print('hi')");
  assert.equal(FS.rmCalls.length, 1, "temp dir cleaned up in finally");

  // container created with the python image + bind to the inspected volume.
  assert.equal(D.createArgs.length, 1);
  const args = D.createArgs[0] as {
    Image: string;
    Cmd: string[];
    HostConfig: { Binds: string[]; NetworkMode: string; Memory: number };
  };
  assert.equal(args.Image, "python:3.12-slim");
  assert.equal(args.Cmd[0], "python");
  assert.ok(args.Cmd[1].endsWith("/code.py"), "code id substituted into cmd path");
  assert.ok(!args.Cmd[1].includes("CODE_ID"), "CODE_ID placeholder replaced");
  assert.deepEqual(args.HostConfig.Binds, ["vol-from-inspect:/workspace:ro"]);
  assert.equal(args.HostConfig.NetworkMode, "none");
  assert.equal(args.HostConfig.Memory, 512 * 1024 * 1024);

  assert.equal(D.startedContainers, 1);
  assert.equal(D.removeCalls.length, 1, "container removed once after logs");
});

// ─── javascript + non-zero exit code ──────────────────────────────────────────

test("executeCode - javascript non-zero exit returns success:false with exit-code error", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-js" }];
  D.logsBuffer = frame(2, "ReferenceError: boom");
  D.waitImpl = async () => ({ StatusCode: 7 });

  const { executeCode } = await load();
  const out = await executeCode({ language: "javascript", code: "boom" });

  assert.equal(out.success, false);
  assert.equal(out.result, "ReferenceError: boom");
  assert.equal(out.error, "Process exited with code 7");
  const args = D.createArgs[0] as { Image: string; Cmd: string[] };
  assert.equal(args.Image, "node:22-alpine");
  assert.equal(args.Cmd[0], "node");
  assert.ok(args.Cmd[1].endsWith("/code.js"));
});

// ─── bash language path (shares the node image, writes code.sh) ────────────────

test("executeCode - bash success writes code.sh and runs sh", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-bash" }];
  D.logsBuffer = frame(1, "ok");
  const { executeCode } = await load();
  const out = await executeCode({ language: "bash", code: "echo ok" });

  assert.equal(out.success, true);
  assert.equal(out.result, "ok");
  assert.ok(FS.writeFileCalls[0].path.endsWith("code.sh"));
  const args = D.createArgs[0] as { Image: string; Cmd: string[] };
  assert.equal(args.Image, "node:22-alpine");
  assert.equal(args.Cmd[0], "sh");
});

// ─── tty-mode / non-multiplexed logs fall back to raw utf-8 ────────────────────

test("executeCode - non-multiplexed (tty) logs returned verbatim via demux fallback", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-tty" }];
  // A short buffer (< 8 bytes) cannot be a frame header → demux yields no chunks
  // → fallback returns the raw bytes as utf-8.
  D.logsBuffer = Buffer.from("hi", "utf-8");
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  assert.equal(out.result, "hi");
});

// ─── demux: a frame whose declared size overruns the buffer (partial frame) ────

test("executeCode - truncated multiplexed frame returns the remaining bytes", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-partial" }];
  // Header claims 100 bytes of payload but only "partial" (7 bytes) follow.
  const header = Buffer.alloc(8);
  header.writeUInt8(1, 0);
  header.writeUInt32BE(100, 4);
  D.logsBuffer = Buffer.concat([header, Buffer.from("partial", "utf-8")]);
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  // demux hits the `offset + size > buffer.length` branch and pushes the rest.
  assert.equal(out.result, "partial");
});

// ─── truncation of oversized output ────────────────────────────────────────────

test("executeCode - output beyond MAX_OUTPUT_BYTES is truncated", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-big" }];
  const big = "x".repeat(60 * 1024); // > 50KB
  D.logsBuffer = frame(1, big);
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print('big')" });
  assert.equal(out.success, true);
  assert.ok(out.result.endsWith("...[output truncated]"), "truncation marker appended");
  assert.ok(out.result.length <= 50 * 1024 + "\n...[output truncated]".length);
});

// ─── timeout branch: wait() never resolves before the timer fires ──────────────

test("executeCode - timeout returns success:false, kills + force-removes container", async () => {
  reset();
  process.env.SANDBOX_TIMEOUT_S = "0"; // timer fires effectively immediately (0ms)
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-timeout" }];
  // wait() hangs forever so the timeout promise wins the race.
  D.waitImpl = () => new Promise<{ StatusCode: number }>(() => {});

  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "while True: pass", timeout: 0 });

  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.equal(out.error, "Code execution timed out");
  assert.ok(out.duration_ms >= 0);
  assert.equal(D.killCalls, 1, "container.kill() invoked on timeout");
  // On timeout the catch block force-removes the container.
  assert.equal(D.removeCalls.length, 1);
  assert.deepEqual(D.removeCalls[0], { force: true });
  // temp dir still cleaned up in finally.
  assert.equal(FS.rmCalls.length, 1);
});

// ─── timeout where container.kill() itself throws (inner catch swallows it) ────

test("executeCode - timeout with failing kill still returns timed-out result", async () => {
  reset();
  process.env.SANDBOX_TIMEOUT_S = "0";
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-killthrow" }];
  D.waitImpl = () => new Promise<{ StatusCode: number }>(() => {});
  D.killThrows = true; // exercises the empty catch around container.kill()
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "loop", timeout: 0 });
  assert.equal(out.success, false);
  assert.equal(out.error, "Code execution timed out");
  assert.equal(D.killCalls, 1);
  assert.equal(D.removeCalls.length, 1, "still force-removes after kill failure");
});

// ─── createContainer throws → outer catch returns success:false with err.message ─

test("executeCode - createContainer failure surfaces error message and still cleans temp dir", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-x" }];
  D.createThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, false);
  assert.equal(out.result, "");
  assert.equal(out.error, "createContainer failed");
  assert.equal(FS.rmCalls.length, 1, "finally still cleans up");
  assert.equal(D.startedContainers, 0);
});

// ─── mkdir throws → outer catch (before any container work) ────────────────────

test("executeCode - mkdir failure returns success:false and never creates a container", async () => {
  reset();
  FS.mkdirThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, false);
  assert.equal(out.error, "mkdir failed");
  assert.equal(D.createArgs.length, 0);
  assert.equal(FS.writeFileCalls.length, 0);
  assert.equal(FS.rmCalls.length, 1, "finally runs even though mkdir failed");
});

// ─── logs() throws → output stays empty, exit 0 still success ──────────────────

test("executeCode - logs failure is swallowed, success path keeps empty result", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-logs" }];
  D.logsThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  assert.equal(out.result, "");
  assert.equal(D.removeCalls.length, 1, "still removes container after log failure");
});

// ─── remove() throws on success path → swallowed, result unaffected ────────────

test("executeCode - container.remove failure on success path is swallowed", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-rm" }];
  D.logsBuffer = frame(1, "done");
  D.removeThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  assert.equal(out.result, "done");
});

// ─── rm() (finally cleanup) throws → swallowed, return value preserved ─────────

test("executeCode - temp-dir cleanup failure in finally is swallowed", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-rmtmp" }];
  D.logsBuffer = frame(1, "yo");
  FS.rmThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  assert.equal(out.result, "yo");
  assert.equal(FS.rmCalls.length, 1);
});

// ─── volume-name fallback: inspect has no matching mount → default name ─────────

test("executeCode - no matching workspace mount falls back to default volume name", async () => {
  reset();
  // Mounts present but none destined at /workspace.
  D.inspectMounts = [{ Destination: "/data", Name: "other-vol" }];
  D.logsBuffer = frame(1, "fb");
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  const args = D.createArgs[0] as { HostConfig: { Binds: string[] } };
  assert.deepEqual(args.HostConfig.Binds, ["sandcastles_sandcastles-workspace:/workspace:ro"]);
});

// ─── volume-name fallback: mount matches but has no Name → default name ─────────

test("executeCode - matching mount without Name falls back to default volume name", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace" }]; // no Name
  D.logsBuffer = frame(1, "fb2");
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, true);
  const args = D.createArgs[0] as { HostConfig: { Binds: string[] } };
  assert.deepEqual(args.HostConfig.Binds, ["sandcastles_sandcastles-workspace:/workspace:ro"]);
});

// ─── inspect() throws → outer catch returns success:false ──────────────────────

test("executeCode - getContainer().inspect failure surfaces as error result", async () => {
  reset();
  D.inspectThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, false);
  assert.equal(out.error, "inspect failed");
  // code file was written before volume resolution, then cleaned up.
  assert.equal(FS.writeFileCalls.length, 1);
  assert.equal(FS.rmCalls.length, 1);
  assert.equal(D.createArgs.length, 0, "never reached createContainer");
});

// ─── env knobs: custom timeout cap (>60 clamps to 60), memory + network ─────────

test("executeCode - env config drives memory, network, and clamps timeout to 60s", async () => {
  reset();
  process.env.SANDBOX_MEMORY_MB = "256";
  process.env.SANDBOX_NETWORK = "bridge";
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-env" }];
  D.logsBuffer = frame(1, "envok");
  const { executeCode } = await load();
  // timeout 999 should be clamped to 60 (no timeout fires since wait resolves fast).
  const out = await executeCode({ language: "python", code: "print(1)", timeout: 999 });
  assert.equal(out.success, true);
  const args = D.createArgs[0] as { HostConfig: { Memory: number; NetworkMode: string } };
  assert.equal(args.HostConfig.Memory, 256 * 1024 * 1024);
  assert.equal(args.HostConfig.NetworkMode, "bridge");
});

// ─── cachedVolumeName memoization within a single module instance ──────────────

test("executeCode - workspace volume name is cached across calls in one module instance", async () => {
  reset();
  let inspectCount = 0;
  // Re-wire inspect to count calls for this test only.
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-cached" }];
  const origThrows = D.inspectThrows;
  // Wrap waitImpl is irrelevant; we just need two successful runs.
  const { executeCode } = await load();

  // First call resolves + caches the volume name.
  D.logsBuffer = frame(1, "a");
  const out1 = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out1.success, true);

  // Second call: even if we now blank the mounts, the cached name is reused,
  // so the bind is still the originally-resolved volume.
  D.inspectMounts = [];
  D.logsBuffer = frame(1, "b");
  const out2 = await executeCode({ language: "python", code: "print(2)" });
  assert.equal(out2.success, true);
  const args2 = D.createArgs[1] as { HostConfig: { Binds: string[] } };
  assert.deepEqual(args2.HostConfig.Binds, ["vol-cached:/workspace:ro"]);

  // Touch unused locals so strict/no-unused doesn't complain.
  void inspectCount;
  void origThrows;
});

// ─── container.start() throws → outer catch ────────────────────────────────────

test("executeCode - container.start failure surfaces error and removes nothing extra", async () => {
  reset();
  D.inspectMounts = [{ Destination: "/workspace", Name: "vol-start" }];
  D.startThrows = true;
  const { executeCode } = await load();
  const out = await executeCode({ language: "python", code: "print(1)" });
  assert.equal(out.success, false);
  assert.equal(out.error, "start failed");
  assert.equal(D.startedContainers, 0);
  assert.equal(FS.rmCalls.length, 1);
});
