import {test,mock} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
// Explicit opt-in: this validates real PostgreSQL queries inside a rolled-back
// transaction. No application turn, model, queue or personal-memory write runs.
test("PostgreSQL retains diagnostic transcripts while personal excerpts and facts exclude them",{skip:process.env.SANDY_PROVENANCE_DB_TEST!=="1"},async()=>{
 mock.module("../../services/api/src/lib/queue.js",{namedExports:{taskQueue:{add:async()=>{throw Error("Unexpected queue write");}}}});
 mock.module("../../services/api/src/lib/security/memory-scanner.js",{namedExports:{scanRetrievedMemory:async()=>({ok:true}),scanMemoryContent:()=>({verdict:"allow",findings:[]}),toLogPayload:()=>({}),toRejectResponse:()=>({success:false})}});
 const {default:pool}=await import("../../services/api/src/lib/db.js");
 const {createDiagnosticConversation,voiceConversationId}=await import("../../services/api/src/lib/voice/conversation-provenance.js");
 const {savedConversationExcerpts}=await import("../../services/api/src/lib/voice/persistent-memory.js");
 const {getRelevantFacts}=await import("../../services/api/src/lib/memory/fact-search.js");
 const client=await pool.connect(),execute=client.query.bind(client) as any;
 const marker="sandyprovenance"+randomUUID().replaceAll("-","").slice(0,16),session=randomUUID(),ordinary=voiceConversationId("dashboard",session);
 let diagnostic:string|undefined;
 try{
  await client.query("BEGIN");
  await client.query("INSERT INTO conversations(id,title,metadata,privacy_tier,context_scope) VALUES($1,'Provenance fixture',$2::jsonb,'local','private')",[ordinary,JSON.stringify({channel:"sandy",source:"dashboard",session_id:session})]);
  const created=await createDiagnosticConversation({source:"dashboard"},execute);diagnostic=voiceConversationId(created.source,created.session_id);
  for(const [id,label] of [[ordinary,"ordinary"],[diagnostic,"diagnostic"]]){
   await client.query("INSERT INTO messages(conversation_id,role,content,privacy_tier) VALUES($1,'user',$2,'local')",[id,`A ${marker} ${label} transcript.`]);
   await client.query("INSERT INTO facts(subject,predicate,object,confidence,source_conversation_id,search_vector,privacy_tier) VALUES('Synthetic fixture','uses',$1,0.9,$2,to_tsvector('english',$1),'local')",[`${marker} ${label} fact`,id]);
  }
  const archived=await client.query("SELECT count(*)::int AS count FROM messages WHERE conversation_id=ANY($1::uuid[])",[[ordinary,diagnostic]]);assert.equal(archived.rows[0].count,2);
  const excerpts=await savedConversationExcerpts(marker,execute);assert.equal(excerpts.length,1);assert.match(excerpts[0].content,/ordinary/);assert.doesNotMatch(JSON.stringify(excerpts),/diagnostic/);
  const facts=await getRelevantFacts(marker,null,10,{privacy:"required"},execute);assert.equal(facts.length,1);assert.equal(facts[0].object,`${marker} ordinary fact`);
  await client.query("ROLLBACK");
  const remaining=await client.query("SELECT count(*)::int AS count FROM conversations WHERE id=ANY($1::uuid[])",[[ordinary,diagnostic]]);assert.equal(remaining.rows[0].count,0);
 }finally{await client.query("ROLLBACK");client.release();await pool.end();}
});
