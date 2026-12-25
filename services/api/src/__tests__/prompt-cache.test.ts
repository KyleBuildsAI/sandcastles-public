/**
 * Frozen snapshot pattern tests - Hermes integration plan, Chapter 26.5.
 *
 * Six required cases:
 *   1. Cache hit on second call - same hash + no rebuild
 *   2. Memory write does NOT invalidate - prompt byte-identical
 *   3. Memory write persists - DB shows the new entry
 *   4. Memory tool response shows live state - entries + persistence note
 *   5. /reset (or equivalent) invalidates - rebuild occurs
 *   6. Model switch invalidates - rebuild occurs
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface CoreMemRow { key: string; value: string; category: string }
const dbState: { core: CoreMemRow[] } = { core: [] };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // Read core memory
      if (sql.includes("FROM core_memory")) {
        return { rows: dbState.core.slice() };
      }
      // Set core memory (upsert)
      if (sql.startsWith("INSERT INTO core_memory")) {
        const [key, value, category] = (params ?? []) as [string, string, string];
        const existing = dbState.core.find((r) => r.key === key);
        if (existing) { existing.value = value; existing.category = category; }
        else { dbState.core.push({ key, value, category }); }
        return { rows: [] };
      }
      // Delete core memory
      if (sql.startsWith("DELETE FROM core_memory")) {
        const [key] = (params ?? []) as [string];
        const idx = dbState.core.findIndex((r) => r.key === key);
        if (idx >= 0) { dbState.core.splice(idx, 1); return { rows: [{ key }] }; }
        return { rows: [] };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const stamp = Date.now();
const cacheMod = await import(`../lib/prompt/system-prompt-cache.js?t=${stamp}`);
const coreMod = await import(`../lib/memory/core-memory.js?t=${stamp}`);

// ─────────────────────────────────────────────────────────────────────────────
// Helper that reproduces the chat-route assembly path: read core memory →
// build → freeze. Tests use this to simulate a "session start" build.
// ─────────────────────────────────────────────────────────────────────────────
async function buildAndFreeze(args: {
  conversationId: string; assistantId: string; modelId: string; privacy: string;
  trigger: "session_start" | "reset" | "model_switch" | "personality_switch" | "skill_user_change" | "compression";
}) {
  const coreBlock = await coreMod.formatCoreMemoryForPrompt();
  const base = "You are a helpful assistant.";
  const assembled = coreBlock ? `${base}\n\n${coreBlock}` : base;
  return cacheMod.freeze({
    conversationId: args.conversationId,
    assistantId: args.assistantId,
    modelId: args.modelId,
    privacy: args.privacy,
    skillSlug: null,
    systemPrompt: assembled,
    components: { base, promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: coreBlock, factsBlock: "" },
    trigger: args.trigger,
  });
}

async function getOrBuild(args: { conversationId: string; assistantId: string; modelId: string; privacy: string; trigger: "session_start" | "reset" | "model_switch" | "personality_switch" | "skill_user_change" | "compression" }) {
  const cached = cacheMod.getCachedPrompt(args.conversationId, args.assistantId, args.modelId, args.privacy, null);
  if (cached) return cached;
  return buildAndFreeze(args);
}

// ─────────────────────────────────────────────────────────────────────────────

test("1. Cache hit on second call - same hash, no rebuild", async () => {
  cacheMod._resetCacheForTests();
  dbState.core = [];
  const first = await getOrBuild({ conversationId: "conv-1", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "session_start" });
  const second = await getOrBuild({ conversationId: "conv-1", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "session_start" });
  assert.equal(second.promptHash, first.promptHash);
  assert.equal(second.builtAt.getTime(), first.builtAt.getTime(), "second call must not rebuild");
  assert.equal(cacheMod._cacheSize(), 1);
});

test("2. Memory write does NOT invalidate - prompt byte-identical", async () => {
  cacheMod._resetCacheForTests();
  dbState.core = [];
  const before = await getOrBuild({ conversationId: "conv-2", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "session_start" });

  // In-session memory write - must NOT clear the cache.
  await coreMod.setCoreMemory("favorite_color", "azure", "preference");

  const after = await getOrBuild({ conversationId: "conv-2", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "session_start" });
  assert.equal(after.promptHash, before.promptHash, "prompt hash drifted - frozen snapshot was violated");
  assert.equal(after.systemPrompt, before.systemPrompt);
  assert.equal(after.builtAt.getTime(), before.builtAt.getTime(), "rebuild detected - frozen snapshot was violated");
});

test("3. Memory write persists - DB shows the new entry", async () => {
  // The previous test wrote favorite_color=azure. Verify it's still there.
  const items = await coreMod.getCoreMemory();
  const hit = items.find((i: CoreMemRow) => i.key === "favorite_color");
  assert.ok(hit, "core memory row missing - write did not persist");
  assert.equal(hit?.value, "azure");
});

test("4. Memory tool response shows live state with persistence note", async () => {
  await coreMod.setCoreMemory("greeting", "hi", "preference");
  const live = await coreMod.getCoreMemoryLiveState();
  assert.ok(Array.isArray(live.entries), "live_state.entries must be an array");
  const ks = live.entries.map((e: CoreMemRow) => e.key);
  assert.ok(ks.includes("greeting"), "live state must include the new entry");
  assert.match(live.note, /persisted/i);
  assert.match(live.note, /next session start/i);
  assert.match(live.usage, /^\d+\/\d+$/);
});

test("5. invalidateSessionPrompt(/reset) forces a rebuild", async () => {
  cacheMod._resetCacheForTests();
  dbState.core = [];
  const before = await getOrBuild({ conversationId: "conv-5", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "session_start" });

  await new Promise((r) => setTimeout(r, 5)); // ensure builtAt clock difference

  cacheMod.invalidateSessionPrompt("conv-5", "reset");
  const after = await getOrBuild({ conversationId: "conv-5", assistantId: "a", modelId: "m", privacy: "cloud", trigger: "reset" });
  assert.notEqual(after.builtAt.getTime(), before.builtAt.getTime(), "rebuild expected after reset");
});

test("6. Model switch produces a new cache entry (rebuild)", async () => {
  cacheMod._resetCacheForTests();
  dbState.core = [];
  const a = await getOrBuild({ conversationId: "conv-6", assistantId: "a", modelId: "model-A", privacy: "cloud", trigger: "session_start" });
  await new Promise((r) => setTimeout(r, 5));
  const b = await getOrBuild({ conversationId: "conv-6", assistantId: "a", modelId: "model-B", privacy: "cloud", trigger: "model_switch" });
  assert.notEqual(b.cacheKey, a.cacheKey, "model switch must produce a different cache key");
  assert.notEqual(b.builtAt.getTime(), a.builtAt.getTime(), "model switch must rebuild");
  assert.equal(cacheMod._cacheSize(), 2, "both entries should coexist");
});
