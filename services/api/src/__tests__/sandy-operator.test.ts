import {test,mock,beforeEach} from "node:test";
import assert from "node:assert/strict";
type Row={id:string;status:string;messages:Array<{role:string;content:string;awaiting_reply?:boolean;at:string}>;updated_at:string};
let operator:Row|null=null,diagnostic=false;
const dispatched:string[]=[],cancelled:string[]=[];
mock.module("../lib/db.js",{namedExports:{query:async(sql:string)=>{
 if(sql.startsWith("SELECT id, status, messages"))return {rows:operator?[operator]:[]};
 if(sql.startsWith("INSERT INTO browser_sessions")){operator={id:"op-1",status:"idle",messages:[],updated_at:new Date().toISOString()};return {rows:[operator]};}
 if(sql.includes("SET status = 'running'")){if(!operator||operator.status==="running")return {rows:[]};operator.status="running";return {rows:[{id:operator.id}]};}
 if(sql.includes("SET status = 'idle'")){if(operator)operator.status="idle";return {rows:[]};}
 throw new Error("unexpected query "+sql);
}}});
mock.module("../lib/observability/logger.js",{namedExports:{logEvent:()=>{}}});
mock.module("../lib/browser-agent/cdp.js",{namedExports:{OPERATOR_TITLE:"Sandy operator"}});
mock.module("../lib/browser-agent/agent.js",{namedExports:{SHOTS_DIR:"/shots",runBrowserTurn:async(_id:string,message:string)=>{dispatched.push(message);},requestBrowserCancel:(id:string)=>{cancelled.push(id);}}});
mock.module("../lib/voice/conversation-provenance.js",{namedExports:{voiceConversationId:(source:string,session:string)=>source+":"+session,isDiagnosticConversation:async()=>diagnostic}});
const {operatorTask,pendingQuestion,routeOperatorTurn,operatorStatus,answersBrowser,operatorShot}=await import("../lib/voice/operator.js");
const turn=(text:string)=>routeOperatorTurn({text,source:"dashboard",session_id:"12345678-1234-1234-1234-123456789012"});
beforeEach(()=>{operator=null;diagnostic=false;dispatched.length=0;cancelled.length=0;});

test("only explicit online tasks start the operator",()=>{
 assert.equal(operatorTask("Sandy, order a large pepperoni pizza from Domino's"),"order a large pepperoni pizza from Domino's");
 assert.equal(operatorTask("please buy paper towels on Amazon"),"buy paper towels on Amazon");
 assert.equal(operatorTask("Can you go online and book a table for two"),"go online and book a table for two");
 for(const text of ["what should I order for dinner?","tell me about Amazon","order","don't order anything","I already ordered pizza"])assert.equal(operatorTask(text),null,text);
});

test("a task starts the persistent operator session once and says it will ask before paying",async()=>{
 const started=await turn("Sandy, order pad thai from Thai Original on DoorDash");
 assert.match(started!.speech,/check with you before paying/);
 assert.equal(dispatched.length,1);
 assert.match(dispatched[0],/^order pad thai from Thai Original on DoorDash\n\n\(Sandy relayed/);
 assert.match((await turn("order a second one"))!.speech,/still working/);
 assert.equal(dispatched.length,1);
});

test("replies reach a recent pending question and nothing else",async()=>{
 const asked=(minutesAgo:number)=>({role:"assistant",content:"Total $23.41 to home with Visa 4242. Say yes, place it.",awaiting_reply:true,at:new Date(Date.now()-minutesAgo*60000).toISOString()});
 operator={id:"op-1",status:"idle",messages:[asked(2)],updated_at:""};
 assert.match((await turn("yes, place it"))!.speech,/finishing it now/);
 assert.deepEqual(dispatched,["yes, place it"]);
 operator={id:"op-1",status:"idle",messages:[asked(30)],updated_at:""};
 assert.equal(await turn("yes, place it"),null);
 operator={id:"op-1",status:"idle",messages:[asked(1),{role:"user",content:"later",at:new Date().toISOString()}],updated_at:""};
 assert.equal(await turn("what's the weather"),null);
 assert.equal(pendingQuestion({status:"running",messages:[asked(1)]}),null);
});

test("diagnostic conversations cannot act in the owner's accounts",async()=>{
 diagnostic=true;
 assert.match((await turn("order groceries from Instacart"))!.speech,/diagnostic conversation/);
 assert.equal(dispatched.length,0);
});

test("stop and status work without starting anything",async()=>{
 assert.match((await turn("stop the browser task"))!.speech,/no browser task/);
 operator={id:"op-1",status:"running",messages:[{role:"assistant",content:"Adding pad thai to the cart.",at:new Date().toISOString()}],updated_at:""};
 assert.match((await turn("what's the status of my order?"))!.speech,/still working.*pad thai/);
 assert.match((await turn("stop the browser task"))!.speech,/Stopped/);
 assert.deepEqual(cancelled,["op-1"]);
 assert.deepEqual(await operatorStatus(),{active:false,status:"idle",shot:null,sign_in:null,last_reply:{text:"Adding pad thai to the cart.",awaiting_reply:false,at:operator!.messages[0].at}});
 assert.equal(dispatched.length,0);
});

test("words about Sandy herself never go to the browser, even while it waits for an answer",async()=>{
 for(const text of ["Large, with extra cheese.","Yes, place it.","Use the Visa ending in 4242.","No, pick the cheaper one."])assert.equal(answersBrowser(text),true,text);
 for(const text of [
  "No, you should have said you were working on it. That was the correct statement and that's the correct action. Remember, you have full control. So we have to rewrite your system instructions so that you understand exactly your level permissions.",
  "Log it for a bug report.",
  "OK you should not have em dashes in any response",
 ])assert.equal(answersBrowser(text),false,text);
 operator={id:"op-1",status:"idle",updated_at:new Date().toISOString(),messages:[{role:"assistant",content:"Which size pizza?",awaiting_reply:true,at:new Date().toISOString()}]};
 assert.equal(await turn("Log it for a bug report."),null);
 assert.equal(dispatched.length,0);
 assert.match((await turn("Large, please."))!.speech,/passed that to my browser/);
});

test("the newest step screenshot is offered to the chat, and only operator screenshot files resolve",async()=>{
 operator={id:"op-1",status:"running",updated_at:"",messages:[{role:"tool",content:"clicked",at:"",shot:"3.jpg"} as any,{role:"tool",content:"typed",at:"",shot:"4.jpg"} as any,{role:"assistant",content:"Working",at:""}]};
 assert.equal((await operatorStatus()).shot,"4.jpg");
 assert.equal(await operatorShot("4.jpg"),"/shots/op-1/4.jpg");
 for(const bad of ["../etc/passwd","4.png","a.jpg","1234567.jpg"])assert.equal(await operatorShot(bad),null,bad);
 operator=null;assert.equal(await operatorShot("4.jpg"),null);
});

test("a sign-in wall becomes a sign-in button for the right site (DoorDash, 2026-10-29)", async () => {
  const { signInSite } = await import("../lib/voice/operator.js");
  const doordash = "I checked the actual page state, and the DoorDash homepage still shows **\"Sign In\" / \"Sign Up\"** in the top-right corner, meaning no account is currently logged in on this browser.";
  const steps = [{ role: "step", content: "Read DoorDash: Food, Grocery and Retail - Fast Same Day Delivery", at: "" }];
  assert.equal(signInSite({ content: doordash, awaiting_reply: true }, steps), "DoorDash");
  assert.equal(signInSite({ content: "Please sign in to Instacart in my browser, then tell me.", awaiting_reply: true }), "Instacart");
  assert.equal(signInSite({ content: "Please sign in to Instacart in my browser, then tell me.", awaiting_reply: false }), null);
  assert.equal(signInSite({ content: "Here's your order summary: 2 pizzas, $31.40. Say yes, place it.", awaiting_reply: true }, steps), null);
});
