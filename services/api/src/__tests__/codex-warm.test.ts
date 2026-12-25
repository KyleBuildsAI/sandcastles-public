import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

// A stand-in Docker engine: each container is a pair of streams; "exiting" one ends its attached stream.
const created: Array<{ env: string[]; removed: boolean; stream: PassThrough }> = [];
let failCreate = false;
mock.module("../lib/docker.js", { defaultExport: {
  getVolume: () => ({ inspect: async () => ({}) }),
  getImage: () => ({ inspect: async () => ({}) }),
  createContainer: async (options: { Env: string[] }) => {
    if (failCreate) throw new Error("engine down");
    const entry = { env: options.Env, removed: false, stream: new PassThrough() };
    created.push(entry);
    return { attach: async () => entry.stream, start: async () => {}, kill: async () => {}, remove: async () => { entry.removed = true; } };
  },
  modem: { demuxStream: () => {} },
} });
mock.module("../lib/config/env.js", { namedExports: { config: { SANDY_CODEX_AUTH_VOLUME: "fixture-volume" } } });
const warnings: string[] = [];
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: async (_level: string, _component: string, message: string) => { warnings.push(message); } } });
const { warmCodexConversation, takeWarm, CODEX_WARM } = await import("../lib/voice/codex-warm.js");

test("one warm client at most, handed to the next turn, waiting no longer than the driver will", async () => {
  assert.equal(await warmCodexConversation(), true);
  assert.equal(await warmCodexConversation(), false, "a second call while one is warm starts nothing");
  assert.equal(created.length, 1);
  assert.ok(created[0].env.includes("SANDY_CODEX_INPUT_WAIT_MS=" + CODEX_WARM.wait));
  assert.ok(CODEX_WARM.offer < CODEX_WARM.wait);
  const client = await takeWarm();
  assert.equal(client?.stream, created[0].stream);
  assert.equal(await takeWarm(), undefined, "a warm client is used once");
});

test("a warm client that already exited, or went stale, is discarded instead of used", async () => {
  await warmCodexConversation();
  created.at(-1)!.stream.destroy();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await takeWarm(), undefined);
  assert.equal(created.at(-1)!.removed, true);
  const saved = CODEX_WARM.offer; CODEX_WARM.offer = 20;
  try {
    await warmCodexConversation();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(await takeWarm(), undefined);
    assert.equal(created.at(-1)!.removed, true, "removed when its offer ran out");
  } finally { CODEX_WARM.offer = saved; }
});

test("if the engine can't start one, warming says so and the turn starts its own", async () => {
  failCreate = true;
  try { assert.equal(await warmCodexConversation(), false); } finally { failCreate = false; }
  assert.match(warnings.at(-1) ?? "", /next turn starts its own/);
  assert.equal(await takeWarm(), undefined);
});
