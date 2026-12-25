import {test,mock} from "node:test";import assert from "node:assert/strict";
const parent="12345678-1234-4234-a234-123456789012",child="22345678-1234-4234-a234-123456789012";
let job:any={task_id:parent,worker:"codex",status:"running",project_id:"p",project_name:"Display name",folder_path:"/projects/demo",session_id:"session",input_message:"Add a README.",workspace_path:"/workspace/voice-jobs/"+parent};
let absent=false;let prior:any=null,denied=false,removed=0,queued=0,reserved:any=null,finished=0;let labels:any={"sandcastles.component":"voice-cli-job","sandcastles.job-id":parent};let trustCall:any;
mock.module("../lib/db.js",{namedExports:{query:async()=>({rows:[{slug:"demo-slug"}],rowCount:1})}});
mock.module("../lib/docker.js",{defaultExport:{getContainer:()=>({inspect:async()=>{if(absent)throw {statusCode:404};return {Config:{Labels:labels}};},remove:async()=>{removed++;}})}});
mock.module("../lib/queue.js",{namedExports:{voiceJobQueue:{add:async()=>{queued++;}}}});
mock.module("../lib/security/trust-rules.js",{namedExports:{checkTrust:async(call:any)=>{trustCall=call;return {decision:denied?"deny":"allow"};}}});
mock.module("../lib/voice/developer-settings.js",{namedExports:{getDeveloperSettings:async()=>({jobs_enabled:true})}});
mock.module("../lib/voice/job-runner.js",{namedExports:{cliIsLoggedIn:async()=>true}});
mock.module("../lib/voice/audit.js",{namedExports:{auditVoice:async()=>{}}});
mock.module("../lib/voice/job-store.js",{namedExports:{getVoiceJob:async(id:string)=>id===parent?job:prior,finishVoiceJob:async()=>{finished++;},reserveVoiceJob:async(d:any)=>{reserved=d;},voiceJobView:async(id:string)=>({job_id:id,status:"queued"}),appendJobLog:async()=>{}}});
const {controlVoiceJob}=await import("../lib/voice/job-control.js");
test("stop targets only an owned Sandy worker and reports unverified termination honestly",async()=>{
 const result=await controlVoiceJob({operation:"stop",job_id:parent});assert.equal(result.process_stopped,true);assert.equal(removed,1);assert.equal(finished,1);
 labels={"sandcastles.component":"other","sandcastles.job-id":parent};const mismatch=await controlVoiceJob({operation:"stop",job_id:parent});assert.equal(mismatch.process_stopped,false);assert.equal(removed,1);
 job={...job,status:"failed"};labels={"sandcastles.component":"voice-cli-job","sandcastles.job-id":parent};await controlVoiceJob({operation:"stop",job_id:parent});assert.equal(removed,2);
});
test("continuation rechecks trust with the project slug, uses a saved parent, and deduplicates request IDs",async()=>{
 job={...job,status:"failed"};const body={operation:"continue",job_id:parent,request_id:child,instruction:"Finish the remaining tests."};
 await assert.rejects(controlVoiceJob(body),/previous job process/);absent=true;denied=true;await assert.rejects(controlVoiceJob(body),/permission rules/);assert.equal(queued,0);
 denied=false;await controlVoiceJob(body);assert.equal(trustCall.source,"demo-slug");assert.equal(reserved.resumeFromJob,parent);assert.equal(reserved.folderPath,"/projects/demo");assert.equal(queued,1);
 prior={...reserved,task_id:child,resume_from_job:parent,input_message:reserved.text};await controlVoiceJob(body);assert.equal(queued,1);
 await assert.rejects(controlVoiceJob({...body,instruction:"Different instruction"}),/different work/);
 job={...job,worker:"claude"};await assert.rejects(controlVoiceJob(body),/Codex jobs only/);
});
