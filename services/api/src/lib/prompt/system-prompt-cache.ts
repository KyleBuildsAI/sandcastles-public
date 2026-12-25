/**
 * Frozen-snapshot system prompt cache. Hermes-style cache stability.
 *
 * RULES (do NOT violate without revisiting Chapter 26.5 of the v0.6 blueprint):
 *
 *   Rule 1 - One build per session.
 *     The system prompt is assembled exactly ONCE for a given
 *     (conversation_id, assistant_id, model_id, privacy, skill) tuple. The
 *     result is cached in-process. Subsequent turns hit the cache.
 *
 *   Rule 2 - In-session memory writes persist but do not re-render.
 *     Core memory, facts, and any other prompt component may change mid-
 *     session. Those writes go to the database immediately. They become
 *     visible in the system prompt only when the next session starts (or
 *     a new cache key is naturally produced). This is what protects
 *     Anthropic prompt caching.
 *
 *   Rule 3 - Tool responses always reflect live state.
 *     The system prompt is frozen. The tool channel is not. Memory tool
 *     responses include the post-write live state plus a persistence note
 *     so the agent stays in sync without invalidating the cache.
 *
 * Allowed invalidation triggers (and ONLY these):
 *   - Natural rebuild: a new cache key (different conversation, assistant,
 *     model, privacy, or active skill).
 *   - Explicit /reset or /new
 *   - Explicit model switch
 *   - Explicit personality / assistant switch
 *   - User-initiated skill add or remove
 *   - Layer 12 context-compression boundary
 *
 * NOT allowed to invalidate (these autonomously write to memory and MUST
 * leave the prompt cache alone):
 *   - The memory tool / skill_manage tool
 *   - AutoSkill writers
 *   - KAIROS writers (when they land)
 *   - Meta-Harness writers (when they land)
 *   - Fact extractor (BullMQ job)
 *   - Summarizer (BullMQ job - but the user-visible compression EVENT does
 *     invalidate; the summarizer doing its work does not)
 */

import { createHash } from "node:crypto";
import { logEvent } from "../observability/logger.js";

export type RebuildTrigger =
  | "session_start"
  | "reset"
  | "model_switch"
  | "personality_switch"
  | "skill_user_change"
  | "compression";

export interface FrozenPrompt {
  cacheKey: string;
  conversationId: string;
  assistantId: string;
  modelId: string;
  privacy: string; // "cloud" | "local" - included in key because retrieval filters by it
  skillSlug: string | null;
  builtAt: Date;
  systemPrompt: string;
  promptHash: string;
  byteLength: number;
  trigger: RebuildTrigger;
  components: {
    base: string;
    promptExperimentApplied: boolean;
    skillBlock: string | null;
    coreMemoryBlock: string;
    factsBlock: string;
  };
}

export type PromptComponents = FrozenPrompt["components"];

const cache = new Map<string, FrozenPrompt>();

function makeKey(
  conversationId: string,
  assistantId: string,
  modelId: string,
  privacy: string,
  skillSlug: string | null
): string {
  return `${conversationId}|${assistantId}|${modelId}|${privacy}|${skillSlug ?? "_"}`;
}

function assemble(
  base: string,
  components: PromptComponents
): string {
  let prompt = components.skillBlock
    ? `You are now executing the "${components.skillBlock}" skill.\n\nFollow these instructions precisely:\n\n${components.skillBlock}\n\n---\n\nOriginal assistant context:\n${base}`
    : base;
  if (components.coreMemoryBlock) prompt += "\n\n" + components.coreMemoryBlock;
  if (components.factsBlock) prompt += "\n\n" + components.factsBlock;
  return prompt;
}

/**
 * Build a frozen prompt and store it in cache. Returns the cached entry.
 * Logs a build event (session_id, assistant_id, model_id, hash, length,
 * trigger). Caller passes already-assembled `systemPrompt` + components so
 * this module stays decoupled from where the pieces live.
 */
export function freeze(args: {
  conversationId: string;
  assistantId: string;
  modelId: string;
  privacy: string;
  skillSlug: string | null;
  systemPrompt: string;
  components: PromptComponents;
  trigger: RebuildTrigger;
}): FrozenPrompt {
  const cacheKey = makeKey(args.conversationId, args.assistantId, args.modelId, args.privacy, args.skillSlug);
  const promptHash = createHash("sha256").update(args.systemPrompt).digest("hex");
  const entry: FrozenPrompt = {
    cacheKey,
    conversationId: args.conversationId,
    assistantId: args.assistantId,
    modelId: args.modelId,
    privacy: args.privacy,
    skillSlug: args.skillSlug,
    builtAt: new Date(),
    systemPrompt: args.systemPrompt,
    promptHash,
    byteLength: Buffer.byteLength(args.systemPrompt, "utf8"),
    trigger: args.trigger,
    components: args.components,
  };
  cache.set(cacheKey, entry);
  logEvent("info", "prompt-cache", "system prompt frozen", {
    metadata: {
      conversation_id: args.conversationId,
      assistant_id: args.assistantId,
      model_id: args.modelId,
      privacy: args.privacy,
      skill: args.skillSlug,
      built_at: entry.builtAt.toISOString(),
      hash: promptHash,
      bytes: entry.byteLength,
      trigger: args.trigger,
    },
  });
  return entry;
}

/**
 * Returns the cached frozen prompt or undefined if no build has happened
 * for this key yet. The caller is responsible for assembling and freezing
 * a fresh prompt on miss.
 */
export function getCachedPrompt(
  conversationId: string,
  assistantId: string,
  modelId: string,
  privacy: string,
  skillSlug: string | null
): FrozenPrompt | undefined {
  return cache.get(makeKey(conversationId, assistantId, modelId, privacy, skillSlug));
}

/**
 * Drop every cached entry, full stop. SandCastles is single-user, so a
 * user-initiated change that affects every session at once (skill add /
 * remove / enable / disable) clears the whole cache.
 */
export function invalidateAll(trigger: RebuildTrigger): void {
  const removed = cache.size;
  cache.clear();
  if (removed > 0) {
    logEvent("info", "prompt-cache", "system prompt cache cleared", {
      metadata: { trigger, removed },
    });
  }
}

/**
 * Drop every cached entry for a session. Call this from the SIX explicit
 * triggers listed in the rules block above. Any other caller is a bug.
 */
export function invalidateSessionPrompt(conversationId: string, trigger: RebuildTrigger): void {
  let count = 0;
  for (const key of cache.keys()) {
    if (key.startsWith(`${conversationId}|`)) {
      cache.delete(key);
      count++;
    }
  }
  if (count > 0) {
    logEvent("info", "prompt-cache", "system prompt invalidated", {
      metadata: { conversation_id: conversationId, trigger, removed: count },
    });
  }
}

/** Test-only - clear the entire cache. Not exported to production paths. */
export function _resetCacheForTests(): void {
  cache.clear();
}

/** Test-only - read cache size. */
export function _cacheSize(): number {
  return cache.size;
}

export { assemble };
