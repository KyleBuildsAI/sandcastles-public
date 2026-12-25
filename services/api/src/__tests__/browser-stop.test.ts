import {test,mock} from "node:test";
import assert from "node:assert/strict";
const id="12345678-1234-4234-a234-123456789012",removed=new Set<string>(),removing=new Set<string>();let removals=0,wrongOwner=false;
mock.module("../lib/config/env.js",{namedExports:{config:{WORKSPACE_DIR:"/workspace"}}});
mock.module("../lib/browser-agent/sandy-policy.js",{namedExports:{getComputerPolicy:async()=>null}});
mock.module("../lib/docker.js",{defaultExport:{getContainer:(name:string)=>({inspect:async()=>{if(removed.has(name))throw {statusCode:404};return {State:{Running:true},Config:{Labels:{"sandy.session":wrongOwner?"other":id}}};},stop:async()=>{await new Promise(r=>setTimeout(r,5));},remove:async()=>{if(removing.has(name))throw {statusCode:409};removing.add(name);await new Promise(r=>setTimeout(r,5));removed.add(name);removing.delete(name);removals++;}})}});
const {stopIsolatedBrowser}=await import("../lib/browser-agent/isolated.js");
test("concurrent Stop requests share one teardown instead of racing Docker removal",async()=>{
 await Promise.all([stopIsolatedBrowser(id),stopIsolatedBrowser(id),stopIsolatedBrowser(id)]);assert.equal(removals,2);await stopIsolatedBrowser(id);assert.equal(removals,2);
});
test("Stop refuses a container whose owner label differs",async()=>{
 removed.clear();wrongOwner=true;await assert.rejects(stopIsolatedBrowser(id),/ownership/);assert.equal(removals,2);
});
