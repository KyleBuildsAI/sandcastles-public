import {test,mock} from "node:test";
import assert from "node:assert/strict";
import {browserCommand} from "../lib/voice/browser-commands.js";
let calls:unknown[]=[],previews:unknown[]=[];
const page={url:"https://example.com/",title:"Docs",text:"Read me",snapshot:"hash",targets:[{id:"l12",kind:"link",label:"Documentation",url:"https://example.com/docs"},{id:"i1",kind:"input",label:"Search",value:""},{id:"s1",kind:"search",label:"Search"}]};
mock.module("../lib/browser-agent/sandy-computer.js",{namedExports:{computerStatus:async()=>({configured:true}),computerOperation:async(body:unknown)=>{calls.push(body);return {page};},requestComputerAction:async(request:unknown,body:unknown)=>{previews.push({request,body});return {approval:{speech:"Confirm exact action",needs_confirmation:true,confirm_token:"fixture"}};}}});
mock.module("../lib/voice/audit.js",{namedExports:{auditVoice:async()=>{},safeVoiceText:(s:string,n:number)=>s.slice(0,n)}});
const {chooseTarget,routeBrowserTurn}=await import("../lib/voice/browser.js");
const request={text:"Click link 12",source:"dashboard" as const,session_id:"owner-session"};
test("browser commands have an explicit bounded grammar and preserve ordinary conversation",()=>{
 assert.deepEqual(browserCommand("Sandy, open Home Assistant Voice."),{operation:"navigate",url:"https://www.home-assistant.io/voice-pe/"});
 assert.deepEqual(browserCommand("click link 12"),{operation:"click",target:"12"});
 assert.deepEqual(browserCommand('type "voice assistant" into the search field'),{operation:"type",target:"search field",text:"voice assistant"});
 assert.deepEqual(browserCommand("search this site for faster voice"),{operation:"search",text:"faster voice"});
 assert.deepEqual(browserCommand("stop browser"),{operation:"stop"});
 for(const text of ["hello Sandy","what jobs are running?","don't click link 12","do not open github.com","scroll down and delete everything","open https://example.com and send mail"])assert.equal(browserCommand(text),null,text);
});
test("voice link/type/search commands only request an existing one-use confirmation",async()=>{
 for(const command of [{operation:"click" as const,target:"12"},{operation:"type" as const,target:"search field",text:"voice"},{operation:"search" as const,text:"voice"}]){
  const result=await routeBrowserTurn(request,command);assert.equal(result.needs_confirmation,true);
 }
 assert.equal(previews.length,3);assert.deepEqual(calls,[{operation:"read"},{operation:"read"},{operation:"read"}]);
 assert.match((await routeBrowserTurn(request,{operation:"links"})).speech,/link 12, Documentation/);
 await routeBrowserTurn(request,{operation:"stop"});assert.deepEqual(calls.at(-1),{operation:"stop"});
});
test("ambiguous and missing targets never select the first match",()=>{
 assert.equal(chooseTarget(page.targets as any,"link","12").id,"l12");
 assert.throws(()=>chooseTarget([...page.targets,{id:"l13",kind:"link",label:"Documentation"}] as any,"link","Documentation"),/More than one/);
 assert.throws(()=>chooseTarget(page.targets as any,"input","password"),/couldn't find/);
});
