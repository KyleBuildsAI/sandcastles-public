import {test,mock} from "node:test";
import assert from "node:assert/strict";
import {PassThrough} from "node:stream";
let calls=0,blockAt=99,created=0,started=0,removed=0,killed=0,complete:((x:any)=>void)|undefined;
mock.module("../lib/voice/job-guard.js",{namedExports:{createVoiceJobGuard:()=>async()=>{calls++;if(calls>=blockAt)throw Error("Coding jobs were disabled. Saved work is retained.");}}});
mock.module("../lib/config/env.js",{namedExports:{config:{WORKSPACE_DIR:"/workspace",SANDY_CODEX_AUTH_VOLUME:"normal-cli-auth"}}});
let stream=new PassThrough();
mock.module("../lib/docker.js",{defaultExport:{
 getContainer:()=>({inspect:async()=>({Mounts:[{Destination:"/workspace",Source:"/actual-workspace"}]})}),
 getVolume:()=>({inspect:async()=>({})}),
 createContainer:async()=>{created++;stream=new PassThrough();return {attach:async()=>stream,start:async()=>{started++;},wait:()=>new Promise(r=>{complete=r;}),kill:async()=>{killed++;complete?.({StatusCode:137});stream.end();},remove:async()=>{removed++;}};},
 modem:{demuxStream:()=>{}}
}});
const {runVoiceCli}=await import("../lib/voice/job-runner.js");
const options={id:"fixture",worker:"codex" as const,directory:"/workspace/voice-jobs/fixture",prompt:"Add a README",budget:0,onLine:async()=>{}};
test("revocation between setup and start prevents invocation and removes the container",async()=>{
 calls=0;blockAt=2;
 await assert.rejects(runVoiceCli(options),/disabled/);assert.equal(created,1);assert.equal(started,0);assert.equal(removed,1);
});
test("a running worker is killed on control revocation with an honest saved result",async()=>{
 calls=0;blockAt=3;
 const result=await runVoiceCli(options);assert.equal(started,1);assert.equal(killed,1);assert.equal(removed,2);assert.equal(result.invoked,true);assert.match(result.blocked!,/disabled/);
});
