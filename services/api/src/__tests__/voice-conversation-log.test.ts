import {test,mock} from "node:test";
import assert from "node:assert/strict";
let calls=0;
mock.module("../lib/db.js",{namedExports:{query:async(sql:string,params?:unknown[])=>{
 calls++;
 if(sql.includes("GROUP BY"))return {rows:[{session_id:"session",source:"dashboard",updated_at:new Date("2026-10-15T06:00:00Z"),events:"1"}]};
 if(sql.includes("FROM conversations")){assert.equal((params?.[0] as string[]).length,3);return {rows:[]};}
 assert.deepEqual(params,["session",0,false]);return {rows:[{id:"id",timestamp:new Date("2026-10-15T06:00:00Z"),event:"model_response",session_id:"session",summary:"Model decision received.",details:{response:"Bearer hidden-token",trace_id:"3ca79e4e-ab94-4a27-9847-d636efb487a2"}}]};
}}});
const {conversationLog}=await import("../lib/voice/conversation-log.js");
test("conversation review retains timestamp values and redacts model diagnostics",async()=>{
 const data=await conversationLog("session",0);const event=data.events[0] as any;
 assert.equal(calls,3);assert.equal(event.timestamp,"2026-10-15T06:00:00.000Z");assert(!JSON.stringify(data).includes("hidden-token"));assert.equal(event.details.trace_id,"3ca79e4e-ab94-4a27-9847-d636efb487a2");
});

test("the owner's timeline can leave out registered test conversations at the source",async()=>{
 const seen:Array<{sql:string;params?:unknown[]}>=[];
 const {conversationLog}=await import("../lib/voice/conversation-log.js");
 await conversationLog(undefined,100,(async(sql:string,params?:unknown[])=>{seen.push({sql,params});return {rows:[]};}) as never,true);
 const events=seen.find(call=>/LIMIT 101 OFFSET/.test(call.sql))!;
 assert.deepEqual(events.params,[null,100,true]);assert.match(events.sql,/diagnostic_registered/);
 // The conversation to continue on another device is never a test one.
 const sessions=seen.find(call=>/GROUP BY session_id,source/.test(call.sql))!;
 assert.deepEqual(sessions.params,[true]);assert.match(sessions.sql,/diagnostic_registered/);
});
