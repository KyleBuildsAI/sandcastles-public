import { test, mock } from "node:test";
import assert from "node:assert/strict";

let hardLimit = false;
let deny = false, loggedIn = true, projects: Array<Record<string, unknown>> = [];
const reservations: Array<Record<string, unknown>> = [];
let runningRecord: Record<string, unknown> | null = null;
let capturedRun: Record<string, unknown> | null = null;
const worker = { concurrency: 2, on: () => {} };
let globalConcurrency = 2;
const queued: Array<unknown> = [];
let jobsEnabled = true;
mock.module("../lib/voice/developer-settings.js", { namedExports: {
  getDeveloperSettings: async () => ({ jobs_enabled: jobsEnabled, job_timeout_seconds: 77, job_concurrency: 2 }),
} });
const config = { SANDY_VOICE_JOBS_ENABLED: true, SANDY_CLAUDE_MONTHLY_LIMIT_USD: 2,
  SANDY_VOICE_PROJECT_WORKERS: '{"demo":"claude"}' };
mock.module("../lib/config/env.js", { namedExports: { config } });
mock.module("../lib/db.js", { namedExports: { query: async (sql: string) => ({ rows: sql.includes("FROM projects") ? projects : [], rowCount: 1 }) } });
mock.module("../lib/queue.js", { namedExports: {
  voiceJobQueue: { add: async (...args: unknown[]) => { queued.push(args); }, setGlobalConcurrency: async (value: number) => { globalConcurrency = value; } },
  createVoiceWorker: () => worker,
} });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: async () => {} } });
mock.module("../lib/security/trust-rules.js", { namedExports: { checkTrust: async () => ({ decision: deny ? "deny" : "ask", hardLimitTier: hardLimit ? 3 : undefined }) } });
mock.module("../lib/voice/job-workspace.js", { namedExports: { snapshotJobWorkspace: async () => "/job" } });
mock.module("../lib/voice/job-runner.js", { namedExports: { runVoiceCli: async (args: Record<string, unknown>) => { capturedRun = args; return { exitCode: 0, invoked: true, result: { text: "Done.", cost: 0, usage: {}, failed: false } }; }, cliIsLoggedIn: async () => loggedIn } });
mock.module("../lib/voice/job-store.js", { namedExports: {
  reserveVoiceJob: async (args: Record<string, unknown>) => { reservations.push(args); return { budget: 1, warning: false }; },
  getVoiceJob: async () => runningRecord, appendJobLog: async () => {}, finishVoiceJob: async () => {}, broadcastJob: () => {},
} });
mock.module("../lib/docker.js", { defaultExport: { listContainers: async () => [] } });
mock.module("../lib/voice/job-guard.js", { namedExports: { createVoiceJobGuard: () => async () => { if (!jobsEnabled || deny) throw new Error("Blocked"); }, VoiceJobGuardError: class extends Error {} } });
const { dispatchVoiceJob, startVoiceJobWorker, setVoiceJobConcurrency, processVoiceJob, freezeVoiceJob } = await import("../lib/voice/jobs.js");
const decision = { intent: "job" as const, target_project: "demo", worker: "codex" as const,
  prompt: "Add a README", risk_level: "low" as const, speech: "A README." };
const request = { text: "Add a README to demo", source: "iphone" as const };

test("dispatch only queues a safe, identified, authenticated project request", async () => {
  let result = await dispatchVoiceJob(request, decision);
  assert.match(result.speech, /exact name/); assert.equal(queued.length,0);
  projects = [{ id: "project-fixture",slug: "demo",name: "Demo",folder_path: "/app/projects/demo" }];
  result = await dispatchVoiceJob({ ...request, text: "Delete demo" }, decision);
  assert.match(result.speech, /confirmation/); assert.equal(queued.length,0);
  deny = true;
  result = await dispatchVoiceJob(request, decision);
  assert.match(result.speech, /permission rules/); assert.equal(queued.length,0);
  deny = false; loggedIn = false;
  result = await dispatchVoiceJob(request, decision);
  assert.match(result.speech, /sign-in/); assert.equal(queued.length,0);
  loggedIn = true; config.SANDY_CLAUDE_MONTHLY_LIMIT_USD = 0;
  result = await dispatchVoiceJob(request, decision);
  assert.match(result.speech, /monthly spending limit/); assert.equal(queued.length,0);
  config.SANDY_CLAUDE_MONTHLY_LIMIT_USD = 2;
  result = await dispatchVoiceJob(request, decision);
  assert.match(result.job_id!, /^[a-f0-9-]{36}$/);
  assert.equal(reservations[0].worker, "claude");
  assert.equal(queued.length,1);
  await dispatchVoiceJob({ ...request, text: "Use Codex to add a README to demo" }, decision);
  assert.equal(reservations[1].worker, "codex");
  assert.equal(queued.length,2);
});


test("runtime jobs switch blocks new work even when startup environment is enabled", async () => {
  jobsEnabled = false;
  const before = queued.length;
  const result = await dispatchVoiceJob(request, decision);
  assert.match(result.speech, /not enabled/);
  assert.equal(queued.length, before);
  jobsEnabled = true;
});

test("concurrency changes both the current worker and the BullMQ global cap", async () => {
  await startVoiceJobWorker();
  await setVoiceJobConcurrency(4);
  assert.equal(worker.concurrency, 4);
  assert.equal(globalConcurrency, 4);
  await assert.rejects(setVoiceJobConcurrency(0), /Invalid/);
  assert.equal(globalConcurrency, 4);
});
test("new worker launches receive the runtime timeout without altering worker identity", async () => {
  runningRecord = { task_id: "job", status: "queued", worker: "codex", folder_path: "/app/projects/demo", input_message: "Add README", reserved_usd: "0" };
  await processVoiceJob({ data: { taskId: "job" } } as Parameters<typeof processVoiceJob>[0]);
  assert.equal((capturedRun as Record<string, unknown> | null)?.timeoutSeconds, 77);
  assert.equal((capturedRun as Record<string, unknown> | null)?.worker, "codex");
  runningRecord = null;
});

test("confirmation freezes worker selection but cannot bypass trust denial or Tier 3", async () => {
  const frozen = await freezeVoiceJob({ ...request, text: "Use Codex for demo" }, decision);
  assert.equal(frozen?.worker, "codex");
  assert.equal(frozen?.project_id, "project-fixture");
  const before = queued.length;
  hardLimit = true;
  assert.match((await dispatchVoiceJob(request, decision, frozen!)).speech, /permission rules/);
  assert.equal(queued.length, before);
  hardLimit = false; deny = true;
  assert.match((await dispatchVoiceJob(request, decision, frozen!)).speech, /permission rules/);
  assert.equal(queued.length, before);
  deny = false;
  await dispatchVoiceJob(request, decision, frozen!);
  assert.equal(reservations.at(-1)?.worker, "codex");
});
