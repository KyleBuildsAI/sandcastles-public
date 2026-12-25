/**
 * "Where should I get Thai food near Springfield?" answered with real places from Google Maps, as cards with
 * ratings, opening hours and follow-up questions.
 */
import { ensureBrowser } from "../browser-agent/cdp.js";
import WebSocket from "ws";

/** A fixed id so lookups reuse one throwaway browser container (no profile, no sign-ins). */
export const LOOKUP_BROWSER = "5a7d0000-0000-4000-8000-00000000100c";

export interface PlaceAsk { what: string; near: string | null; openNow: boolean; query: string }
export interface MapsItem { name: string; href: string; lines: string[] }
export interface PlaceResult {
  name: string; rating: number | null; reviews: number | null; category: string | null; price: string | null;
  address: string | null; description: string | null; hours: string | null; open: boolean | null;
  orderOnline: boolean; reserve: boolean; mapsUrl: string | null;
}
export interface PlaceCard {
  kind: "place"; title: string; rating?: number; reviews?: number; category?: string; price?: string; address?: string;
  note?: string; hours?: string; open?: boolean; maps_url?: string; maps_query: string; order_url?: string;
}

const KINDS = ["thai", "chinese", "indian", "mexican", "italian", "japanese", "korean", "vietnamese", "pho", "ramen", "sushi", "pizza",
  "tacos", "taco", "burger", "burgers", "bbq", "barbecue", "mediterranean", "greek", "french", "seafood", "steak", "steakhouse",
  "vegan", "vegetarian", "breakfast", "brunch", "lunch", "dinner", "dessert", "ice cream", "bakery", "donuts", "coffee", "cafe",
  "tea", "boba", "bar", "bars", "wine bar", "brewery", "food", "restaurant", "restaurants", "takeout", "delivery", "sandwiches",
  "deli", "salad", "noodles", "dim sum", "poke", "halal", "ethiopian", "peruvian", "cuban", "hawaiian", "gym", "pharmacy",
  "gas station", "grocery store", "supermarket", "hardware store", "car wash", "hotel", "park", "hiking", "barber", "nail salon",
  "vet", "urgent care"];
const KIND = new RegExp("\\b(" + [...KINDS].sort((a, b) => b.length - a.length).map(k => k.replace(/ /g, "\\s+")).join("|") + ")\\b", "gi");
const LOCAL = /\b(?:where should (?:i|we) (?:go|eat|get)|where can (?:i|we) (?:get|eat|find|go)|find (?:me |us )?(?:a |an |some )?|recommend|suggest|any good|good place|best|top[- ]rated|nearby|near (?:me|here|us)|around here|close by|places? (?:to|for)|spots?|open (?:now|late|right now)|i want (?:to get )?(?:some )?|i'm (?:craving|hungry for)|craving)\b/i;
const NOT_LOCAL = /\b(?:recipe|cook|make|bake|calories|protein|healthy|history of|for (?:my |a )?(?:dog|cat)|stock|stocks|invest)\b/i;
const NEAR = /\b(?:near|in|around|by|close to|over in|out in)\s+((?:[A-Z][\w'-]*|of|the|de|la|el)(?:\s+(?:[A-Z][\w'-]*|of|the|de|la|el)){0,3})/;
// Words that start the next clause, not part of a town's name ("near Springfield. Where should I go").
const NOT_NAME = /^(?:Where|What|Which|Who|When|How|Should|Can|Could|Would|Is|Are|Open|Tonight|Today|Tomorrow|Right|Now|That|For|With|And|Or|Please|Thanks|I|Me|Here|Town|The)$/;

/** A question looking for places to go, or null. */
export function placeAsk(text: string): PlaceAsk | null {
  const words = text.trim().replace(/[‘’]/g, "'");
  // "Thai food near Springfield" is local by itself; without a town it needs words like "where should I" or "nearby".
  if (NOT_LOCAL.test(words) || !(LOCAL.test(words) || NEAR.test(words))) return null;
  const kinds = [...words.matchAll(KIND)].map(m => m[1].toLowerCase().replace(/\s+/g, " "));
  if (!kinds.length) return null;
  const seen = [...new Set(kinds)].filter(k => !(k === "food" && kinds.length > 1 && kinds.some(x => x === "restaurant" || x === "restaurants")));
  const specific = seen.filter(k => !["food", "restaurant", "restaurants", "takeout", "delivery", "lunch", "dinner"].includes(k));
  const what = specific.length ? specific.join(" ") + (seen.includes("food") && !/coffee|cafe|bar|gym|pharmacy|station|store|park|hotel/.test(specific.join(" ")) ? " food" : "")
    : seen.includes("lunch") || seen.includes("dinner") ? "restaurants" : seen.join(" ");
  const tokens: string[] = [];
  for (const token of (NEAR.exec(words.replace(/[.?!,;]\s+/g, " | "))?.[1] ?? "").split(/\s+/)) { if (!token || NOT_NAME.test(token)) break; tokens.push(token); }
  while (tokens.length && /^(?:the|of|de|la|el)$/i.test(tokens[tokens.length - 1])) tokens.pop();
  const near = tokens.length ? tokens.join(" ") : null;
  const openNow = /\bopen (?:now|right now|late|tonight)\b|\bstill open\b/i.test(words);
  return { what: properCuisine(what), near, openNow, query: properCuisine(what) + (near ? " near " + near : "") };
}

// Item lines from the Maps result list, as the browser shows them.
const EXTRACT = `(() => {
  const feed = document.querySelector('[role=feed]');
  if (!feed) {
    const h1 = document.querySelector('h1');
    if (!h1 || !h1.textContent.trim()) return null;
    const main = h1.closest('[role=main]') || document.body;
    return JSON.stringify([{ name: h1.textContent.trim(), href: location.href, lines: main.innerText.split('\\n').slice(0, 40) }]);
  }
  const items = [...feed.querySelectorAll('a[href*="/maps/place/"]')].slice(0, 8).map(a => {
    let card = a.parentElement;
    for (let i = 0; i < 3 && card && card.innerText.split('\\n').length < 3; i++) card = card.parentElement;
    return { name: a.getAttribute('aria-label') || '', href: a.href, lines: (card ? card.innerText : '').split('\\n') };
  }).filter(item => item.name);
  return items.length ? JSON.stringify(items) : null;
})()`;

// One start at a time: the warm-up and a lookup share it. A running container can still be booting Chromium, so this
// waits until its DevTools answer (a cold start takes about 15 s).
let starting: Promise<string> | null = null;
function lookupBase(): Promise<string> {
  starting ??= (async () => {
    const base = await ensureBrowser(LOOKUP_BROWSER).catch(() => ensureBrowser(LOOKUP_BROWSER));
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      try { if ((await fetch(base + "/json/version", { signal: AbortSignal.timeout(2000) })).ok) return base; } catch { /* still booting */ }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("The lookup browser didn't start");
  })().finally(() => { starting = null; });
  return starting;
}
/** Starts the lookup browser if it isn't running; cheap when it is. */
export async function warmPlacesBrowser(): Promise<void> {
  await lookupBase();
}

let lookupChain: Promise<unknown> = Promise.resolve();
/** Reads the Google Maps result list for a query in the lookup browser; one lookup at a time. */
export function mapsLookup(query: string, timeoutMs = 14000): Promise<MapsItem[]> {
  const run = lookupChain.then(() => readMaps(query, timeoutMs));
  lookupChain = run.catch(() => undefined);
  return run;
}
async function readMaps(query: string, timeoutMs: number): Promise<MapsItem[]> {
  const base = await lookupBase();
  const version = await (await fetch(base + "/json/version", { signal: AbortSignal.timeout(3000) })).json() as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(version.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  let id = 0;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  ws.on("message", raw => {
    const message = JSON.parse(String(raw)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
    const waiter = message.id ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id!);
    if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result ?? {});
  });
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const n = ++id; pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  let targetId = "";
  try {
    const url = "https://www.google.com/maps/search/" + encodeURIComponent(query) + "?hl=en";
    targetId = String((await send("Target.createTarget", { url, background: true })).targetId);
    const sessionId = String((await send("Target.attachToTarget", { targetId, flatten: true })).sessionId);
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 400));
      const result = await send("Runtime.evaluate", { expression: EXTRACT, returnByValue: true }, sessionId);
      const value = (result.result as { value?: unknown } | undefined)?.value;
      if (typeof value === "string") return JSON.parse(value) as MapsItem[];
    }
    throw new Error("Maps did not answer");
  } finally {
    if (targetId) await send("Target.closeTarget", { targetId }).catch(() => undefined);
    ws.close();
  }
}

const PROPER = /\b(thai|chinese|indian|mexican|italian|japanese|korean|vietnamese|mediterranean|greek|french|ethiopian|peruvian|cuban|hawaiian)\b/g;
function properCuisine(what: string): string { return what.replace(PROPER, word => word[0].toUpperCase() + word.slice(1)); }
const STATUS = /^(?:Open|Closed|Opens|Closes|Open 24 hours|Temporarily closed|Permanently closed)\b/;
/** Turns the browser's lines for one result into fields. */
export function parsePlace(item: MapsItem): PlaceResult {
  const lines = item.lines.map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  let rating: number | null = null, reviews: number | null = null, category: string | null = null, price: string | null = null;
  let address: string | null = null, description: string | null = null, hours: string | null = null;
  const sponsored = lines.includes("Sponsored");
  for (const line of lines) {
    const score = /^(\d\.\d)\s*\(([\d,.]+K?)\)/.exec(line);
    if (score && rating === null) {
      rating = Number(score[1]);
      reviews = /K$/.test(score[2]) ? Math.round(Number(score[2].slice(0, -1)) * 1000) : Number(score[2].replace(/[,.]/g, ""));
      continue;
    }
    if (line.includes("·") && category === null && !STATUS.test(line)) {
      const parts = line.split("·").map(part => part.trim()).filter(Boolean);
      for (const part of parts) {
        if (/^\$+$|^\$\d/.test(part)) price = part;
        else if (/^\d+\S*\s+\S/.test(part) || /\b(?:St|Ave|Blvd|Rd|Dr|Way|Ln|Pkwy|Hwy|Ct|Pl|Canyon|Road|Street|Avenue)\b/.test(part)) address = address ?? part;
        else if (!category && !/[\u{E000}-\u{F8FF}]/u.test(part)) category = part;
      }
      continue;
    }
    if (STATUS.test(line) && hours === null) { hours = line.replace(/\s*·\s*/g, " · ").replace(/\s+/g, " "); continue; }
    // An ad's text is the advertiser's, not a description of the place.
    if (description === null && !sponsored && line !== item.name && line.length > 12 && !/^(?:Order online|Reserve a table|Dine-in|Takeout|Delivery|Sponsored|Directions|Website|Visit Site)/.test(line)) description = line;
  }
  const open = hours === null ? null : /^(?:Open|Closes)\b/.test(hours) ? true : /^(?:Closed|Temporarily closed|Permanently closed)\b/.test(hours) ? false : null;
  let mapsUrl: string | null = null;
  try { const url = new URL(item.href); if (url.hostname === "www.google.com" && url.pathname.startsWith("/maps/place/")) mapsUrl = url.origin + url.pathname; } catch { /* no link */ }
  return { name: item.name.trim(), rating, reviews, category, price, address, description, hours, open,
    orderOnline: lines.some(line => /^Order online\b/.test(line)), reserve: lines.some(line => /^Reserve a table\b/.test(line)), mapsUrl };
}

/** Rating weighted by review count, so 4.7 from 350 beats 5.0 from 4. Maps' own order breaks ties. */
export function rankPlaces(places: PlaceResult[], openNow: boolean): PlaceResult[] {
  const score = (p: PlaceResult) => p.rating === null ? 0 : (p.rating * (p.reviews ?? 0) + 4.2 * 40) / ((p.reviews ?? 0) + 40);
  const seen = new Set<string>();
  const unique = places.filter(p => { const key = p.name.toLowerCase(); if (seen.has(key)) return false; seen.add(key); return true; });
  const usable = unique.filter(p => p.open !== false || !openNow).filter(p => !/permanently closed|temporarily closed/i.test(p.hours ?? ""));
  // "Where should I go" means now: places that are closed come after the open ones (still listed, still ranked).
  const closed = (p: PlaceResult) => p.open === false ? 1 : 0;
  return usable.map((p, i) => ({ p, i, s: score(p) })).sort((a, b) => closed(a.p) - closed(b.p) || b.s - a.s || a.i - b.i).map(x => x.p);
}

const STREET: Array<[RegExp, string]> = [[/\bAve\b/, "Avenue"], [/\bBlvd\b/, "Boulevard"], [/\bRd\b/, "Road"], [/\bDr\b/, "Drive"], [/\bSt\b/, "Street"], [/\bPkwy\b/, "Parkway"], [/\bHwy\b/, "Highway"], [/\bLn\b/, "Lane"], [/\bCt\b/, "Court"], [/\bPl\b/, "Place"]];
/** "5780 Cascade Ave Ste B" becomes "Cascade Avenue" for speech. */
export function spokenStreet(address: string | null): string | null {
  if (!address) return null;
  let street = address.replace(/^\d+[\w-]*\s+/, "").replace(/\s+(?:Ste|Suite|Unit|#)\s*\S+.*$|\s*#\S+$|\s+[A-Z]$/i, "").trim();
  for (const [pattern, word] of STREET) street = street.replace(pattern, word);
  return street || null;
}
function closingTime(hours: string | null): string | null {
  const m = /Closes (\d{1,2}(?::\d\d)?\s?[AP]M)/i.exec(hours ?? "");
  return m ? m[1].replace(/\s?([AP])M/i, (_, x: string) => " " + x.toUpperCase() + "M").replace(/:00/, "") : null;
}
const titleCase = (s: string) => s.replace(/\b\w/g, c => c.toUpperCase());

export function placesSpeech(ask: PlaceAsk, ranked: PlaceResult[], where: string): string {
  if (!ranked.length) return ask.openNow ? `I couldn't find ${ask.what} open right now near ${where}.` : `I couldn't find any ${ask.what} near ${where} on Maps.`;
  const picks = spokenPicks(ranked);
  const allClosed = picks.every(p => p.open === false);
  const top = picks.map((p, i) => {
    const street = spokenStreet(p.address), closes = p.open ? closingTime(p.hours) : null;
    const rating = p.rating === null ? null : Number.isInteger(p.rating) ? p.rating.toFixed(1) : String(p.rating);
    const facts = [rating !== null ? `${rating} from ${p.reviews === 1 ? "one review" : (p.reviews ?? "a few") + " reviews"}` : null, street ? `on ${street}` : null, /^Closes soon\b/.test(p.hours ?? "") ? "closing soon" : closes ? `open until ${closes}` : p.open === false && !allClosed ? "closed right now" : null].filter(Boolean);
    return (i === 0 ? `${p.name} is the top pick` : i === picks.length - 1 && i > 1 ? `And ${p.name}` : `${p.name}`) + (facts.length ? ", " + facts.join(", ") : "");
  });
  const count = picks.length === 1 ? "one good spot" : `${picks.length === 2 ? "two" : "three"} good spots`;
  if (allClosed) return `Everything I found for ${ask.what} near ${where} is closed right now. The best rated: ${top.join(". ").replace(" is the top pick", "")}. Their opening hours are below.`;
  return `${picks.length === 1 ? "Here's" : "Here are"} ${count} for ${ask.what} near ${where}. ${top.join(". ")}. I put ${ranked.length > picks.length ? "all " + Math.min(ranked.length, 8) : picks.length === 1 ? "it" : "them"} below with directions${ranked.some(p => p.orderOnline) ? " and ordering" : ""}.`;
}

/** The places said aloud: well-reviewed ones first; a handful of reviews only counts when little else is known. */
export function spokenPicks(ranked: PlaceResult[]): PlaceResult[] {
  const known = ranked.filter(p => (p.reviews ?? 0) >= 10);
  return (known.length >= Math.min(2, ranked.length) ? known : ranked).slice(0, 3);
}

/** Cards in the order Sandy names them, then the rest of the list. */
export function placeCards(ranked: PlaceResult[], where: string): PlaceCard[] {
  const picks = spokenPicks(ranked);
  const ordered = [...picks, ...ranked.filter(p => !picks.includes(p))];
  return ordered.slice(0, 8).map(p => ({
    kind: "place", title: p.name,
    ...(p.rating !== null ? { rating: p.rating } : {}), ...(p.reviews !== null ? { reviews: p.reviews } : {}),
    ...(p.category ? { category: p.category } : {}), ...(p.price ? { price: p.price } : {}), ...(p.address ? { address: p.address } : {}),
    ...(p.description ? { note: p.description.slice(0, 160) } : {}), ...(p.hours ? { hours: p.hours.slice(0, 60) } : {}), ...(p.open !== null ? { open: p.open } : {}),
    ...(p.mapsUrl ? { maps_url: p.mapsUrl } : {}),
    maps_query: [p.name, p.address, where].filter(Boolean).join(", "),
    ...(p.orderOnline || /restaurant|food|cafe|bakery|pizza|sushi|taco|burger/i.test(p.category ?? "") ? { order_url: "https://www.doordash.com/search/store/" + encodeURIComponent(p.name) + "/" } : {}),
  }));
}

export function placeSuggestions(ranked: PlaceResult[], ask: PlaceAsk): string[] {
  const top = ranked[0];
  if (!top) return ask.openNow ? [] : [`${titleCase(ask.what)} open now`];
  return [
    `Directions to ${top.name}`,
    ...(top.orderOnline ? [`Order from ${top.name} on DoorDash`] : []),
    ...(ask.openNow ? [] : ["Which ones are open late?"]),
    `More ${ask.what} options`,
  ].slice(0, 4);
}

// The last list per conversation, so "directions to Saffron" and "which ones are open late" can build on it.
const recent = new Map<string, { at: number; ask: PlaceAsk; where: string; ranked: PlaceResult[] }>();
export function rememberPlaces(session: string | undefined, ask: PlaceAsk, where: string, ranked: PlaceResult[]): void {
  if (!session) return;
  recent.set(session, { at: Date.now(), ask, where, ranked });
  for (const [key, value] of recent) if (Date.now() - value.at > 3600000) recent.delete(key);
}
export function recentPlaces(session: string | undefined) {
  const found = session ? recent.get(session) : undefined;
  return found && Date.now() - found.at < 3600000 ? found : null;
}

/** "Directions to Saffron" or "which ones are open late?" after a list of places; null when it isn't about the last list. */
export function placeFollowUp(text: string, session: string | undefined): { speech: string; cards?: PlaceCard[]; suggestions?: string[] } | null {
  const last = recentPlaces(session);
  if (!last) return null;
  const words = text.trim().replace(/[‘’]/g, "'").replace(/[?.!]+$/, "");
  const directions = /^(?:(?:get me |give me |show me )?directions to|how do i get to|navigate to|take me to)\s+(.+)$/i.exec(words);
  if (directions) {
    const wanted = directions[1].toLowerCase().replace(/^the\s+/, "");
    const place = last.ranked.find(p => p.name.toLowerCase().includes(wanted) || wanted.includes(p.name.toLowerCase().split(/\s+/)[0]));
    if (!place) return null;
    const street = spokenStreet(place.address);
    return { speech: `Here's ${place.name}${street ? " on " + street : ""}. Tap Directions to open it in Maps.`, cards: placeCards([place], last.where) };
  }
  if (/^(?:(?:show me |give me |any )?more(?: .{1,40})? (?:options|places|spots|ideas)|(?:any )?other (?:options|places|spots)|something else|what else)$/i.test(words)) {
    const rest = last.ranked.slice(3, 9);
    if (!rest.length) return { speech: `That's everything Maps listed for ${last.ask.what} near ${last.where}. Try a nearby town for more.` };
    const named = rest.slice(0, 3).map(p => p.name + (p.rating !== null ? ` at ${Number.isInteger(p.rating) ? p.rating.toFixed(1) : p.rating}` : ""));
    return { speech: `A few more: ${named.join(", ")}. They're below.`, cards: placeCards(rest, last.where) };
  }
  if (/\b(?:which|what|any)(?: ones?| of them| places?)? (?:are |is )?(?:still )?open (?:late|now|tonight|right now)\b|\bopen late\b/i.test(words)) {
    const late = last.ranked.filter(p => p.open).sort((a, b) => lateness(b.hours) - lateness(a.hours));
    if (!late.length) return { speech: "None of them are open right now." };
    const top = late.slice(0, 3).map(p => `${p.name} until ${closingTime(p.hours) ?? "later"}`);
    return { speech: `Open latest: ${top.join(", ")}.`, cards: placeCards(late.slice(0, 3), last.where) };
  }
  return null;
}
function lateness(hours: string | null): number {
  const m = /Closes (\d{1,2})(?::(\d\d))?\s?([AP])M/i.exec(hours ?? "");
  if (!m) return /24 hours/i.test(hours ?? "") ? 48 : 0;
  let h = Number(m[1]) % 12 + (m[3].toUpperCase() === "P" ? 12 : 0) + Number(m[2] ?? 0) / 60;
  if (h < 6) h += 24;
  return h;
}
