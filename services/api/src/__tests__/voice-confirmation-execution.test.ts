import { test, mock } from "node:test";
import assert from "node:assert/strict";
let issued = 0, jobs = 0, actionsRun = 0, jobsEnabled = true;
let recorded: { request: unknown; decision: unknown; prepared: unknown } | undefined;
let approvedRecord: Record<string, unknown>;
mock.module("../lib/voice/developer-settings.js", { namedExports: { getDeveloperSettings: async () => ({ jobs_enabled: jobsEnabled }) } });
mock.module("../lib/voice/jobs.js", { namedExports: {
  freezeVoiceJob: async () => ({ project_id: "project", folder_path: "/project", worker: "codex" }),
  dispatchVoiceJob: async (_request: unknown, _decision: unknown, approved: unknown) => { jobs++; return { speech: "Started.", job_id: approved ? "approved-job" : "job" }; },
} });
class ConfirmationError extends Error {}
mock.module("../lib/voice/confirmations.js", { namedExports: {
  ConfirmationError,
  issueConfirmation: async (request: unknown, decision: unknown, prepared: unknown) => {
    issued++; recorded = structuredClone({ request, decision, prepared });
    return { speech: "Confirm.", needs_confirmation: true, confirm_token: "token" };
  },
  consumeConfirmation: async () => approvedRecord,
} });
const manifest = { name: "example_action", description: "Run an example action", read_only: false, requires_confirmation: true,
  args_schema: { type: "object" as const, properties: {}, required: [], additionalProperties: false as const } };
mock.module("../lib/voice/action-provider.js", { namedExports: {
  listActions: async () => [manifest], validateActionArgs: (_action: unknown, args: unknown) => args, manifestHash: () => "hash",
} });
mock.module("../lib/voice/actions.js", { namedExports: { performVoiceAction: async (_request: unknown, _prepared: unknown, confirmed: boolean) => {
  actionsRun++; assert.equal(confirmed, true); return { speech: "Started.", job_id: "action" };
} } });
mock.module("../lib/voice/audit.js", { namedExports: { auditVoice: async () => {} } });
const { executeVoiceDecision, confirmVoiceTurn, spokenConfirmation } = await import("../lib/voice/execute-decision.js");
const request = { text: "Run the example action", source: "dashboard" as const, session_id: "session" };
const decision = { intent: "action" as const, target_project: null, worker: "codex" as const, prompt: "", risk_level: "low" as const,
  speech: "Action.", action: { name: "example_action", args: {} } };
test("side-effecting action creates only a confirmation until explicitly approved", async () => {
  const pending = await executeVoiceDecision(request, decision);
  assert.equal(pending.needs_confirmation, true); assert.equal(issued, 1); assert.equal(actionsRun, 0);
  approvedRecord = { id: "id", ...recorded };
  const result = await confirmVoiceTurn({ approve: true, source: request.source, session_id: request.session_id });
  assert.equal(result.job_id, "action"); assert.equal(actionsRun, 1);
});
test("decline performs no action or coding work", async () => {
  const before = [actionsRun, jobs];
  const result = await confirmVoiceTurn({ approve: false, source: request.source, session_id: request.session_id });
  assert.match(result.speech, /Cancelled/); assert.deepEqual([actionsRun, jobs], before);
});
test("risky coding request freezes project and worker before approval", async () => {
  const coding = { ...decision, intent: "job" as const, target_project: "demo", prompt: "Change a file", risk_level: "high" as const, action: null };
  const pending = await executeVoiceDecision(request, coding);
  assert.equal(pending.needs_confirmation, true); assert.equal(jobs, 0);
  assert.deepEqual((recorded!.prepared as { job: unknown }).job, { project_id: "project", folder_path: "/project", worker: "codex" });
  approvedRecord = { id: "id", ...recorded };
  assert.equal((await confirmVoiceTurn({ approve: true, source: request.source, session_id: request.session_id })).job_id, "approved-job");
  jobsEnabled = false;
  assert.match((await executeVoiceDecision(request, coding)).speech, /can't start/);
});
test("spoken confirmation matching is exact and cannot absorb a second instruction", () => {
  assert.equal(spokenConfirmation("Yes, confirm."), true);
  assert.equal(spokenConfirmation("No, cancel!"), false);
  assert.equal(spokenConfirmation("cancel confirmation"), false);
  for (const text of ["yes", "yes, confirm and delete everything", "I said yes confirm", "confirm"]) assert.equal(spokenConfirmation(text), null);
});
