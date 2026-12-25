// Credential-free Docker regression. Set SANDY_CODEX_DRIVER_FILE to the built
// lib/voice/codex-chat-driver.js. Optional SANDY_CODEX_OLD_DRIVER_FILE is the
// retained broken version: its completed reply leaves stdin keeping it alive.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),{spawnSync}=require('node:child_process');
const image='sha256:c5ef37c849575cae3d30e125dd7a198497a79b36fd67dde3a6fe5741b163c1bc';
const fake=String.raw`
const features={shell_tool:false,apps:false,multi_agent:false,multi_agent_v2:false,sleep_tool:false,tool_suggest:false,hooks:false,plugins:false,memories:false,goals:false,shell_snapshot:false,enable_request_compression:false};
const emit=m=>process.stdout.write(JSON.stringify(m)+'\n');let text='';process.stdin.on('data',b=>{text+=b;let n;while((n=text.indexOf('\n'))>=0){const m=JSON.parse(text.slice(0,n));text=text.slice(n+1);
if(m.id===0)emit({id:0,result:{}});if(m.id===1)emit({id:1,result:{config:{model_provider:'openai',web_search:'disabled',agents:{enabled:false},project_doc_max_bytes:0,mcp_servers:{},features}}});
if(m.id===2)emit({id:2,result:{account:{type:'chatgpt'}}});if(m.id===3)emit({id:3,result:{model:'gpt-6.1-sol',approvalPolicy:'never',sandbox:{type:'readOnly'},thread:{id:'fixture'},instructionSources:[]}});
if(m.id===4){const good=m.params.input[0].text==='Say café'||m.params.input[0].text==='Say hello';emit({id:4,result:{}});emit({method:'item/completed',params:{item:{type:'agentMessage',text:JSON.stringify({speech:'Hello café'})}}});emit({method:'turn/completed',params:{turn:{status:good?'completed':'failed'}}});}
}});
`;
const bootstrap=String.raw`
const fs=require('node:fs'),{spawn}=require('node:child_process'),path=require('node:path');
(async()=>{let raw='';for await(const b of process.stdin)raw+=b;const input=JSON.parse(raw);
fs.mkdirSync('/tmp/bin');fs.writeFileSync('/tmp/driver.mjs',input.driver);
fs.writeFileSync('/tmp/bin/codex','#!'+process.execPath+'\n'+input.fake,{mode:0o700});
const c=spawn(process.execPath,['/tmp/driver.mjs'],{env:{PATH:'/tmp/bin:'+path.dirname(process.execPath),SANDY_CODEX_DRIVER:'1'},stdio:['pipe','pipe','pipe']});
let output='',closed=false,result=null,stderrBytes=0;const start=Date.now();c.stdout.on('data',b=>{output+=b;try{result=JSON.parse(output.trim())}catch{}});c.stderr.on('data',b=>stderrBytes+=b.length);c.stdin.on('error',()=>{});
const ended=new Promise(resolve=>{c.on('close',()=>{closed=true;resolve()});setTimeout(resolve,3000)});
const request=Buffer.from(JSON.stringify({instructions:'You are Sandy. No tools.',text:input.unicode?'Say café':'Say hello',schema:{type:'object',properties:{speech:{type:'string'}},required:['speech'],additionalProperties:false}})+'\n');
const cut=input.unicode?request.indexOf(Buffer.from('é'))+1:Math.floor(request.length/2);c.stdin.write(request.subarray(0,cut));setTimeout(()=>c.stdin.write(request.subarray(cut)),25);
// Keep the write side open, matching Docker attach rather than a pipe at EOF.
await ended;if(!closed)c.kill('SIGKILL');console.log(JSON.stringify({closed,result,elapsedMs:Date.now()-start,stderrBytes}));process.exit(0);
})().catch(()=>process.exit(1));
`;
function check(file,unicode){
 const driver=fs.readFileSync(file,'utf8');const r=spawnSync('docker',['run','--rm','--pull','never','--init','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--user','1000:1000','--tmpfs','/tmp:rw,exec,nosuid,nodev,size=32m','--tmpfs','/chat:rw,nosuid,nodev,size=4m,uid=1000,gid=1000,mode=700','-i','--entrypoint','node',image,'-e',bootstrap],{input:JSON.stringify({driver,unicode,fake}),encoding:'utf8',timeout:12000});
 assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout.trim());
}
test('stdio completion exits while its caller keeps the write side open',()=>{assert(process.env.SANDY_CODEX_DRIVER_FILE);const r=check(process.env.SANDY_CODEX_DRIVER_FILE,true);assert.equal(r.result?.ok,true);assert.equal(JSON.parse(r.result.content).speech,'Hello café');assert.equal(r.closed,true);assert(r.elapsedMs<3000);});
test('retained old driver demonstrates the open-input failure',{skip:!process.env.SANDY_CODEX_OLD_DRIVER_FILE},()=>{const r=check(process.env.SANDY_CODEX_OLD_DRIVER_FILE,false);assert.equal(r.result?.ok,true);assert.equal(r.closed,false);});
