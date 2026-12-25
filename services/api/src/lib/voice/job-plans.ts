import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import pool, { query } from "../db.js";
import docker from "../docker.js";
import { voiceJobQueue } from "../queue.js";
import { checkTrust } from "../security/trust-rules.js";
import { SandyControlError } from "./control-errors.js";
import { getDeveloperSettings } from "./developer-settings.js";
import { cliIsLoggedIn } from "./job-runner.js";
import { getVoiceJob, reserveVoiceJob, finishVoiceJob } from "./job-store.js";
import { auditVoice, safeVoiceText } from "./audit.js";

const Stage = z.object({instruction:z.string().trim().min(3).max(1000), done_when:z.string().trim().min(3).max(300)}).strict();
const Create = z.object({operation:z.literal("create"),plan_id:z.string().uuid(),job_id:z.string().uuid(),
  title:z.string().trim().min(1).max(120),stages:z.array(Stage).min(1).max(6)}).strict();
const Start = z.object({operation:z.enum(["start","retry"]),plan_id:z.string().uuid(),stage_index:z.number().int().min(0).max(5),
  request_id:z.string().uuid(),instruction:z.string().trim().max(1000).default("")}).strict();
const Input = z.union([Create,Start]);
type StageData = z.infer<typeof Stage>;
interface Plan { id:string;root_job_id:string;title:string;stages:StageData[];created_at:string }
interface Run { stage_index:number;attempt:number;job_id:string;status:string;summary:string|null;error:string|null;workspace_path:string|null }
export function nextPlanStage(stages:StageData[],runs:Run[]) {
  for(let index=0;index<stages.length;index++) {
    const current=runs.filter(r=>r.stage_index===index).sort((a,b)=>b.attempt-a.attempt)[0];
    if(current?.status!=="completed")return {index,current};
  }
  return null;
}
async function planRuns(id:string,execute=query) {
  return (await execute<Run>(`SELECT r.stage_index,r.attempt,r.job_id,j.status,j.summary,j.error,j.workspace_path
    FROM voice_project_stage_runs r JOIN voice_cli_jobs j ON j.task_id=r.job_id WHERE r.plan_id=$1 ORDER BY r.stage_index,r.attempt`,[id])).rows;
}
export async function projectPlans() {
  const plans=(await query<Plan>("SELECT * FROM voice_project_plans ORDER BY created_at DESC LIMIT 30")).rows;
  return {plans:await Promise.all(plans.map(async p=>{
    const runs=await planRuns(p.id),next=nextPlanStage(p.stages,runs);
    return {...p,title:safeVoiceText(p.title,120),stages:p.stages.map(s=>({instruction:safeVoiceText(s.instruction,1000),done_when:safeVoiceText(s.done_when,300)})),
      runs:runs.map(r=>({...r,summary:r.summary?safeVoiceText(r.summary,800):null,error:r.error?safeVoiceText(r.error,300):null})),
      next_stage:next?.index??null,status:next?.current?.status==="queued"||next?.current?.status==="running"?next.current.status:next?"awaiting_owner":"completed"};
  }))};
}
async function requireStopped(id:string) {
  try { await docker.getContainer("sandy-voice-"+id).inspect(); }
  catch(error) { if((error as {statusCode?:number}).statusCode===404)return;throw new SandyControlError("Cannot verify the saved worker is stopped."); }
  throw new SandyControlError("The previous worker is still present. Stop it before continuing.");
}
export async function controlProjectPlan(body:unknown) {
  const input=Input.parse(body);
  if(input.operation==="create") {
    const root=await getVoiceJob(input.job_id);
    if(!root||root.worker!=="codex"||!["completed","failed"].includes(root.status)||!root.workspace_path)
      throw new SandyControlError("Choose a finished Codex job with a saved workspace.");
    // Saving a plan never starts a worker or acquires additional permission.
    const existing=await query<Plan>("SELECT * FROM voice_project_plans WHERE id=$1",[input.plan_id]);
    if(existing.rowCount) {
      const p=existing.rows[0];
      if(p.root_job_id!==input.job_id||p.title!==input.title||!isDeepStrictEqual(p.stages,input.stages))
        throw new SandyControlError("That plan ID already belongs to different work.");
    } else {
      await query("INSERT INTO voice_project_plans(id,root_job_id,title,stages) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(id) DO NOTHING",
        [input.plan_id,input.job_id,input.title,JSON.stringify(input.stages)]);
      // A racing request may have saved a different plan under the same ID.
      const saved=(await query<Plan>("SELECT * FROM voice_project_plans WHERE id=$1",[input.plan_id])).rows[0];
      if(saved.root_job_id!==input.job_id||saved.title!==input.title||!isDeepStrictEqual(saved.stages,input.stages))
        throw new SandyControlError("That plan ID already belongs to different work.");
      await auditVoice("project_plan_saved",{source:"dashboard"},"Saved owner-authored project stages. No worker started.",{plan_id:input.plan_id,stages:input.stages.length},"saved");
    }
    return {...await projectPlans(),plan_id:input.plan_id};
  }
  const client=await pool.connect();
  let jobId:string|undefined,already=false,reconcileQueue=false;
  try {
    await client.query("BEGIN");
    const plan=(await client.query<Plan>("SELECT * FROM voice_project_plans WHERE id=$1 FOR UPDATE",[input.plan_id])).rows[0];
    if(!plan)throw new SandyControlError("Choose a saved project plan.");
    const runs=await planRuns(plan.id,client.query.bind(client) as typeof query);
    const prior=runs.find(r=>r.job_id===input.request_id);
    if(prior) {
      const task=await getVoiceJob(prior.job_id);
      // Request IDs cannot approve changed retry guidance or a different stage.
      const meta=(await client.query<{request:unknown}>("SELECT metadata->'sandy_stage_request' AS request FROM tasks WHERE id=$1",[prior.job_id])).rows[0];
      if(prior.stage_index!==input.stage_index||!isDeepStrictEqual(meta?.request,{operation:input.operation,instruction:input.instruction}))
        throw new SandyControlError("That request ID already belongs to different stage work.");
      if(!task)throw new SandyControlError("The saved stage job is unavailable.");
      already=true;jobId=prior.job_id;reconcileQueue=task.status==="queued";
    } else {
      const next=nextPlanStage(plan.stages,runs);
      if(!next||next.index!==input.stage_index)throw new SandyControlError("The plan changed. Review its next stage before starting.");
      if(next.current && next.current.status!=="failed")throw new SandyControlError("Wait for the current stage or stop its job first.");
      if((input.operation==="retry")!==!!next.current)throw new SandyControlError("Review whether this stage needs a first start or an explicit retry.");
      if(!(await getDeveloperSettings()).jobs_enabled)throw new SandyControlError("Coding jobs are disabled.");
      const previous=runs.filter(r=>r.stage_index===next.index-1).sort((a,b)=>b.attempt-a.attempt)[0];
      // A failed attempt with a saved workspace is continued explicitly. If
      // setup failed before a snapshot, continue the last completed checkpoint.
      const parent=await getVoiceJob(next.current?.workspace_path?next.current.job_id:previous?.job_id??plan.root_job_id);
      if(!parent||parent.worker!=="codex"||!["completed","failed"].includes(parent.status)||!parent.workspace_path)
        throw new SandyControlError("The previous stage has no saved workspace to continue.");
      if(next.current)await requireStopped(next.current.job_id);
      await requireStopped(parent.task_id);
      const project=await client.query<{slug:string}>("SELECT slug FROM projects WHERE id=$1 AND NOT archived AND folder_path=$2",[parent.project_id,parent.folder_path]);
      if(project.rows.length!==1)throw new SandyControlError("The original project changed or was archived.");
      const stage=plan.stages[next.index];
      const prompt=`Continue the saved isolated workspace of job ${parent.task_id}. Work on this stage only; do not start later stages.\nProject: ${plan.title}\nStage ${next.index+1} of ${plan.stages.length}:\n${stage.instruction}\nOwner's acceptance criteria (verify and report evidence):\n${stage.done_when}\n${input.instruction?"Owner's additional guidance:\n"+input.instruction:""}\nIf blocked or missing information, explain the blocker and question in the saved result. Never invent permission or claim verification you did not perform.`;
      const trust=await checkTrust({tool:"voice_cli_job",source:project.rows[0].slug,action:"write",description:prompt},{taskId:null,projectId:parent.project_id});
      if(trust.decision==="deny"||trust.hardLimitTier)throw new SandyControlError("Current permission rules block this stage.");
      if(!await cliIsLoggedIn("codex"))throw new SandyControlError("Codex needs its normal CLI sign-in.");
      await reserveVoiceJob({id:input.request_id,worker:"codex",text:prompt,projectId:parent.project_id,folderPath:parent.folder_path,source:"dashboard",resumeFromJob:parent.task_id},client);
      await client.query("UPDATE tasks SET metadata=metadata||$2::jsonb WHERE id=$1",[input.request_id,JSON.stringify({sandy_plan_id:plan.id,sandy_stage_index:next.index,sandy_stage_request:{operation:input.operation,instruction:input.instruction}})]);
      await client.query("INSERT INTO voice_project_stage_runs(plan_id,stage_index,attempt,job_id) VALUES($1,$2,$3,$4)",[plan.id,next.index,(next.current?.attempt??0)+1,input.request_id]);
      jobId=input.request_id;
    }
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;} finally {client.release();}
  if(!already || reconcileQueue) {
    // Repeating the same owner request repairs a commit-before-enqueue gap.
    // BullMQ jobId and the durable queued claim still permit only one run.
    try { await voiceJobQueue.add("voice-cli",{taskId:jobId},{jobId,attempts:1,removeOnComplete:false,removeOnFail:false}); }
    catch { if(!already) await finishVoiceJob(jobId!,{text:"",cost:null,usage:{},failed:true},"The stage could not be queued. Review it before retrying.","Queue unavailable",false);throw new SandyControlError("Could not queue this stage. Its record is saved; review before retrying."); }
    if(!already) await auditVoice("project_stage_started",{source:"dashboard"},"Started one owner-approved project stage.",{plan_id:input.plan_id,stage_index:input.stage_index,job_id:jobId},"queued");
  }
  return {...await projectPlans(),job_id:jobId,already_exists:already};
}
