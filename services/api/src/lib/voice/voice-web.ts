import {searxngSearch} from "../tools/web-search.js";
import {webFetch} from "../tools/web-fetch.js";
import {safeVoiceText,auditVoice} from "./audit.js";
import type {VoiceTurnInput,VoiceTurnResponse} from "../../contracts/voice-turns.js";
export function explicitSearch(text:string):string|null{
 const match=/^(?:(?:sandy|hey sandy)[, ]+)?(?:please\s+)?(?:search (?:the )?(?:web|internet)(?: for)?|look up|look (?:this|that) up[: ]+)\s+(.{3,500})[?.!]?$/is.exec(text.trim());
 return match?match[1].trim():null;
}
export function relevantSearchResult(search:string,title:string,url:string,snippet:string):boolean{
 const stop=new Set(["the","for","and","with","from","what","how","does","can","please","search","web","internet"]);
 const terms=[...new Set((search.toLowerCase().match(/[a-z0-9]{2,}/g)||[]).filter(w=>!stop.has(w)))];
 if(!terms.length)return false;
 const text=(title+" "+url+" "+snippet).toLowerCase();
 const wantedSite=/\bsite:([a-z0-9.-]+)/i.exec(search)?.[1];
 if(wantedSite){try{const host=new URL(url).hostname;if(host!==wantedSite&&!host.endsWith("."+wantedSite))return false;}catch{return false;}}
 return terms.filter(w=>text.includes(w)).length>=Math.min(3,Math.ceil(terms.length/2));
}
export type SearchResult={title:string;url:string;snippet:string;page?:string};
// Snippets rarely hold the answer (a version number, a price); the top pages are read too, briefly.
const PAGE_CHARS=2500,PAGE_TIMEOUT_MS=4000,PAGES_READ=2;
async function readPage(url:string,fetchPage:typeof webFetch):Promise<string|undefined>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 const late=new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),PAGE_TIMEOUT_MS);});
 // No format: the fetch tool strips HTML only when it detects it.
 const read=fetchPage({url,source:"search_result",maxBytes:60000}).then(r=>r.success?r.result.replace(/\s+/g," ").trim().slice(0,PAGE_CHARS):undefined).catch(()=>undefined);
 try{return await Promise.race([read,late]);}finally{clearTimeout(timer);}
}
/** Turns search results into a spoken answer, or null to fall back to reading the top snippets. */
export type Summarize=(question:string,results:SearchResult[])=>Promise<string|null>;
export async function searchVoice(request:VoiceTurnInput,search:string,summarize?:Summarize,fetchPage:typeof webFetch=webFetch):Promise<VoiceTurnResponse>{
 try{
  // Reuse only the local metasearch backend. Never fall back to a paid API.
  const results=(await searxngSearch(safeVoiceText(search,500),10)).filter(r=>{
   try{const u=new URL(r.url);return u.protocol==="https:"&&!u.username&&!u.password&&relevantSearchResult(search,r.title,r.url,r.snippet);}catch{return false;}
  }).slice(0,4);
  const sources=results.map(r=>({title:safeVoiceText(r.title,160),url:r.url}));
  const snippets=results.filter(r=>r.snippet.trim()).slice(0,2).map(r=>safeVoiceText(r.snippet.replace(/<[^>]*>/g," ").replace(/\s+/g," "),200));
  let summary:string|null=null;
  if(results.length&&summarize){
   const pages=await Promise.all(results.slice(0,PAGES_READ).map(r=>readPage(r.url,fetchPage)));
   summary=await summarize(search,results.map((r,i)=>({title:safeVoiceText(r.title,160),url:r.url,snippet:safeVoiceText(r.snippet.replace(/<[^>]*>/g," ").replace(/\s+/g," "),400),...(pages[i]?{page:safeVoiceText(pages[i]!,PAGE_CHARS)}:{})}))).catch(()=>null);
  }
  const speech=!results.length?"The local search service returned no relevant results for that query. I won't treat unrelated pages as an answer."
   :summary??(snippets.length?"Search results say: "+snippets.join(" "):"I found "+sources.slice(0,2).map(r=>r.title).join(" and ")+".");
  await auditVoice("web_search",request,speech,{query:search,sources,summarized:Boolean(summary)},"completed");
  return {speech,sources};
 }catch{
  await auditVoice("web_search_failed",request,"Local web search is unavailable.",{},"failed");
  return {speech:"The local web search service is unavailable. I haven't checked the web, and I won't guess at current results."};
 }
}
