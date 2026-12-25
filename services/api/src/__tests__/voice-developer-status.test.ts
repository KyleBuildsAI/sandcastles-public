import { test, mock } from "node:test";
import assert from "node:assert/strict";
let failed = false, paused = false;
mock.module("../lib/config/env.js", { namedExports: { config: { SANDY_CLAUDE_MONTHLY_LIMIT_USD: 0 } } });
mock.module("../lib/db.js", { namedExports: {
  testConnection: async () => {},
  query: async (sql: string) => {
    if (sql.includes("model_registry")) return { rows: [{ id: "uuid", name: "local-one", provider: "lm_studio", privacy_tier: "local", enabled: true }] };
    if (sql.includes("FROM projects WHERE")) return { rows: [{ id: "p", name: "Demo", slug: "demo" }] };
    if (sql.includes("FROM log_entries")) return { rows: [
      { timestamp: "now", level: "info", component: "voice-orchestrator", message: "Voice turn routed" },
      { timestamp: "now", level: "error", component: "voice-orchestrator", message: "Unexpected provider error with private authentication material" },
    ] };
    if (sql.includes("AS router_usd")) {
      if (failed) throw new Error("private database location");
      return { rows: [{ router_usd: "0.01", claude_worker_usd: "0.02" }] };
    }
    if (sql.includes("FROM voice_cli_jobs j")) return { rows: [{ job_id: "j", status: "completed", worker: "codex", project: "Demo", summary: "secret=private-value", created_at: "now", cost_usd: "0" }] };
    if (sql.includes("FROM voice_confirmations") || sql.includes("FROM voice_audit")) return { rows: [] };
    throw new Error("Unexpected query");
  },
} });
mock.module("../lib/redis.js", { namedExports: { testConnection: async () => { if (failed) throw new Error("private redis location"); } } });
mock.module("../lib/queue.js", { namedExports: { voiceJobQueue: {
  isPaused: async () => { if (failed) throw new Error("redis down"); return paused; },
  getJobCounts: async () => ({ waiting: paused ? 0 : 2, paused: paused ? 2 : 0, active: 1, completed: 9, failed: 3 }),
  getGlobalConcurrency: async () => 2,
  pause: async () => { paused = true; }, resume: async () => { paused = false; },
} } });
mock.module("../lib/voice/job-runner.js", { namedExports: { cliIsLoggedIn: async (id: string) => id === "codex" } });
mock.module("../lib/voice/developer-settings.js", { namedExports: { getDeveloperSettings: async () => ({ router_model: "local-one", jobs_enabled: true, job_timeout_seconds: 1800, job_concurrency: 2 }) } });
const { developerStatus, setDeveloperQueue, sanitizeDeveloperText } = await import("../lib/voice/developer-status.js");
test("status projects safe records and distinguishes Codex allowance from API costs", async () => {
  const status = await developerStatus();
  assert.equal(status.models[0].is_local, true);
  assert.deepEqual(status.queue.counts, { waiting: 2, active: 1, completed: 9, failed: 3 });
  assert.equal(status.workers.find(w => w.id === "codex")?.authenticated, true);
  assert.equal(status.workers.find(w => w.id === "claude")?.enabled, false);
  assert.equal(status.costs.total_usd, 0.03);
  assert.equal(status.events[0].message, "Voice turn routed");
  assert.equal(status.events[1].message, "Sandy reported an operational issue.");
  assert.doesNotMatch(JSON.stringify(status), /private/);
  assert.equal(status.jobs[0].cost_usd, 0);
});
test("failed status sections report unavailable rather than fabricated zeros", async () => {
  failed = true;
  const status = await developerStatus();
  assert.deepEqual(status.health, { database: "ok", redis: "error" });
  assert.equal(status.queue.counts, null);
  assert.equal(status.costs.total_usd, null);
  assert.ok(status.unavailable?.includes("costs"));
  assert.ok(status.unavailable?.includes("queue"));
  assert.equal(status.projects.length, 1);
  assert.doesNotMatch(JSON.stringify(status), /private database|private redis/);
  failed = false;
});
test("queue pause and resume return measured state without draining active jobs", async () => {
  const held = await setDeveloperQueue(true);
  assert.equal(held.paused, true);
  assert.equal(held.counts.active, 1);
  assert.equal(held.counts.waiting, 2);
  const resumed = await setDeveloperQueue(false);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.counts.waiting, 2);
});
test("summary sanitizer redacts common credentials", () => {
  for (const secret of ["Bearer abcdef", "password=do-not-print", "sk-" + "a".repeat(32), "eyJ" + "a".repeat(30) + ".bbb.ccc", "z".repeat(80)]) {
    assert.equal(sanitizeDeveloperText(secret), "[redacted]");
  }
});
