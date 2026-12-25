import {spawn} from "node:child_process";

// This standalone module also runs inside the pinned worker, over stdio only.
// No relative runtime imports: the API passes the compiled module as Node code.
export const CODEX_CHAT_MODEL="gpt-6.1-sol";
export const CODEX_CHAT_MODELS=[CODEX_CHAT_MODEL,"gpt-6-luna"] as const;
export type CodexChatModel=typeof CODEX_CHAT_MODELS[number];
export const CODEX_CHAT_IMAGE="sha256:c5ef37c849575cae3d30e125dd7a198497a79b36fd67dde3a6fe5741b163c1bc";
export const CODEX_CHAT_PROFILE:Readonly<Record<string,string|number|boolean>>=Object.freeze({
  model_provider:"openai",web_search:"disabled","agents.enabled":false,
  "features.shell_tool":false,"features.apps":false,"features.multi_agent":false,
  "features.multi_agent_v2":false,"features.sleep_tool":false,"features.tool_suggest":false,
  "features.hooks":false,"features.plugins":false,"features.memories":false,
  "features.goals":false,"features.shell_snapshot":false,"features.enable_request_compression":false,
  "analytics.enabled":false,project_doc_max_bytes:0,
});
export const CODEX_EFFORTS=["low","medium","high"] as const;
export type CodexEffort=typeof CODEX_EFFORTS[number];
export interface CodexDriverInput {instructions:string;text:string;schema:Record<string,unknown>;model?:CodexChatModel;effort?:CodexEffort}
export interface CodexDriverResult {
  ok:boolean;code?:string;content?:string;model?:string;first_delta_ms?:number|null;elapsed_ms:number;
  usage?:Record<string,number>;
  /** From the request's arrival to the thread starting: near zero when the client was already signed in. */
  ready_ms?:number;
}
export function parseCodexDriverInput(value:unknown):CodexDriverInput {
  if(!value||typeof value!=="object"||Array.isArray(value))throw Error("invalid_input");
  const d=value as Record<string,unknown>;
  if(![3,4,5].includes(Object.keys(d).length)||Object.keys(d).some(k=>!["instructions","text","schema","model","effort"].includes(k))||
     (Object.hasOwn(d,"model")&&!CODEX_CHAT_MODELS.includes(d.model as CodexChatModel))||
     (Object.hasOwn(d,"effort")&&!CODEX_EFFORTS.includes(d.effort as CodexEffort))||
     typeof d.instructions!=="string"||!d.instructions.trim()||d.instructions.length>64000||
     typeof d.text!=="string"||!d.text.trim()||d.text.length>64000||
     !d.schema||typeof d.schema!=="object"||Array.isArray(d.schema)||Buffer.byteLength(JSON.stringify(d))>196608)throw Error("invalid_input");
  return d as unknown as CodexDriverInput;
}
export function verifiedCodexProfile(config:Record<string,any>,profile=CODEX_CHAT_PROFILE):boolean {
  const featureKeys=Object.keys(CODEX_CHAT_PROFILE).filter(k=>k.startsWith("features."));
  return Object.keys(config.mcp_servers??{}).length===0&&config.model_provider===profile.model_provider&&
    config.web_search==="disabled"&&config.agents?.enabled===false&&config.project_doc_max_bytes===0&&
    featureKeys.every(k=>config.features?.[k.slice(9)]===false);
}
// Dependency injection is for credential-free protocol tests. The stdio entry
// below always uses the fixed native account profile and an allowlisted model.
// The client starts and signs in at once; the request may arrive later (a warm driver), and every
// time reported (elapsed, first delta, the deadline) is measured from the request's arrival.
export function runCodexDriver(request:CodexDriverInput|Promise<CodexDriverInput>,options:{profile?:Readonly<Record<string,string|number|boolean>>;deadlineMs?:number;spawnClient?:typeof spawn}={}):Promise<CodexDriverResult> {
  if(!(request instanceof Promise))request=parseCodexDriverInput(request);
  const profile=options.profile??CODEX_CHAT_PROFILE;
  let began=Date.now(),input:CodexDriverInput|undefined,model:string=CODEX_CHAT_MODEL,signedIn=false,readyMs:number|undefined;
  return new Promise(resolve=>{
    const args=["app-server","--listen","stdio://","--strict-config"];
    for(const [key,value] of Object.entries(profile))args.push("-c",key+"="+JSON.stringify(value));
    const child=(options.spawnClient??spawn)("codex",args,{cwd:"/chat",stdio:["pipe","pipe","pipe"]});
    let pending="",bytes=0,stderrBytes=0,content="",firstDelta:number|null=null,done=false;
    let result:CodexDriverResult|undefined,killTimer:ReturnType<typeof setTimeout>|undefined;
    const usage:Record<string,number>={};
    const finish=(code?:string)=>{
      if(done)return;done=true;clearTimeout(timer);
      result={ok:!code,...(code?{code}:{content,model,first_delta_ms:firstDelta,usage,...(readyMs===undefined?{}:{ready_ms:readyMs})}),elapsed_ms:Date.now()-began};
      child.stdin.end();child.kill("SIGTERM");
      killTimer=setTimeout(()=>child.kill("SIGKILL"),200);
    };
    const send=(message:unknown)=>{if(!done)child.stdin.write(JSON.stringify(message)+"\n");};
    let timer:ReturnType<typeof setTimeout>|undefined;
    const startThread=()=>{
      if(done||!input||!signedIn)return;readyMs=Date.now()-began;
      send({method:"thread/start",id:3,params:{model,modelProvider:profile.model_provider,
        allowProviderModelFallback:false,sandbox:"read-only",approvalPolicy:"never",ephemeral:true,cwd:"/chat",baseInstructions:input.instructions}});
    };
    Promise.resolve(request).then(value=>{
      if(done)return;
      try{input=parseCodexDriverInput(value);}catch{return finish("invalid_input");}
      model=input.model??CODEX_CHAT_MODEL;began=Date.now();
      timer=setTimeout(()=>finish("deadline_exceeded"),Math.min(20000,options.deadlineMs??20000));
      startThread();
    },(reason:unknown)=>finish(typeof reason==="string"&&/^[a-z_]{1,50}$/.test(reason)?reason:"invalid_input"));
    child.stdin.on("error",()=>finish("client_transport_failed"));
    child.stderr.on("data",chunk=>{stderrBytes+=chunk.length;if(stderrBytes>65536)finish("client_output_limit");});
    child.on("error",()=>finish("client_unavailable"));
    child.on("close",()=>{clearTimeout(timer);if(killTimer)clearTimeout(killTimer);resolve(result??{ok:false,code:"client_exited",elapsed_ms:Date.now()-began});});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk=>{
      if(done)return;bytes+=Buffer.byteLength(chunk);if(bytes>524288)return finish("client_output_limit");
      pending+=chunk.toString();if(pending.length>262144)return finish("client_output_limit");
      let index:number;
      while(!done&&(index=pending.indexOf("\n"))>=0){
        const line=pending.slice(0,index);pending=pending.slice(index+1);
        let m:any;try{m=JSON.parse(line);}catch{return finish("invalid_client_frame");}
        if(!m||typeof m!=="object")return finish("invalid_client_frame");
        if(m.method&&m.id!==undefined)return finish("unexpected_tool_request");
        if(m.error)return finish("client_request_failed");
        if(m.id===0){send({method:"initialized",params:{}});send({method:"config/read",id:1,params:{includeLayers:false}});}
        else if(m.id===1){
          if(!verifiedCodexProfile(m.result?.config??{},profile))return finish("profile_not_verified");
          send({method:"account/read",id:2,params:{refreshToken:false}});
        }else if(m.id===2){
          if(m.result?.account?.type!=="chatgpt")return finish("account_not_ready");
          signedIn=true;startThread();
        }else if(m.id===3){
          const p=m.result;
          if(p?.model!==model||p?.approvalPolicy!=="never"||!p?.thread?.id||
             !["readOnly","read-only"].includes(typeof p.sandbox==="string"?p.sandbox:p.sandbox?.type)||
             (Array.isArray(p.instructionSources)&&p.instructionSources.length>0))return finish("thread_policy_not_verified");
          send({method:"turn/start",id:4,params:{threadId:p.thread.id,input:[{type:"text",text:input!.text}],effort:input!.effort??"low",outputSchema:input!.schema}});
        }
        if(m.method==="item/started"||m.method==="item/completed"){
          const item=m.params?.item;
          if(!["userMessage","agentMessage","reasoning","contextCompaction"].includes(item?.type))return finish("unexpected_tool_item");
          if(m.method==="item/completed"&&item.type==="agentMessage"){
            if(typeof item.text!=="string"||item.text.length>16384)return finish("answer_limit");
            content=item.text;
          }
        }else if(m.method==="item/agentMessage/delta"){
          if(firstDelta===null&&typeof m.params?.delta==="string"&&/\S/.test(m.params.delta))firstDelta=Date.now()-began;
        }else if(m.method==="thread/tokenUsage/updated"){
          const last=m.params?.tokenUsage?.last;
          for(const key of ["inputTokens","outputTokens","cachedInputTokens","reasoningOutputTokens","totalTokens"]){
            const value=last?.[key];if(typeof value==="number"&&Number.isSafeInteger(value)&&value>=0)usage[key]=value;
          }
        }else if(m.method==="turn/completed"){
          if(m.params?.turn?.status!=="completed"||!content)return finish("turn_not_complete");
          try{JSON.parse(content);}catch{return finish("invalid_answer");}
          finish();
        }
      }
    });
    send({method:"initialize",id:0,params:{clientInfo:{name:"sandy_conversation",title:"Sandy conversation",version:"0.1.0"}}});
  });
}
if(process.env.SANDY_CODEX_DRIVER==="1"){
  // A warm driver waits up to 30 s for its request (SANDY_CODEX_INPUT_WAIT_MS); a cold one gets it at once.
  const wait=Math.min(30000,Math.max(1000,Number(process.env.SANDY_CODEX_INPUT_WAIT_MS)||3000));
  let pending="",started=false,deliver:(value:CodexDriverInput)=>void=()=>{},refuse:(code:string)=>void=()=>{};
  const request=new Promise<CodexDriverInput>((resolve,reject)=>{deliver=resolve;refuse=reject;});
  void runCodexDriver(request).then(result=>{console.log(JSON.stringify(result));process.exitCode=result.ok?0:1;});
  const inputTimer=setTimeout(()=>{refuse("input_timeout");process.stdin.destroy();},wait);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data",chunk=>{
    if(started)return;pending+=chunk.toString();
    if(Buffer.byteLength(pending)>196608){started=true;clearTimeout(inputTimer);process.stdin.destroy();refuse("invalid_input");return;}
    const newline=pending.indexOf("\n");if(newline<0)return;started=true;clearTimeout(inputTimer);process.stdin.destroy();
    try{deliver(parseCodexDriverInput(JSON.parse(pending.slice(0,newline))));}catch{refuse("invalid_input");}
  });
}
