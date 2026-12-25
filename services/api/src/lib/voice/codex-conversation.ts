import {codexAccountCounts} from "./codex-chat-metrics.js";
import {CODEX_CHAT_MODEL,parseCodexDriverInput,type CodexDriverInput,type CodexDriverResult} from "./codex-chat-driver.js";
import {CodexClientError,discard,startClient,takeWarm,type Client} from "./codex-warm.js";
export class CodexConversationError extends Error {
  constructor(public readonly code:string){super("Codex account conversation is unavailable.");}
}
let active=false;

export async function codexConversation(input:CodexDriverInput):Promise<{content:string;account_usage:Record<string,number>;model:string;first_delta_ms:number|null;account_timings:Record<string,number>}> {
  input=parseCodexDriverInput(input);const model=input.model??CODEX_CHAT_MODEL;
  if(active)throw new CodexConversationError("busy");active=true;
  const began=Date.now(),account_timings:Record<string,number>={};
  let client:Client|undefined,timer:ReturnType<typeof setTimeout>|undefined;
  try{
    client=await takeWarm();account_timings.warm=client?1:0;
    client??=await startClient(3000);
    const current=client;
    timer=setTimeout(()=>{void current.container.kill().catch(()=>{});},24000);
    const clientStarted=Date.now();account_timings.setup_ms=clientStarted-began;
    current.stream.write(JSON.stringify(input)+"\n");
    await current.drained;
    account_timings.client_ms=Date.now()-clientStarted;
    if(Date.now()-clientStarted>=24000)throw new CodexConversationError("deadline_exceeded");
    if(current.overflow||current.streamFailed)throw new CodexConversationError("client_transport_failed");
    let result:CodexDriverResult;try{result=JSON.parse(Buffer.concat(current.chunks).toString("utf8").trim());}catch{throw new CodexConversationError("invalid_client_result");}
    if(result.ok!==true)throw new CodexConversationError(typeof result.code==="string"&&/^[a-z_]{1,50}$/.test(result.code)?result.code:"client_failed");
    if(result.model!==model||typeof result.content!=="string"||!result.content||result.content.length>16384)throw new CodexConversationError("invalid_client_result");
    if(Number.isFinite(result.elapsed_ms)&&result.elapsed_ms>=0)account_timings.driver_ms=result.elapsed_ms;
    if(typeof result.ready_ms==="number"&&Number.isFinite(result.ready_ms)&&result.ready_ms>=0)account_timings.ready_ms=result.ready_ms;
    return {content:result.content,account_usage:codexAccountCounts(result.usage),model,first_delta_ms:typeof result.first_delta_ms==="number"&&Number.isFinite(result.first_delta_ms)?result.first_delta_ms:null,account_timings};
  }catch(error){if(error instanceof CodexConversationError)throw error;if(error instanceof CodexClientError)throw new CodexConversationError(error.code);throw new CodexConversationError("client_unavailable");}
  finally{
    const cleanup=Date.now();
    if(timer)clearTimeout(timer);
    // The driver exits after answering and the container removes itself; this is the backstop, and the reply
    // doesn't wait for it.
    if(client)void discard(client);
    account_timings.cleanup_ms=Date.now()-cleanup;account_timings.total_ms=Date.now()-began;
    active=false;
  }
}
