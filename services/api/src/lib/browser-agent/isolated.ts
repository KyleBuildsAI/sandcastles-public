import {createServer,type Server,type Socket} from "node:net";
import {PassThrough} from "node:stream";
import {mkdir,writeFile,readFile} from "node:fs/promises";
import {join} from "node:path";
import docker from "../docker.js";
import {config} from "../config/env.js";
import {getComputerPolicy} from "./sandy-policy.js";

const IMAGE=process.env.BROWSER_IMAGE??"mcr.microsoft.com/playwright:v1.58.2-noble";
const CHROME=process.env.BROWSER_CHROMIUM_PATH??"/ms-playwright/chromium-1208/chrome-linux64/chrome";
const NETWORK="sandy-browser-egress";
const bridges=new Map<string,{server:Server;sockets:Set<Socket>;base:string}>();
const locks=new Map<string,Promise<string>>();
const stopping=new Map<string,Promise<void>>();
export const isolatedName=(id:string)=>"sandy-computer-"+id;
const proxyName=(id:string)=>"sandy-egress-"+id;
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function exists(name:string){try{return await docker.getContainer(name).inspect();}catch(e){if((e as {statusCode?:number}).statusCode===404)return null;throw e;}}

async function controlBridge(id:string):Promise<string>{
 const found=bridges.get(id);if(found)return found.base;
 const sockets=new Set<Socket>();
 // Only the API loopback can reach this bridge. Docker exec transports raw
 // HTTP/WebSocket bytes to Chromium's loopback; no browser port is published.
 const script='const n=require("net").connect(9222,"127.0.0.1");process.stdin.pipe(n);n.pipe(process.stdout);n.on("error",()=>process.exit(1));n.on("close",()=>process.exit(0));process.stdin.on("end",()=>n.end());';
 const server=createServer(socket=>{
  sockets.add(socket);socket.on("close",()=>sockets.delete(socket));
  void (async()=>{
   const exec=await docker.getContainer(isolatedName(id)).exec({Cmd:["node","-e",script],AttachStdin:true,AttachStdout:true,AttachStderr:true,Tty:false});
   const stream=await exec.start({hijack:true,stdin:true});
   const out=new PassThrough(),err=new PassThrough();err.resume();docker.modem.demuxStream(stream,out,err);
   socket.pipe(stream);out.pipe(socket);socket.on("close",()=>stream.destroy());stream.on("end",()=>socket.end());stream.on("error",()=>socket.destroy());
  })().catch(()=>socket.destroy());
 });
 await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",()=>resolve());});
 const address=server.address();if(!address||typeof address==="string")throw new Error("Control bridge unavailable");
 const base="http://127.0.0.1:"+address.port;bridges.set(id,{server,sockets,base});return base;
}

async function start(id:string):Promise<string>{
 const policy=await getComputerPolicy();if(!policy||policy.session_id!==id)throw new Error("Computer is not configured");
 const dir=join(config.WORKSPACE_DIR,".sandy-computer",id);await mkdir(dir,{recursive:true,mode:0o700});
 await writeFile(join(dir,"policy.json"),JSON.stringify(policy),{mode:0o600});
 await writeFile(join(dir,"egress.py"),await readFile(new URL("../../../config/sandy-egress.py",import.meta.url)),{mode:0o600});
 const api=await docker.getContainer(process.env.HOSTNAME??"").inspect();
 const mount=api.Mounts.find(m=>m.Destination===config.WORKSPACE_DIR);if(!mount)throw new Error("Workspace storage is unavailable");
 await writeFile(join(dir,"browser-policy.json"),JSON.stringify({DefaultJavaScriptSetting:2,PasswordManagerEnabled:false,SyncDisabled:true,DownloadRestrictions:3,DefaultGeolocationSetting:2,DefaultNotificationsSetting:2,AudioCaptureAllowed:false,VideoCaptureAllowed:false}),{mode:0o644});
 const hostDir=join(mount.Source,".sandy-computer",id);
 const profile="sandy-profile-"+id,bridge="sandy-egress-"+id;
 await docker.createVolume({Name:profile,Labels:{"sandy.component":"computer-profile"}});
 await docker.createVolume({Name:bridge,Labels:{"sandy.component":"computer-egress"}});
 try{await docker.getNetwork(NETWORK).inspect();}catch(e){if((e as {statusCode?:number}).statusCode!==404)throw e;await docker.createNetwork({Name:NETWORK,Driver:"bridge",Labels:{"sandy.component":"computer-egress"}});}
 const common={ReadonlyRootfs:true,CapDrop:["ALL"],SecurityOpt:["no-new-privileges"],PidsLimit:128,RestartPolicy:{Name:"no"},LogConfig:{Type:"json-file",Config:{"max-size":"1m","max-file":"1"}}};
 const proxy=await exists(proxyName(id));
 if(proxy&&!proxy.State.Running)await docker.getContainer(proxyName(id)).remove();
 if(!proxy?.State.Running){const p=await docker.createContainer({name:proxyName(id),Image:IMAGE,User:"0:0",Cmd:["python3","/egress.py"],Labels:{"sandy.component":"computer-proxy","sandy.session":id},HostConfig:{...common,NetworkMode:NETWORK,Memory:128*1024*1024,NanoCpus:250000000,Tmpfs:{"/tmp":"rw,nosuid,nodev,size=16m"},Binds:[hostDir+"/egress.py:/egress.py:ro",hostDir+"/policy.json:/policy.json:ro",bridge+":/bridge:rw"]}});await p.start();}
 const prior=await exists(isolatedName(id));
 if(prior&&!prior.State.Running)await docker.getContainer(isolatedName(id)).remove();
 if(!prior?.State.Running){
  const args=["--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--remote-debugging-port=9222","--window-size=1280,900","--user-data-dir=/home/pwuser/sandy-profile","--proxy-server=http://127.0.0.1:3128","--proxy-bypass-list=<-loopback>","--disable-quic","--disable-background-networking","--disable-extensions","--disable-sync","--no-first-run","--no-default-browser-check","--blink-settings=scriptEnabled=false","--force-webrtc-ip-handling-policy=disable_non_proxied_udp","about:blank"];
  const script='const net=require("net"),cp=require("child_process"),fs=require("fs");for(const name of ["SingletonLock","SingletonSocket","SingletonCookie"]){try{fs.unlinkSync("/home/pwuser/sandy-profile/"+name);}catch(e){if(e.code!=="ENOENT")throw e;}}const dir="/home/pwuser/sandy-profile/Default";fs.mkdirSync(dir,{recursive:true});let prefs={};try{prefs=JSON.parse(fs.readFileSync(dir+"/Preferences","utf8"));}catch{}prefs.profile??={};prefs.profile.default_content_setting_values??={};prefs.profile.default_content_setting_values.javascript=2;fs.writeFileSync(dir+"/Preferences",JSON.stringify(prefs));net.createServer(c=>{const u=net.connect("/bridge/proxy.sock");c.pipe(u).pipe(c);u.on("error",()=>c.destroy());c.on("error",()=>u.destroy());}).listen(3128,"127.0.0.1",()=>{const p=cp.spawn('+JSON.stringify(CHROME)+','+JSON.stringify(args)+',{stdio:["ignore","ignore","ignore"]});p.on("exit",()=>process.exit(0));process.on("SIGTERM",()=>p.kill());let stable=0,armed=false,lost=0;const started=Date.now();setInterval(()=>{let active=false;try{active=fs.readFileSync("/proc/net/tcp","utf8").split(String.fromCharCode(10)).slice(1).some(line=>{const c=line.trim().split(/\\s+/);return c[1]?.endsWith(":2406")&&c[3]==="01";});}catch{}if(active){stable++;lost=0;if(stable>=8)armed=true;}else{stable=0;if(armed&&++lost>=4)p.kill();}if(!armed&&Date.now()-started>60000)p.kill();},250);});';
  const b=await docker.createContainer({name:isolatedName(id),Image:IMAGE,User:"1001:1001",Cmd:["node","-e",script],Labels:{"sandcastles.browser-session":id,"sandy.component":"computer","sandy.session":id},HostConfig:{...common,NetworkMode:"none",Memory:768*1024*1024,NanoCpus:1000000000,Tmpfs:{"/tmp":"rw,nosuid,nodev,size=192m,mode=1777"},Binds:[profile+":/home/pwuser:rw",bridge+":/bridge:ro",hostDir+"/browser-policy.json:/etc/chromium/policies/managed/sandy.json:ro",hostDir+"/browser-policy.json:/etc/opt/chrome/policies/managed/sandy.json:ro"]}});await b.start();
 }
 const base=await controlBridge(id);
 const readyDeadline=Date.now()+30000;
 for(;Date.now()<readyDeadline;){try{const r=await fetch(base+"/json/version",{signal:AbortSignal.timeout(1000)});if(r.ok)return base;}catch{}await delay(300);}
 throw new Error("The isolated browser is not ready. Stop it and try again.");
}
export async function ensureIsolatedBrowser(id:string):Promise<string>{
 const stop=stopping.get(id);if(stop)await stop;
 const active=locks.get(id);if(active)return active;
 const running=start(id).finally(()=>locks.delete(id));locks.set(id,running);return running;
}
export async function stopIsolatedBrowser(id:string):Promise<void>{
 const active=stopping.get(id);if(active)return active;
 const pending=stopComputer(id).finally(()=>stopping.delete(id));stopping.set(id,pending);return pending;
}
async function stopComputer(id:string):Promise<void>{
 const inFlight=locks.get(id);if(inFlight)await inFlight.catch(()=>{});
 const b=bridges.get(id);if(b){for(const s of b.sockets)s.destroy();b.server.close();bridges.delete(id);}
 for(const name of [isolatedName(id),proxyName(id)]){const c=await exists(name);if(!c)continue;if(c.Config.Labels?.["sandy.session"]!==id)throw new Error("Container ownership does not match");const container=docker.getContainer(name);if(c.State.Running){try{await container.stop({t:5});}catch(e){if(![304,404].includes((e as {statusCode?:number}).statusCode??0))throw e;}}try{await container.remove({force:true});}catch(e){if((e as {statusCode?:number}).statusCode!==404)throw e;}}
}
export async function isolatedStatus(id:string){
 const c=await exists(isolatedName(id)),proxy=await exists(proxyName(id));return {egress_running:proxy?.State.Running??false,running:c?.State.Running??false,network:c?.HostConfig.NetworkMode??"none",persistent_profile:true,memory_limit_mib:768,mode:"public_read"};
}
