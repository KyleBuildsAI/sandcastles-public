import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runCodexDriver, CODEX_CHAT_PROFILE, type CodexDriverInput } from "../lib/voice/codex-chat-driver.js";

// A credential-free stand-in for `codex app-server`: answers the JSON-RPC handshake and one turn, and records
// what it was sent and when.
function fakeClient(log: Array<{ method: string; at: number }>) {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void };
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => { setImmediate(() => child.emit("close")); };
  const reply = (message: unknown) => setImmediate(() => child.stdout.write(JSON.stringify(message) + "\n"));
  const config = { model_provider: "openai", web_search: "disabled", agents: { enabled: false }, project_doc_max_bytes: 0,
    features: Object.fromEntries(Object.keys(CODEX_CHAT_PROFILE).filter(k => k.startsWith("features.")).map(k => [k.slice(9), false])) };
  let pending = "";
  child.stdin.on("data", chunk => {
    pending += chunk.toString();
    let index: number;
    while ((index = pending.indexOf("\n")) >= 0) {
      const m = JSON.parse(pending.slice(0, index)); pending = pending.slice(index + 1);
      log.push({ method: m.method, at: Date.now() });
      if (m.id === 0) reply({ id: 0, result: {} });
      else if (m.id === 1) reply({ id: 1, result: { config } });
      else if (m.id === 2) reply({ id: 2, result: { account: { type: "chatgpt" } } });
      else if (m.id === 3) reply({ id: 3, result: { model: m.params.model, approvalPolicy: "never", sandbox: "read-only", thread: { id: "t1" } } });
      else if (m.id === 4) {
        reply({ method: "item/agentMessage/delta", params: { delta: "{" } });
        reply({ method: "item/completed", params: { item: { type: "agentMessage", text: "{\"speech\":\"Hi.\"}" } } });
        reply({ method: "turn/completed", params: { turn: { status: "completed" } } });
      }
    }
  });
  return child;
}
const INPUT: CodexDriverInput = { instructions: "You are Sandy.", text: "Hello", schema: { type: "object" } };

test("a warm driver signs in before the request arrives and times the turn from the request", async () => {
  const log: Array<{ method: string; at: number }> = [];
  let deliver: (input: CodexDriverInput) => void = () => {};
  const request = new Promise<CodexDriverInput>(resolve => { deliver = resolve; });
  const running = runCodexDriver(request, { spawnClient: (() => fakeClient(log)) as never });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(log.map(entry => entry.method), ["initialize", "initialized", "config/read", "account/read"], "signed in, nothing sent about the request yet");
  const arrived = Date.now();
  deliver(INPUT);
  const result = await running;
  assert.equal(result.ok, true); assert.equal(result.content, "{\"speech\":\"Hi.\"}");
  assert.ok(result.ready_ms !== undefined && result.ready_ms < 20, "the thread starts at once: " + result.ready_ms);
  assert.ok(log.find(entry => entry.method === "thread/start")!.at >= arrived);
  assert.ok(result.elapsed_ms < 60, "measured from the request, not the start: " + result.elapsed_ms);
});

test("a cold driver given its request at once still works, and a refused request ends the client", async () => {
  const cold = await runCodexDriver(INPUT, { spawnClient: (() => fakeClient([])) as never });
  assert.equal(cold.ok, true);
  const refused = await runCodexDriver(Promise.reject("input_timeout"), { spawnClient: (() => fakeClient([])) as never });
  assert.deepEqual([refused.ok, refused.code], [false, "input_timeout"]);
  assert.throws(() => runCodexDriver({ instructions: "", text: "x", schema: {} }), /invalid_input/);
});

test("the effort asked for reaches the turn, and only known efforts are accepted", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const log: Array<{ method: string; at: number }> = [];
  const spy = (() => { const child = fakeClient(log); const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string) => { try { sent.push(JSON.parse(String(chunk))); } catch { /* partial */ } return write(chunk); }) as never; return child; }) as never;
  const result = await runCodexDriver({ ...INPUT, effort: "medium" }, { spawnClient: spy });
  assert.equal(result.ok, true);
  assert.equal((sent.find(m => m.method === "turn/start")?.params as { effort: string }).effort, "medium");
  assert.throws(() => runCodexDriver({ ...INPUT, effort: "extreme" } as never), /invalid_input/);
});
