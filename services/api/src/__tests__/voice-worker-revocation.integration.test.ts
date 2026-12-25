import {test,mock} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir,chown,rm,writeFile,readFile} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

test("a real isolated worker stops on project revocation and preserves its workspace",{
 skip:process.env.SANDY_WORKER_DB_TEST!=="1",timeout:45000,
},async()=>{
 // Exercise Docker and the actual guard without invoking Codex or a model.
 mock.module("../lib/voice/job-policy.js",{namedExports:{cliCommand:()=>["node","-e","setInterval(()=>{},1000)","-"],parseCliEvent:()=>{}}});
 mock.module("../lib/websocket.js",{namedExports:{broadcastEvent:()=>{}}});
 const {default:pool,query}=await import("../lib/db.js");
 const {config}=await import("../lib/config/env.js");
 const {default:docker}=await import("../lib/docker.js");
 const {reserveVoiceJob,finishVoiceJob}=await import("../lib/voice/job-store.js");
 const {runVoiceCli}=await import("../lib/voice/job-runner.js");
 const {recordTrustGrant,revokeTrustRule}=await import("../lib/security/trust-rules.js");
 const id=randomUUID(),project=randomUUID(),slug="sandy-worker-fixture-"+id.slice(0,8),directory=join(config.WORKSPACE_DIR,"voice-jobs",id);
 let denyId:string|undefined,run:ReturnType<typeof runVoiceCli>|undefined;
 try {
  await query("INSERT INTO projects(id,name,slug,folder_path) VALUES($1,$2,$3,$4)",[project,"Synthetic worker revocation validation",slug,"/app/projects/"+slug]);
  await reserveVoiceJob({id,worker:"codex",text:"Synthetic guard check; no Codex or model invoked.",projectId:project,folderPath:"/app/projects/"+slug,source:"dashboard"});
  await query("UPDATE voice_cli_jobs SET status='running',workspace_path=$2 WHERE task_id=$1",[id,directory]);
  await mkdir(directory,{recursive:true});await writeFile(join(directory,"evidence.txt"),"Saved checkpoint retained.");await chown(directory,1000,1000);
  run=runVoiceCli({id,worker:"codex",directory,prompt:"Synthetic idle process only.",budget:0,timeoutSeconds:30,onLine:async()=>{}});
  // Attach a rejection handler immediately while waiting for Docker readiness.
  let failure:unknown;void run.catch(error=>{failure=error;});
  let ready=false;
  for(let attempt=0;attempt<80;attempt++){
    if(failure)throw failure;
    const info=await docker.getContainer("sandy-voice-"+id).inspect().catch(()=>null);
    if(info?.State.Running){assert.equal(info.HostConfig.Memory,1073741824);assert.ok(!info.HostConfig.Binds?.some(s=>s.includes("docker.sock")));ready=true;break;}
    await delay(200);
  }
  assert.equal(ready,true,"the harmless worker reached running");
  denyId=(await recordTrustGrant({scope:"project",dimension:"tool",pattern:"voice_cli_job",effect:"deny",context:{taskId:null,projectId:project}})).id;
  const result=await run;assert.equal(result.invoked,true);assert.match(result.blocked!,/permission rules/);
  await assert.rejects(docker.getContainer("sandy-voice-"+id).inspect(),error=>(error as {statusCode:number}).statusCode===404);
  assert.equal(await readFile(join(directory,"evidence.txt"),"utf8"),"Saved checkpoint retained.");
  await finishVoiceJob(id,result.result,result.blocked!,result.blocked!,result.invoked);
  const saved=await query<{status:string;summary:string}>("SELECT status,summary FROM voice_cli_jobs WHERE task_id=$1",[id]);
  assert.equal(saved.rows[0].status,"failed");assert.match(saved.rows[0].summary,/permission rules/);
 } finally {
  await docker.getContainer("sandy-voice-"+id).remove({force:true}).catch(()=>{});
  if(run)await run.catch(()=>{});
  if(denyId)await revokeTrustRule(denyId);
  await query("DELETE FROM tasks WHERE project_id=$1",[project]);await query("DELETE FROM projects WHERE id=$1",[project]);
  await rm(directory,{recursive:true,force:true});await pool.end();
 }
});
