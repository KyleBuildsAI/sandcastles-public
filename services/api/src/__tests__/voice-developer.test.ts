import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";

mock.module("../lib/voice/persistent-memory.js",{namedExports:{memoryStatus:async()=>({core:{entries:[]},facts:[]}),updateMemory:async()=>({success:true})}});
const initial = { router_model: "haiku", jobs_enabled: true, job_timeout_seconds: 1800, job_concurrency: 2 };
let prefs: Record<string, unknown> = { theme: "dark", sandy_voice: "azelma" };
let transaction: Record<string, unknown> | null = null;
let releases = 0;
const enabledModels = new Map([["haiku", "cloud"], ["local-model", "local"]]);
async function query(sql: string, values?: unknown[]) {
  if (sql === "BEGIN") { transaction = structuredClone(prefs); return { rows: [], rowCount: 0 }; }
  if (sql === "COMMIT") { transaction = null; return { rows: [], rowCount: 0 }; }
  if (sql === "ROLLBACK") { if (transaction) prefs = transaction; transaction = null; return { rows: [], rowCount: 0 }; }
  if (sql.includes("FROM user_preferences")) return { rows: [{ settings: prefs.sandy_developer }], rowCount: 1 };
  if (sql.startsWith("INSERT INTO user_preferences")) return { rows: [], rowCount: 0 };
  if (sql.includes("FROM model_registry")) {
    const name = String(values?.[0]);
    return { rows: enabledModels.has(name) ? [{ name, privacy_tier: enabledModels.get(name) }] : [], rowCount: enabledModels.has(name) ? 1 : 0 };
  }
  if (sql.startsWith("UPDATE user_preferences")) {
    assert.match(sql, /jsonb_set/);
    prefs.sandy_developer = JSON.parse(String(values?.[0]));
    return { rows: [], rowCount: 1 };
  }
  throw new Error("Unexpected test SQL");
}
mock.module("../lib/config/env.js", { namedExports: { config: {
  SANDY_VOICE_ROUTER_MODEL: initial.router_model, SANDY_VOICE_JOBS_ENABLED: true,
  SANDY_VOICE_JOB_TIMEOUT_SECONDS: 1800, SANDY_VOICE_JOB_CONCURRENCY: 2,
} } });
mock.module("../lib/db.js", { defaultExport: { connect: async () => ({ query, release: () => { releases++; } }) }, namedExports: { query } });
mock.module("../lib/voice/developer-status.js", { namedExports: { developerStatus: async () => ({}), setDeveloperQueue: async () => ({}) } });
mock.module("../lib/voice/jobs.js", { namedExports: { setVoiceJobConcurrency: async () => {} } });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: async () => {} } });
const { getDeveloperSettings, saveDeveloperSettings, getDeveloperRouting, parseDeveloperPatch, DeveloperInputError } = await import("../lib/voice/developer-settings.js");
mock.module("../lib/voice/job-control.js",{namedExports:{controlVoiceJob:async()=>({job:{}})}});
mock.module("../lib/browser-agent/sandy-computer.js",{namedExports:{computerStatus:async()=>({configured:false}),computerOperation:async()=>({configured:false})}});
mock.module("../lib/voice/job-plans.js",{namedExports:{projectPlans:async()=>({plans:[]}),controlProjectPlan:async()=>({plans:[]})}});
const { createVoiceDeveloperRouter } = await import("../routes/voice-developer.js");

test("runtime settings persist without overwriting unrelated dashboard preferences", async () => {
  prefs = { theme: "dark", sandy_voice: "azelma" };
  assert.deepEqual(await getDeveloperSettings(), initial);
  const applied: number[] = [];
  const settings = await saveDeveloperSettings({ job_concurrency: 3, router_model: "local-model" }, async next => { applied.push(next.job_concurrency); });
  assert.equal(settings.job_concurrency, 3);
  assert.equal(prefs.theme, "dark");
  assert.equal(prefs.sandy_voice, "azelma");
  assert.deepEqual(await getDeveloperSettings(), settings);
  assert.deepEqual(await getDeveloperRouting(), { model: "local-model", privacy: "required" });
  assert.deepEqual(applied, [3]);
  assert.equal(transaction, null);
  assert.ok(releases > 0);
});
test("unknown model, disabled model and unsupported spending changes are rejected", async () => {
  const before = structuredClone(prefs);
  for (const value of [{ router_model: "missing" }, { router_model: "disabled-model" }]) {
    await assert.rejects(saveDeveloperSettings(value), DeveloperInputError);
    assert.deepEqual(prefs, before);
  }
  for (const value of [{}, { job_concurrency: 9 }, { job_timeout_seconds: 0 }, { job_timeout_seconds: 10.5 },
    { jobs_enabled: "true" }, { claude_monthly_limit_usd: 1000 }, { router_model: "haiku", token: "x" }]) {
    assert.throws(() => parseDeveloperPatch(value), DeveloperInputError);
  }
});
test("failed queue concurrency update rolls back saved settings and restores previous runtime", async () => {
  const before = structuredClone(prefs);
  const applied: number[] = [];
  await assert.rejects(saveDeveloperSettings({ job_concurrency: 7 }, async next => {
    applied.push(next.job_concurrency);
    if (next.job_concurrency === 7) throw new Error("Redis unavailable");
  }), /Redis unavailable/);
  assert.deepEqual(prefs, before);
  assert.deepEqual(applied, [7, 3]);
});
test("invalid stored settings and removed model fail closed instead of selecting paid fallback", async () => {
  const before = structuredClone(prefs);
  prefs.sandy_developer = { ...initial, job_concurrency: 0 };
  await assert.rejects(getDeveloperSettings(), /invalid/);
  prefs.sandy_developer = { ...initial, router_model: "missing" };
  await assert.rejects(getDeveloperRouting(), /unavailable/);
  prefs = before;
});
test("developer HTTP requires distinct control bearer and guards mutation bodies", async t => {
  const control = "control-" + "x".repeat(40), voice = "voice-" + "y".repeat(40);
  let token: string | undefined = control;
  let paused = false, statusReads = 0, saves = 0;
  const app = express(); app.use(express.json());
  app.use("/api/voice/developer", createVoiceDeveloperRouter({
    getToken: () => token, getVoiceToken: () => voice,
    status: async () => { statusReads++; return { settings: initial }; },
    save: async body => { saves++; return saveDeveloperSettings(body); },
    queue: async value => { paused = value; return { paused, counts: { waiting: 1, active: 1, completed: 0, failed: 0 }, concurrency: 3 }; },
  }));
  const server = app.listen(0, "localhost"); await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(e => e ? reject(e) : resolve()); }));
  const base = "http://localhost:" + (server.address() as AddressInfo).port + "/api/voice/developer";
  async function call(path: string, method = "GET", body?: unknown, auth: string | null = control) {
    return fetch(base + path, { method, headers: { "Content-Type": "application/json", ...(auth ? { Authorization: "Bearer " + auth } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  for (const bad of [null, voice, "wrong"]) {
    const r = await call("/status", "GET", undefined, bad);
    assert.equal(r.status, 401); await r.text();
  }
  token = undefined;
  assert.equal((await call("/status")).status, 503);
  token = voice;
  assert.equal((await call("/status", "GET", undefined, voice)).status, 503);
  token = control;
  assert.equal(statusReads, 0);
  const r = await call("/status");
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store"); await r.text();
  assert.equal(statusReads, 1);
  for (const body of [{ paused: "true" }, { paused: true, drain: true }, {}]) {
    const bad = await call("/queue", "POST", body);
    assert.equal(bad.status, 400); await bad.text();
  }
  const pause = await call("/queue", "POST", { paused: true });
  assert.equal(pause.status, 200); assert.equal((await pause.json() as { queue: { paused: boolean } }).queue.paused, true);
  const badSettings = await call("/settings", "POST", { jobs_enabled: "no" });
  assert.equal(badSettings.status, 400); await badSettings.text();
  const good = await call("/settings", "POST", { jobs_enabled: false });
  assert.equal(good.status, 200);
  assert.equal((await good.json() as { settings: { jobs_enabled: boolean } }).settings.jobs_enabled, false);
  assert.equal(saves, 2);
});


test("conversation and memory review use the dedicated control credential",async()=>{
 const app=express();app.use(express.json());app.use(createVoiceDeveloperRouter({getToken:()=>"control-token",getVoiceToken:()=>"voice-token",status:async()=>({}),save:async()=>initial,queue:async()=>({}),history:async()=>({sessions:[],events:[]})}));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");
 const url="http://127.0.0.1:"+(server.address() as AddressInfo).port;
 try{
  for(const path of ["/memory","/conversations"]){assert.equal((await fetch(url+path)).status,401);assert.equal((await fetch(url+path,{headers:{Authorization:"Bearer voice-token"}})).status,401);assert.equal((await fetch(url+path,{headers:{Authorization:"Bearer control-token"}})).status,200);}
  assert.equal((await fetch(url+"/conversations?offset=-1",{headers:{Authorization:"Bearer control-token"}})).status,400);
  assert.equal((await fetch(url+"/conversations?owner_only=2",{headers:{Authorization:"Bearer control-token"}})).status,400);
  assert.equal((await fetch(url+"/conversations?owner_only=1&offset=100",{headers:{Authorization:"Bearer control-token"}})).status,200);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
