import {createHash} from "node:crypto";
import {z} from "zod";
import {SandyControlError} from "../voice/control-errors.js";
import {assertComputerUrl,type ComputerPolicy} from "./sandy-policy.js";

export interface ComputerTarget {
  id:string; kind:"link"|"input"|"search"; label:string;
  url?:string; input_index?:number; query_name?:string;
  fields?:Array<[string,string]>; value?:string;
}
export interface ComputerDocument {
  url:string; title:string; text:string; document:string; targets:ComputerTarget[];
}
export const BrowserPlan=z.object({
  session_id:z.string().uuid(), policy_hash:z.string().regex(/^[a-f0-9]{64}$/),
  snapshot:z.string().regex(/^[a-f0-9]{64}$/), target_id:z.string().regex(/^[lis][1-9][0-9]{0,4}$/),
  action:z.enum(["click","type","search"]), text:z.string().min(1).max(256).optional(),
  destination:z.string().max(2000).optional(), summary:z.string().max(500),
}).strict();
export type BrowserPlanData=z.infer<typeof BrowserPlan>;
export const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unsafe=/(?:^|[\/_.-])(?:delete|remove|logout|log[-_]?in|sign[-_]?in|oauth|auth|checkout|billing|payment|purchase|cart|unsubscribe|send|compose|admin)(?:$|[\/_.-])/i;
export function publicText(value:string):string {
  const text=value.trim();
  if(!text || text.length>256 || /\b(?:password|api[ _-]?key|access[ _-]?token|private[ _-]?key)\s*[:=]/i.test(text) || /[\u0000-\u001f]|\b(?:Bearer\s+|sk-[a-zA-Z0-9_-]{16,}|eyJ[a-zA-Z0-9_-]{20,}\.)/i.test(text))
    throw new SandyControlError("Use a public search phrase of 1–256 characters without credentials.");
  return text;
}
export function assertReadDestination(value:string,policy:ComputerPolicy):URL {
  const url=assertComputerUrl(value,policy);
  let path=url.pathname;
  for(let i=0;i<3;i++){try{const next=decodeURIComponent(path);if(next===path)break;path=next;}catch{throw new SandyControlError("This URL cannot be safely inspected.");}}
  if(unsafe.test(path) || [...url.searchParams].some(([key,val])=>/(?:^|[_-])(?:confirm|approve|execute|action|cmd|method|do)(?:$|[_-])/i.test(key)))
    throw new SandyControlError("Account, purchase, send and destructive endpoints are blocked. Choose a public reading page.");
  return url;
}
export function preparePlan(input:{action:string;target_id:string;text?:string},page:ComputerDocument,policy:ComputerPolicy):BrowserPlanData {
  if(!policy.actions_enabled)throw new SandyControlError("Browser actions are paused. Enable guarded actions in Computer controls first.");
  const target=page.targets.find(t=>t.id===input.target_id);
  if(!target)throw new SandyControlError("That target is no longer available. Refresh the page targets.");
  assertReadDestination(page.url,policy);
  let text:string|undefined,destination:string|undefined,summary:string;
  if(input.action==="click"&&target.kind==="link") {
    if(input.text!==undefined)throw new SandyControlError("A link click takes no text.");
    destination=assertReadDestination(target.url??"",policy).href;
    summary=`Open ${destination} — link “${target.label}”`;
  }else if(input.action==="type"&&target.kind==="input") {
    assertReadDestination(target.url??page.url,policy);
    text=publicText(input.text??"");summary=`Type “${text}” into the public search field “${target.label}” on ${new URL(page.url).host}. No submission.`;
  }else if(input.action==="search"&&target.kind==="search"&&target.query_name) {
    text=publicText(input.text??target.value??"");
    const url=assertReadDestination(target.url??"",policy);
    for(const [key,value] of target.fields??[])url.searchParams.set(key,value);
    url.searchParams.set(target.query_name,text);
    destination=assertReadDestination(url.href,policy).href;
    summary=`Search using a public GET request to ${destination}. Query: “${text}”`;
  }else throw new SandyControlError("Choose an available link, search field or public GET search. Other buttons and forms are blocked.");
  if((destination?.length??0)>2000)throw new SandyControlError("The destination URL is too long.");
  return BrowserPlan.parse({session_id:policy.session_id,policy_hash:digest(policy),snapshot:digest(page),target_id:target.id,action:input.action,text,destination,summary:summary.slice(0,500)});
}
export function validatePlan(frozen:BrowserPlanData,page:ComputerDocument,policy:ComputerPolicy):ComputerTarget {
  if(frozen.session_id!==policy.session_id || frozen.policy_hash!==digest(policy) || !policy.actions_enabled)
    throw new SandyControlError("Browser permissions changed or Stop invalidated this approval. Request a new preview.");
  if(frozen.snapshot!==digest(page))throw new SandyControlError("The page changed since the preview. Refresh and approve the new action.");
  const current=preparePlan({action:frozen.action,target_id:frozen.target_id,text:frozen.text},page,policy);
  if(digest(current)!==digest(frozen))throw new SandyControlError("The action changed. Request a new preview.");
  return page.targets.find(t=>t.id===frozen.target_id)!;
}

export function publicSiteSearch(value:string):ComputerTarget|null {
  const url=new URL(value);
  if(url.protocol!=="https:"||url.hostname!=="github.com")return null;
  return {id:"s101",kind:"search",label:"GitHub repositories · public search URL",url:"https://github.com/search",query_name:"q",fields:[["type","repositories"]],value:""};
}

/** Runs only our fixed inspection code in Chromium. Page text is data, never code. */
export function inspectDocument():Omit<ComputerDocument,"document"> {
  const clean=(s:string)=>s.replace(/\s+/g," ").trim().slice(0,100);
  // DOM inspection must not force synchronous layout during intercepted navigation.
  const visible=(e:Element)=>!e.closest('[hidden],[inert],[aria-hidden="true"],template')&&!/display\s*:\s*none|visibility\s*:\s*hidden/i.test(e.getAttribute("style")||"");
  const targets:ComputerTarget[]=[];
  const links=Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"));
  for(let i=0;i<links.length && targets.length<100;i++){
    const a=links[i];if(!visible(a)||a.hasAttribute("download")||a.href.length>2000)continue;
    const label=clean(a.textContent||a.getAttribute("aria-label")||a.title||"");if(!label)continue;
    targets.push({id:"l"+(i+1),kind:"link",label,url:a.href});
  }
  const fields=Array.from(document.querySelectorAll<HTMLInputElement>("input"));
  const sensitive=/pass|token|secret|credential|api.?key|csrf|email|phone|address|credit|card|payment|login|sign.?in|message|comment|reply|compose|checkout|purchase|order|delete|subscribe|send/i;
  const forms=Array.from(document.forms);
  for(let i=0;i<forms.length && i<100;i++) {
    const form=forms[i];if(form.method.toLowerCase()!=="get"||form.action.length>2000)continue;
    const inputs=fields.filter(e=>e.form===form&&!e.disabled);
    if(inputs.some(e=>sensitive.test(e.name+" "+e.type+" "+e.autocomplete)))continue;
    const query=inputs.filter(e=>visible(e)&&["text","search"].includes(e.type)&&/^(?:q|query|search|s|search_query|term|k|keywords)$/i.test(e.name));
    if(query.length!==1)continue;
    const field=query[0],other=inputs.filter(e=>e!==field);
    if(other.length>10||other.some(e=>e.type!=="hidden"||!e.name||e.name.length>80||e.value.length>100))continue;
    const label=clean(field.labels?.[0]?.textContent||field.getAttribute("aria-label")||field.placeholder||field.name);
    if(sensitive.test(label))continue;
    const input_index=fields.indexOf(field),value=field.value.slice(0,256);
    targets.push({id:"i"+(input_index+1),kind:"input",label,url:form.action,query_name:field.name,input_index,value});
    targets.push({id:"s"+(i+1),kind:"search",label:"Search · "+label,url:form.action,input_index,query_name:field.name,fields:other.map(e=>[e.name,e.value]),value});
    if(targets.filter(t=>t.kind==="search").length>=10)break;
  }
  let text="";
  if(document.body){const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);for(let node=walker.nextNode();node&&text.length<12000;node=walker.nextNode()){if(node.parentElement?.closest('script,style,noscript,template,svg,[hidden],[aria-hidden="true"]'))continue;text+=(node.textContent||"")+" ";}}
  return {url:location.href,title:document.title.slice(0,200),text:text.slice(0,12000),targets};
}
