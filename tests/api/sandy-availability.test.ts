import {test} from "node:test";
import assert from "node:assert/strict";
import {getVoiceAvailability,unavailableVoiceReply,localVoiceReply,type AvailabilityDeps} from "../../services/api/src/lib/voice/availability.js";
const now=Date.parse("2026-10-20T01:00:00Z");
function deps(available=false):AvailabilityDeps{return {
  model:async()=>({name:"local-test",enabled:true,requires_workstation:true}),
  observation:async()=>({available,checked_at:new Date(now-1000).toISOString()}),now:()=>now,
};}
test("fresh unreachable service gives a useful non-executing response",async()=>{
 const result=await getVoiceAvailability(deps());assert.equal(result.state,"unavailable");assert.equal(result.reason,"service_unreachable");
 assert.equal(result.model_executed,false);assert.match(unavailableVoiceReply(result)!,/isn't reachable/);assert.match(unavailableVoiceReply(result)!,/browser on the server/);
});
test("reachable means only service reachability, not a model generation",async()=>{
 const result=await getVoiceAvailability(deps(true));assert.equal(result.state,"reachable");assert.equal(result.model_executed,false);assert.equal(unavailableVoiceReply(result),null);
});
test("disabled and non-workstation models never probe or invent device state",async()=>{
 const d=deps();d.observation=async()=>{throw Error("Probe must not run");};
 d.model=async()=>({name:"disabled",enabled:false,requires_workstation:true});let r=await getVoiceAvailability(d);assert.equal(r.reason,"model_not_enabled");assert.match(unavailableVoiceReply(r)!,/disabled/);
 d.model=async()=>({name:"other",enabled:true,requires_workstation:false});r=await getVoiceAvailability(d);assert.equal(r.state,"unknown");assert.equal(r.reason,"not_workstation_bound");
});
test("stale, invalid, missing and future checks stay unknown",async()=>{
 for(const checked_at of [null,"invalid",new Date(now-76000).toISOString(),new Date(now+10000).toISOString()]){
  const d=deps(true);d.observation=async()=>({available:true,checked_at});const r=await getVoiceAvailability(d);assert.equal(r.state,"unknown");assert.equal(unavailableVoiceReply(r),null);
 }
});
test("read failures disclose no private provider details",async()=>{
 const d=deps();d.model=async()=>{throw Error("Bearer PRIVATE_SECRET http://private/");};
 const r=await getVoiceAvailability(d);assert.equal(r.state,"unknown");assert.equal(r.reason,"check_unavailable");assert.doesNotMatch(JSON.stringify(r),/PRIVATE|private/);
});
test("greetings and microphone checks do not consume compound commands",()=>{
 for(const text of ["Hi Sandy!","Hello","Good morning, Sandy.","Sandy, can you hear me?","What's your name?"])
  assert.ok(localVoiceReply(text),text);
 for(const text of ["Hello Sandy, delete all files.","Do not say hello; wake the PC.","Say hello and run a coding job.","Remember that I say hello."])
  assert.equal(localVoiceReply(text),null,text);
 assert.match(localVoiceReply("Can you hear me?")!,/message came through/);
});
test("a stuck read returns unknown within the observation budget",async()=>{
 const d=deps();d.model=()=>new Promise(()=>{});const began=Date.now();const r=await getVoiceAvailability(d);assert.equal(r.state,"unknown");assert.ok(Date.now()-began<4500);
});
