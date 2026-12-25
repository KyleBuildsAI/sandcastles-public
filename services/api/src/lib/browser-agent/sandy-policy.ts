import {SandyControlError} from "../voice/control-errors.js";
import {query} from "../db.js";
import {z} from "zod";
export const Host=z.string().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const ComputerSettings=z.object({session_id:z.string().uuid(),allowed_hosts:z.array(Host).min(1).max(12),actions_enabled:z.boolean().default(true),revision:z.string().uuid().optional()}).strict();
export type ComputerPolicy=z.infer<typeof ComputerSettings>;
export const DEFAULT_HOSTS=["www.home-assistant.io","support.nabucasa.com","huggingface.co","github.com","docs.docker.com"];
export async function getComputerPolicy():Promise<ComputerPolicy|null>{
 const r=await query<{settings:unknown;guards:unknown}>("SELECT prefs->'sandy_computer' AS settings,prefs->'sandy_browser_guards' AS guards FROM user_preferences WHERE id=1");
 const value=r.rows[0]?.settings;if(value==null)return null;return ComputerSettings.parse({...value as Record<string,unknown>,...(r.rows[0].guards?ComputerSettings.pick({actions_enabled:true,revision:true}).parse(r.rows[0].guards):{})});
}
export async function isSandyComputer(id:string):Promise<boolean>{return (await getComputerPolicy())?.session_id===id;}
export function assertComputerUrl(value:string,policy:ComputerPolicy):URL{
 const u=new URL(value);
 if(u.protocol!=="https:"||u.username||u.password||(u.port&&u.port!=="443")||!policy.allowed_hosts.includes(u.hostname.toLowerCase()))throw new SandyControlError("Choose HTTPS on an allowed host, using port 443 without login details.");
 if([...u.searchParams.keys()].some(k=>/token|password|credential|secret|authorization|access_key|session|^code$/i.test(k)))throw new SandyControlError("Use a public page without authentication parameters.");
 let fragment=u.hash;try{fragment=decodeURIComponent(fragment);}catch{throw new SandyControlError("Use a public URL without encoded login details.");}
 if(/(?:^|[&#?])(?:access_token|id_token|token|code|password|secret)=/i.test(fragment))throw new SandyControlError("Use a public page without login credentials in the URL.");
 return u;
}
export function assertComputerOperation(operation:string):void{
 if(!["navigate","read","screenshot","scroll","stop"].includes(operation))throw new SandyControlError("Use a guarded action preview for links and public search fields. Account, purchase and destructive actions are blocked.");
}
