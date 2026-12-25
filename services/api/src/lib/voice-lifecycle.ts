/**
 * Chapter 30 - Voice flow stub (Step 9 / Section A.6 voice variant).
 *
 * SandCastles' voice interface (Layer 16) is not yet built. This
 * module is the contract the future voice work will plug into:
 *
 *   - speakPlanSummary       Spoken Plan Card summary on plan_card_ready
 *   - askApprovalSpoken      "Should I proceed? Say yes, edit, or cancel."
 *                            with an 8-second timeout (configurable via
 *                            VOICE_APPROVAL_TIMEOUT_MS, default 8000)
 *                            falling back to a text Plan Card on the
 *                            user's active device
 *   - speakOutput            Spoken Phase-5 output (TL;DR-shaped)
 *
 * Hard rule (§A.3 / §A.6): Tier 3 actions over voice ALWAYS fall back
 * to text PIN entry. Spoken approval for Tier 3 is never an option,
 * regardless of trust settings or yolo mode. A specific helper -
 * speakTier3Block - emits the spoken-then-fallback nudge that future
 * voice work calls when it sees a Tier-3-flagged step.
 *
 * Until the voice subsystem ships, every public function here is a
 * NO-OP STUB that logs the call to observability and returns
 * immediately. The lifecycle/orchestrator code can call into this
 * module today without behavior changing; when voice lands, swap
 * each stub body for the real ElevenLabs/Whisper/system-TTS call.
 *
 * The module also exposes a `voiceBackend` global hook so a future
 * voice service can register itself at startup and pick up every
 * deferred call without touching the call sites.
 */
import { logEvent } from "./observability/logger.js"

export const VOICE_APPROVAL_TIMEOUT_MS = parseInt(
  process.env.VOICE_APPROVAL_TIMEOUT_MS ?? "8000",
  10,
)

export type SpokenApprovalChoice = "yes" | "edit" | "cancel" | "timeout"

/**
 * Voice backend contract. The real implementation will be a singleton
 * that wraps ElevenLabs (or system TTS) for synthesis and a STT layer
 * (Whisper, etc.) for inbound listening. This module exposes a
 * setVoiceBackend() registration so voice infra wiring lands at boot
 * time without forcing every call site to change.
 */
export interface VoiceBackend {
  /** Speak a string. Returns once playback completes. */
  speak(text: string, opts?: { voice?: string; rateScale?: number }): Promise<void>
  /**
   * Listen for an approval response after a spoken question. Resolves
   * with "yes" | "edit" | "cancel" if the user answered, or "timeout"
   * if no recognizable speech came in within timeoutMs.
   */
  listenForApproval(timeoutMs: number): Promise<SpokenApprovalChoice>
  /**
   * Send a notification to the user's active text device (Telegram /
   * Web push / SMS) with the rendered fallback content. Triggered on
   * voice timeout AND on every Tier-3 prompt.
   */
  fallbackToText(args: { taskId: string; reason: "timeout" | "tier3_lock"; payload: unknown }): Promise<void>
}

let backend: VoiceBackend | null = null

/** Registered by future voice infrastructure at boot. */
export function setVoiceBackend(impl: VoiceBackend): void {
  backend = impl
  logEvent("info", "voice", "voice backend registered")
}

/** True when a backend is registered and ready. */
export function isVoiceAvailable(): boolean {
  return backend !== null
}

/** Test seam - clear the registered backend. */
export function _resetVoiceBackend(): void {
  backend = null
}

// ── speakPlanSummary ──────────────────────────────────────────────────────

interface PlanSummaryArgs {
  taskId: string
  summary: string
  stepCount: number
  estimatedDurationSecondsMax: number
  hasSensitiveOps: boolean
}

/**
 * Speak a one-line plan summary when plan_card_ready fires for a
 * voice-originated task. No-op when no backend is registered.
 *
 * Emits the structured "voice_plan_summary" log line either way so
 * the future voice work can reconcile expected vs. actual delivery.
 */
export async function speakPlanSummary(args: PlanSummaryArgs): Promise<void> {
  const text =
    `Here's the plan: ${args.summary}. ` +
    `${args.stepCount} step${args.stepCount === 1 ? "" : "s"}, ` +
    `up to ${args.estimatedDurationSecondsMax} seconds. ` +
    (args.hasSensitiveOps ? "Some steps need PIN approval. " : "")

  logEvent("info", "voice", "speakPlanSummary", {
    taskId: args.taskId,
    metadata: { text_length: text.length, step_count: args.stepCount, has_sensitive_ops: args.hasSensitiveOps },
  })

  if (!backend) return // stub - no-op until voice infra registers
  try {
    await backend.speak(text)
  } catch (err) {
    logEvent("warn", "voice", `speak failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
  }
}

// ── askApprovalSpoken ──────────────────────────────────────────────────────

interface AskApprovalArgs {
  taskId: string
  /** When true, force text-fallback path immediately (Tier 3). */
  forceTextFallback?: boolean
  /** Payload to pass to fallbackToText on timeout. Usually the Plan Card. */
  fallbackPayload: unknown
}

/**
 * Ask "Should I proceed? Say yes, edit, or cancel." over voice and
 * wait up to VOICE_APPROVAL_TIMEOUT_MS for the answer. On timeout,
 * triggers the text Plan Card on the user's active device. Tier 3
 * (forceTextFallback=true) skips the spoken question entirely and
 * goes straight to text.
 *
 * Returns:
 *   "yes" | "edit" | "cancel"  - user spoke a recognizable answer
 *   "timeout"                  - no answer within budget; fell back
 *   "tier3_lock"               - Tier 3 detected; never asked, fell back
 */
export async function askApprovalSpoken(args: AskApprovalArgs): Promise<SpokenApprovalChoice | "tier3_lock"> {
  // Hard rule: Tier 3 NEVER goes to voice approval. We log and fall
  // back to text immediately so callers can't accidentally bypass.
  if (args.forceTextFallback) {
    logEvent("info", "voice", "askApprovalSpoken: tier3_lock - forcing text fallback", {
      taskId: args.taskId,
      metadata: { reason: "tier3_lock" },
    })
    if (backend) {
      try {
        await backend.fallbackToText({ taskId: args.taskId, reason: "tier3_lock", payload: args.fallbackPayload })
      } catch (err) {
        logEvent("warn", "voice", `fallbackToText failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
      }
    }
    return "tier3_lock"
  }

  logEvent("info", "voice", "askApprovalSpoken: prompting", {
    taskId: args.taskId,
    metadata: { timeout_ms: VOICE_APPROVAL_TIMEOUT_MS },
  })

  if (!backend) return "timeout" // stub default - no spoken path possible

  try {
    await backend.speak("Should I proceed? Say yes, edit, or cancel.")
  } catch (err) {
    logEvent("warn", "voice", `speak failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
    return "timeout"
  }

  let choice: SpokenApprovalChoice = "timeout"
  try {
    choice = await backend.listenForApproval(VOICE_APPROVAL_TIMEOUT_MS)
  } catch (err) {
    logEvent("warn", "voice", `listenForApproval failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
    choice = "timeout"
  }

  if (choice === "timeout") {
    try {
      await backend.fallbackToText({ taskId: args.taskId, reason: "timeout", payload: args.fallbackPayload })
    } catch (err) {
      logEvent("warn", "voice", `fallbackToText after timeout failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
    }
  }

  return choice
}

// ── speakTier3Block ────────────────────────────────────────────────────────

/**
 * When tool dispatch hits a Tier 3 step in a voice-originated task,
 * the system MUST tell the user "this step requires PIN" out loud and
 * route the actual approval to text (Telegram / Web). Voice is never
 * an option for Tier 3 even with always-allow rules in place.
 */
export async function speakTier3Block(args: { taskId: string; description: string; payload: unknown }): Promise<void> {
  logEvent("info", "voice", "speakTier3Block", {
    taskId: args.taskId,
    metadata: { description_length: args.description.length },
  })
  if (!backend) return
  try {
    await backend.speak(`This step needs PIN approval. I've sent it to your device.`)
    await backend.fallbackToText({ taskId: args.taskId, reason: "tier3_lock", payload: args.payload })
  } catch (err) {
    logEvent("warn", "voice", `speakTier3Block failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
  }
}

// ── speakOutput ────────────────────────────────────────────────────────────

interface SpokenOutputArgs {
  taskId: string
  headline: string
  tldr: string
}

/**
 * Speak the final output. Per §A.6 voice variant, the body of long
 * outputs is NOT spoken - only the headline + tldr - to avoid
 * minute-long monologues. Full body is delivered via text on the
 * user's active device.
 */
export async function speakOutput(args: SpokenOutputArgs): Promise<void> {
  logEvent("info", "voice", "speakOutput", { taskId: args.taskId })
  if (!backend) return
  try {
    await backend.speak(`${args.headline}. ${args.tldr}`)
  } catch (err) {
    logEvent("warn", "voice", `speakOutput failed: ${err instanceof Error ? err.message : String(err)}`, { taskId: args.taskId })
  }
}

/** Test seam - set the backend AND read its handle for verification. */
export const _testing = {
  getBackend: (): VoiceBackend | null => backend,
}
