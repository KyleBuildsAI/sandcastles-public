import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {PassThrough} from "node:stream";
import docker from "../docker.js";
import {config} from "../config/env.js";
import {logEvent} from "../observability/logger.js";
import {CODEX_CHAT_IMAGE} from "./codex-chat-driver.js";

export class CodexClientError extends Error {
  constructor(public readonly code:string){super("Codex account client is unavailable.");}
}
// A warm client is started while the owner is still speaking and signs in before the request exists. It waits at most
// CODEX_WARM.wait for one request, then exits; the API stops offering it a little earlier so the two never race.
export const CODEX_WARM={wait:20000,offer:17000};
export interface Client {
  container:ReturnType<typeof docker.getContainer>;stream:import("node:stream").Duplex;created:number;
  chunks:Buffer[];drained:Promise<void>;ended:boolean;overflow:boolean;streamFailed:boolean;
}
let warm:Client|undefined,warming:Promise<Client|undefined>|undefined,warmTimer:ReturnType<typeof setTimeout>|undefined;

/** One fresh, one-shot container running the driver; it starts the Codex client and signs in right away. */
export async function startClient(waitMs:number):Promise<Client> {
  const volume=config.SANDY_CODEX_AUTH_VOLUME;if(!volume)throw new CodexClientError("account_not_ready");
  await docker.getVolume(volume).inspect();await docker.getImage(CODEX_CHAT_IMAGE).inspect();
  const driver=await readFile(new URL("./codex-chat-driver.js",import.meta.url),"utf8"),id=randomUUID();
  const container=await docker.createContainer({
    name:"sandy-chat-"+id,Image:CODEX_CHAT_IMAGE,User:"1000:1000",WorkingDir:"/chat",
    OpenStdin:true,StdinOnce:true,AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false,
    Entrypoint:["node","--input-type=module","-e"],Cmd:[driver],
    Env:["HOME=/home/node","TERM=dumb","NO_COLOR=1","SANDY_CODEX_DRIVER=1","SANDY_CODEX_INPUT_WAIT_MS="+waitMs],
    Labels:{"sandcastles.component":"voice-chat","sandcastles.chat-id":id},
    HostConfig:{
      Binds:[volume+":/home/node:rw"],ReadonlyRootfs:true,Init:true,AutoRemove:true,NetworkMode:"bridge",
      CapDrop:["ALL"],SecurityOpt:["no-new-privileges"],
      Tmpfs:{"/tmp":"rw,nosuid,nodev,size=32m","/chat":"rw,nosuid,nodev,size=4m,uid=1000,gid=1000,mode=700"},
      Memory:256*1024*1024,NanoCpus:500000000,PidsLimit:64,RestartPolicy:{Name:"no"},
    },
  });
  try{
    const stream=await container.attach({stream:true,stdin:true,stdout:true,stderr:true,hijack:true}) as import("node:stream").Duplex;
    const client:Client={container,stream,created:Date.now(),chunks:[],drained:Promise.resolve(),ended:false,overflow:false,streamFailed:false};
    let size=0;
    const stdout=new PassThrough(),stderr=new PassThrough();
    const collect=(chunk:Buffer,keep:boolean)=>{size+=chunk.length;if(size>65536){client.overflow=true;void container.kill().catch(()=>{});return;}if(keep)client.chunks.push(Buffer.from(chunk));};
    stdout.on("data",chunk=>collect(chunk,true));stderr.on("data",chunk=>collect(chunk,false));
    client.drained=new Promise<void>(resolve=>{
      const end=()=>{client.ended=true;resolve();};
      stream.once("end",end);stream.once("close",end);stream.once("error",()=>{client.streamFailed=true;end();});
    });
    docker.modem.demuxStream(stream,stdout,stderr);
    await container.start();
    return client;
  }catch(error){await container.remove({force:true}).catch(()=>{});throw error;}
}

export async function discard(client:Client):Promise<void> {
  client.stream.destroy();
  // This handle is the freshly-created, UUID-owned child, never a user ID.
  await client.container.remove({force:true}).catch(()=>{});
}

/** Starts a client ahead of a likely request. Safe to call often: at most one is ever warm. */
export async function warmCodexConversation():Promise<boolean> {
  if(warm||warming)return false;
  warming=startClient(CODEX_WARM.wait).catch(()=>{
    void logEvent("warn","voice-orchestrator","A warm conversation client could not start; the next turn starts its own.");
    return undefined;
  });
  const client=await warming;warming=undefined;
  if(!client)return false;
  warm=client;
  if(warmTimer)clearTimeout(warmTimer);
  warmTimer=setTimeout(()=>{if(warm===client){warm=undefined;void discard(client);}},CODEX_WARM.offer);
  return true;
}

/** The warm client if it is still fresh and listening, otherwise none. */
export async function takeWarm():Promise<Client|undefined> {
  if(warming)await warming;
  const client=warm;warm=undefined;if(warmTimer)clearTimeout(warmTimer);warmTimer=undefined;
  if(!client)return undefined;
  if(client.ended||Date.now()-client.created>=CODEX_WARM.offer){void discard(client);return undefined;}
  return client;
}

