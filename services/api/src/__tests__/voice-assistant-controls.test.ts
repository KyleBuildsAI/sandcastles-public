import {test,mock} from "node:test";
import assert from "node:assert/strict";
let rules:any[]=[];let grants=0,revokes=0;
const statements:string[]=[];
mock.module("../lib/db.js",{namedExports:{query:async(sql:string)=>{statements.push(sql);return {rows:[]};}}});
mock.module("../lib/voice/assistant-runtime.js",{namedExports:{runtimeDescription:async()=>"Verified fixture"}});
mock.module("../lib/security/trust-rules.js",{namedExports:{listTrustRules:async()=>rules,recordTrustGrant:async(args:any)=>{grants++;rules.push({...args,id:"12345678-1234-1234-1234-123456789012"});},revokeTrustRule:async(id:string)=>{revokes++;rules=rules.filter(r=>r.id!==id);}}});
const {assistantControls,changeAssistantControls}=await import("../lib/voice/assistant-control.js");
test("only explicit blocks and revocation of matching blocks are allowed",async()=>{
 for(const d of [{operation:"allow",capability:"machine"},{operation:"block",capability:"__proto__"},{operation:"block",capability:"shell"},{operation:"block",capability:"coding",extra:true},null])await assert.rejects(changeAssistantControls(d));
 assert.equal(grants,0);await changeAssistantControls({operation:"block",capability:"coding"});await changeAssistantControls({operation:"block",capability:"coding"});assert.equal(grants,1);
 assert.equal((await assistantControls()).capabilities[0].blocks.length,1);
 await assert.rejects(changeAssistantControls({operation:"unblock",capability:"machine",rule_id:rules[0].id}));assert.equal(revokes,0);
 await changeAssistantControls({operation:"unblock",capability:"coding",rule_id:rules[0].id});assert.equal(revokes,1);assert.equal(rules.length,0);
});
test("test runs cannot push the owner's own reports out of the reports list",async()=>{
 await assistantControls();
 const sql=statements.find(text=>/event='feedback'/.test(text))!;
 assert.match(sql,/WHERE NOT diagnostic ORDER BY created_at DESC LIMIT 40/);assert.match(sql,/WHERE diagnostic ORDER BY created_at DESC LIMIT 10/);
});
