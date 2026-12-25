/**
 * VoiceBackend implementation for the orchestrator hooks
 * (speakPlanSummary / askApprovalSpoken / speakOutput in
 * voice-lifecycle.ts). Registered at boot via setVoiceBackend().
 *
 * This is the SERVER-INITIATED voice path (orchestrator decides to
 * speak something to the user), distinct from the client-initiated
 * voice path in routes/voice-live.ts (user opens a mic session).
 *
 * Today's implementation: stub that does NOT speak on the server box
 * (a headless server has no speaker and the API container has no audio
 * device anyway). It logs intent + delegates `fallbackToText` to the
 * existing push-notification surface so the user's web/mobile device
 * surfaces the same content via the existing notification pipeline.
 *
 * When a client is connected to /v1/voice/live, future work can wire
 * this backend to push speech frames into that client's open WS so
 * the orchestrator's "speak the plan summary" really does come out
 * of the user's speakers. For now we keep the orchestrator-side
 * spoken methods as no-ops with text-fallback (matches Tier-3 hard
 * rule + the goal's "no live audio on server" reality).
 */
import { sendPushNotification } from "../push.js"
import { logEvent } from "../observability/logger.js"
import type { VoiceBackend, SpokenApprovalChoice } from "../voice-lifecycle.js"

export class GeminiLiveServerBackend implements VoiceBackend {
  async speak(text: string): Promise<void> {
    logEvent("info", "voice", "GeminiLiveServerBackend.speak (no-op until client WS bridging lands)", {
      metadata: { text_len: text.length },
    })
  }

  async listenForApproval(timeoutMs: number): Promise<SpokenApprovalChoice> {
    logEvent("info", "voice", "GeminiLiveServerBackend.listenForApproval (no spoken path; always timeout)", {
      metadata: { timeout_ms: timeoutMs },
    })
    return "timeout"
  }

  async fallbackToText(args: { taskId: string; reason: "timeout" | "tier3_lock"; payload: unknown }): Promise<void> {
    const body = args.reason === "tier3_lock"
      ? "Tier-3 step needs PIN approval. Open SandCastles to confirm."
      : "Spoken approval timed out. Open SandCastles to choose."
    try {
      await sendPushNotification("SandCastles", body, "/")
      logEvent("info", "voice", "fallbackToText sent push", {
        taskId: args.taskId,
        metadata: { reason: args.reason },
      })
    } catch (err) {
      logEvent("warn", "voice", `fallbackToText push failed: ${err instanceof Error ? err.message : String(err)}`, {
        taskId: args.taskId,
      })
    }
  }
}
