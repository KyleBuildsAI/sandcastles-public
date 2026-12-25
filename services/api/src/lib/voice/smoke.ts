#!/usr/bin/env node
/**
 * Scripted smoke for Sandy Piece 2 voice gateway.
 *
 * Runs INSIDE the sandcastles-api container (where chatCompletion +
 * model resolver + LiteLLM URL all already work). Exercises the
 * chat-bridge round-trip (no audio, no SDK), measures latency, and
 * prints a JSON result for the smoke note to embed.
 *
 * Invoked from the host via:
 *   docker exec sandcastles-api node /app/dist/lib/voice/smoke.js \
 *     [n-iterations] [-- "custom prompt"]
 */
import { voiceTurnToFastModel } from "./chat-bridge.js"

interface SmokeResult {
  ok: boolean
  iterations: number
  prompt: string
  per_call: Array<{ latencyMs: number; reply: string; model: string; costUsd: number; inputTokens: number; outputTokens: number }>
  totals: {
    avg_ms: number | null
    p50_ms: number | null
    p95_ms: number | null
    min_ms: number | null
    max_ms: number | null
    total_cost_usd: number
  }
  model_used: string | null
  routing_reason: string | null
  error?: string
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)))
  return sorted[idx]
}

async function main() {
  const args = process.argv.slice(2)
  const dashDash = args.indexOf("--")
  const iters = parseInt(args[0] ?? "3", 10) || 3
  const prompt =
    dashDash >= 0 ? args.slice(dashDash + 1).join(" ") : "Say hi in one short sentence."

  const result: SmokeResult = {
    ok: false,
    iterations: iters,
    prompt,
    per_call: [],
    totals: { avg_ms: null, p50_ms: null, p95_ms: null, min_ms: null, max_ms: null, total_cost_usd: 0 },
    model_used: null,
    routing_reason: null,
  }

  try {
    for (let i = 0; i < iters; i++) {
      const r = await voiceTurnToFastModel(prompt, { modelOverride: process.env.SANDY_TEXT_MODEL })
      result.per_call.push({
        latencyMs: r.latencyMs,
        reply: r.reply,
        model: r.modelUsed,
        costUsd: r.costUsd,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
      })
      result.totals.total_cost_usd += r.costUsd
      result.model_used = r.modelUsed
      result.routing_reason = r.routingReason
    }
    const lats = result.per_call.map((c) => c.latencyMs).sort((a, b) => a - b)
    const sum = lats.reduce((a, b) => a + b, 0)
    result.totals.avg_ms = lats.length ? Math.round(sum / lats.length) : null
    result.totals.p50_ms = percentile(lats, 50)
    result.totals.p95_ms = percentile(lats, 95)
    result.totals.min_ms = lats[0] ?? null
    result.totals.max_ms = lats[lats.length - 1] ?? null
    result.ok = true
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err)
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n")
  process.exit(result.ok ? 0 : 1)
}

void main()
