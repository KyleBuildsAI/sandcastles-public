import {query} from "../db.js";
import {listTrustRules,recordTrustGrant,revokeTrustRule} from "../security/trust-rules.js";
import {runtimeDescription} from "./assistant-runtime.js";
import {safeVoiceText} from "./audit.js";

const tools={coding:"voice_cli_job",machine:"voice_action",browser:"sandy_browser"} as const;
export const FEEDBACK_SQL="WITH f AS (SELECT v.id,v.created_at,v.summary,v.source,v.session_id,v.details->>'origin' AS origin,v.details->>'review_state' AS review_state,EXISTS(SELECT 1 FROM voice_audit d WHERE d.event='diagnostic_registered' AND d.session_id=v.session_id AND d.source=v.source) AS diagnostic FROM voice_audit v WHERE v.event='feedback'),"
 +" owner AS (SELECT * FROM f WHERE NOT diagnostic ORDER BY created_at DESC LIMIT 40), tests AS (SELECT * FROM f WHERE diagnostic ORDER BY created_at DESC LIMIT 10)"
 +" SELECT * FROM owner UNION ALL SELECT * FROM tests ORDER BY created_at DESC";
export async function assistantControls(){
 const [rules,feedback,runtime]=await Promise.all([listTrustRules({activeOnly:true}),query<{id:string;created_at:Date;summary:string;source:string;session_id:string;diagnostic:boolean;origin:string|null;review_state:string|null}>(
  // Reports from registered diagnostic conversations are labeled so tests never read as the owner's feedback,
  // and capped at ten so a test run can never push the owner's own reports out of the list.
  FEEDBACK_SQL),runtimeDescription()]);
 return {runtime,scopes:["once","task","project","always"],voice_scope:"once",rules:rules.map(r=>({...r,pattern:safeVoiceText(r.pattern,256)})),
  capabilities:Object.entries(tools).map(([name,tool])=>({name,tool,blocks:rules.filter(r=>r.dimension==="tool"&&r.pattern===tool&&r.scope==="always"&&r.effect!=="allow").map(r=>r.id)})),
  feedback:feedback.rows.map(r=>({...r,summary:safeVoiceText(r.summary,800)})),
  limits:{maximum_job_seconds:259200,remote_shell:false,gmail:false,purchases:false,browser_voice_handoff:true}};
}
export async function changeAssistantControls(body:unknown){
 if(!body||typeof body!=="object"||Array.isArray(body))throw new Error("Invalid control");
 const d=body as Record<string,unknown>;
 if(Object.keys(d).some(k=>!["operation","capability","rule_id"].includes(k)))throw new Error("Invalid fields");
 if(typeof d.capability!=="string"||!Object.hasOwn(tools,d.capability))throw new Error("Invalid capability");
 const tool=tools[d.capability as keyof typeof tools];
 if(d.operation==="block" && d.rule_id===undefined){
  const rules=await listTrustRules({activeOnly:true});
  if(!rules.some(r=>r.scope==="always"&&r.dimension==="tool"&&r.pattern===tool&&r.effect!=="allow"))
    await recordTrustGrant({scope:"always",dimension:"tool",pattern:tool,effect:"deny",context:{taskId:null}});
 }else if(d.operation==="unblock"&&typeof d.rule_id==="string"&&/^[0-9a-f-]{36}$/.test(d.rule_id)){
  const rules=await listTrustRules({activeOnly:true});
  if(!rules.some(r=>r.id===d.rule_id&&r.scope==="always"&&r.dimension==="tool"&&r.pattern===tool&&r.effect!=="allow"))throw new Error("Choose a matching Sandy block");
  await revokeTrustRule(d.rule_id);
 }else throw new Error("Choose block or unblock");
 return assistantControls();
}
