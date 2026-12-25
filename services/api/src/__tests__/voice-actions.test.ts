import { test, mock } from "node:test";
import assert from "node:assert/strict";
const rows = new Map<string, Record<string, unknown>>();
const audits: Array<{ event: string; outcome: unknown }> = [];
let posts = 0, polls = 0, denied = false, hardLimit = false, postFails = false, statusFails = false;
const action = { name: "example_action", description: "Run an example action", read_only: false, requires_confirmation: true,
  args_schema: { type: "object", properties: {}, required: [], additionalProperties: false } };
let hash = "original";
let providerStatus = "pending";
async function query(sql: string, values: unknown[] = []) {
  const id = String(values[0]), row = rows.get(id);
  if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 };
  if (sql.startsWith("INSERT INTO voice_action_runs")) {
    rows.set(id, { task_id: id, action_name: values[1], source: values[2], session_id: values[3], status: "running", summary: values[4], error: null });
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith("SELECT * FROM voice_action_runs")) return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  if (sql.startsWith("UPDATE voice_action_runs SET status")) {
    if (!row || row.status !== "running") return { rows: [], rowCount: 0 };
    Object.assign(row, { status: values[1], summary: values[2], error: values[3] });
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (sql.startsWith("UPDATE voice_action_runs SET summary")) {
    if (row) { row.summary = values[1]; if (sql.includes("error=$2")) row.error = values[1]; }
    return { rows: [], rowCount: row ? 1 : 0 };
  }
  throw new Error("Unexpected test SQL");
}
mock.module("../lib/db.js", { defaultExport: { connect: async () => ({ query, release: () => {} }) }, namedExports: { query } });
mock.module("../lib/security/trust-rules.js", { namedExports: { checkTrust: async () => ({ decision: denied ? "deny" : "ask", hardLimitTier: hardLimit ? 3 : undefined }) } });
mock.module("../lib/voice/action-provider.js", { namedExports: {
  listActions: async () => [action], validateActionArgs: (_action: unknown, args: unknown) => args, manifestHash: () => hash,
  runAction: async (_name: string, _args: unknown, id: string) => {
    posts++; if (postFails) throw new Error("private provider credential");
    return { action_id: id, status: providerStatus, speech: "Action update." };
  },
  actionStatus: async (id: string) => {
    polls++; if (statusFails) throw new Error("private provider credential");
    return { action_id: id, status: providerStatus, speech: "Action update." };
  },
} });
mock.module("../lib/voice/audit.js", { namedExports: {
  safeVoiceText: (value: string) => value,
  auditVoice: async (event: string, _request: unknown, _summary: unknown, _details: unknown, outcome: unknown) => { audits.push({ event, outcome }); },
} });
const { performVoiceAction, voiceActionView } = await import("../lib/voice/actions.js");
const request = { text: "Run example", source: "dashboard" as const, session_id: "session" };
const prepared = { kind: "action" as const, name: "example_action", args: {}, manifest_hash: "original" };
test("unconfirmed side effects, changed manifests and trust restrictions never call the provider", async () => {
  assert.match((await performVoiceAction(request, prepared, false)).speech, /requires confirmation/);
  hash = "changed";
  assert.match((await performVoiceAction(request, prepared, true)).speech, /configuration changed/);
  hash = "original"; denied = true;
  assert.match((await performVoiceAction(request, prepared, true)).speech, /stronger approval/);
  denied = false; hardLimit = true;
  assert.match((await performVoiceAction(request, prepared, true)).speech, /stronger approval/);
  hardLimit = false;
  assert.equal(posts, 0);
});
test("ambiguous POST failure retains an inspectable job and never retries the external action", async () => {
  postFails = true;
  const started = await performVoiceAction(request, prepared, true);
  assert.ok(started.job_id); assert.match(started.speech, /couldn't verify/); assert.equal(posts, 1);
  statusFails = true;
  const unknown = await voiceActionView(started.job_id!);
  assert.equal(unknown?.status, "running"); assert.equal(posts, 1); assert.equal(polls, 1);
  assert.doesNotMatch(JSON.stringify(unknown), /private provider/);
  statusFails = false; providerStatus = "completed";
  assert.equal((await voiceActionView(started.job_id!))?.status, "completed");
  assert.equal((await voiceActionView(started.job_id!))?.status, "completed");
  assert.equal(posts, 1); assert.equal(polls, 2);
  assert.equal(audits.filter(item => item.event === "action_outcome").length, 1);
});
