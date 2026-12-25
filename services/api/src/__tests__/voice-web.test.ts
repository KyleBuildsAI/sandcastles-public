import {test,mock} from "node:test";
import assert from "node:assert/strict";
let fails=false;let queries:string[]=[];
mock.module("../lib/voice/audit.js",{namedExports:{safeVoiceText:(s:string,n=4000)=>s.slice(0,n),auditVoice:async()=>{}}});
mock.module("../lib/tools/web-search.js",{namedExports:{searxngSearch:async(q:string)=>{queries.push(q);if(fails)throw new Error("private detail");return [{title:"Official voice source",url:"https://example.org/docs",snippet:"A result from the web."},{title:"Unsafe",url:"javascript:alert(1)",snippet:"no"}];}}});
const {explicitSearch,searchVoice,relevantSearchResult}=await import("../lib/voice/voice-web.js");
test("only explicit bounded web requests trigger search",()=>{assert.equal(explicitSearch("Search the web for Sandy voice"),"Sandy voice");assert.equal(explicitSearch("What is your name?"),null);assert.equal(explicitSearch("search the web for "+"a".repeat(501)),null);});
test("local search returns sources and never reports invented success after failure",async()=>{
 const d=await searchVoice({source:"dashboard",text:"search the web for voice"},"voice");assert.equal(d.sources?.length,1);assert.match(d.speech,/result from the web/);
 fails=true;const fail=await searchVoice({source:"dashboard",text:"search"},"voice");assert.match(fail.speech,/haven't checked/);assert.doesNotMatch(fail.speech,/private detail/);assert.equal(queries.length,2);
});

test("degraded search engines cannot pass unrelated shopping or ignore site filters",()=>{
 assert.equal(relevantSearchResult("Home Assistant Voice Preview Edition setup","The Home Depot","https://homedepot.com","Shopping for your home"),false);
 assert.equal(relevantSearchResult("site:home-assistant.io voice","Voice","https://voice.google.com","Voice"),false);
 assert.equal(relevantSearchResult("Home Assistant Voice Preview Edition setup","Home Assistant Voice setup","https://home-assistant.io/voice-pe/","Preview Edition setup"),true);
});

test("the top pages are read for the summary, and a page that fails to load is simply left out",async()=>{
 fails=false;let seen:any[]=[];
 const fetchPage=(async(input:{url:string})=>input.url.includes("example.org")?{success:true,result:"  Version   26.1 is current.  "}:{success:false,result:"",error:"blocked"}) as any;
 const result=await searchVoice({source:"dashboard",session_id:"s",text:"x"} as any,"voice source docs",async(_q,results)=>{seen=results;return "Version 26.1 is current.";},fetchPage);
 assert.equal(seen[0].page,"Version 26.1 is current.");
 assert.match(result.speech,/^Version 26\.1 is current\.$/);
});
