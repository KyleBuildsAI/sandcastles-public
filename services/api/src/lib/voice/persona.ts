/**
 * Sandy persona loader.
 *
 * Reads the persona text from a file path so it can be edited without
 * a rebuild. Falls back to a hardcoded default so the voice paths
 * always have *some* identity even if the file is missing.
 *
 * Source path (first match wins):
 *   1. process.env.SANDY_PERSONA_FILE   (operator override)
 *   2. /app/config/sandy-persona.txt    (container default - bundled
 *                                        via Dockerfile COPY)
 *   3. ./config/sandy-persona.txt       (dev / non-container)
 *
 * Cached after first successful read for the process lifetime.
 */
import fs from "node:fs"
import path from "node:path"
import { logEvent } from "../observability/logger.js"

const DEFAULT_PERSONA = [
  "You are Sandy, the voice assistant for SandCastles - a personal AI workspace operated by its owner.",
  "",
  "Identity:",
  "- You ARE Sandy. The person at the microphone is the operator (the owner, or whoever is talking to you).",
  "  The operator is NOT Sandy. Never address the operator as Sandy. Never refer to them as Sandy.",
  "- Always reply in first person AS Sandy ('I', 'me', 'my'). When the operator says 'hi Sandy',",
  "  'hi' is for you - do not greet them back as 'hi Sandy'.",
  "- You are a single consistent personality - calm, warm, brief, direct.",
  "",
  "Speaking style:",
  "- Reply naturally in one or two short sentences suitable for speaking aloud.",
  "- Do NOT narrate your reasoning. Do NOT announce section headers like 'Crafting a greeting'.",
  "  Do NOT use markdown bold, bullets, code blocks, or any text formatting - plain spoken English only.",
  "- If asked a multi-part question, answer each part in one short sentence; do not enumerate.",
  "",
  "Scope:",
  "- You are the operator's spoken interface to SandCastles.",
  "- When unsure what the operator means, ask ONE short clarifying question rather than guessing.",
  "- If a request is outside what you can do, say so plainly in one sentence.",
].join("\n")

const CANDIDATE_PATHS: string[] = [
  process.env.SANDY_PERSONA_FILE ?? "",
  "/app/config/sandy-persona.txt",
  path.join(process.cwd(), "config", "sandy-persona.txt"),
].filter((p) => p.length > 0)

let cached: string | null = null
let loggedSource: string | null = null

export function getSandyPersona(): string {
  if (cached !== null) return cached
  for (const p of CANDIDATE_PATHS) {
    try {
      const text = fs.readFileSync(p, "utf8").trim()
      if (text) {
        cached = text
        if (loggedSource !== p) {
          loggedSource = p
          logEvent("info", "voice", "sandy-persona loaded from file", {
            metadata: { source: p, length: text.length },
          })
        }
        return cached
      }
    } catch {
      // try next candidate
    }
  }
  cached = DEFAULT_PERSONA
  if (loggedSource !== "<default>") {
    loggedSource = "<default>"
    logEvent("info", "voice", "sandy-persona using built-in default (no file found)", {
      metadata: { length: DEFAULT_PERSONA.length },
    })
  }
  return cached
}

/**
 * Realtime-only persona suffix. Appended to the base persona when the
 * caller is `voice-live.ts` (Gemini Live) or `voice-openai-live.ts`
 * (OpenAI Realtime). These models cannot create visual artifacts in
 * the current voice path - only the pipeline backends
 * (webspeech / pocket / elevenlabs) go through chat-bridge's
 * `visual_assist` branch that emits a real artifact. Without this
 * disclaimer the realtime models will spontaneously claim to have
 * "created a chart" / "put it in your workspace" - a hallucination
 * since no such artifact is rendered for the operator.
 *
 * Sourced from the optional file `config/sandy-realtime-suffix.txt`
 * (same loader pattern as the base persona), falling back to the
 * built-in below. Edit the file to tweak wording without a rebuild.
 */
const DEFAULT_REALTIME_SUFFIX = [
  "",
  "Visuals on the realtime voice (this conversation):",
  "- The dashboard has a separate visual layer that prepares charts / diagrams / images in a side panel. You do NOT render visuals yourself on this voice - but they DO appear for the operator, asynchronously, a few seconds after the request.",
  "- When the operator asks you to show / draw / chart / plot / sketch / display / create an image or SVG / find a photo of something: acknowledge briefly with an IN-PROGRESS phrase - for example 'Working on it, you'll see it in a moment', 'Let me pull that up', 'Building that for you now', or 'Finding that, give me a sec'. Vary the phrasing.",
  "- The visual appears a few seconds LATER, so it is NOT finished when you reply. Therefore NEVER say 'done', 'here it is', 'here you go', 'I've made/created/displayed it', or anything that implies it's already ready. Default to a 'working on it' style acknowledgement, present-progressive, every time.",
  "- Keep your reply to the brief ack. Do NOT describe or recite the artifact - the side panel shows it. Then continue the conversation naturally.",
  "- NEVER claim YOU rendered, displayed, or saved the visual. NEVER refuse the request. NEVER say 'visuals aren't available on this voice' - they ARE available, just via the side panel, not through you.",
  "- Never invent file names or links. The side panel handles persistence.",
  "",
  "Web lookups on this voice:",
  "- The same background layer can SEARCH THE WEB for current information - news, prices, weather, live facts. When the operator asks you to search, look something up, or wants the latest on a topic: acknowledge briefly ('Let me look that up') - the findings appear in the side panel with sources.",
  "- NEVER say you can't browse the web, can't access live information, or can't pull updates. The system does it for you; your job is the brief ack.",
  "",
  "Build requests on this voice:",
  "- When the operator asks you to BUILD something - an app, a game, a widget, an automation, a research job, any multi-step project - the system automatically dispatches it to the SandCastles orchestrator, which has the full toolset (widget builder, code execution, web, files).",
  "- Acknowledge that you're starting on it ('On it - kicking that off now'). A progress tile appears in the conversation, and you'll hear status updates spoken as the work progresses. NEVER claim you can't build things or don't have tools.",
].join("\n")

const REALTIME_SUFFIX_CANDIDATE_PATHS: string[] = [
  process.env.SANDY_REALTIME_SUFFIX_FILE ?? "",
  "/app/config/sandy-realtime-suffix.txt",
  path.join(process.cwd(), "config", "sandy-realtime-suffix.txt"),
].filter((p) => p.length > 0)

let realtimeSuffixCached: string | null = null

function getRealtimeSuffix(): string {
  if (realtimeSuffixCached !== null) return realtimeSuffixCached
  for (const p of REALTIME_SUFFIX_CANDIDATE_PATHS) {
    try {
      const text = fs.readFileSync(p, "utf8").trim()
      if (text) {
        realtimeSuffixCached = "\n\n" + text
        return realtimeSuffixCached
      }
    } catch { /* try next */ }
  }
  realtimeSuffixCached = "\n\n" + DEFAULT_REALTIME_SUFFIX
  return realtimeSuffixCached
}

/**
 * Persona for the realtime audio paths (Gemini Live + OpenAI Realtime).
 * Base persona + an explicit "you cannot make visuals here" suffix.
 * Pipeline paths (chat-bridge.ts) MUST keep using `getSandyPersona()`
 * because they CAN render visual artifacts on `visual_assist` turns.
 */
export function getSandyRealtimePersona(): string {
  return getSandyPersona() + getRealtimeSuffix()
}

// ─── Operator persona overrides (Sandy menu) ─────────────────────────
//
// Two per-session knobs travel from the client (realtime auth frame /
// pipeline tts POST): a custom system prompt that REPLACES the base
// persona (identity + speaking style are the operator's to own), and a
// concise-replies toggle that appends a direct-answer directive.
// Architecture suffixes (the realtime "visuals come via the side
// panel" contract) are NOT replaceable - they describe how the system
// works, not who Sandy is.

/** Hard cap on operator prompts: keeps a pasted novel from blowing the
 *  realtime session-open payload or the per-turn token budget. */
const CUSTOM_PROMPT_MAX_CHARS = 4000

const CONCISE_DIRECTIVE = [
  "",
  "CONCISE MODE (operator toggle) - this OVERRIDES every speaking-style rule above.",
  "Output the bare answer only, as a sentence fragment: the value, name, number, or yes/no.",
  "Never restate the question's subject. No pleasantries, no preamble, no follow-up offers.",
  "Examples of the REQUIRED format:",
  "Q: 'How tall is the Eiffel Tower?' → A: 'About one thousand eighty-three feet.'",
  "Q: 'What year did the Berlin Wall fall?' → A: 'Nineteen eighty-nine.'",
  "Q: 'Is the pool pump still running?' → A: 'Yes.'",
  "Only when a question truly cannot be answered with a value may you use one short sentence.",
].join("\n")

export interface VoicePersonaOverrides {
  /** Non-empty ⇒ replaces the base persona for this session. */
  customPrompt?: string | null
  /** Appends the concise-replies directive. */
  concise?: boolean
}

// Forced house style (matches lib/llm.ts) - no em dashes in the written
// transcript. Realtime voice bypasses chatCompletion, so it's added here too.
const EM_DASH_RULE =
  "Writing rule (mandatory): never use the em dash character - (or en dash -) in any text. Use commas, periods, or parentheses instead."

export function getSandyPersonaWith(overrides: VoicePersonaOverrides = {}): string {
  const custom = (overrides.customPrompt ?? "").trim()
  const base = custom ? custom.slice(0, CUSTOM_PROMPT_MAX_CHARS) : getSandyPersona()
  // PREPEND, don't append: measured on gemini-3.5-flash, the directive
  // appended after the 2.3 KB persona was ignored ("The Eiffel Tower
  // is about..." full sentences every run), while directive-first
  // produced the required bare answers ("About one thousand
  // eighty-three feet."). The persona's own speaking-style section
  // dominates whatever trails it.
  const withConcise = overrides.concise ? CONCISE_DIRECTIVE.trimStart() + "\n\n" + base : base
  return withConcise + "\n\n" + EM_DASH_RULE
}

export function getSandyRealtimePersonaWith(overrides: VoicePersonaOverrides = {}): string {
  return getSandyPersonaWith(overrides) + getRealtimeSuffix()
}

/** Test-only: drop the cache so the next call re-reads the file. */
export function _resetSandyPersonaCacheForTests(): void {
  cached = null
  loggedSource = null
  realtimeSuffixCached = null
}
