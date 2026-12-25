import {test,mock} from "node:test";
import assert from "node:assert/strict";
let computerId="12345678-1234-4234-a234-123456789012";
mock.module("../lib/db.js",{namedExports:{query:async()=>({rows:[{settings:{session_id:computerId,allowed_hosts:["example.org"]}}]})}});
let dockerCalls=0;
mock.module("../lib/docker.js",{defaultExport:{getContainer:()=>{dockerCalls++;throw new Error("unexpected Docker call");}}});
const {Host,ComputerSettings,assertComputerOperation,assertComputerUrl}=await import("../lib/browser-agent/sandy-policy.js");
const {ensureBrowser}=await import("../lib/browser-agent/cdp.js");
const policy=ComputerSettings.parse({session_id:computerId,allowed_hosts:["example.org"]});
test("browser policy permits exact public hosts and rejects credentials, ports and non-reading actions",()=>{
 assert.equal(assertComputerUrl("https://example.org/docs",policy).hostname,"example.org");
 for(const url of ["http://example.org/","https://example.org:444/","https://example.org.evil.test/","https://private.example.org/","https://u:p@example.org/","file:///etc/passwd","https://127.0.0.1/","https://example.org/?access_token=hidden"])assert.throws(()=>assertComputerUrl(url,policy));
 for(const name of ["localhost","127.0.0.1","*.example.org","example.org/path"])assert.equal(Host.safeParse(name).success,false);
 for(const operation of ["click","type","submit","shell","purchase","send"])assert.throws(()=>assertComputerOperation(operation));
 for(const operation of ["navigate","read","screenshot","scroll","stop"])assert.doesNotThrow(()=>assertComputerOperation(operation));
});
test("legacy browser entry points cannot open Sandy's restricted workspace",async()=>{
 await assert.rejects(ensureBrowser(computerId),/managed from Sandy/);assert.equal(dockerCalls,0);
});
