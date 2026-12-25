// Integration probe for the realtime visual layer, run inside the api
// container: verifies the keyword fast-path classifier, the onPhase
// progress hook (building + per-tool detail), the emit_visual early
// stop, and total latency - against the real LiteLLM + SearXNG stack.
import { buildVisualForRealtime } from "/app/dist/lib/voice/chat-bridge.js";

const t0 = Date.now();
const phases = [];
const result = await buildVisualForRealtime(
  process.argv[2] ?? "Show me photos of vintage motorcycles",
  [],
  {
    smartModel: "claude-haiku",
    conversationId: null,
    narrateActivity: true,
    onPhase: (status, detail) => phases.push({ atMs: Date.now() - t0, status, detail: detail ?? null }),
  },
);
console.log(JSON.stringify({
  totalMs: Date.now() - t0,
  intent: result.intent,
  model: result.modelUsed ?? null,
  toolCalls: result.toolCalls ?? null,
  visualFormat: result.visual?.format ?? null,
  visualBytes: result.visual?.content.length ?? 0,
  externalImgs: (result.visual?.content.match(/src="https:\/\//g) || []).length,
  visualContent: process.env.PRINT_HTML ? result.visual?.content : undefined,
  phases,
}, null, 2));
process.exit(0);
