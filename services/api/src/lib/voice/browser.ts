import type {VoiceTurnInput,VoiceTurnResponse} from "../../contracts/voice-turns.js";
import {computerOperation,computerStatus,requestComputerAction} from "../browser-agent/sandy-computer.js";
import type {ComputerDocument,ComputerTarget} from "../browser-agent/sandy-targets.js";
import {SandyControlError} from "./control-errors.js";
import {auditVoice,safeVoiceText} from "./audit.js";
import type {BrowserCommand} from "./browser-commands.js";
const normalize=(value:string)=>value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim();
export function chooseTarget(targets:ComputerTarget[],kind:ComputerTarget["kind"],value:string):ComputerTarget {
  const candidates=targets.filter(t=>t.kind===kind),term=normalize(value.replace(/^(?:link|field|input)\s+/i,""));
  if(!term)throw new SandyControlError("Name a link or field from the Computer page.");
  const prefix=kind==="link"?"l":kind==="input"?"i":"s";
  let found=candidates.filter(t=>t.id.toLowerCase()===term||t.id===prefix+term||normalize(t.label)===term);
  if(!found.length)found=candidates.filter(t=>normalize(t.label).includes(term));
  if(!found.length&&kind==="input"&&/^(?:the )?search(?: field)?$/.test(term)&&candidates.length===1)found=candidates;
  if(found.length!==1)throw new SandyControlError(found.length?"More than one target matches. Use the link or field number shown on the Computer page.":"I couldn't find that available target. Ask me to list the links or open the Computer page.");
  return found[0];
}
export async function routeBrowserTurn(request:VoiceTurnInput,command:BrowserCommand):Promise<VoiceTurnResponse> {
  try {
    if(command.operation==="help")return {speech:"I can open an allowed website, read its page, list links and scroll. Say click a link, type into its public search field, or search this site for a phrase. I'll preview each action and ask for yes, confirm. Stop browser cancels pending actions. Controls are on the Computer page."};
    if(command.operation==="stop") {await computerOperation({operation:"stop"});return {speech:"Stopped my browser and cancelled pending browser approvals. The profile and history are saved."};}
    if(!(await computerStatus()).configured)await computerOperation({operation:"create"});
    const operation=command.operation==="navigate"?command:command.operation==="scroll"?command:{operation:"read"};
    const result=await computerOperation(operation,{capture:false});
    if(!("page" in result))throw new SandyControlError("Open an allowed page first.");
    const page=result.page as ComputerDocument & {snapshot:string};
    if(command.operation==="click"||command.operation==="type"||command.operation==="search") {
      let target:ComputerTarget;
      if(command.operation==="search") {
        const searches=page.targets.filter(t=>t.kind==="search");
        if(searches.length!==1)throw new SandyControlError(searches.length?"This page has multiple search forms. Choose one on the Computer page.":"This page has no supported public GET search form. I can follow its allowed links instead.");
        target=searches[0];
      }else target=chooseTarget(page.targets,command.operation==="click"?"link":"input",command.target);
      const preview=await requestComputerAction(request,{action:command.operation,target_id:target.id,text:command.operation==="click"?undefined:command.text,snapshot:page.snapshot});
      return preview.approval;
    }
    const source=page.url.startsWith("https:")?[{title:page.title||"Browser page",url:page.url}]:undefined;
    if(command.operation==="links") {
      const links=page.targets.filter(t=>t.kind==="link").slice(0,8);
      return {speech:links.length?"Available links: "+links.map(t=>`link ${t.id.slice(1)}, ${t.label}`).join("; ")+". Say click link and its number; I'll ask for confirmation.":"There are no supported links on this page. Open an allowed public website first.",sources:source};
    }
    const text=safeVoiceText(page.text.replace(/\s+/g," ").trim(),480);
    return {speech:command.operation==="read"?`The page is ${page.title||"blank"}. Page text: ${text||"No readable text yet."}`:command.operation==="scroll"?`Scrolled ${command.direction}. ${page.title}.`:`Opened ${page.title||page.url}. Ask me to read the page, list links or search this site.`,sources:source};
  }catch(error) {
    const speech=error instanceof SandyControlError?error.message:"I couldn't complete that browser request. Check the Computer page before trying again.";
    await auditVoice("browser_request_blocked",request,speech,{},"blocked").catch(()=>{});
    return {speech};
  }
}
