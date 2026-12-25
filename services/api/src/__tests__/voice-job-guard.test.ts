import { test, mock } from "node:test";
import assert from "node:assert/strict";
let status="running",enabled=true,exists=true,version="v1",deny=false,dbError=false,dbHang=false,checks=0,source="demo";
mock.module("../lib/db.js",{namedExports:{query:async(sql:string)=>{
  if(dbHang)return new Promise(()=>{});
  if(dbError)throw Error("private database detail");
  return {rows:sql.includes("SELECT slug")?(exists?[{slug:source}]:[]):[{version}],rowCount:exists?1:0};
}}});
mock.module("../lib/config/env.js",{namedExports:{config:{}}});
mock.module("../lib/voice/job-store.js",{namedExports:{getVoiceJob:async()=>({task_id:"job",status,worker:"codex",project_id:"project",folder_path:"/projects/demo",input_message:"Add a README"})}});
mock.module("../lib/voice/developer-settings.js",{namedExports:{getDeveloperSettings:async()=>({jobs_enabled:enabled})}});
mock.module("../lib/security/trust-rules.js",{namedExports:{checkTrust:async()=>{checks++;return {decision:deny?"deny":"ask"};}}});
const {createVoiceJobGuard}=await import("../lib/voice/job-guard.js");
test("worker rechecks durable controls; changed or unavailable permissions fail closed",async()=>{
 const guard=createVoiceJobGuard("job");await guard(true);assert.equal(checks,1);
 await guard();assert.equal(checks,1,"unchanged rules do not create repeated audits");
 deny=true;version="v2";await assert.rejects(guard(),/permission rules/);assert.equal(checks,2);
 deny=false;await guard();assert.equal(checks,3);
 source="renamed";await guard();assert.equal(checks,4,"slug changes recheck source rules");
 enabled=false;await assert.rejects(guard(),/disabled/);enabled=true;
 exists=false;await assert.rejects(guard(),/archived/);exists=true;
 status="failed";await assert.rejects(guard(),/no longer running/);status="running";
 dbError=true;await assert.rejects(guard(),error=>error instanceof Error&&/could not be verified/.test(error.message)&&!error.message.includes("private"));
});

test("unresponsive permission storage has a bounded fail-closed deadline",async()=>{
 dbError=false;dbHang=true;
 const start=Date.now();await assert.rejects(createVoiceJobGuard("job")(true),/verified in time/);
 assert.ok(Date.now()-start<7000);dbHang=false;
});
