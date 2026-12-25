import {voiceConversationId} from "./conversation-provenance.js";
import { query } from "../db.js";
import { safeVoiceText } from "./audit.js";

// ownerOnly leaves out registered test conversations, so a page of the owner's timeline isn't mostly hidden test turns.
export async function conversationLog(session?: string, offset = 0, execute:typeof query=query, ownerOnly = false) {
  // The owner's view never offers a test conversation as the one to continue (2026-10-30: after a test run their phone
  // could pick up a registered test thread, where Sandy starts nothing).
  const sessions = await execute<{session_id:string;source:string;updated_at:string;events:string}>(
    `WITH tests AS (SELECT DISTINCT session_id,source FROM voice_audit WHERE $1::boolean AND event='diagnostic_registered')
     SELECT session_id,source,max(created_at) AS updated_at,count(*)::text AS events
     FROM voice_audit WHERE session_id IS NOT NULL AND (session_id,source) NOT IN (SELECT session_id,source FROM tests)
     GROUP BY session_id,source ORDER BY max(created_at) DESC LIMIT 100`,[ownerOnly]);
  const events = await execute<{id:string;timestamp:string;event:string;source:string;session_id:string;summary:string;outcome:string|null;details:unknown}>(
    // The test sessions are gathered once; checking each row against the whole table took 1.7 s, this takes 11 ms.
    `WITH tests AS (SELECT DISTINCT session_id,source FROM voice_audit WHERE $3::boolean AND event='diagnostic_registered')
     SELECT id,created_at AS timestamp,event,source,session_id,summary,outcome,details FROM voice_audit
     WHERE session_id IS NOT NULL AND ($1::text IS NULL OR session_id=$1) AND (session_id,source) NOT IN (SELECT session_id,source FROM tests)
     ORDER BY created_at DESC,id DESC LIMIT 101 OFFSET $2`,[session??null,offset,ownerOnly]);
  const known=new Map<string,{source:string;session_id:string}>();
  for(const row of sessions.rows)known.set(voiceConversationId(row.source,row.session_id),row);
  if(session)for(const source of ["dashboard","iphone","ha"])known.set(voiceConversationId(source,session),{source,session_id:session});
  const labels=known.size?await execute<{id:string;diagnostic_replay:boolean}>("SELECT id,metadata->>'diagnostic_replay'='true' AS diagnostic_replay FROM conversations WHERE id=ANY($1::uuid[])",[[...known.keys()]]):{rows:[]};
  const diagnostic=new Set(labels.rows.filter(row=>row.diagnostic_replay===true).map(row=>row.id));
  const isDiagnostic=(row:{source:string;session_id:string})=>diagnostic.has(voiceConversationId(row.source,row.session_id));
  function clean(value:unknown,depth=0):unknown {
    if(depth>8)return "[omitted]";
    if(value instanceof Date)return value.toISOString();
    if(typeof value==="string")return safeVoiceText(value,4000);
    if(Array.isArray(value))return value.slice(0,30).map(v=>clean(v,depth+1));
    if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).slice(0,40).map(([k,v])=>[k,/token|password|secret|authorization|credential/i.test(k)?"[redacted]":clean(v,depth+1)]));
    return value;
  }
  return {diagnostic_replay:!!session&&["dashboard","iphone","ha"].some(source=>isDiagnostic({source,session_id:session})),sessions:sessions.rows.map(row=>({...row,diagnostic_replay:isDiagnostic(row)})),events:events.rows.slice(0,100).map(row=>clean({...row,diagnostic_replay:isDiagnostic(row)})),next_offset:events.rows.length>100?offset+100:null};
}
