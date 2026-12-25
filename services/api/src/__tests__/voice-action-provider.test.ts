import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
const config = { SANDY_ACTION_PROVIDER_URL: "", SANDY_ACTION_PROVIDER_TOKEN: "" };
mock.module("../lib/config/env.js", { namedExports: { config } });
const { listActions, validateActionArgs, manifestHash, runAction, ActionManifest } = await import("../lib/voice/action-provider.js");
const action = ActionManifest.parse({ name: "example_action", description: "Example", read_only: false, requires_confirmation: true,
  args_schema: { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 3 }, label: { type: "string", enum: ["allowed"] } },
    required: ["count"], additionalProperties: false } });
test("action arguments reject extra keys, missing required fields, types and bounds", () => {
  assert.deepEqual(validateActionArgs(action, { count: 1, label: "allowed" }), { count: 1, label: "allowed" });
  for (const value of [{}, { count: "1" }, { count: 0 }, { count: 4 }, { count: 1.2 }, { count: 1, label: "bad" }, { count: 1, extra: "x" }])
    assert.throws(() => validateActionArgs(action, value));
  assert.equal(manifestHash(action), manifestHash({ ...action, description: "Example" }));
  assert.notEqual(manifestHash(action), manifestHash({ ...action, read_only: true }));
});
test("HTTP provider is dedicated bearer, fixed paths, single POST and response-ID bound", async t => {
  // SandCastles' own controls are always listed; the remote provider adds nothing when unconfigured.
  assert.deepEqual((await listActions()).filter(a => !a.name.startsWith("sandcastles_")), []);
  let posts = 0, mismatch = false;
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + config.SANDY_ACTION_PROVIDER_TOKEN);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/actions" && req.method === "GET") { res.end(JSON.stringify({ actions: [action] })); return; }
    if (req.url === "/actions/run" && req.method === "POST") {
      posts++; let raw = ""; req.on("data", chunk => { raw += chunk; }); req.on("end", () => {
        const body = JSON.parse(raw);
        assert.equal(body.name, "example_action"); assert.deepEqual(body.args, { count: 1 });
        res.end(JSON.stringify({ action_id: mismatch ? randomUUID() : body.request_id, status: "pending", speech: "Started." }));
      }); return;
    }
    res.statusCode = 404; res.end("{}");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  config.SANDY_ACTION_PROVIDER_URL = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  config.SANDY_ACTION_PROVIDER_TOKEN = "test-credential-" + "x".repeat(32);
  assert.deepEqual((await listActions()).filter(a => !a.name.startsWith("sandcastles_")), [action]);
  const id = randomUUID();
  assert.equal((await runAction(action.name, { count: 1 }, id)).action_id, id);
  assert.equal(posts, 1);
  mismatch = true;
  await assert.rejects(runAction(action.name, { count: 1 }, id), /identifier did not match/);
  assert.equal(posts, 2);
});

test("provider utterance matching is exact, bounded, and fails closed on ambiguity or required arguments", async () => {
  const { routeActionUtterance } = await import("../lib/voice/action-routing.js");
  const emptyArgs = { type: "object" as const, properties: {}, required: [], additionalProperties: false as const };
  const phrase = { ...action, args_schema: emptyArgs, utterances: ["run example operation"] };
  const matched = routeActionUtterance("RUN   example operation?!", [phrase]);
  assert.equal(matched?.intent, "action");
  assert.equal(matched?.risk_level, "high");
  assert.deepEqual(matched?.action, { name: "example_action", args: {} });
  assert.equal(routeActionUtterance("run example operation and do something else", [phrase]), null);
  assert.equal(routeActionUtterance("please run example operation", [phrase]), null);
  assert.equal(routeActionUtterance("run example operation", [phrase, { ...phrase, name: "another_action" }])?.intent, "clarify");
  assert.equal(routeActionUtterance("run example operation", [{ ...phrase, args_schema: action.args_schema }])?.intent, "clarify");
  assert.equal(routeActionUtterance("run example operation", [{ ...phrase, read_only: true, requires_confirmation: false }])?.risk_level, "low");
  assert.equal(ActionManifest.safeParse({ ...action, utterances: Array(21).fill("example") }).success, false);
  assert.equal(ActionManifest.safeParse({ ...action, utterances: ["x".repeat(201)] }).success, false);
});
