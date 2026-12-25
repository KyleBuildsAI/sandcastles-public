import { test, mock } from "node:test";
import assert from "node:assert/strict";

let dockerUnavailable = true, code = 1, checks = 0;
mock.module("../lib/config/env.js", { namedExports: { config: {
  SANDY_CODEX_AUTH_VOLUME: "codex-fixture", SANDY_VOICE_WORKER_IMAGE: "fixture",
} } });
mock.module("../lib/docker.js", { defaultExport: {
  getVolume: () => ({ inspect: async () => { if (dockerUnavailable) throw new Error("private docker error"); } }),
  createContainer: async () => { checks++; return {
    start: async () => {}, wait: async () => ({ StatusCode: code }),
    remove: async () => {}, kill: async () => {},
  }; },
} });
mock.module("../lib/db.js",{namedExports:{query:async()=>{throw new Error("Login status must not query job records");}}});
const { cliIsLoggedIn } = await import("../lib/voice/job-runner.js");
test("CLI status distinguishes operational failures, signed out, and authenticated without exposing errors", async t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  assert.equal(await cliIsLoggedIn("codex"), false);
  await assert.rejects(cliIsLoggedIn("codex", true), /^Error: CLI authentication status unavailable$/);
  assert.equal(checks, 0);
  dockerUnavailable = false; now += 6000;
  assert.equal(await cliIsLoggedIn("codex", true), false);
  assert.equal(checks, 1);
  code = 0; now += 6000;
  assert.equal(await cliIsLoggedIn("codex", true), true);
  assert.equal(checks, 2);
  assert.equal(await cliIsLoggedIn("codex", true), true);
  assert.equal(checks, 2);
});
