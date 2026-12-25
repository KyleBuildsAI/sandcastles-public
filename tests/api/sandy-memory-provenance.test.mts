import {test,mock} from "node:test";
import assert from "node:assert/strict";
let diagnostic=false,modelCalls=0,coreWrites=0;
const writes:Array<{sql:string;params?:unknown[]}>=[],queued:unknown[]=[];
const query=async(sql:string,params?:unknown[])=>{
 writes.push({sql,params});
 return {rows:[{diagnostic_replay:diagnostic}],rowCount:1};
};
mock.module("../../services/api/src/lib/db.js",{defaultExport:{connect:async()=>({query,release:()=>{}})},namedExports:{query}});
mock.module("../../services/api/src/lib/queue.js",{namedExports:{taskQueue:{add:async(...args:unknown[])=>{queued.push(args);}}}});
mock.module("../../services/api/src/lib/memory/core-memory.js",{namedExports:{getCoreMemoryLiveState:async()=>({entries:[]}),formatCoreMemoryForPrompt:async()=>"",setCoreMemoryBounded:async()=>{coreWrites++;return {success:true};},deleteCoreMemory:async()=>true}});
mock.module("../../services/api/src/lib/memory/fact-search.js",{namedExports:{getRelevantFacts:async()=>[],formatFactsForPrompt:()=>""}});
mock.module("../../services/api/src/lib/llm.js",{namedExports:{chatCompletion:async()=>{modelCalls++;return {content:'{"facts":[]}'}}}});
mock.module("../../services/api/src/lib/embeddings.js",{namedExports:{generateEmbeddingDetailed:async()=>{throw Error("Unexpected embedding");}}});
mock.module("../../services/api/src/lib/observability/logger.js",{namedExports:{logEvent:async()=>{}}});
const {createDiagnosticConversation,isDiagnosticConversation,voiceConversationId}=await import("../../services/api/src/lib/voice/conversation-provenance.js");
const {archiveConversation,rememberExplicit}=await import("../../services/api/src/lib/voice/persistent-memory.js");
const {extractFacts}=await import("../../services/api/src/lib/memory/fact-extractor.js");
const {codexAccountCounts}=await import("../../services/api/src/lib/voice/codex-chat-metrics.js");
const {auditVoice}=await import("../../services/api/src/lib/voice/audit.js");
const {conversationLog}=await import("../../services/api/src/lib/voice/conversation-log.js");
test("diagnostic registration only creates new private sessions, never relabels a supplied ID",async()=>{
 const results=[];
 for(const source of ["dashboard","ha","iphone"]){
  writes.length=0;const result=await createDiagnosticConversation({source});results.push(result.session_id);
  assert.equal(result.source,source);assert.equal(result.diagnostic_replay,true);assert.match(result.session_id,/^[0-9a-f-]{36}$/);
  assert.equal(writes.length,1);assert.match(writes[0].sql,/INSERT INTO conversations/);assert.doesNotMatch(writes[0].sql,/UPDATE|DELETE/);
  assert.equal(writes[0].params![0],voiceConversationId(source,result.session_id));
  assert.deepEqual(JSON.parse(String(writes[0].params![1])),{channel:"sandy",source,session_id:result.session_id,diagnostic_replay:true});
 }
 assert.equal(new Set(results).size,3);
 for(const bad of [{},{source:"dashboard",session_id:results[0]},{source:"dashboard",diagnostic_replay:false},{source:"other"},null])await assert.rejects(createDiagnosticConversation(bad));
});
test("diagnostic turns retain user and assistant archive writes without nominating personal facts",async()=>{
 diagnostic=true;writes.length=0;queued.length=0;
 const request={text:"My favourite colour is a test fixture.",source:"dashboard" as const,session_id:"diagnostic-unit"};
 await archiveConversation(request);await archiveConversation(request,{speech:"This is a synthetic reply."},{extractFacts:true});
 assert(writes.some(w=>w.sql.includes("'user'")));assert(writes.some(w=>w.sql.includes("'assistant'")));assert.equal(queued.length,0);
 assert(writes.filter(w=>w.sql.startsWith("INSERT INTO conversations")).every(w=>w.sql.includes("RETURNING metadata")));
 diagnostic=false;await archiveConversation(request,{speech:"Ordinary personal conversation."},{extractFacts:true});assert.equal(queued.length,1);
});
test("remember requests in diagnostics cannot write core memory",async()=>{
 diagnostic=true;const before=coreWrites;
 const response=await rememberExplicit("Remember that I prefer a synthetic colour.",{source:"dashboard",session_id:"diagnostic-unit"});
 assert.match(response!,/without changing your personal memory/);assert.equal(coreWrites,before);
 diagnostic=false;await rememberExplicit("Remember that I prefer concise replies.",{source:"dashboard",session_id:"ordinary-unit"});assert.equal(coreWrites,before+1);
});
test("already-queued diagnostic fact extraction skips inference entirely",async()=>{
 diagnostic=true;const before=modelCalls;
 await extractFacts("A synthetic personal statement.","",null,"11111111-1111-4111-a111-111111111111",null,{privacy:"required"});
 assert.equal(modelCalls,before);
 diagnostic=false;await extractFacts("An ordinary personal statement.","",null,"22222222-2222-4222-a222-222222222222",null,{privacy:"required"});assert.equal(modelCalls,before+1);
});
test("labels are database-backed and preserved on review events and empty selected sessions",async()=>{
 const source="dashboard",session="33333333-3333-4333-a333-333333333333",id=voiceConversationId(source,session);
 const execute=(async(sql:string)=>{
  if(sql.includes("GROUP BY"))return {rows:[{session_id:session,source,events:"1",updated_at:"2026-10-20T00:00:00Z"}]};
  if(sql.includes("FROM voice_audit"))return {rows:[{source,session_id:session,event:"outcome",details:{credential:"PRIVATE",account_usage:{input_count:12}}}]};
  return {rows:[{id,diagnostic_replay:true}]};
 }) as any;
 const result=await conversationLog(session,0,execute);
 assert.equal(result.diagnostic_replay,true);assert.equal(result.sessions[0].diagnostic_replay,true);
 assert.equal((result.events[0] as any).diagnostic_replay,true);assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
 const empty=(async(sql:string)=>({rows:sql.includes('FROM conversations')?[{id,diagnostic_replay:true}]:[]})) as any;
 assert.equal((await conversationLog(session,0,empty)).diagnostic_replay,true);
 assert.equal(await isDiagnosticConversation(null),false);
});
test("numeric account counts survive both audit layers while credentials stay redacted",async()=>{
 const counts=codexAccountCounts({inputTokens:12,outputTokens:3,cachedInputTokens:0,reasoningOutputTokens:1,totalTokens:15,refreshToken:"PRIVATE",total_count:999});
 assert.deepEqual(counts,{input_count:12,output_count:3,cached_input_count:0,reasoning_output_count:1,total_count:15});
 assert.deepEqual(codexAccountCounts({inputTokens:"12",outputTokens:-1,totalTokens:Infinity,cachedInputTokens:0.5}),{});
 assert.deepEqual(codexAccountCounts(null),{});
 let stored:any;await auditVoice("model_response",{source:"dashboard"},"A reply.",{account_usage:counts,access_token:"PRIVATE",password:"PRIVATE"},null,null,(async(_sql:string,params:unknown[])=>{stored=JSON.parse(String(params[7]));return {rows:[]};}) as any);
 assert.equal(stored.account_usage.input_count,12);assert.equal(stored.access_token,"[redacted]");assert.equal(stored.password,"[redacted]");assert.doesNotMatch(JSON.stringify(stored),/PRIVATE/);
 const execute=(async(sql:string)=>sql.includes("GROUP BY")?{rows:[]}:{rows:[{source:"dashboard",session_id:"unit",event:"model_response",details:stored}]} ) as any;
 const logged=await conversationLog(undefined,0,execute);assert.equal((logged.events[0] as any).details.account_usage.input_count,12);
});
