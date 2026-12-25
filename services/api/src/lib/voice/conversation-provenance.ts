import {createHash, randomUUID} from "node:crypto";
import {z} from "zod";
import {query} from "../db.js";

export function voiceConversationId(source:string,session:string):string {
  const hex=createHash("sha256").update("sandy-conversation-v1:"+source+":"+session).digest("hex").slice(0,32);
  return hex.slice(0,8)+"-"+hex.slice(8,12)+"-4"+hex.slice(13,16)+"-a"+hex.slice(17,20)+"-"+hex.slice(20);
}
export async function isDiagnosticConversation(id:string|null|undefined,execute:typeof query=query):Promise<boolean>{
  if(!id)return false;
  const result=await execute<{diagnostic_replay:boolean}>("SELECT metadata->>'diagnostic_replay'='true' AS diagnostic_replay FROM conversations WHERE id=$1",[id]);
  return result.rows[0]?.diagnostic_replay===true;
}
const DiagnosticRequest=z.object({source:z.enum(["dashboard","iphone","ha"])}).strict();
export class DiagnosticInputError extends Error {}
/** Only the separate developer credential can register a fresh diagnostic session. */
export async function createDiagnosticConversation(input:unknown,execute:typeof query=query){
  const parsed=DiagnosticRequest.safeParse(input);
  if(!parsed.success)throw new DiagnosticInputError("Choose a supported diagnostic source.");
  const source=parsed.data.source,session_id=randomUUID(),id=voiceConversationId(source,session_id);
  await execute(`WITH registered AS (
    INSERT INTO conversations(id,title,metadata,privacy_tier,context_scope)
    VALUES($1,'Sandy · Diagnostic conversation',$2::jsonb,'local','private') RETURNING id
  ) INSERT INTO voice_audit(id,event,source,session_id,summary,outcome,details)
    SELECT $3,'diagnostic_registered',$4,$5,'Diagnostic conversation registered; personal memory is excluded.','diagnostic','{"diagnostic_replay":true}'::jsonb FROM registered`,
    [id,JSON.stringify({channel:"sandy",source,session_id,diagnostic_replay:true}),randomUUID(),source,session_id]);
  return {session_id,source,diagnostic_replay:true};
}

