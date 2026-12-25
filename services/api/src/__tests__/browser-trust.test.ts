import {test,mock} from "node:test";
import assert from "node:assert/strict";
const audits:unknown[][]=[];
const rule={id:"12345678-1234-4234-a234-123456789012",scope:"always",dimension:"tool",pattern:"sandy_browser",effect:"deny",task_id:null,project_id:null};
mock.module("../lib/db.js",{namedExports:{query:async(sql:string,args:unknown[])=>{if(sql.includes('INSERT INTO trust_audit_log'))audits.push(args);return {rows:sql.includes('trust_rules')?[rule]:[]};}}});
mock.module("../lib/observability/logger.js",{namedExports:{logEvent:async()=>{throw new Error('Trust audit must not fail');}}});
const {checkTrust,recordTrustGrant}=await import("../lib/security/trust-rules.js");
test("owner browser operations apply global denies and audit without a foreign task ID",async()=>{
 assert.equal((await checkTrust({tool:"sandy_browser",source:"example.com",action:"write",description:"Approved public browser action"},{taskId:null})).decision,"deny");
 assert.equal(audits.length,1);assert.equal(audits[0][2],null);
 await recordTrustGrant({scope:"always",dimension:"tool",pattern:"sandy_browser",effect:"deny",context:{taskId:null}});
 assert.equal(audits.at(-1)![2],null);
 await assert.rejects(recordTrustGrant({scope:"once",dimension:"tool",pattern:"sandy_browser",effect:"allow",context:{taskId:null}}),/specific task/);
});
