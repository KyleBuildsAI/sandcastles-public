import {randomUUID} from "node:crypto";
import pool,{query} from "../db.js";
import {checkTrust} from "../security/trust-rules.js";
import {auditVoice,safeVoiceText} from "../voice/audit.js";
import {SandyControlError} from "../voice/control-errors.js";
import {issueConfirmation} from "../voice/confirmations.js";
import type {VoiceTurnInput,VoiceTurnResponse} from "../../contracts/voice-turns.js";
import {Cdp,ensureBrowser,stopBrowser} from "./cdp.js";
import {isolatedStatus,stopIsolatedBrowser} from "./isolated.js";
import {ComputerSettings,DEFAULT_HOSTS,assertComputerUrl,assertComputerOperation,getComputerPolicy,type ComputerPolicy} from "./sandy-policy.js";
import {BrowserPlan,digest,inspectDocument,publicSiteSearch,preparePlan,validatePlan,assertReadDestination,publicText,type ComputerDocument,type BrowserPlanData} from "./sandy-targets.js";

let busy=false,stopGeneration=0;
const controllers=new Map<string,{cdp:Cdp;policyHash:string;base:string}>();
function closeController(id:string){const controller=controllers.get(id);controllers.delete(id);controller?.cdp.close();}
async function append(policy:ComputerPolicy,event:string,summary:string,details:unknown={}) {
  await auditVoice(event,{source:"dashboard",session_id:policy.session_id},summary,details,"recorded");
  await query("UPDATE browser_sessions SET updated_at=now(),messages=messages||$2::jsonb WHERE id=$1",[policy.session_id,JSON.stringify([{role:"system",content:safeVoiceText(summary,800),at:new Date().toISOString()}])]);
}
const savePolicySql="UPDATE user_preferences SET prefs=jsonb_set(jsonb_set(prefs,'{sandy_computer}',$1::jsonb,true),'{sandy_browser_guards}',$2::jsonb,true),updated_at=now() WHERE id=1";
const policyValues=(policy:ComputerPolicy)=>[JSON.stringify({session_id:policy.session_id,allowed_hosts:policy.allowed_hosts}),JSON.stringify({actions_enabled:policy.actions_enabled,revision:policy.revision})];
async function savePolicy(policy:ComputerPolicy) {await query(savePolicySql,policyValues(policy));}
async function invalidateApprovals() {
  // Rotate only the approval revision so Stop cannot undo a concurrent pause.
  await query("UPDATE user_preferences SET prefs=jsonb_set(prefs,'{sandy_browser_guards}',COALESCE(prefs->'sandy_browser_guards','{}'::jsonb)||$1::jsonb,true),updated_at=now() WHERE id=1",[JSON.stringify({revision:randomUUID()})]);
}
export async function computerStatus() {
  const policy=await getComputerPolicy();
  if(!policy)return {configured:false,allowed_hosts:DEFAULT_HOSTS,actions_enabled:true,mode:"guarded_public",running:false,persistent_profile:true,history:[]};
  const session=await query<{last_url:string|null;messages:unknown[]}>("SELECT last_url,messages FROM browser_sessions WHERE id=$1",[policy.session_id]);
  return {configured:true,...policy,...await isolatedStatus(policy.session_id),mode:"guarded_public",last_url:session.rows[0]?.last_url??null,history:(session.rows[0]?.messages??[]).slice(-20),busy};
}
async function createComputer() {
  const client=await pool.connect();
  try {
    await client.query("BEGIN");await client.query("SELECT pg_advisory_xact_lock(hashtext('sandy-computer'))");
    await client.query("INSERT INTO user_preferences(id,prefs) VALUES(1,'{}'::jsonb) ON CONFLICT(id) DO NOTHING");
    const r=await client.query<{settings:unknown;guards:unknown}>("SELECT prefs->'sandy_computer' AS settings,prefs->'sandy_browser_guards' AS guards FROM user_preferences WHERE id=1 FOR UPDATE");
    const policy=ComputerSettings.parse({...((r.rows[0]?.settings??{session_id:randomUUID(),allowed_hosts:DEFAULT_HOSTS}) as Record<string,unknown>),...(r.rows[0]?.guards?ComputerSettings.pick({actions_enabled:true,revision:true}).parse(r.rows[0].guards):{})});
    await client.query("INSERT INTO browser_sessions(id,title,status) VALUES($1,'Sandy Computer','stopped') ON CONFLICT(id) DO NOTHING",[policy.session_id]);
    await client.query(savePolicySql,policyValues(policy));
    await client.query("COMMIT");return policy;
  }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
}
async function configurePage(cdp:Cdp,policy:ComputerPolicy) {
  await cdp.page("Emulation.setScriptExecutionDisabled",{value:true});
  await cdp.page("Network.setBypassServiceWorker",{bypass:true});
  await cdp.send("Browser.setDownloadBehavior",{behavior:"deny"});
  let images=0;
  cdp.onEvent((method,params)=>{
    if(method==="Page.frameNavigated"&&!(params.frame as {parentId?:string})?.parentId)images=0;
    if(method==="Fetch.authRequired") {void cdp.page("Fetch.continueWithAuth",{requestId:params.requestId,authChallengeResponse:{response:"CancelAuth"}}).catch(()=>{});return;}
    if(method!=="Fetch.requestPaused")return;
    const request=params.request as {url?:string;method?:string}|undefined;
    void (async()=>{
      try {
        if(params.resourceType==="Image"&&++images>12)throw new SandyControlError("Page image budget exceeded");
        if(!request||!["GET","HEAD"].includes(request.method??"")||["Script","Media","Font","EventSource","WebSocket","Ping"].includes(String(params.resourceType)))throw new SandyControlError("Read-only request");
        if(params.resourceType==="Document")assertReadDestination(request.url??"",policy);
        else if(!request.url?.startsWith("data:"))assertComputerUrl(request.url??"",policy);
        await cdp.page("Fetch.continueRequest",{requestId:params.requestId});
      }catch{await cdp.page("Fetch.failRequest",{requestId:params.requestId,errorReason:"BlockedByClient"}).catch(()=>{});}
    })();
  });
  await cdp.page("Fetch.enable",{patterns:[{urlPattern:"*",requestStage:"Request"}],handleAuthRequests:true});
}
async function evaluateDocument<T>(cdp:Cdp,expression:string):Promise<{value:T;document:string}> {
  const tree=await cdp.page("Page.getFrameTree") as {frameTree:{frame:{id:string;loaderId:string}}};
  const context=await cdp.page("Page.createIsolatedWorld",{frameId:tree.frameTree.frame.id,worldName:"sandy-controls"}) as {executionContextId:number};
  const result=await cdp.page("Runtime.evaluate",{expression,contextId:context.executionContextId,returnByValue:true,awaitPromise:false,timeout:5000}) as {result?:{value:T};exceptionDetails?:unknown};
  if(result.exceptionDetails)throw new SandyControlError("The page changed during inspection. Refresh its targets.");
  return {value:result.result?.value as T,document:tree.frameTree.frame.id+":"+tree.frameTree.frame.loaderId};
}
async function inspect(cdp:Cdp,policy:ComputerPolicy):Promise<ComputerDocument> {
  const inspected=await evaluateDocument<Omit<ComputerDocument,"document">>(cdp,`(${inspectDocument.toString()})()`),raw=inspected.value;
  if(raw.url!=="about:blank")assertReadDestination(raw.url,policy);
  // Do not expose credential links or unsupported targets to a planner/UI.
  raw.targets=raw.targets.filter(target=>{
    try {
      if(target.url)assertReadDestination(target.url,policy);
      if(target.value)publicText(target.value);
      return true;
    }catch{return false;}
  });
  const siteSearch=publicSiteSearch(raw.url);
  if(siteSearch&&!raw.targets.some(target=>target.kind==="search"))raw.targets.push(siteSearch);
  return {...raw,document:inspected.document};
}
async function pageView(cdp:Cdp,policy:ComputerPolicy,page?:ComputerDocument,capture=true) {
  const current=page??await inspect(cdp,policy);
  const captureStarted=Date.now();
  let image:string|undefined,timer:ReturnType<typeof setTimeout>|undefined;
  if(capture) {
    try {image=await Promise.race([cdp.screenshotJpeg().then(b=>b.toString("base64")).catch(()=>undefined),new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),4000);})]);}
    finally{if(timer)clearTimeout(timer);}
  }
  return {...current,text:safeVoiceText(current.text,12000),snapshot:digest(current),...(image?{image}:{}),image_capture_ms:capture?Date.now()-captureStarted:0,image_status:image?"ready":capture?"unavailable":"not_requested"};
}
async function trust(policy:ComputerPolicy,url:string,write=false) {
  const result=await checkTrust({tool:"sandy_browser",source:url==="about:blank"?"sandy-computer":new URL(url).hostname,action:write?"write":"read",description:write?"Perform an exactly approved public browser action":"Read a public page in Sandy's isolated computer"},{taskId:null});
  if(result.decision==="deny"||result.hardLimitTier)throw new SandyControlError("An existing trust rule blocks this browser operation.");
}
async function withComputer<T>(operation:(policy:ComputerPolicy,cdp:Cdp,generation:number)=>Promise<T>):Promise<T> {
  if(busy)throw new SandyControlError("The computer is busy. Stop remains available.");
  busy=true;const generation=stopGeneration;let cdp:Cdp|undefined;
  try {
    const policy=await getComputerPolicy();if(!policy)throw new SandyControlError("Create Sandy's computer first.");
    let entry=controllers.get(policy.session_id);
    if(entry?.policyHash!==digest(policy)) {
      closeController(policy.session_id);
      const base=await ensureBrowser(policy.session_id,{sandy:true}),guard=await Cdp.connect(base);
      await configurePage(guard,policy);
      entry={cdp:guard,policyHash:digest(policy),base};
      const active=entry;controllers.set(policy.session_id,active);
      guard.onClose(()=>{if(controllers.get(policy.session_id)!==active)return;controllers.delete(policy.session_id);void stopIsolatedBrowser(policy.session_id).catch(()=>{});});
    }
    // Keep interception on its own connection while short-lived command clients
    // inspect/navigate/capture. Closing a slow capture cannot detach the guard.
    cdp=await Cdp.connect(entry!.base);
    if(generation!==stopGeneration)throw new SandyControlError("The computer was stopped. Request a new action.");
    return await operation(policy,cdp,generation);
  }catch(error){
    if(cdp&&!(error instanceof SandyControlError)) {
      const policy=await getComputerPolicy().catch(()=>null);
      if(policy){closeController(policy.session_id);cdp.close();await stopIsolatedBrowser(policy.session_id).catch(()=>{});}else cdp.close();
    }
    throw error;
  }finally{cdp?.close();busy=false;}
}
export async function requestComputerAction(request:VoiceTurnInput,input:{action:string;target_id:string;text?:string;snapshot?:string}) {
  return withComputer(async(policy,cdp,generation)=>{
    const page=await inspect(cdp,policy);
    if(input.snapshot&&input.snapshot!==digest(page))throw new SandyControlError("The page changed. Refresh targets before previewing.");
    const plan=preparePlan(input,page,policy);
    await trust(policy,plan.destination??page.url,true);
    const latest=await getComputerPolicy();
    if(!latest||digest(latest)!==digest(policy)||generation!==stopGeneration)throw new SandyControlError("Permissions changed. Request a new preview.");
    const approval=await issueConfirmation(request,{intent:"action",target_project:null,worker:"codex",prompt:"",risk_level:"medium",speech:plan.summary,action:{name:"sandy_browser",args:{}}},{kind:"browser",plan},plan.summary);
    await append(policy,"computer_preview",plan.summary,{action:plan.action,target_id:plan.target_id,trust_scope:"once"});
    return {...await computerStatus(),page:{...page,text:safeVoiceText(page.text,12000),snapshot:digest(page)},approval,preview:{action:plan.action,label:page.targets.find(t=>t.id===plan.target_id)!.label,url:plan.destination,text:plan.text,summary:plan.summary}};
  });
}
/** Only the existing consumed confirmation envelope can reach this executor. */
export async function performComputerAction(request:VoiceTurnInput,value:unknown):Promise<VoiceTurnResponse> {
  const plan=BrowserPlan.parse(value),current=await getComputerPolicy();
  if(!current||digest(current)!==plan.policy_hash||!current.actions_enabled||!(await isolatedStatus(current.session_id)).running)
    return {speech:"The computer was stopped or its permissions changed. Request a new preview."};
  try {
    return await withComputer(async(policy,cdp,generation)=>{
      const page=await inspect(cdp,policy),target=validatePlan(plan,page,policy);
      await trust(policy,plan.destination??page.url,true);
      const latest=await getComputerPolicy();
      if(!latest||digest(latest)!==plan.policy_hash||generation!==stopGeneration)throw new SandyControlError("Stop or a permission change cancelled this action.");
      if(plan.action==="type") {
        await evaluateDocument(cdp,`(()=>{const e=document.querySelectorAll('input')[${target.input_index}];if(location.href!==${JSON.stringify(page.url)}||!e||e.disabled||!['text','search'].includes(e.type)||e.name!==${JSON.stringify(target.query_name)}||e.form?.method!=='get'||e.form?.action!==${JSON.stringify(target.url)})throw new Error('Search field changed');e.value=${JSON.stringify(plan.text)};})()`);
      }else await cdp.navigate(plan.destination!);
      const after=await inspect(cdp,policy);
      const speech=plan.action==="type"?"Entered the search text. It has not been submitted.":`Opened ${safeVoiceText(after.title||after.url,180)}.`;
      await append(policy,"computer_action",speech,{action:plan.action,target_id:plan.target_id,url:after.url,trust_scope:"once"});
      await query("UPDATE browser_sessions SET status='idle',last_url=$2 WHERE id=$1",[policy.session_id,after.url]);
      await auditVoice("browser_action_outcome",request,speech,{action:plan.action,target_id:plan.target_id},"completed");
      return {speech,sources:[{title:after.title||"Current browser page",url:after.url}]};
    });
  }catch(error) {
    const speech=error instanceof SandyControlError?error.message:"The browser action could not be verified. Refresh the page before requesting another action.";
    await auditVoice("browser_action_outcome",request,speech,{action:plan.action,target_id:plan.target_id},"blocked").catch(()=>{});
    return {speech};
  }
}
export async function computerOperation(body:unknown,options:{capture?:boolean}={}) {
  if(!body||typeof body!=="object"||Array.isArray(body))throw new SandyControlError("Choose a computer operation.");
  const d=body as Record<string,unknown>;
  if(Object.keys(d).some(k=>!["operation","url","allowed_hosts","direction","enabled","action","target_id","text","snapshot","session_id"].includes(k))||typeof d.operation!=="string")throw new SandyControlError("Unsupported operation fields.");
  if(d.operation==="stop") {
    if(Object.keys(d).length!==1)throw new SandyControlError("Stop takes no extra fields.");
    stopGeneration++;
    const policy=await getComputerPolicy();
    if(policy){await invalidateApprovals();closeController(policy.session_id);await stopBrowser(policy.session_id);await query("UPDATE browser_sessions SET status='stopped' WHERE id=$1",[policy.session_id]);await append(policy,"computer_stopped","Stopped the computer and invalidated pending browser approvals. Profile and history retained.");}
    return computerStatus();
  }
  if(d.operation==="preview") {
    if(Object.keys(d).some(k=>!["operation","action","target_id","text","snapshot","session_id"].includes(k))||typeof d.action!=="string"||typeof d.target_id!=="string"||typeof d.snapshot!=="string"||typeof d.session_id!=="string"||!/^[0-9a-f-]{36}$/.test(d.session_id)||(d.text!==undefined&&typeof d.text!=="string"))throw new SandyControlError("Choose a current page target and a valid action preview.");
    return requestComputerAction({text:"Browser preview: "+d.action+" "+d.target_id,source:"dashboard",session_id:d.session_id},{action:d.action,target_id:d.target_id,text:d.text as string|undefined,snapshot:d.snapshot});
  }
  if(d.operation==="create"||d.operation==="allow_hosts"||d.operation==="set_actions") {
    if(busy)throw new SandyControlError("The computer is busy. Stop it before changing controls.");
    busy=true;
    try {
      if(d.operation==="create") {if(Object.keys(d).length!==1)throw new SandyControlError("Create takes no extra fields.");await createComputer();return await computerStatus();}
      const policy=await getComputerPolicy();if(!policy)throw new SandyControlError("Create Sandy's computer first.");
      if(Object.keys(d).length!==2||(d.operation==="allow_hosts"?!Array.isArray(d.allowed_hosts):typeof d.enabled!=="boolean"))throw new SandyControlError("Choose valid computer controls.");
      stopGeneration++;
      const next=ComputerSettings.parse({...policy,revision:randomUUID(),...(d.operation==="allow_hosts"?{allowed_hosts:[...new Set(d.allowed_hosts as string[])]}:{actions_enabled:d.enabled})});
      await savePolicy(next);closeController(policy.session_id);await stopBrowser(policy.session_id);
      await append(next,"computer_policy","Updated browser guardrails, invalidated pending approvals and stopped the computer.",{allowed_hosts:next.allowed_hosts,actions_enabled:next.actions_enabled});
      return await computerStatus();
    }finally{busy=false;}
  }
  assertComputerOperation(d.operation);
  if(d.operation==="navigate") {
    if(Object.keys(d).length!==2||typeof d.url!=="string"||d.url.length>2000)throw new SandyControlError("Choose a public URL.");
  }else if(d.operation==="scroll") {
    if(Object.keys(d).length!==2||!["up","down"].includes(String(d.direction)))throw new SandyControlError("Choose up or down.");
  }else if(Object.keys(d).length!==1)throw new SandyControlError("This operation takes no extra fields.");
  // Check before starting a container or requesting any network access.
  const policy=await getComputerPolicy();if(!policy)throw new SandyControlError("Create Sandy's computer first.");
  const destination=d.operation==="navigate"?assertReadDestination(String(d.url),policy).href:"about:blank";
  await trust(policy,destination);
  return withComputer(async(policy,cdp)=>{
    if(d.operation==="navigate")await cdp.navigate(assertReadDestination(destination,policy).href);
    if(d.operation==="scroll")await cdp.evaluate(`window.scrollBy(0,${d.direction==="up"?"-":""}window.innerHeight*0.8)`);
    const page=await inspect(cdp,policy);
    await trust(policy,page.url);
    await query("UPDATE browser_sessions SET status='idle',last_url=$2 WHERE id=$1",[policy.session_id,page.url]);
    const view=await pageView(cdp,policy,page,options.capture!==false);
    await append(policy,"computer_"+d.operation,"Read public page: "+safeVoiceText(page.title||page.url,160),{url:page.url,operation:d.operation,trust_scope:"once",image_status:view.image_status,image_capture_ms:view.image_capture_ms});
    return {...await computerStatus(),page:view};
  });
}
setInterval(()=>{void(async()=>{
  if(busy)return;const p=await getComputerPolicy();if(!p)return;
  const r=await query("SELECT 1 FROM browser_sessions WHERE id=$1 AND updated_at<now()-interval '15 minutes'",[p.session_id]);
  const state=await isolatedStatus(p.session_id);
  if(r.rowCount&&(state.running||state.egress_running)){stopGeneration++;await invalidateApprovals();closeController(p.session_id);await stopIsolatedBrowser(p.session_id);await append(p,"computer_idle_stop","Stopped the idle computer after fifteen minutes; pending approvals cancelled. Profile retained.");}
})().catch(()=>{});},60000).unref();
