import {SandyControlError} from "./control-errors.js";
import {z} from "zod";
import {query} from "../db.js";
import docker from "../docker.js";
import {voiceJobQueue} from "../queue.js";
import {checkTrust} from "../security/trust-rules.js";
import {getDeveloperSettings} from "./developer-settings.js";
import {getVoiceJob,finishVoiceJob,reserveVoiceJob,voiceJobView,appendJobLog} from "./job-store.js";
import {cliIsLoggedIn} from "./job-runner.js";
import {auditVoice} from "./audit.js";
const Input=z.discriminatedUnion("operation",[
 z.object({operation:z.literal("stop"),job_id:z.string().uuid()}).strict(),
 z.object({operation:z.literal("continue"),job_id:z.string().uuid(),request_id:z.string().uuid(),instruction:z.string().trim().min(3).max(1500)}).strict(),
]);
export async function controlVoiceJob(body:unknown){
 const input=Input.parse(body),record=await getVoiceJob(input.job_id);if(!record)throw new SandyControlError("Choose an existing Sandy coding job");
 if(input.operation==="stop"){
  if(["queued","running"].includes(record.status))await finishVoiceJob(record.task_id,{text:"",cost:null,usage:{},failed:true},"Stopped by you. The saved workspace and output are available for continuation.","Stopped by owner",record.status==="running"||record.worker==="claude");
  let stopped=false;
  try{
   const container=docker.getContainer("sandy-voice-"+record.task_id),info=await container.inspect();
   if(info.Config.Labels?.["sandcastles.component"]!=="voice-cli-job"||info.Config.Labels?.["sandcastles.job-id"]!==record.task_id)throw new SandyControlError("Container ownership mismatch");
   await container.remove({force:true});stopped=true;
  }catch(e){if((e as {statusCode?:number}).statusCode===404)stopped=true;}
  await auditVoice("job_stop_requested",{source:"dashboard",session_id:record.session_id??undefined},stopped?"Stopped the coding job and retained its workspace.":"Stop was recorded but process termination could not be verified.",{job_id:record.task_id,process_stopped:stopped},stopped?"stopped":"unverified");
  return {job:await voiceJobView(record.task_id),process_stopped:stopped};
 }
 if(record.worker!=="codex")throw new SandyControlError("Continuation currently supports Codex jobs only");
 if(!["failed","completed"].includes(record.status)||!record.workspace_path)throw new SandyControlError("Wait for this job to finish and save its workspace first");
 const previous=await docker.getContainer("sandy-voice-"+record.task_id).inspect().then(()=>true,e=>{if((e as {statusCode?:number}).statusCode===404)return false;throw new SandyControlError("Cannot verify the previous job is stopped");});
 if(previous)throw new SandyControlError("The previous job process is still present. Stop it before continuing.");
 const settings=await getDeveloperSettings();if(!settings.jobs_enabled)throw new SandyControlError("Coding jobs are disabled");
 const project=await query<{slug:string}>("SELECT slug FROM projects WHERE id=$1 AND NOT archived AND folder_path=$2",[record.project_id,record.folder_path]);if(!project.rowCount)throw new SandyControlError("The original project changed; review it before continuing");
 const prompt=("Continue from the saved workspace of Sandy job "+record.task_id+". This is a new isolated invocation, not an automatic retry. Preserve prior work, inspect what exists and verify before doing more.\nOriginal request:\n"+record.input_message.slice(0,4000)+"\nOwner's continuation instruction:\n"+input.instruction).slice(0,7500);
 const prior=await getVoiceJob(input.request_id);if(prior){if(prior.resume_from_job!==record.task_id||prior.input_message!==prompt)throw new SandyControlError("Request ID already belongs to different work");return {job:await voiceJobView(prior.task_id),already_exists:true};}
 const trust=await checkTrust({tool:"voice_cli_job",source:project.rows[0].slug,action:"write",description:prompt},{taskId:null,projectId:record.project_id});if(trust.decision==="deny"||trust.hardLimitTier)throw new SandyControlError("Existing permission rules require stronger approval for this continuation");
 if(!await cliIsLoggedIn("codex"))throw new SandyControlError("Codex needs its normal CLI sign-in");
 await reserveVoiceJob({id:input.request_id,worker:"codex",text:prompt,projectId:record.project_id,folderPath:record.folder_path,source:"dashboard",sessionId:record.session_id??undefined,resumeFromJob:record.task_id});
 try{await voiceJobQueue.add("voice-cli",{taskId:input.request_id},{jobId:input.request_id,attempts:1,removeOnComplete:false,removeOnFail:false});}
 catch{await finishVoiceJob(input.request_id,{text:"",cost:null,usage:{},failed:true},"The continuation could not be queued. The previous workspace is unchanged.","Queue unavailable",false);throw new SandyControlError("Could not queue continuation. Check jobs before trying again.");}
 await appendJobLog(input.request_id,"system","Continuing from saved Sandy job "+record.task_id+" into a new isolated copy.");
 await auditVoice("job_continued",{source:"dashboard",session_id:record.session_id??undefined},"Queued an explicit continuation from a saved workspace.",{job_id:input.request_id,resume_from_job:record.task_id},"queued");
 return {job:await voiceJobView(input.request_id)};
}
