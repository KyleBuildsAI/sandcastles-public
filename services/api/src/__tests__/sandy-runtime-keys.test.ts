/**
 * Sandy runtime-keys - Behavior 10: env-only key resolution, no mem
 * store leak, presence flags never expose values.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

// logEvent is called by setRuntimeKey + logVoiceKeyPresence; capture
// its metadata so we can assert no key VALUE is ever logged.
const logCalls: Array<{ level: string; comp: string; msg: string; meta?: Record<string, unknown> }> = []
mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, comp: string, msg: string, opts?: { metadata?: Record<string, unknown> }) => {
      logCalls.push({ level, comp, msg, meta: opts?.metadata })
    },
  },
})

const { getRuntimeKey, hasRuntimeKey, setRuntimeKey, logVoiceKeyPresence } =
  await import("../lib/voice/runtime-keys.js")

function withEnv(k: string, v: string | undefined, fn: () => void): void {
  const had = Object.prototype.hasOwnProperty.call(process.env, k)
  const prev = process.env[k]
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
  try { fn() } finally {
    if (had) process.env[k] = prev
    else delete process.env[k]
  }
}

test("getRuntimeKey reads from process.env", () => {
  withEnv("TEST_SANDY_KEY", "secret-value", () => {
    assert.equal(getRuntimeKey("TEST_SANDY_KEY"), "secret-value")
  })
})

test("getRuntimeKey returns undefined for missing key", () => {
  withEnv("TEST_SANDY_KEY", undefined, () => {
    assert.equal(getRuntimeKey("TEST_SANDY_KEY"), undefined)
  })
})

test("getRuntimeKey treats empty string as absent", () => {
  withEnv("TEST_SANDY_KEY", "", () => {
    assert.equal(getRuntimeKey("TEST_SANDY_KEY"), undefined)
  })
})

test("hasRuntimeKey is a boolean view of presence", () => {
  withEnv("TEST_SANDY_KEY", "x", () => assert.equal(hasRuntimeKey("TEST_SANDY_KEY"), true))
  withEnv("TEST_SANDY_KEY", undefined, () => assert.equal(hasRuntimeKey("TEST_SANDY_KEY"), false))
})

test("setRuntimeKey is a no-op - cannot mutate the resolver (no mem store leak)", () => {
  withEnv("TEST_SANDY_KEY", undefined, () => {
    setRuntimeKey("TEST_SANDY_KEY", "pasted-via-ui")
    // The paste must NOT become visible - env is the only source.
    assert.equal(getRuntimeKey("TEST_SANDY_KEY"), undefined)
    assert.equal(hasRuntimeKey("TEST_SANDY_KEY"), false)
  })
})

test("setRuntimeKey logs a warning but never logs the value", () => {
  logCalls.length = 0
  setRuntimeKey("OPENAI_API_KEY", "sk-super-secret-1234")
  const warn = logCalls.find((c) => c.level === "warn")
  assert.ok(warn, "expected a warn log")
  // The value must NOT appear anywhere in the log payload.
  const serialized = JSON.stringify(warn)
  assert.equal(serialized.includes("sk-super-secret-1234"), false, "key value must never be logged")
})

test("logVoiceKeyPresence emits booleans only - never values", () => {
  logCalls.length = 0
  withEnv("GOOGLE_API_KEY", "google-secret-xyz", () => {
    logVoiceKeyPresence()
  })
  const info = logCalls.find((c) => c.comp === "voice" && c.meta)
  assert.ok(info, "expected a presence log with metadata")
  const meta = info!.meta as Record<string, unknown>
  // Every value in the presence metadata is a boolean, never the key.
  for (const v of Object.values(meta)) {
    assert.equal(typeof v, "boolean", "presence metadata must be booleans")
  }
  assert.equal(JSON.stringify(meta).includes("google-secret-xyz"), false)
})
