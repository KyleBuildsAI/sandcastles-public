/**
 * Tests for the tool-call hook pipeline (lib/tools/hooks.ts). Pure registry
 * behavior - no DB, no executeTool. Each case resets the registry first so the
 * module-level hook arrays don't leak between cases.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  registerPreHook,
  registerPostHook,
  runPreHooks,
  runPostHooks,
  _testing,
} from "../lib/tools/hooks.js";
import type { ToolContext, ToolOutput } from "../lib/tools/registry.js";

const ctx: ToolContext = { assistantId: "a", workspaceDir: "/w" };

test("pre-hooks run in registration (insertion) order", async () => {
  _testing.reset();
  const calls: string[] = [];
  registerPreHook(async () => { calls.push("first"); return { action: "continue" }; });
  registerPreHook(async () => { calls.push("second"); return { action: "continue" }; });
  await runPreHooks("t", {}, ctx);
  assert.deepEqual(calls, ["first", "second"]);
});

test("first deny short-circuits and is returned; later hooks never run", async () => {
  _testing.reset();
  let secondRan = false;
  registerPreHook(async () => ({ action: "deny", output: { success: false, result: "", error: "blocked" } }));
  registerPreHook(async () => { secondRan = true; return { action: "continue" }; });
  const r = await runPreHooks("t", {}, ctx);
  assert.equal(r.action, "deny");
  if (r.action === "deny") assert.equal(r.output.error, "blocked");
  assert.equal(secondRan, false);
});

test("input mutation threads forward to later hooks and the final result", async () => {
  _testing.reset();
  let seenBySecond: unknown;
  registerPreHook(async (_n, input) => ({ action: "continue", input: { ...input, added: 1 } }));
  registerPreHook(async (_n, input) => { seenBySecond = input; return { action: "continue" }; });
  const r = await runPreHooks("t", { orig: true }, ctx);
  assert.deepEqual(seenBySecond, { orig: true, added: 1 });
  assert.equal(r.action, "continue");
  if (r.action === "continue") assert.deepEqual(r.input, { orig: true, added: 1 });
});

test("handler from a continue result is threaded to the final result", async () => {
  _testing.reset();
  registerPreHook(async () => ({ action: "continue", handler: "widget:demo" }));
  const r = await runPreHooks("t", {}, ctx);
  assert.equal(r.action, "continue");
  if (r.action === "continue") assert.equal(r.handler, "widget:demo");
});

test("post-hooks fold the output in registration order", async () => {
  _testing.reset();
  const out0: ToolOutput = { success: true, result: "a", duration_ms: 0 };
  registerPostHook(async (_n, _i, _c, o) => ({ ...o, result: o.result + "b" }));
  registerPostHook(async (_n, _i, _c, o) => ({ ...o, result: o.result + "c" }));
  const r = await runPostHooks("t", {}, ctx, out0);
  assert.equal(r.result, "abc");
});

test("empty pipeline is identity (input passthrough, output unchanged)", async () => {
  _testing.reset();
  const pre = await runPreHooks("t", { x: 1 }, ctx);
  assert.equal(pre.action, "continue");
  if (pre.action === "continue") {
    assert.deepEqual(pre.input, { x: 1 });
    assert.equal(pre.handler, undefined);
  }
  const out: ToolOutput = { success: true, result: "r", duration_ms: 5 };
  const post = await runPostHooks("t", {}, ctx, out);
  assert.deepEqual(post, out);
});
