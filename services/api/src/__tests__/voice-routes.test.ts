/**
 * Voice routes tests (services/api/src/routes/voice.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. The voice
 * route has NO I/O dependencies (no db.js, no logger, no queue, no
 * dynamic imports) - it only uses express itself, which we keep real.
 * So there are no mock.module() calls; we exercise the two endpoints
 * (POST /v1/voice/transcribe + GET /v1/voice/capabilities) across the
 * JSON passthrough path, the 400 validation branches, the raw-audio
 * "not configured" 501 path, and the x-language header handling.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const voice = (await import(`../routes/voice.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(voice)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

const j = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
})

// ── GET /v1/voice/capabilities ────────────────────────────────────────────────
test("GET /v1/voice/capabilities - reports server stub disabled", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/capabilities`)
    assert.equal(res.status, 200)
    const body = await res.json() as { server_transcription: boolean; providers: unknown[]; note: string }
    assert.equal(body.server_transcription, false)
    assert.deepEqual(body.providers, [])
    assert.equal(typeof body.note, "string")
    assert.ok(body.note.includes("SpeechRecognition"))
  } finally { await close() }
})

// ── POST /v1/voice/transcribe - JSON passthrough (Path A) ─────────────────────
test("POST /v1/voice/transcribe - JSON {text} passthrough → 200", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({ text: "hello world" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { text: string; provider: string; language: string }
    assert.equal(body.text, "hello world")
    assert.equal(body.provider, "passthrough")
    assert.equal(body.language, "en-US")
  } finally { await close() }
})

test("POST /v1/voice/transcribe - JSON {text} is trimmed → 200", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({ text: "  spaced out  " }))
    assert.equal(res.status, 200)
    const body = await res.json() as { text: string; provider: string }
    assert.equal(body.text, "spaced out")
    assert.equal(body.provider, "passthrough")
  } finally { await close() }
})

test("POST /v1/voice/transcribe - x-language header is echoed back", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({ text: "bonjour" }, { "x-language": "fr-FR" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { text: string; language: string }
    assert.equal(body.text, "bonjour")
    assert.equal(body.language, "fr-FR")
  } finally { await close() }
})

test("POST /v1/voice/transcribe - missing text → 400", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({}))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "JSON body must include text")
  } finally { await close() }
})

test("POST /v1/voice/transcribe - empty/whitespace text → 400", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({ text: "   " }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "JSON body must include text")
  } finally { await close() }
})

test("POST /v1/voice/transcribe - non-string text → 400", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, j({ text: 123 }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "JSON body must include text")
  } finally { await close() }
})

// ── POST /v1/voice/transcribe - raw audio (Path B, not configured) ────────────
test("POST /v1/voice/transcribe - audio/* bytes → 501 not configured", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const audio = Buffer.from([1, 2, 3, 4, 5])
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: audio,
    })
    assert.equal(res.status, 501)
    const body = await res.json() as { error: string; hint: string; audio_bytes_received: number }
    assert.ok(body.error.includes("not configured"))
    assert.ok(body.hint.includes("Whisper"))
    assert.equal(body.audio_bytes_received, audio.length)
  } finally { await close() }
})

test("POST /v1/voice/transcribe - application/octet-stream bytes → 501", async () => {
  const { baseUrl, close } = await startApp()
  try {
    const audio = Buffer.from("0123456789", "utf8")
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "x-language": "de-DE" },
      body: audio,
    })
    assert.equal(res.status, 501)
    const body = await res.json() as { audio_bytes_received: number }
    assert.equal(body.audio_bytes_received, audio.length)
  } finally { await close() }
})

test("POST /v1/voice/transcribe - audio path with no parsed buffer reports 0 bytes", async () => {
  const { baseUrl, close } = await startApp()
  try {
    // A content-type that is neither audio/* nor application/octet-stream nor
    // application/json: express.raw's type predicate skips it and express.json
    // skips it too, so req.body is not a Buffer → size falls back to 0.
    const res = await fetch(`${baseUrl}/v1/voice/transcribe`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "some text that nobody parses",
    })
    assert.equal(res.status, 501)
    const body = await res.json() as { audio_bytes_received: number; error: string }
    assert.equal(body.audio_bytes_received, 0)
    assert.ok(body.error.includes("not configured"))
  } finally { await close() }
})
