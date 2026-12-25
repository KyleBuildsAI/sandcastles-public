// Explicit opt-in integration check against a disposable, idle voice-job ledger.
// Run only with SANDY_VOICE_JOBS_ENABLED=false and the limits documented below.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pool, { query } from "../lib/db.js";
import { config } from "../lib/config/env.js";
import { reserveVoiceJob, finishVoiceJob } from "../lib/voice/job-store.js";

const project = randomUUID(), ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
try {
  assert.equal(config.SANDY_VOICE_JOBS_ENABLED, false);
  assert.equal(config.SANDY_CLAUDE_MONTHLY_LIMIT_USD, 0.03);
  assert.equal(config.SANDY_CLAUDE_JOB_LIMIT_USD, 0.02);
  const existing = await query("SELECT 1 FROM voice_cli_jobs LIMIT 1");
  assert.equal(existing.rowCount, 0, "Run this integration check only on an empty voice-job ledger");
  await query("INSERT INTO projects(id,name,slug,folder_path) VALUES($1,$2,$3,$4)",
    [project,"Voice budget fixture "+project,"voice-budget-"+project.slice(0,8),"/app/projects/voice-budget-fixture"]);
  const enqueue = (id: string) => reserveVoiceJob({ id,worker: "claude",text: "Add a fixture README",
    projectId: project,source: "dashboard" });
  const outcomes = await Promise.allSettled(ids.slice(0,3).map(enqueue));
  const good = outcomes.flatMap((o,i) => o.status === "fulfilled" ? [ids[i]] : []);
  assert.equal(good.length,2);
  const total = await query<{ amount: string }>("SELECT SUM(reserved_usd) AS amount FROM voice_cli_jobs WHERE task_id=ANY($1::uuid[])",[ids]);
  assert.equal(Number(total.rows[0].amount),0.03);
  console.log("PASS: concurrent reservations stay within the monthly limit");
  await finishVoiceJob(good[0],{text:"Fixture",cost:0.003,usage:{input_tokens:10,output_tokens:5},failed:false},"Fixture",null,true);
  const cost = await query<{cost_usd:string}>("SELECT cost_usd FROM cost_log WHERE task_id=$1",[good[0]]);
  assert.equal(Number(cost.rows[0].cost_usd),0.003);
  await finishVoiceJob(good[0],{text:"Fixture",cost:0.003,usage:{},failed:false},"Fixture",null,true);
  assert.equal((await query("SELECT 1 FROM cost_log WHERE task_id=$1",[good[0]])).rowCount,1);
  console.log("PASS: Claude cost is recorded once in the dashboard cost ledger");
  await finishVoiceJob(good[1],{text:"",cost:null,usage:{},failed:true},"Interrupted","Interrupted",true);
  await assert.rejects(enqueue(ids[3]),/unverified usage/);
  console.log("PASS: missing final usage blocks further Claude jobs");
} finally {
  await query("DELETE FROM cost_log WHERE task_id=ANY($1::uuid[])",[ids]);
  await query("DELETE FROM tasks WHERE id=ANY($1::uuid[])",[ids]);
  await query("DELETE FROM projects WHERE id=$1",[project]);
  await pool.end();
}
