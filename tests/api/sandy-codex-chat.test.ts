import {test} from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import type {spawn} from "node:child_process";
import {CODEX_CHAT_PROFILE,parseCodexDriverInput,runCodexDriver,verifiedCodexProfile} from "../../services/api/src/lib/voice/codex-chat-driver.js";
import {codexDecisionSchema,normalizeCodexDecision} from "../../services/api/src/lib/voice/codex-chat-schema.js";
import {getConversationSettings,saveConversationSettings} from "../../services/api/src/lib/voice/conversation-backend.js";
import type {ProviderAction} from "../../services/api/src/lib/voice/action-provider.js";
function config(){return {model_provider:"openai",web_search:"disabled",agents:{enabled:false},project_doc_max_bytes:0,mcp_servers:{},features:Object.fromEntries(Object.keys(CODEX_CHAT_PROFILE).filter(k=>k.startsWith("features.")).map(k=>[k.slice(9),false]))};}
const input={instructions:"You are Sandy. No tools.",text:"Hello Sandy.",schema:{type:"object",properties:{speech:{type:"string"}},required:["speech"],additionalProperties:false}};
interface Scenario{model?:string;config?:any;account?:string;policy?:string;failed?:boolean;requestTool?:boolean;stall?:boolean;huge?:boolean;rpcError?:boolean;fragmented?:boolean}
function client(s:Scenario={}){
 const received:any[]=[],processes:any[]=[];
 const launch=((_name:string,args:string[])=>{
  const c:any=new EventEmitter();c.stdin=new PassThrough();c.stdout=new PassThrough();c.stderr=new PassThrough();c.args=args;c.killed=false;
  c.kill=()=>{if(!c.killed){c.killed=true;queueMicrotask(()=>c.emit("close",0));}return true;};processes.push(c);
  const emit=(m:unknown)=>{if(!c.killed)c.stdout.write(JSON.stringify(m)+"\n");};let pending="";
  c.stdin.on("data",(chunk:Buffer)=>{pending+=chunk.toString();let n;while((n=pending.indexOf("\n"))>=0){const m=JSON.parse(pending.slice(0,n));pending=pending.slice(n+1);received.push(m);queueMicrotask(()=>{
   if(c.killed||s.stall)return;
   if(m.id===0)emit({id:0,result:{}});
   if(m.id===1)emit({id:1,result:{config:s.config??config()}});
   if(m.id===2)emit({id:2,result:{account:{type:s.account??"chatgpt",email:"PRIVATE_EMAIL",access_token:"PRIVATE_TOKEN"}}});
   if(m.id===3)emit({id:3,result:{model:s.model??m.params.model,approvalPolicy:"never",sandbox:{type:s.policy??"readOnly"},thread:{id:"fixture"},instructionSources:[]}});
   if(m.id===4){
    if(s.requestTool){emit({id:99,method:"item/commandExecution/requestApproval",params:{command:"PRIVATE_COMMAND"}});return;}
    if(s.huge){c.stdout.write("x".repeat(524289));return;}
    if(s.rpcError){emit({id:4,error:{code:-32000,message:"Bearer PRIVATE_TOKEN"}});return;}
    if(s.fragmented){
      const content='{"speech":"Hello café"}';
      const frames=[{id:4,result:{}},{method:"item/agentMessage/delta",params:{delta:"Hello"}},{method:"item/completed",params:{item:{type:"agentMessage",text:content}}},{method:"turn/completed",params:{turn:{status:"completed"}}}];
      const bytes=Buffer.from(frames.map(x=>JSON.stringify(x)+"\n").join("")),cut=bytes.indexOf(Buffer.from("é"))+1;
      c.stdout.write(bytes.subarray(0,cut));queueMicrotask(()=>c.stdout.write(bytes.subarray(cut)));return;
    }
    emit({id:4,result:{}});emit({method:"item/started",params:{item:{type:"userMessage"}}});
    emit({method:"item/agentMessage/delta",params:{delta:'{"speech":"Hello"}'}});
    emit({method:"item/completed",params:{item:{type:"agentMessage",text:'{"speech":"Hello"}'}}});
    emit({method:"thread/tokenUsage/updated",params:{tokenUsage:{last:{inputTokens:8,outputTokens:4,totalTokens:12,cachedInputTokens:-1,private_note:"PRIVATE_TOKEN"}}}});
    emit({method:"turn/completed",params:{turn:{status:s.failed?"failed":"completed"}}});
   }
  });}});return c;
 }) as unknown as typeof spawn;
 return {launch,received,processes};
}
test("a successful normal-account reply is bounded and omits account secrets",async()=>{
 const c=client(),result=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(result.ok,true);assert.equal(result.content,'{"speech":"Hello"}');assert.deepEqual(result.usage,{inputTokens:8,outputTokens:4,totalTokens:12});assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);assert(c.processes.every(p=>p.killed));
 const thread=c.received.find(m=>m.method==="thread/start");assert.equal(thread.params.sandbox,"read-only");assert.equal(thread.params.allowProviderModelFallback,false);assert.equal(thread.params.ephemeral,true);
});
test("API-key authentication cannot start a conversation turn",async()=>{
 const c=client({account:"apiKey"}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.code,"account_not_ready");assert(!c.received.some(m=>m.method==="turn/start"));
});
test("unverified tools, MCP, network search and instruction files stop before inference",async()=>{
 const variants=[{...config(),web_search:"live"},{...config(),mcp_servers:{unsafe:{}}},{...config(),agents:{enabled:true}},{...config(),project_doc_max_bytes:100}];
 for(const feature of Object.keys(config().features))variants.push({...config(),features:{...config().features,[feature]:true}});
 for(const bad of variants){const c=client({config:bad}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.code,"profile_not_verified");assert(!c.received.some(m=>m.method==="turn/start"));}
 assert.equal(verifiedCodexProfile(config()),true);
});
test("a writable thread is rejected even when the process profile was read-only",async()=>{
 const c=client({policy:"workspaceWrite"}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.code,"thread_policy_not_verified");assert(!c.received.some(m=>m.method==="turn/start"));
});
test("unexpected tool approvals terminate without approving or returning partial text",async()=>{
 const c=client({requestTool:true}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.code,"unexpected_tool_request");assert.equal(r.content,undefined);assert(!c.received.some(m=>m.id===99));
});
test("failed turns never deliver a completed-looking partial answer",async()=>{
 const c=client({failed:true}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.ok,false);assert.equal(r.code,"turn_not_complete");assert.equal(r.content,undefined);
});
test("deadlines, large output and private RPC errors terminate the owned process",async()=>{
 for(const [scenario,code] of [[{stall:true},"deadline_exceeded"],[{huge:true},"client_output_limit"],[{rpcError:true},"client_request_failed"]] as const){const c=client(scenario),r=await runCodexDriver(input,{spawnClient:c.launch,deadlineMs:30});assert.equal(r.code,code);assert(c.processes.every(p=>p.killed));assert.doesNotMatch(JSON.stringify(r),/PRIVATE/);}
});
test("the stdio envelope allows only the two named models and no credentials or execution fields",()=>{
 assert.deepEqual(parseCodexDriverInput(input),input);assert.equal(parseCodexDriverInput({...input,model:"gpt-6-luna"}).model,"gpt-6-luna");
 for(const bad of [{...input,token:"PRIVATE"},{...input,model:"other"},{...input,provider:"url"},{...input,command:"shell"},{...input,text:"x".repeat(64001)}])assert.throws(()=>parseCodexDriverInput(bad));
});
test("strict decision schemas preserve required arguments and omit only optional nulls",()=>{
 const action:ProviderAction={name:"test",description:"Fixture",read_only:true,requires_confirmation:false,args_schema:{type:"object",additionalProperties:false,properties:{count:{type:"integer",minimum:1},label:{type:"string",enum:["one","two"]}},required:["count"]}};
 const schema:any=codexDecisionSchema([action]);const args=schema.properties.action.anyOf[1].properties.args;assert.deepEqual(args.required,["count","label"]);assert.deepEqual(args.properties.label.enum,["one","two",null]);assert.equal(args.properties.count.type,"integer");
 const normalized=JSON.parse(normalizeCodexDecision(JSON.stringify({action:{name:"test",args:{count:null,label:null,unexpected:null}}}),[action]));assert.deepEqual(normalized.action.args,{count:null,unexpected:null});assert.deepEqual((codexDecisionSchema([]) as any).properties.action,{type:"null"});
});
test("backend choices default to private local behavior and require an explicit context choice",async()=>{
 const execute=(async()=>({rows:[{settings:null}]})) as any;assert.deepEqual(await getConversationSettings(execute),{backend:"registry",share_private_context:false,codex_model:"gpt-6.1-sol"});
 let writes=0;const save=(async()=>{writes++;return {rows:[{settings:{backend:"codex_account",share_private_context:false,codex_model:"gpt-6.1-sol"}}]};}) as any;
 for(const bad of [{backend:"codex_account"},{backend:"codex_account",share_private_context:1},{backend:"other",share_private_context:true},{backend:"codex_account",share_private_context:false,token:"PRIVATE"}])await assert.rejects(saveConversationSettings(bad,save));assert.equal(writes,0);
 await saveConversationSettings({backend:"codex_account",share_private_context:false},save);assert.equal(writes,1);
 await assert.rejects(getConversationSettings((async()=>({rows:[{settings:{backend:"unexpected"}}]})) as any));
});

test("fragmented UTF-8 native replies preserve names and accents",async()=>{const c=client({fragmented:true}),r=await runCodexDriver(input,{spawnClient:c.launch});assert.equal(r.ok,true);assert.equal(JSON.parse(r.content!).speech,"Hello café");});


test("a selected Luna reply verifies the same read-only boundary and never falls back to Sol",async()=>{
 const c=client(),r=await runCodexDriver({...input,model:"gpt-6-luna"},{spawnClient:c.launch});assert.equal(r.ok,true);assert.equal(r.model,"gpt-6-luna");assert.equal(c.received.find(m=>m.method==="thread/start").params.model,"gpt-6-luna");
 const mismatch=client({model:"gpt-6.1-sol"}),blocked=await runCodexDriver({...input,model:"gpt-6-luna"},{spawnClient:mismatch.launch});assert.equal(blocked.code,"thread_policy_not_verified");assert(!mismatch.received.some(m=>m.method==="turn/start"));
 for(const model of ["gpt-6-astra","http://private",null,{},"gpt-6-luna;sh"]){const denied=client();assert.throws(()=>runCodexDriver({...input,model} as any,{spawnClient:denied.launch}));assert.equal(denied.processes.length,0);}
});

test("legacy settings default to Sol and omitted choices preserve the stored model atomically",async()=>{
 const read=(async()=>({rows:[{settings:{backend:"codex_account",share_private_context:true}}]})) as any;assert.equal((await getConversationSettings(read)).codex_model,"gpt-6.1-sol");
 const calls:any[]=[];const write=(async(sql:string,args:any[])=>{calls.push({sql,args});return {rows:[{settings:{backend:"codex_account",share_private_context:false,codex_model:"gpt-6-luna"}}]};}) as any;
 const saved=await saveConversationSettings({backend:"codex_account",share_private_context:false},write);assert.equal(saved.codex_model,"gpt-6-luna");assert.equal(calls.length,1);assert.equal(calls[0].args[1],false);assert.match(calls[0].sql,/user_preferences.prefs#>>/);
 await saveConversationSettings({backend:"codex_account",share_private_context:false,codex_model:"gpt-6-luna"},write);assert.equal(calls[1].args[1],true);
 await assert.rejects(saveConversationSettings({backend:"codex_account",share_private_context:false,codex_model:"gpt-6-astra"},write));assert.equal(calls.length,2);
});
