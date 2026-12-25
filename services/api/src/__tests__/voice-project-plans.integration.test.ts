import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Explicit opt-in: real DB, ephemeral diagnostic records; no CLI/model/network
// job is invoked. Queue and login are seams, all plan transactions are real.
test("durable stages serialize starts, retain failed attempts, recheck revocation and survive reload",{
 skip:process.env.SANDY_PLAN_DB_TEST!=="1",timeout:30000,
},async()=>{
 const enqueues:string[]=[];
 mock.module("../lib/queue.js",{namedExports:{voiceJobQueue:{add:async(_n:string,d:{taskId:string})=>{if(!enqueues.includes(d.taskId))enqueues.push(d.taskId);}}}});
 mock.module("../lib/voice/job-runner.js",{namedExports:{cliIsLoggedIn:async()=>true}});
 mock.module("../lib/websocket.js",{namedExports:{broadcastEvent:()=>{}}});
 const {default:pool,query}=await import("../lib/db.js");
 const {reserveVoiceJob,getVoiceJob}=await import("../lib/voice/job-store.js");
 const {controlProjectPlan,projectPlans}=await import("../lib/voice/job-plans.js");
 const {createVoiceJobGuard}=await import("../lib/voice/job-guard.js");
 const {recordTrustGrant,revokeTrustRule}=await import("../lib/security/trust-rules.js");
 const project=randomUUID(),root=randomUUID(),plan=randomUUID(),first=randomUUID(),second=randomUUID(),retry=randomUUID();
 const slug="sandy-stage-fixture-"+project.slice(0,8);
 let denyId:string|undefined;
 try{
  await query("INSERT INTO projects(id,name,slug,folder_path) VALUES($1,$2,$3,$4)",[project,"Synthetic stage guard validation",slug,"/app/projects/"+slug]);
  await reserveVoiceJob({id:root,worker:"codex",text:"Synthetic saved workspace; no CLI invoked.",projectId:project,folderPath:"/app/projects/"+slug,source:"dashboard"});
  await query("UPDATE voice_cli_jobs SET status='completed',workspace_path=$2 WHERE task_id=$1",[root,"/workspace/voice-jobs/"+root]);
  const create={operation:"create",plan_id:plan,job_id:root,title:"Synthetic stage validation",stages:[{instruction:"Add a usage example.",done_when:"The example is saved."},{instruction:"Check the example.",done_when:"Validation evidence is reported."}]};
  await controlProjectPlan(create);await controlProjectPlan(create);assert.equal(enqueues.length,0);
  await assert.rejects(controlProjectPlan({...create,title:"Changed"}),/different work/);
  const start={operation:"start",plan_id:plan,stage_index:0,request_id:first};
  const concurrent=await Promise.allSettled([controlProjectPlan(start),controlProjectPlan({...start,request_id:second})]);
  assert.equal(concurrent.filter(v=>v.status==="fulfilled").length,1);
  const winner=concurrent[0].status==="fulfilled"?first:second;
  const winnerStart={...start,request_id:winner};await controlProjectPlan(winnerStart);assert.equal(enqueues.length,1);
  await assert.rejects(controlProjectPlan({...winnerStart,instruction:"Changed guidance"}),/different stage/);
  await assert.rejects(controlProjectPlan({...start,stage_index:1,request_id:randomUUID()}),/plan changed/);
  const saved=await getVoiceJob(winner);assert.equal(saved?.resume_from_job,root);assert.equal(saved?.worker,"codex");
  await query("UPDATE voice_cli_jobs SET status='running' WHERE task_id=$1",[winner]);
  const guard=createVoiceJobGuard(winner);await guard(true);
  const rule=await recordTrustGrant({scope:"project",dimension:"tool",pattern:"voice_cli_job",effect:"deny",context:{taskId:null,projectId:project}});denyId=rule.id;
  await assert.rejects(guard(),/permission rules/);
  const audit=await query("SELECT 1 FROM trust_audit_log WHERE task_id=$1 AND event_type='use'",[winner]);assert.ok(audit.rowCount);
  await query("UPDATE voice_cli_jobs SET status='failed',workspace_path=$2 WHERE task_id=$1",[winner,"/workspace/voice-jobs/"+winner]);
  await assert.rejects(controlProjectPlan({operation:"retry",plan_id:plan,stage_index:0,request_id:retry}),/permission rules/);
  await revokeTrustRule(denyId);denyId=undefined;
  await controlProjectPlan({operation:"retry",plan_id:plan,stage_index:0,request_id:retry,instruction:"Inspect the saved result first."});
  assert.equal((await getVoiceJob(retry))?.resume_from_job,winner);
  await query("UPDATE voice_cli_jobs SET status='completed',workspace_path=$2 WHERE task_id=$1",[retry,"/workspace/voice-jobs/"+retry]);
  const reloaded=(await projectPlans()).plans.find(p=>p.id===plan)!;assert.equal(reloaded.next_stage,1);assert.equal(reloaded.runs.length,2);
  const last=randomUUID();await controlProjectPlan({operation:"start",plan_id:plan,stage_index:1,request_id:last});
  assert.equal((await getVoiceJob(last))?.resume_from_job,retry);
  assert.equal(enqueues.length,3,"only explicit stage starts queue work");
  await query("UPDATE projects SET archived=true WHERE id=$1",[project]);
  await query("UPDATE voice_cli_jobs SET status='running' WHERE task_id=$1",[last]);
  await assert.rejects(createVoiceJobGuard(last)(true),/archived/);
 }finally{
  if(denyId)await revokeTrustRule(denyId);
  await query("DELETE FROM voice_project_stage_runs WHERE plan_id=$1",[plan]);
  await query("DELETE FROM voice_project_plans WHERE id=$1",[plan]);
  await query("DELETE FROM tasks WHERE project_id=$1",[project]);
  await query("DELETE FROM projects WHERE id=$1",[project]);
  await pool.end();
 }
});
