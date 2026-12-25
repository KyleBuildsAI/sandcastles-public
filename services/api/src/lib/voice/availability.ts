// Service reachability is not proof that a particular model can generate.
// Read the existing workstation observer; never wake a PC or run inference.
export interface VoiceAvailability {
  backend:"registry"|"codex_account";
  model: string | null;
  requires_workstation: boolean | null;
  state: "reachable" | "unavailable" | "unknown";
  reason: "service_reachable" | "service_unreachable" | "status_stale" | "model_not_enabled" | "not_workstation_bound" | "check_unavailable";
  checked_at: string | null;
  model_executed: false;
}
interface Model {name:string;enabled:boolean;requires_workstation:boolean;backend?:"registry"|"codex_account"}
export interface AvailabilityDeps {
  model: () => Promise<Model>;
  observation: () => Promise<{available:boolean;checked_at:string|null}>;
  now: () => number;
}
const DEFAULT_DEPS:AvailabilityDeps={
  model:async()=>{
    const {getDeveloperSettings}=await import("./developer-settings.js");
    const {query}=await import("../db.js");
    const {safeVoiceText}=await import("./audit.js");
    const {getConversationSettings}=await import("./conversation-backend.js");
    const conversation=await getConversationSettings();
    if(conversation.backend==="codex_account"){return {name:conversation.codex_model,enabled:true,requires_workstation:false,backend:"codex_account" as const};}
    const s=await getDeveloperSettings();
    const result=await query<Model>("SELECT name,enabled,requires_workstation FROM model_registry WHERE name=$1",[s.router_model]);
    const model=result.rows[0]??{name:s.router_model,enabled:false,requires_workstation:false};
    return {...model,name:safeVoiceText(model.name,160)};
  },
  observation:async()=>{
    const {getWorkstationManager}=await import("../workstation-manager.js");
    const wm=getWorkstationManager();
    return {available:wm.isAvailable(),checked_at:wm.getLastPingAt()};
  },
  now:()=>Date.now(),
};
export async function getVoiceAvailability(deps:AvailabilityDeps=DEFAULT_DEPS):Promise<VoiceAvailability>{
  const result:VoiceAvailability={backend:"registry",model:null,requires_workstation:null,state:"unknown",reason:"check_unavailable",checked_at:null,model_executed:false};
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    // Bound this read-only observation independently of inference/execution.
    return await Promise.race([(async()=>{
      const model=await deps.model();
      result.backend=model.backend??"registry";result.model=model.name;result.requires_workstation=model.requires_workstation;
      if(!model.enabled)return {...result,state:"unavailable" as const,reason:"model_not_enabled" as const};
      if(!model.requires_workstation)return {...result,reason:"not_workstation_bound" as const};
      const observation=await deps.observation(),at=observation.checked_at?Date.parse(observation.checked_at):NaN;
      if(!Number.isFinite(at)||deps.now()-at>75000||at-deps.now()>5000)return {...result,reason:"status_stale" as const};
      return {...result,state:observation.available?"reachable" as const:"unavailable" as const,
        reason:observation.available?"service_reachable" as const:"service_unreachable" as const,checked_at:new Date(at).toISOString()};
    })(),new Promise<VoiceAvailability>(resolve=>{timer=setTimeout(()=>resolve({...result}),2500);})]);
  }catch{return {...result};}
  finally{if(timer)clearTimeout(timer);}
}
export function unavailableVoiceReply(status:VoiceAvailability):string|null{
  if(status.state!=="unavailable")return null;
  if(status.reason==="model_not_enabled")return "My selected conversation model is disabled or missing, so I can't think that one through. Pick an enabled model in Developer controls; memory, status and the browser still work.";
  return "My conversation model on the gaming PC isn't reachable right now. I can still save a memory, check job status or use the browser on the server.";
}
