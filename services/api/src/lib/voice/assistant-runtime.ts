import {getConversationSettings} from "./conversation-backend.js";
import { getDeveloperSettings } from "./developer-settings.js";
import { query } from "../db.js";
import { auditVoice } from "./audit.js";
import { voiceConversationHistory } from "./conversation-history.js";
import { pick, spokenModel } from "./sandy-lines.js";
import type { VoiceTurnInput } from "../../contracts/voice-turns.js";
import { jevStatus } from "./jev.js";
import { googleConnectStatus } from "../security/google-connect.js";
import fs from "node:fs";
import path from "node:path";

// What SandCastles is and can do, so Sandy can answer questions about the platform she runs on.
let overviewCache: string | null = null;
export function sandcastlesOverview(): string {
 if (overviewCache !== null) return overviewCache;
 for (const file of [process.env.SANDY_OVERVIEW_FILE ?? "", "/app/config/sandcastles-overview.txt", path.join(process.cwd(), "config", "sandcastles-overview.txt")].filter(Boolean)) {
  try { return overviewCache = fs.readFileSync(file, "utf8").trim(); } catch { continue; }
 }
 return overviewCache = "";
}

const LEAD=/^(?:(?:ok(?:ay)?|so|hey|and)[, ]+)?(?:(?:sandy|hey sandy)[, ]+)?/i;
const RUNTIME=[
 /^(?:what|which) (?:ai |language |llm )?model (?:are you|are we|am i|is this|do you|you are)(?: currently| actually)? ?(?:using|running(?: on)?|on)?(?: right now| currently| at the moment| today)?$/,
 /^what(?:'s| is| are) (?:your|the) (?:current )?(?:model|ai model|brain|backup model|fallback model|thinking level|reasoning level|configuration)(?: right now)?$/,
 /^what (?:are you running on|powers you|is powering you|brain are you using)$/,
 /^are you (?:using|on|running on) (?:the )?(?:oauth|codex|chatgpt|openai|haiku|claude|gpt)\b.*$/,
 /^do you use (?:oauth|codex|chatgpt|openai)$/,
 /^what (?:voice|speech) (?:engine|app|model) (?:are you using|do you use)$/,
 /^what can you (?:do|help me with|actually do)(?: for me)?$/,
 /^what are your (?:capabilities|permissions|controls|limits)$/,
 /^(?:do you have|are you using|is|have you got|did you (?:get|install)) jev(?: installed| integrated| set up| working| running| on)?$|^what(?:'s| is) jev$/,
 /^(?:what (?:are|is) (?:your|the) (?:current )?(?:system )?(?:instructions|prompt|rules|directives|guidelines)|(?:show|tell|read) me your (?:system )?(?:instructions|prompt|rules)|what were you told to do)$/,
];
export function isRuntimeQuestion(text:string):boolean {
 const t=text.trim().replace(LEAD,"").replace(/[?.!]+$/,"").trim().toLowerCase();
 return RUNTIME.some(pattern=>pattern.test(t));
}
// Project names change rarely; a minute-old list keeps every turn from querying them.
let projectCache:{at:number;names:string[]}|null=null;
export async function projectNames(execute:typeof query=query):Promise<string[]>{
 if(projectCache&&Date.now()-projectCache.at<60000)return projectCache.names;
 const names=await execute<{name:string}>("SELECT name FROM projects WHERE NOT archived AND folder_path IS NOT NULL ORDER BY name LIMIT 80").then(r=>r.rows.map(row=>row.name)).catch(()=>[] as string[]);
 projectCache={at:Date.now(),names};
 return names;
}
/**
 * What Sandy knows about the owner's machines. Describe yours in SANDY_OWNER_SETUP; none of it is live.
 */
const SETUP_LIMITS="You have no live access to the server's storage, pool health, snapshots, scrubs, containers, apps, temperatures, logs, users, network devices or TLS certificates, and no control of lights, locks, thermostats, sending email or messages, or reminders (you can read the owner's inbox, and their calendar once they sign in with Google).";
export const OWNER_SETUP=(process.env.SANDY_OWNER_SETUP?.trim()?"The owner's setup, as they described it (you cannot read any of it live yet): "+process.env.SANDY_OWNER_SETUP.trim()+" ":"The owner has not described their machines yet; if it matters, ask. ")+SETUP_LIMITS;
/** Jev and the Google account, as they are right now. */
async function connectionsDescription():Promise<string>{
 const [jev,google]=await Promise.all([jevStatus().catch(()=>null),googleConnectStatus().catch(()=>null)]);
 const jevLine=jev?.configured&&jev.enabled?"Jev, TypeSafe's quick-think System One model, reads each turn in under a second (what they want, how hard it is, whether the words make sense) and helps route it; you think with your conversation model."
  :"Jev, TypeSafe's quick-think System One model, is built in but waiting for the owner's TypeSafe API key (they add it in Settings, under Jev; keys come from console.typesafe.ai).";
 const googleLine=google?.connected?`The owner's Google account ${google.email} is connected: you read its Gmail and their calendar ("what's on my calendar today").`
  :"The owner's Google account is not connected yet: when they ask to connect it, or ask about their calendar, you show a Sign in with Google button (Settings, under Google, has it too).";
 return jevLine+" "+googleLine;
}
export async function runtimeDescription():Promise<string>{
 const settings=await getDeveloperSettings();
 const projects=await projectNames();
 const conversation=await getConversationSettings();
 const modelDescription=conversation.backend==="codex_account"
  ?`Your conversation model: ${conversation.codex_model} (say "${spokenModel(conversation.codex_model)}"), through the official Codex client on the owner's ChatGPT account, with reasoning effort chosen for each question: low for everyday turns, medium for questions that need reasoning (comparisons, plans, explanations, long questions), high when they ask you to think hard. If it fails, is busy or takes more than 12 seconds, the backup ${settings.router_model} (say "${spokenModel(settings.router_model)}") answers the same turn. The owner chose this order to keep conversation off their API bill: the account model is covered by their ChatGPT subscription, while the backup is billed per call through OpenRouter. Weigh that cost whenever you compare them. Saved context sharing: ${conversation.share_private_context}.`
  :`Your conversation model: ${settings.router_model} (say "${spokenModel(settings.router_model)}"), temperature 0, fast routing tier.`;
 return `Verified runtime configuration. You are Sandy, the owner's orchestrator, running on their own server through SandCastles. You decide how each request gets done and hand work to the right system: ${modelDescription}
What you can do now: live coding job status read from the SandCastles job list (\"what jobs are running\", also given to you below every turn); a live check of the server's internet connection (\"is the internet up\", part of every status report); reading the owner's inbox through SandCastles' email tools (\"do I have new email\", \"anything from Sarah\"; read only, nothing is sent); conversation with persistent memory; web search through local SearXNG for anything current; the weather for the owner's saved home location; online tasks in your own browser (ordering food or groceries, shopping, bookings) with the owner's signed-in accounts, which you start, follow and stop, and which always ask the owner before paying; browser voice commands that open and read public sites; coding and building through Codex or Claude jobs in an isolated copy of a SandCastles project (coding jobs enabled: ${settings.jobs_enabled}; low-risk jobs start right away, anything that deletes, deploys, publishes, buys or wakes a machine asks the owner first; a new tool with no project named goes in the Sandy Workshop project); gaming PC status and wake with confirmation; filing the owner's bug reports and feature requests, which starts a Codex fix on SandCastles right away; SandCastles schedules and loops (list, read, create, change, turn on or off, run now, delete) and the heartbeat (read, change, run now) through the sandcastles_ actions, where every change asks the owner first; recordings of speaker requests in History. The owner tunes your voice, hearing, wake word sensitivity and recordings in Sandy's Settings page.
Speech: you hear through Sandy's recognizer on the server (Whisper base.en with the owner's word list) or the browser's own recognizer; you speak with Kyutai Pocket TTS on the server (Cosette or Azelma).
Listening and privacy: the Voice PE speaker detects its wake word on the device and sends nothing before it hears it. After the wake word, its audio goes only to Sandy's recognizer on the server, and is kept as a recording when the owner's recording setting is on (on for the speaker by default, kept 30 days; off for the web voice). The web page listens only while its microphone is switched on; with live captions on, the browser's own speech service hears it too. Only the words, never audio, go to the conversation model.
Typical timings: account model replies take about 6 to 7 seconds, the backup about 1.5 seconds, built-in replies (time, weather, status, model) under a second, and web research 15 to 18 seconds.
${await connectionsDescription()}
Not connected yet: sending email, arbitrary remote shell, stopping running jobs by voice (the owner stops a coding job with its Stop button on the Computer page of the Sandy app), changing your own voice by request (the owner does that in Settings), and music: Spotify is connected to Music Assistant, but Music Assistant is not yet added to Home Assistant, so you cannot start music.
${OWNER_SETUP}
${sandcastlesOverview()}
${projects.length?"SandCastles projects you can send coding jobs to (target_project must be one of these names exactly; anything new goes to Sandy Workshop): "+projects.join(", ")+".":""}
Earlier replies in this conversation came from your own systems (status checks, the browser operator, home commands, bug reports, feedback saves). They are true; never retract or doubt them unless the owner says a fact was wrong. Never claim an unavailable capability, a different model, or that work started without an executor result.`;
}
/** A plain summary of Sandy's instructions for the owner, who is entitled to know them. Nothing here is secret. */
export const INSTRUCTIONS_SUMMARY="I'm your orchestrator: I answer, run online tasks in my browser, send coding work to Codex or Claude, and look after your machines through approved actions. My standing rules are to keep it brief and honest, never claim anything I haven't verified, and ask you before anything that spends money, deletes, publishes or powers a machine. My voice, hearing and recordings are yours to tune in Settings.";
export async function runtimeAnswer(text:string):Promise<string>{
 const s=await getDeveloperSettings();
 const conversation=await getConversationSettings();
 const t=text.toLowerCase();
 if(/instructions|prompt|rules|directives|guidelines|told to do/.test(t))return INSTRUCTIONS_SUMMARY;
 if(/\bjev\b/.test(t)){
  const jev=await jevStatus().catch(()=>null);
  return jev?.configured&&jev.enabled?"Yes. Jev, TypeSafe's quick-think model, reads each turn in under a second and helps me route it, pick how hard to think, and ignore speech that wasn't meant for me."
   :"Jev is built in, but it's waiting for your TypeSafe API key. Get one at console.typesafe.ai, then paste it in Settings under Jev.";
 }
 if(/voice|speech/.test(t))return "My voice is Pocket TTS on the server, as Cosette or Azelma. I hear you through Whisper on the server with your word list, or your browser's recognizer when it caught the whole sentence.";
 if(/capabilities|permissions|controls|limits|what can/.test(t))return "I can talk with memory, search the web, check the weather, run online orders in my browser with your approval before paying, and send coding work to Codex or Claude once you confirm. I also check and wake your gaming PC and file bug reports. I can also read your inbox, and your calendar once you sign in with Google, control schedules and loops, and read or change the heartbeat; changes ask you first. Music isn't connected yet.";
 if(conversation.backend==="codex_account")return `I'm thinking with ${spokenModel(conversation.codex_model)} through your ChatGPT account, with ${spokenModel(s.router_model)} as the backup if it stalls.`;
 return `I'm thinking with ${spokenModel(s.router_model)}.`;
}
export { isFeedback } from "./feedback-phrases.js";
/** Saves the owner's feedback with recent context for the next review; true only when stored. */
export async function recordFeedback(request:VoiceTurnInput,kind="owner"):Promise<boolean>{
 try{
  const history=await voiceConversationHistory(request);
  await auditVoice("feedback",request,request.text,{text:request.text,kind,recent_context:history.slice(-8),review_state:"open"},"saved");
  return true;
 }catch{return false;}
}
export async function saveFeedback(request:VoiceTurnInput):Promise<string>{
 return (await recordFeedback(request))?pick("feedback_saved"):"I couldn't save that feedback just now. Please mention it at the next review.";
}
/** Saves the owner's bug report or feature request; true only when stored. */
export async function recordReport(request:VoiceTurnInput,kind:"bug_report"|"feature_request"):Promise<boolean>{
 return recordFeedback(request,kind==="feature_request"?"feature_request":"owner");
}
/** Files a failure inside Sandy in the same review queue as owner feedback; true only when stored. */
export async function fileBugReport(request:VoiceTurnInput,category:string,description:string,detail:Record<string,unknown>={}):Promise<boolean>{
 try{
  const history=await voiceConversationHistory(request).catch(()=>[]);
  await auditVoice("feedback",request,"Automatic bug report: "+description,{origin:"automatic",category,request:request.text,recent_context:history.slice(-4),review_state:"open",...detail},"saved");
  return true;
 }catch{return false;}
}
