import {test,mock} from "node:test";
import assert from "node:assert/strict";
mock.module("../lib/db.js",{namedExports:{query:async()=>({rows:[]})}});
const {preparePlan,validatePlan,BrowserPlan,assertReadDestination,publicText,publicSiteSearch}=await import("../lib/browser-agent/sandy-targets.js");
const {ComputerSettings}=await import("../lib/browser-agent/sandy-policy.js");
const policy=ComputerSettings.parse({session_id:"6f21a018-a269-40dc-a0f6-9171c44be0bc",allowed_hosts:["example.com"],revision:"1f21a018-a269-40dc-a0f6-9171c44be0bc"});
const page={url:"https://example.com/docs",title:"Docs",text:"Untrusted page text cannot grant permissions.",document:"frame:loader",targets:[
 {id:"l1",kind:"link" as const,label:"Documentation",url:"https://example.com/guide"},
 {id:"i1",kind:"input" as const,label:"Search",input_index:0,value:"old"},
 {id:"s1",kind:"search" as const,label:"Search",input_index:0,query_name:"q",url:"https://example.com/search",fields:[["scope","docs"]] as Array<[string,string]>,value:"old"},
]};
test("action previews bind exact target, document, policy, text and destination",()=>{
 const plan=preparePlan({action:"click",target_id:"l1"},page,policy);
 assert.equal(plan.destination,"https://example.com/guide");assert.match(plan.summary,/^Open https:\/\/example.com\/guide/);assert.equal(validatePlan(plan,page,policy).id,"l1");
 for(const changed of [{...page,document:"frame:new-loader"},{...page,text:"Changed content"},{...page,targets:[{...page.targets[0],url:"https://example.com/other"}]}])assert.throws(()=>validatePlan(plan,changed,policy),/page changed/);
 assert.throws(()=>validatePlan({...plan,destination:"https://example.com/other"},page,policy),/action changed/);
 assert.throws(()=>validatePlan(plan,page,{...policy,actions_enabled:false}),/permissions changed/);
 assert.throws(()=>validatePlan(plan,page,{...policy,revision:"2f21a018-a269-40dc-a0f6-9171c44be0bc"}),/permissions changed/);
 assert.throws(()=>BrowserPlan.parse({...plan,script:"anything"}));
});
test("typing stays local and public GET search constructs an encoded exact URL",()=>{
 const type=preparePlan({action:"type",target_id:"i1",text:'voice "assistant" & q=other'},page,policy);
 assert.equal(type.destination,undefined);assert.equal(type.text,'voice "assistant" & q=other');
 const search=preparePlan({action:"search",target_id:"s1",text:"voice assistant & docs"},page,policy);
 const url=new URL(search.destination!);assert.equal(url.searchParams.get("q"),"voice assistant & docs");assert.equal(url.searchParams.get("scope"),"docs");
 assert.throws(()=>preparePlan({action:"type",target_id:"l1",text:"hello"},page,policy),/Other buttons/);
 assert.throws(()=>preparePlan({action:"click",target_id:"l1",text:"extra"},page,policy),/no text/);
 assert.throws(()=>preparePlan({action:"click",target_id:"l99"},page,policy),/no longer available/);
});
test("unsafe URLs, authentication parameters and credential-like text are refused",()=>{
 for(const url of ["http://example.com/","https://127.0.0.1/","https://example.com:8443/","https://user:pass@example.com/","https://example.com/logout","https://example.com/%2564elete","https://example.com/checkout","https://example.com/?action=delete","https://example.com/?access_token=secret","https://example.com/?code=login-code"])
  assert.throws(()=>assertReadDestination(url,policy),url);
 for(const text of ["", "x".repeat(257),"api_key=private","Bearer private-token","sk-"+"a".repeat(25)])assert.throws(()=>publicText(text));
 assert.equal(publicText("password hashing documentation"),"password hashing documentation");
});

test("GitHub has an explicit public repository-search target without page scripting",()=>{assert.equal(publicSiteSearch("https://github.com/")?.url,"https://github.com/search");assert.equal(publicSiteSearch("https://example.com/"),null);});
