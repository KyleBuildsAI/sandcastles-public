import { test, mock } from "node:test";
import assert from "node:assert/strict";

let started = 0, dispatched: Array<Record<string, unknown>> = [], jobId: string | undefined = "j1";
mock.module("../lib/db.js", { namedExports: { query: async () => ({ rows: [{ count: String(started) }] }) } });
mock.module("../lib/voice/audit.js", { namedExports: { auditVoice: async () => { started++; } } });
const requests: Array<{ text: string }> = [];
mock.module("../lib/voice/jobs.js", { namedExports: { dispatchVoiceJob: async (request: { text: string }, decision: Record<string, unknown>) => { requests.push(request); dispatched.push(decision); return { speech: "", job_id: jobId }; } } });
mock.module("../lib/voice/conversation-history.js", { namedExports: { voiceConversationHistory: async () => [{ role: "user", content: "check if my gaming PC is online" }, { role: "assistant", content: "It isn't answering." }] } });
const { startRepair, repairPrompt, REPAIRS_PER_DAY } = await import("../lib/voice/repair.js");

test("a filed report starts a Codex job on SandCastles with the conversation, up to the daily limit", async () => {
  const request = { source: "dashboard" as const, session_id: "s", text: "Add it to a bug report." };
  assert.equal(await startRepair(request, "bug_report"), "j1");
  assert.deepEqual([dispatched[0].target_project, dispatched[0].worker, dispatched[0].intent, dispatched[0].risk_level], ["SandCastles", "codex", "job", "low"]);
  assert.match(String(dispatched[0].prompt), /^Fix for Sandy: Add it to a bug report\.\n\nBug report the owner gave Sandy/);
  assert.match(String(dispatched[0].prompt), /Owner: check if my gaming PC is online\nSandy: It isn't answering\./);
  // The job works from its request's words, so those are the brief, not the owner's "add it to a bug report".
  assert.equal(requests[0].text, dispatched[0].prompt);assert.ok(requests[0].text.length <= 3900);
  started = REPAIRS_PER_DAY;
  assert.equal(await startRepair(request, "bug_report"), null);
  assert.equal(dispatched.length, 1);
  started = 0; jobId = undefined;
  assert.equal(await startRepair(request, "feature_request"), null, "no job ID back means no fix started");
  assert.match(repairPrompt("feature_request", "x", []), /\nFeature request the owner gave Sandy/);
});

test("earlier lines that would hold the fix for confirmation are left out, and the owner's own risky words still wait for them", async () => {
  const { quotableContext, repairNeedsGoAhead } = await import("../lib/voice/repair.js");
  const kept = quotableContext([{ role: "assistant", content: "I don't write directly into your live server files." }, { role: "user", content: "Can you write your own files?" }]);
  assert.match(kept[0].content, /left out/);
  assert.equal(kept[1].content, "Can you write your own files?");
  assert.equal(repairNeedsGoAhead("You should be able to control every feature if that's not available, then that's a bug."), false);
  assert.equal(repairNeedsGoAhead("File a bug report and deploy the fix to production"), true);
});
