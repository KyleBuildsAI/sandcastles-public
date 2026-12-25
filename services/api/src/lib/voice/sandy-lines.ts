/**
 * Sandy's situational lines: instant, model-free replies for moments that recur every day.
 *
 * Each situation has several phrasings. A phrasing used in the last three replies for that
 * situation is skipped, so Sandy never sounds canned. Lines state only what Sandy can verify
 * (the clock, the archive and live status); anything else goes to the conversation model.
 */
import fs from "node:fs";
import path from "node:path";
import { internetSpeech, type Connectivity } from "./connectivity.js";

export type Situation =
  | "greeting" | "presence" | "mic_check" | "identity" | "jarvis" | "creator" | "thanks"
  | "compliment" | "affection" | "cancel" | "goodnight" | "goodbye" | "back" | "status"
  | "time" | "date" | "repeat" | "music" | "weather" | "explain" | "frustration" | "brief" | "internet" | "spend";

export interface LineDeps {
  now: () => Date;
  random: () => number;
  /** Requests the owner made today before this one, and when the previous one was. */
  activity: () => Promise<{ earlierToday: number; previousAt: Date | null }>;
  /** A verified one-sentence summary of running work. */
  snapshot: () => Promise<string>;
  /** Conversation model name, and whether it is known to be unreachable. */
  model: () => Promise<{ name: string | null; unavailable: boolean }>;
  /** Sandy's previous reply in this conversation, if any. */
  lastReply: () => Promise<string | null>;
  /** Saves the recent exchange for review; true only when it was stored. */
  saveFeedback: (kind: string) => Promise<boolean>;
  /** How Sandy handled the previous turn in this conversation, from the audit trail. */
  lastAction: () => Promise<{ route: string | null; situation: string | null; asked?: string | null } | null>;
  /** A spoken forecast for the words asked, or null when the weather service or location is unavailable. */
  weather?: (text: string) => Promise<string | null>;
  /** A live check of the server's internet connection. */
  internet?: () => Promise<Connectivity>;
  /** Model spending so far today or this month from the cost log, with the owner's budget; null when unreadable. */
  spend?: (period: "today" | "month") => Promise<{ spent: number; budget: number | null } | null>;
  /** Unread messages in the owner's inbox (up to 10), or null when the mailbox can't be read. */
  unreadEmail?: () => Promise<number | null>;
}

export const OWNER_TIME_ZONE = process.env.SANDY_OWNER_TIMEZONE || "America/Los_Angeles";

// The owner's first name comes from the same operator-memory file the persona loads.
let ownerCache: string | null = null;
export function ownerName(): string {
  if (ownerCache !== null) return ownerCache;
  const candidates = [process.env.SANDY_MEMORY_FILE ?? "", "/app/config/sandy-memory.txt", path.join(process.cwd(), "config", "sandy-memory.txt")];
  ownerCache = process.env.SANDY_OWNER_NAME?.trim() ?? "";
  for (const file of candidates.filter(Boolean)) {
    if (ownerCache) break;
    try { ownerCache = /operator's name is ([A-Z][a-z]{1,30})\b/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? ""; } catch { continue; }
  }
  return ownerCache;
}
export function _resetOwnerForTests(name: string | null = null): void { ownerCache = name; }

/** Lowercase words only, with "hey Sandy" style address removed from either end. */
export function normalizeUtterance(text: string): string {
  let words = text.toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
  words = words.replace(/^(?:(?:hey|hi|hello|ok|okay|yo|oh) )?sandy (?=\S)/, "").replace(/ sandy$/, "").replace(/^please /, "").replace(/ please$/, "");
  return words.trim();
}

const PATTERNS: Array<[Situation, RegExp]> = [
  ["greeting", /^(?:(?:hi|hello|hey|hiya|howdy|yo|morning|afternoon|evening)(?: there)?|good (?:morning|afternoon|evening|day)|what's up|whats up|sup|sandy|hey sandy|hi sandy|hello sandy|ok sandy|okay sandy)$/],
  ["presence", /^(?:are you there|you there|are you listening|can you hear me|do you hear me|you awake|are you awake|are you on|are you online|hello are you there|you still there|are you still there)$/],
  ["mic_check", /^(?:test|testing|testing testing|testing 1 2 3|testing one two three|mic check|is this (?:thing )?(?:working|on))$/],
  ["identity", /^(?:who are you|what's your name|what is your name|whats your name|what are you|introduce yourself|tell me your name|tell me about yourself)$/],
  ["jarvis", /^(?:are you jarvis|is this jarvis|hey jarvis|jarvis|you're like jarvis|you are like jarvis|you sound like jarvis|are you like jarvis)$/],
  ["creator", /^(?:who made you|who built you|who created you|who wrote you|who designed you|who programmed you)$/],
  ["thanks", /^(?:(?:ok |okay |great |perfect |awesome |cool )?(?:thanks|thank you|thank you so much|thanks a lot|thanks so much|thank you very much|many thanks|cheers|ty|thx)|appreciate it|i appreciate it|i appreciate you|much appreciated)$/],
  ["compliment", /^(?:good job|great job|nice job|nice work|great work|good work|excellent work|well done|nicely done|nailed it|you nailed it|impressive|very impressive|that's (?:perfect|amazing|awesome|great|impressive)|you're (?:awesome|amazing|the best|great|brilliant|smart|so smart|incredible|a genius)|you are (?:awesome|amazing|the best|great|brilliant|smart|incredible|a genius)|good bot|love it|i love it)$/],
  ["affection", /^(?:i love you|love you|i like you|you're my favorite|you are my favorite)$/],
  ["cancel", /^(?:never ?mind|forget it|forget about it|cancel|cancel that|that's all|that's it|nothing|no thanks|no thank you|all good|i'm good|im good|that's everything|nothing else|stop|stop that|stop it|stop talking|ok stop|okay stop|be quiet|quiet|hush|shush)$/],
  ["goodnight", /^(?:good ?night|night|night night|nighty night|i'm going to bed|im going to bed|going to bed|going to sleep|i'm going to sleep|im going to sleep|time for bed)$/],
  ["goodbye", /^(?:bye|bye bye|goodbye|good bye|see you|see ya|see you later|see you soon|talk to you later|talk later|later|catch you later|i'm heading out|im heading out|heading out|gotta go|i have to go|i'm leaving|im leaving)$/],
  ["back", /^(?:i'm back|im back|i am back|i'm home|im home|i am home|honey i'm home|back again|guess who's back)$/],
  ["brief", /^(?:(?:give|read|run) me |what's |whats )?(?:the |my |a )?(?:morning |daily |evening |quick )?(?:brief|briefing|rundown)$|^brief me$|^catch me up$|^what did i miss$/],
  ["status", /^(?:how are you|how are you doing|how're you|how are you today|how are you doing today|how's it going|hows it going|how are things|how's everything|how's sandy|hows sandy|how's sandy doing|hows sandy doing|how is sandy doing|how are you holding up|status report|status|system status|systems check|run a systems check|run a system check|run a full systems check|run a full system check|full systems check|full system check|run diagnostics|run a diagnostic|how are your systems|are you ok|are you okay|you ok|you okay)$/],
  ["internet", /^(?:is (?:the |our )?(?:internet|connection) (?:up|down|working|out|ok|okay)(?: right now)?|is the server (?:online|offline|connected)|(?:are we|am i) (?:online|offline)|do (?:we|i) have (?:internet|a connection)|(?:check|test) (?:the |our )?(?:internet|internet connection)|internet check)$/],
  ["spend", /^(?:how much (?:have|did) (?:i|we) (?:spend|spent)|how much (?:money )?(?:have|has) (?:sandy|sandcastles|the ai|ai) (?:spent|cost)(?: me)?|what(?:'s| is| are) (?:my|the|our) (?:ai |model )?(?:spend|spending|costs?|bill))(?: so far)?(?: on (?:models|ai|the models|ai models|llms|api calls|tokens))?(?: so far)?(?: (?:today|this month))?$/],
  ["time", /^(?:what time is it|what time is it now|what time is it right now|what's the time|whats the time|what is the time|do you have the time|time please|tell me the time|current time|what time do you have)$/],
  ["date", /^(?:what's the date|whats the date|what is the date|what's the date today|what's today's date|what is today's date|what day is it|what day is it today|what's today|what is today|today's date)$/],
  ["repeat", /^(?:repeat that|repeat|say that again|say again|can you repeat that|could you repeat that|repeat that please|what did you say|what was that|come again|pardon|pardon me|sorry what|what|huh|one more time)$/],
  ["music", /^(?:can you |could you |would you |will you )?(?:play|put on|start|resume|queue up)(?: me)? (?:some |a |my |the |any )?(?:music|song|songs|tunes|playlist|album|spotify|.{1,60} on spotify)(?: on spotify)?$|^(?:can you |could you )?(?:play|put on) (?:some )?spotify$/],
  ["explain", /^(?:why did you (?:do|say) that|why did you say that|what just happened|how did you (?:know|get) that|where did that (?:answer )?come from|how did you answer that|how did you do that)$/],
  // "In <city>" is optional everywhere; the weather module looks the city up.
  ["weather", /^(?:what's|whats|what is|how's|hows|how is)(?: the| today's| todays| tomorrow's| tomorrows| tonight's| tonights)? (?:weather|forecast|temperature)(?: like| looking like)?(?: outside)?(?: (?:in|for|at) [a-z' -]{2,40}?)?(?: (?:today|tonight|tomorrow|outside|right now|this week|this weekend))?$|^(?:is it|will it|is it going to) (?:rain|snow|be hot|be cold|be warm)(?: (?:in|at) [a-z' -]{2,40}?)?(?: today| tonight| tomorrow| this weekend| over the weekend)?$|^(?:do i need|should i bring|should i take) an umbrella(?: today| tomorrow)?$|^(?:weather|forecast)(?: (?:in|for) [a-z' -]{2,40}?)?(?: today| tonight| tomorrow| now)?$|^(?:what's|whats|what is) it like outside$/],
];
// Frustration can sit inside a longer sentence, so it is a search, limited to short complaints
// that are not themselves instructions to fix something.
const FRUSTRATION = /\b(?:(?:this|it|you|that)(?:'s| is|'re| are)? (?:isn't|is not|not|doesn't|does not|didn't|did not|aren't|are not) (?:work|working|right|listening|understand|understanding|hearing me|hear me|helping)|you misheard(?: me)?|that's not what i (?:said|asked|meant)|that is not what i (?:said|asked|meant)|not what i asked|wrong answer|you're useless|you are useless|you're stupid|you are stupid|you suck|this is useless|this is broken|so broken)\b/;

export function detectSituation(text: string): Situation | null {
  const words = normalizeUtterance(text);
  if (!words) return null;
  for (const [situation, pattern] of PATTERNS) if (pattern.test(words)) return situation;
  if (words.split(" ").length <= 14 && FRUSTRATION.test(words) && !/^(?:fix|debug|implement|build|change|update|deploy|write|make|create)\b/.test(words)) return "frustration";
  return null;
}

// Phrasings per situation. {name} becomes ", <owner name>" (or nothing); {Name} becomes the owner name (or "you").
export const LINES: Record<string, string[]> = {
  greeting_again: ["Hi.", "Hey.", "Hello again.", "Yes?", "I'm here.", "Go ahead.", "Hi again{name}.", "What can I do?"],
  greeting_late: ["Hi{name}.", "Still up? Go ahead.", "Hello{name}. What do you need?"],
  greeting_mismatch: ["Good {part}, technically. What do you need{name}?", "It's {part} here, but hello all the same.", "Good {part}{name}."],
  presence: ["Right here.", "I'm here.", "Here and listening.", "Loud and clear.", "Still here{name}.", "Yes, I'm with you."],
  mic_check: ["Loud and clear.", "Coming through fine.", "I hear you perfectly.", "Working on my end.", "Clear as a bell."],
  identity: [
    "I'm Sandy, {Name}'s assistant. I live on your server and work through SandCastles.",
    "Sandy. I run on {Name}'s own servers and look after the home, the machines and the projects.",
    "I'm Sandy, a personal assistant {Name} built on SandCastles.",
  ],
  jarvis: [
    "I'm Sandy. Jarvis had a bigger budget.",
    "No, I'm Sandy. Same job description, smaller suit.",
    "No, I'm Sandy. Though I take the comparison as a compliment.",
    "Sandy, actually. Jarvis never had to share a CPU with Plex.",
  ],
  creator: ["{Name} built me, on top of SandCastles.", "{Name} did, on top of SandCastles. Excellent taste, if I say so myself.", "{Name} built me, one late night at a time."],
  thanks: ["Anytime.", "Of course.", "You're welcome.", "Happy to help.", "Glad to.", "My pleasure.", "Anytime{name}.", "Sure thing."],
  compliment: [
    "Thank you. I'll try to keep the streak going.",
    "Appreciated.",
    "Kind of you to say.",
    "I'll add that to my performance review.",
    "Noted, with some pride.",
    "That's what I'm here for.",
    "Glad it landed.",
    "Thanks{name}.",
  ],
  affection: ["That's kind of you. I'm rather fond of you too.", "Noted, and returned, in a strictly digital way.", "The feeling is mutual, as far as my circuits allow."],
  cancel: ["Okay.", "No problem.", "Sure.", "Alright.", "Okay, standing by."],
  goodnight: ["Good night{name}. Sleep well.", "Good night{name}.", "Sleep well{name}.", "Good night. I'll be here."],
  goodbye: ["See you later.", "Talk soon.", "Catch you later{name}.", "Bye for now.", "See you{name}."],
  back: ["Welcome back{name}.", "Welcome back. Good to hear you.", "Welcome home{name}."],
  status_open: ["Doing well, thanks.", "Running smoothly on my end.", "All good here.", "Fine, thanks for asking."],
  repeat_none: ["I haven't said anything in this conversation yet.", "Nothing to repeat yet in this conversation."],
  music: [
    "Not yet. Spotify is connected to Music Assistant, but Music Assistant still needs adding in Home Assistant. Once it's there, I can play it on the speaker.",
    "Almost. Spotify is linked in Music Assistant; the last step is adding Music Assistant to Home Assistant, then I can play it on the speaker.",
  ],
  weather: [
    "The weather service didn't answer just now. I can search the web for the forecast instead.",
    "I couldn't reach the weather service. Want me to search the web for the forecast?",
  ],
  frustration_saved: [
    "Sorry about that. I've saved the last exchange as a bug report. Tell me what you expected and I'll try again.",
    "That's on me. I've logged the last exchange for review. What did you want me to do?",
    "Understood. I've saved what just happened as a bug report. Tell me what you were after and I'll take another run at it.",
  ],
  frustration_unsaved: ["Sorry about that. Tell me what you expected and I'll try again.", "Understood. What did you want me to do?"],
  explain_none: ["I haven't done anything in this conversation yet.", "Nothing yet. This conversation is just starting."],
  budget_locked: [
    "I've hit today's spending cap, so my paid language model is paused until midnight. You can raise or clear the cap in SandCastles; memory, status and the browser still work.",
    "Today's budget is used up, so I've paused my paid model until midnight. Raise the cap in SandCastles if you need me sooner; the free features still work.",
  ],
  feedback_saved: [
    "Logged. I saved your note with our last few exchanges for the next review. Nothing has been changed yet.",
    "Got it. That's saved as a bug report with the recent conversation, for the next review. No repair has started yet.",
    "Saved for review, along with what we just said. Nothing has been changed yet.",
  ],
  // Failures inside Sandy. {report} says whether the bug report was really stored.
  model_failed: [
    "My language model didn't answer that one. {report} Memory, job status and the browser still work.",
    "I couldn't get through to my language model just now. {report} Try me again in a moment.",
  ],
  account_failed: [
    "I couldn't get an answer through the Codex account. {report} Check its sign-in and internet connection in Developer controls; memory, job status and the browser still work.",
  ],
  parse_failed: [
    "That answer came out garbled on my side, not yours. {report} Could you say it once more?",
    "I scrambled my own reply there. {report} Mind repeating that?",
  ],
  turn_failed: [
    "Something broke inside me while handling that. {report} Try again in a moment, and check History first if it was a work request.",
    "That request hit an internal error on my side. {report} Give it another try shortly.",
  ],
};
export const REPORTED = "I've logged a bug report for the next review.";
export const UNREPORTED = "I couldn't save a bug report either, so please mention it at the next review.";
/** A failure line that mentions the bug report only when it was really stored. */
export function faultLine(set: "model_failed" | "account_failed" | "parse_failed" | "turn_failed", reported: boolean, random: () => number = Math.random): string {
  return pick(set, random).replace("{report}", reported ? REPORTED : UNREPORTED);
}

const recent = new Map<string, string[]>();
/** Pick a phrasing not used in the last three replies for this set. */
export function pick(set: string, random: () => number = Math.random): string {
  const lines = LINES[set] ?? [set];
  const used = recent.get(set) ?? [];
  const fresh = lines.filter(line => !used.includes(line));
  const pool = fresh.length ? fresh : lines;
  const line = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
  recent.set(set, [line, ...used].slice(0, Math.min(3, lines.length - 1)));
  return line;
}
export function _resetRecentForTests(): void { recent.clear(); }

function fill(line: string, values: Record<string, string> = {}): string {
  const name = ownerName();
  return line.replace(/\{name\}/g, name ? ", " + name : "").replace(/\{Name\}/g, name || "you")
    .replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match).replace(/\s+([.,?])/g, "$1");
}

function hourIn(date: Date, zone = OWNER_TIME_ZONE): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hourCycle: "h23" }).format(date));
}
export function partOfDay(date: Date): "morning" | "afternoon" | "evening" | "night" {
  const hour = hourIn(date);
  return hour >= 23 || hour < 5 ? "night" : hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
}
// ICU puts narrow no-break spaces before AM and PM; speech and tests expect a plain space.
const plainSpaces = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");
export function spokenTime(date: Date): string {
  return plainSpaces(new Intl.DateTimeFormat("en-US", { timeZone: OWNER_TIME_ZONE, hour: "numeric", minute: "2-digit" }).format(date));
}
export function spokenDate(date: Date): string {
  return plainSpaces(new Intl.DateTimeFormat("en-US", { timeZone: OWNER_TIME_ZONE, weekday: "long", month: "long", day: "numeric" }).format(date));
}
/** The owner's local time, for the conversation model's context. */
export function localTimeContext(date: Date): string {
  const full = plainSpaces(new Intl.DateTimeFormat("en-US", { timeZone: OWNER_TIME_ZONE, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(date));
  return `Current local time for the operator: ${full} (${partOfDay(date)}).`;
}
/** "or-anthropic-claude-haiku-5-5" becomes "Claude Haiku 5.5". */
export function spokenModel(name: string | null): string {
  if (!name) return "an unknown model";
  const claude = /claude-(haiku|sonnet|opus|fable)-(\d)-(\d)/i.exec(name);
  if (claude) return "Claude " + claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase() + " " + claude[2] + "." + claude[3];
  // Account models such as gpt-6.1-sol are said "GPT-6.1 Sol".
  const gpt = /^gpt-([\d.]+)(?:-([a-z]+))?$/i.exec(name);
  if (gpt) return "GPT-" + gpt[1] + (gpt[2] ? " " + gpt[2][0].toUpperCase() + gpt[2].slice(1).toLowerCase() : "");
  return name.replace(/^(?:or|openrouter|local)[-/]/i, "").replace(/[-_/]+/g, " ");
}

function daysBetween(earlier: Date, later: Date): number { return Math.floor((later.getTime() - earlier.getTime()) / 86400000); }

async function greeting(text: string, deps: LineDeps): Promise<string> {
  const now = deps.now(), part = partOfDay(now), activity = await deps.activity();
  const said = /\bgood (morning|afternoon|evening)\b|^(morning|afternoon|evening)\b/.exec(normalizeUtterance(text));
  const saidPart = said?.[1] ?? said?.[2];
  // Back after a long absence: say so, with the real number of days.
  if (activity.previousAt && daysBetween(activity.previousAt, now) >= 3)
    return fill(`Welcome back{name}. It's been ${daysBetween(activity.previousAt, now)} days. ` + await deps.snapshot());
  if (part === "night") return fill(pick("greeting_late", deps.random));
  if (activity.earlierToday === 0) return fill(`Good ${part}{name}. ` + await deps.snapshot());
  if (saidPart && saidPart !== part) return fill(pick("greeting_mismatch", deps.random), { part });
  return fill(pick("greeting_again", deps.random));
}

async function status(text: string, deps: LineDeps): Promise<string> {
  // A status report or systems check also checks the internet live; a plain "how are you" stays instant.
  const report = /status|systems? check|systems|diagnostic/.test(normalizeUtterance(text));
  const [snapshot, model, net] = await Promise.all([deps.snapshot(), deps.model(), report && deps.internet ? deps.internet() : Promise.resolve(null)]);
  if (net && !net.online)
    return "Status report. The server can't reach the internet, so search, the weather and my cloud model are out. " + snapshot;
  if (model.unavailable)
    return "Mostly fine. My conversation model is unreachable right now, so I'm limited to memory, status and the browser. " + snapshot;
  if (report) return `Status report. ${net ? "Internet is up. " : ""}${snapshot} Conversation is running on ${spokenModel(model.name)}.`;
  return pick("status_open", deps.random) + " " + snapshot;
}

// How each route of the previous turn is explained when the owner asks "why did you do that?".
const EXPLANATIONS: Record<string, string> = {
  local_response: "That was one of my built-in replies, answered from the clock and my own records without a language model.",
  runtime: "That came straight from my verified configuration, not from a model's memory.",
  status: "I read the job list directly, so that was live status rather than a guess.",
  feedback: "You flagged a problem, so I saved it with our recent conversation for review.",
  browser: "That went to my browser, which reads pages and only acts after your approval.",
  operator: "That went to the online-task browser, which pauses for your approval before anything is bought.",
  provider_phrase: "That matched one of your home actions, which always needs your confirmation.",
  model_unavailable: "My language model didn't answer, so I told you that instead of guessing.",
};
async function explain(deps: LineDeps): Promise<string> {
  const last = await deps.lastAction();
  if (!last?.route) return pick("explain_none", deps.random);
  if (last.route === "model") return `I answered that with my language model, ${spokenModel((await deps.model()).name)}, using our recent conversation and what I remember about you.`;
  return EXPLANATIONS[last.route] ?? "I handled that with one of my built-in routes; the details are in Conversations and memory.";
}

/** The morning brief: only what Sandy can verify, then what she can't see yet. */
async function brief(deps: LineDeps): Promise<string> {
  const now = deps.now(), part = partOfDay(now);
  const [weather, snapshot, unread] = await Promise.all([deps.weather?.("What's the weather today?") ?? Promise.resolve(null), deps.snapshot(),
    deps.unreadEmail?.().catch(() => null) ?? Promise.resolve(null)]);
  const opening = part === "night" ? "Still up." : `Good ${part}${fill("{name}")}.`;
  const mail = unread === null || unread === undefined ? "I couldn't check your email." : unread === 0 ? "No unread email."
    : unread >= 10 ? "You have 10 or more unread emails; ask me what's in your inbox." : `You have ${unread} unread email${unread === 1 ? "" : "s"}; ask me what's in your inbox.`;
  return [opening, `It's ${spokenTime(now)}.`, weather ?? "I couldn't reach the weather service.", snapshot, mail,
    "Your calendar isn't connected yet."].join(" ");
}

/** Spoken dollars: cents under a dollar, two decimals above. */
export function spokenDollars(amount: number): string {
  if (amount < 1) return `${Math.round(amount * 100)} cents`;
  return Number.isInteger(amount) ? `${amount} dollars` : `${amount.toFixed(2)} dollars`;
}

/** Model spending from the cost log; conversation on the ChatGPT account is not billed per call, so it isn't in it. */
async function spendSpeech(period: "today" | "month", read: NonNullable<LineDeps["spend"]>): Promise<string> {
  const spend = await read(period);
  if (!spend) return "I couldn't read the cost log just now, so I won't guess at the spending.";
  const when = period === "today" ? "today" : "this month";
  const budget = spend.budget === null ? "" : `, against your ${spokenDollars(spend.budget).replace(/s$/, "")} ${period === "today" ? "daily" : "monthly"} budget`;
  return `You've spent ${spokenDollars(spend.spent)} on models ${when}${budget}. Our conversations through your ChatGPT account aren't billed per call, so they're not in that.`;
}

/** Sandy's reply for a recognized everyday situation, or null to let the model answer. */
// "And tomorrow?" or "What about London?" right after a built-in weather or spending answer continues it.
const PERIOD = /^(?:today|tonight|tomorrow|this weekend|the weekend|over the weekend|this evening|right now|now)$/;
const FOLLOW_UP = /^(?:and|so|ok|okay)?\s*(?:what about|how about|and)?\s*(?:for |in )?(.+?)$/i;
export async function followUp(text: string, deps: LineDeps): Promise<{ situation: Situation; asked: string } | null> {
  const words = normalizeUtterance(text);
  if (!words || words.split(" ").length > 6) return null;
  const rest = FOLLOW_UP.exec(words)?.[1]?.trim() ?? "";
  const cue = /^(?:and|so|ok|okay|what about|how about)\b/.test(words);
  if (!rest || (!cue && !PERIOD.test(rest) && rest !== "this month")) return null;
  const last = await deps.lastAction();
  if (last?.route !== "local_response" || !last.asked) return null;
  const before = last.asked.replace(/[?.!]+$/, "");
  if (last.situation === "weather") {
    const previousPeriod = /\b(today|tonight|tomorrow|this weekend|this evening)\b/i.exec(before)?.[1];
    if (PERIOD.test(rest)) return { situation: "weather", asked: before.replace(/\s*\b(?:today|tonight|tomorrow|(?:this|the|over the) weekend|this evening|right now)\b/gi, "") + " " + rest.replace(/^(?:the|over the) weekend$/, "this weekend") };
    // A place is named the way the recognizer writes names, capitalized: "What about London?", not "and the humidity".
    const place = /\b(?:[Aa]bout|[Ii]n|[Aa]nd)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})[?.!]*$/.exec(text.trim())?.[1];
    if (place) return { situation: "weather", asked: "What's the weather in " + place + (previousPeriod ? " " + previousPeriod : "") };
    return null;
  }
  if (last.situation === "spend" && /^(?:today|this month|so far)$/.test(rest)) return { situation: "spend", asked: "How much have I spent " + rest };
  return null;
}

export async function situationalReply(text: string, deps: LineDeps): Promise<{ situation: Situation; speech: string; asked: string } | null> {
  let situation = detectSituation(text), asked = text;
  if (!situation) {
    const continued = await followUp(text, deps);
    if (!continued) return null;
    ({ situation, asked } = continued);
    text = asked;
  }
  const now = deps.now();
  let speech: string | null;
  switch (situation) {
    case "greeting": speech = await greeting(text, deps); break;
    case "status": speech = await status(text, deps); break;
    case "time": speech = `It's ${spokenTime(now)}.`; break;
    case "date": speech = `Today is ${spokenDate(now)}.`; break;
    case "goodnight": {
      const snapshot = await deps.snapshot();
      speech = fill(pick("goodnight", deps.random)) + (/^Nothing/i.test(snapshot) ? "" : " " + snapshot);
      break;
    }
    case "repeat": {
      const last = await deps.lastReply();
      // A bare "what" or "huh" with nothing to repeat is better answered by the model.
      if (!last && /^(?:what|huh)$/.test(normalizeUtterance(text))) return null;
      speech = last ? last : pick("repeat_none", deps.random);
      break;
    }
    case "explain": speech = await explain(deps); break;
    case "frustration": speech = pick((await deps.saveFeedback("frustration")) ? "frustration_saved" : "frustration_unsaved", deps.random); break;
    case "weather": speech = (await deps.weather?.(text)) ?? pick("weather", deps.random); break;
    case "brief": speech = await brief(deps); break;
    case "internet": speech = deps.internet ? internetSpeech(await deps.internet()) : null; break;
    case "spend": speech = deps.spend ? await spendSpeech(/this month/.test(normalizeUtterance(text)) ? "month" : "today", deps.spend) : null; break;
    default: speech = fill(pick(situation, deps.random));
  }
  return speech ? { situation, speech: speech.replace(/\s+/g, " ").trim(), asked } : null;
}
