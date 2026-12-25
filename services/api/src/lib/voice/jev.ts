/**
 * Jev, TypeSafe's System One model, as Sandy's quick-think layer. One request per turn
 * asks a few typed questions in parallel (what they want, how hard it is, whether the words make sense) and comes back
 * in well under a second with calibrated probabilities. Jev only supplies judgments; the routing rules stay here, in
 * code, and act only on confident answers. Without a key, or when Jev is slow or fails, Sandy routes exactly as before.
 * API: https://docs.typesafe.ai (POST /v1/systemone, Bearer key). Every question's wording lives in this file.
 */
import { query } from "../db.js";
import { decryptSecret, encryptSecret } from "../security/secret-crypto.js";
import { logEvent } from "../observability/logger.js";

const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const MODEL = "jev-latest";
/** Past this a turn stops waiting; the answer still arrives in time for the audit line. */
export const JEV_DEADLINE_MS = 1200;

export type JevIntent = "bug_report" | "feature_request" | "inbox" | "jobs" | "google_connect" | "other";
export type JevEffort = "low" | "medium" | "high";
export interface JevRead {
  intent: JevIntent; intent_confidence: number;
  effort: JevEffort; effort_confidence: number;
  /** Probability that the words are a sensible request meant for Sandy; null when not asked (typed turns). */
  meaningful: number | null;
  model: string; ms: number;
}

export const INTENT_OPTIONS: Record<JevIntent, string> = {
  bug_report: "Reports something Sandy or SandCastles did wrong, or asks for a bug report to be filed or added to",
  feature_request: "Asks for a new feature, tool or capability to be built or integrated into Sandy or SandCastles",
  inbox: "Asks what is in their email inbox: new or unread mail, or messages from someone (reading, not sending)",
  jobs: "Asks about coding jobs or tasks Sandy is running or has finished",
  google_connect: "Asks to connect, link or sign in to their Google account, Gmail or Google Calendar",
  other: "Anything else: a question, conversation, a home or music command, an online task, or asking Sandy to build something now",
};
const EFFORT_LEVELS = [
  "Everyday: a quick fact, a command or small talk",
  "Needs some reasoning: an explanation, a comparison, advice or a plan",
  "Hard: a long multi-step problem, or they ask Sandy to think hard",
];
const EFFORTS: JevEffort[] = ["low", "medium", "high"];

export function jevRequest(text: string, earlier: string[], spoken: boolean) {
  const state: Record<string, unknown> = { assistant: "Sandy, a voice assistant that runs the owner's home server and their SandCastles AI platform", said: text };
  if (earlier.length) state.earlier_in_conversation = earlier;
  const questions: Record<string, unknown> = {
    intent: { type: "choice", instructions: "What does the owner want from Sandy with `said`?", criteria: INTENT_OPTIONS },
    effort: { type: "score", instructions: "How much thinking does answering `said` take?", criteria: EFFORT_LEVELS },
  };
  if (spoken) questions.meaningful = { type: "noul", instructions: "Is `said` a complete, sensible remark or request spoken to a voice assistant, rather than a fragment, background TV or game audio, or speech-recognition gibberish?" };
  return { model: MODEL, state, questions };
}

type Answer = { type?: string; choice?: string; confidence?: number; score?: number; probabilities?: Record<string, number> | number[]; noul?: number };
export function parseJev(body: unknown, ms: number): JevRead | null {
  if (!body || typeof body !== "object") return null;
  const { answers, model } = body as { answers?: Record<string, Answer>; model?: string };
  const intent = answers?.intent, effort = answers?.effort;
  if (!intent || typeof intent.choice !== "string" || !(intent.choice in INTENT_OPTIONS) || typeof intent.confidence !== "number") return null;
  if (!effort || typeof effort.confidence !== "number") return null;
  const level = effortLevel(effort);
  if (level === null) return null;
  const meaningful = typeof answers?.meaningful?.noul === "number" ? answers.meaningful.noul : null;
  return { intent: intent.choice as JevIntent, intent_confidence: intent.confidence, effort: EFFORTS[level], effort_confidence: effort.confidence,
    meaningful, model: typeof model === "string" ? model : MODEL, ms };
}
/** A Score answer's probabilities are keyed by level index ("0", "1", "2"); `score` is their expected value. */
function effortLevel(answer: Answer): number | null {
  const probs = answer.probabilities;
  if (probs && !Array.isArray(probs)) {
    const values = [0, 1, 2].map(i => probs[String(i)]);
    if (values.every(v => typeof v === "number")) return values.indexOf(Math.max(...values));
  }
  return typeof answer.score === "number" && answer.score >= 0 && answer.score <= 2 ? Math.round(answer.score) : null;
}

// The key: TYPESAFE_API_KEY in the environment wins; otherwise the one saved from Sandy's Settings page (encrypted).
let keyCache: { at: number; key: string | null; enabled: boolean } | null = null;
export async function jevSettings(execute: typeof query = query): Promise<{ key: string | null; enabled: boolean; from: "env" | "settings" | null }> {
  if (process.env.TYPESAFE_API_KEY) return { key: process.env.TYPESAFE_API_KEY, enabled: true, from: "env" };
  if (!keyCache || Date.now() - keyCache.at > 60000) {
    const row = await execute<{ jev: { api_key?: string; enabled?: boolean } | null }>("SELECT prefs->'jev' AS jev FROM user_preferences WHERE id=1").then(r => r.rows[0]?.jev ?? null);
    keyCache = { at: Date.now(), key: row?.api_key ? decryptSecret(row.api_key) : null, enabled: row?.enabled !== false };
  }
  return { key: keyCache.key, enabled: keyCache.enabled, from: keyCache.key ? "settings" : null };
}
export class JevSettingsError extends Error {}
/** Saves (or clears, with an empty key) the owner's TypeSafe key, and whether Sandy uses Jev. */
export async function saveJevSettings(input: unknown, execute: typeof query = query): Promise<void> {
  const body = (input ?? {}) as { api_key?: unknown; enabled?: unknown };
  if (body.api_key !== undefined && (typeof body.api_key !== "string" || body.api_key.length > 400 || /\s/.test(body.api_key.trim()))) throw new JevSettingsError("Paste the API key exactly as the TypeSafe console shows it.");
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new JevSettingsError("Choose whether Sandy uses Jev.");
  const current = await execute<{ jev: Record<string, unknown> | null }>("SELECT prefs->'jev' AS jev FROM user_preferences WHERE id=1").then(r => r.rows[0]?.jev ?? {});
  const next: Record<string, unknown> = { ...current };
  if (typeof body.api_key === "string") { if (body.api_key.trim()) next.api_key = encryptSecret(body.api_key.trim()); else delete next.api_key; }
  if (typeof body.enabled === "boolean") next.enabled = body.enabled;
  await execute("UPDATE user_preferences SET prefs = jsonb_set(coalesce(prefs,'{}'::jsonb), '{jev}', $1::jsonb) WHERE id=1", [JSON.stringify(next)]);
  keyCache = null;
}

export class JevError extends Error {
  constructor(readonly reason: "no_key" | "disabled" | "unauthorized" | "rate_limited" | "http" | "invalid" | "timeout" | "network") { super(reason); this.name = "JevError"; }
}
/** One Jev call. Errors are errors, never answers: a failed call must not read as "no". */
export async function askJev(text: string, earlier: string[], spoken: boolean, deps: { fetch?: typeof fetch; settings?: typeof jevSettings } = {}): Promise<JevRead> {
  const settings = await (deps.settings ?? jevSettings)();
  if (!settings.key) throw new JevError("no_key");
  if (!settings.enabled) throw new JevError("disabled");
  const started = Date.now();
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(ENDPOINT, { method: "POST", signal: AbortSignal.timeout(4000),
      headers: { Authorization: "Bearer " + settings.key, "Content-Type": "application/json" },
      body: JSON.stringify(jevRequest(text.slice(0, 2000), earlier.slice(-4).map(line => line.slice(0, 300)), spoken)) });
  } catch (error) { throw new JevError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network"); }
  if (response.status === 401 || response.status === 403) throw new JevError("unauthorized");
  if (response.status === 429) throw new JevError("rate_limited");
  if (!response.ok) throw new JevError("http");
  const read = parseJev(await response.json().catch(() => null), Date.now() - started);
  if (!read) throw new JevError("invalid");
  return read;
}

/** Starts Jev for a turn; resolves to null (never throws) when there is no key, it fails, or it misses the deadline. */
export function startJev(text: string, earlier: string[] | Promise<string[]>, spoken: boolean, deadline = JEV_DEADLINE_MS, ask: typeof askJev = askJev): () => Promise<JevRead | null> {
  const call = Promise.resolve(earlier).then(lines => ask(text, lines, spoken)).catch(error => {
    const reason = error instanceof JevError ? error.reason : "unknown";
    if (reason !== "no_key" && reason !== "disabled") void logEvent("warn", "voice-jev", "Jev was unavailable for a turn; normal routing answers.", { metadata: { reason } });
    return null;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), deadline); });
  let result: Promise<JevRead | null> | null = null;
  return () => result ??= Promise.race([call, late]).finally(() => clearTimeout(timer));
}

// The routing rules over Jev's judgments. Thresholds scale with what the route does: starting a repair job asks more
// of Jev than reading the inbox. Below them, the turn goes to the conversation model as before.
export const JEV_THRESHOLDS: Record<Exclude<JevIntent, "other">, number> = { bug_report: 0.85, feature_request: 0.85, inbox: 0.75, jobs: 0.75, google_connect: 0.75 };
export function jevRoute(read: JevRead | null): Exclude<JevIntent, "other"> | null {
  if (!read || read.intent === "other") return null;
  return read.intent_confidence >= JEV_THRESHOLDS[read.intent] ? read.intent : null;
}
/** Effort is raised by Jev when it is fairly sure, never lowered below what the words ask for. */
export function jevEffort(base: JevEffort, read: JevRead | null): JevEffort {
  if (!read || read.effort_confidence < 0.6) return base;
  return EFFORTS.indexOf(read.effort) > EFFORTS.indexOf(base) ? read.effort : base;
}
/** A short speaker turn Jev is nearly sure is not meant for Sandy (a false wake, TV in the background). */
export function jevNotMeaningful(read: JevRead | null, text: string): boolean {
  return !!read && read.meaningful !== null && read.meaningful < 0.08 && text.trim().split(/\s+/).length <= 6;
}

/** For "do you have Jev?" and the Settings page. */
export async function jevStatus(): Promise<{ configured: boolean; enabled: boolean; from: "env" | "settings" | null }> {
  const s = await jevSettings().catch(() => ({ key: null, enabled: false, from: null as null }));
  return { configured: !!s.key, enabled: s.enabled, from: s.from };
}
/** A live check from Settings: one call on a fixed sentence, with its latency. */
export async function testJev(): Promise<{ ok: boolean; ms?: number; model?: string; intent?: string; reason?: string }> {
  try {
    const read = await askJev("Do I have any new emails?", [], false);
    return { ok: true, ms: read.ms, model: read.model, intent: read.intent };
  } catch (error) { return { ok: false, reason: error instanceof JevError ? error.reason : "network" }; }
}
