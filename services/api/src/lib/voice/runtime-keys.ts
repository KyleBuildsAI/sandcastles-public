/**
 * Voice key resolver. Single source of truth = `process.env`.
 *
 * Pre-P12-keys-backend this module also held an in-memory paste store
 * populated by POST /v1/voice/config - a dev convenience that turned
 * out to be the exact thing the goal-keys-backend.md fix targets: a
 * key pasted via the UI would mark the dot GREEN even after the
 * operator wiped/rotated the env, leaving the dashboard lying about
 * what the gateway can actually authenticate with.
 *
 * Now the only path is container env (set via /opt/sandcastles/.env →
 * docker-compose.yml passthrough → process.env). No paste. No memory.
 * The UI no longer offers a key field; the only way to enable a paid
 * provider is to add its key to .env and restart the api container.
 *
 * setRuntimeKey() is intentionally kept as a no-op so any caller from
 * the prior wave (the legacy POST /v1/voice/config) compiles without
 * change but cannot mutate the resolver's view of the world.
 */
import { logEvent } from "../observability/logger.js"

export function getRuntimeKey(name: string): string | undefined {
  const fromEnv = process.env[name]
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv
  return undefined
}

export function hasRuntimeKey(name: string): boolean {
  return getRuntimeKey(name) !== undefined
}

/**
 * @deprecated since P12-keys-backend. The runtime in-memory paste
 * store has been removed; keys are env-only. The only remaining
 * caller is the legacy POST /v1/voice/config handler, which now
 * logs a warning and returns the current presence flags unchanged.
 * Kept exported so existing imports compile.
 */
export function setRuntimeKey(name: string, _value: string): void {
  logEvent("warn", "voice", "setRuntimeKey called but paste store is disabled; env is the only source", {
    metadata: { name },
  })
}

/**
 * One-shot startup summary so operators can verify env passthrough
 * without anyone ever reading a key value. Booleans only.
 */
export function logVoiceKeyPresence(): void {
  const present = {
    GOOGLE_API_KEY: hasRuntimeKey("GOOGLE_API_KEY"),
    OPENAI_API_KEY: hasRuntimeKey("OPENAI_API_KEY"),
    XAI_API_KEY: hasRuntimeKey("XAI_API_KEY"),
    ELEVENLABS_API_KEY: hasRuntimeKey("ELEVENLABS_API_KEY"),
  }
  logEvent("info", "voice", "voice key presence (env only - never logs values)", {
    metadata: present,
  })
}
