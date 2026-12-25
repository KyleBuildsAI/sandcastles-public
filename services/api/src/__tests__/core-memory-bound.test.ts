/**
 * Bounded core_memory tier tests - Hermes Chapter 26.5.
 *
 * Cases (numbering matches Prompt 2 spec; #8 skipped per directive - no
 * user_profile tier exists yet in SandCastles):
 *   1. Add under limit succeeds.
 *   2. Add at 79% does not warn.
 *   3. Add at 80% warns.
 *   4. Add over limit fails with structured error.
 *   5. Replace that shrinks succeeds at 100%.
 *   6. Replace that grows past limit fails.
 *   7. Remove always succeeds at 100%.
 *   9. System prompt rendering shows correct header.
 *  10. Frozen snapshot still works (regression - write does NOT rebuild prompt).
 *  11. DB constraint enforces (asserted via the in-memory mock by simulating
 *      the same arithmetic the Postgres CHECK uses; the live constraint is
 *      validated separately via the migration script).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface Row { key: string; value: string; category: string }
const dbState: { core: Row[] } = { core: [] };
const DB_LIMIT = 2200;

function totalSize(): number {
  return dbState.core.reduce((s, r) => s + r.value.length, 0);
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // Match write/delete BEFORE the generic FROM-clause read branch -
      // DELETE/INSERT statements contain "FROM core_memory" too.
      if (sql.startsWith("DELETE FROM core_memory")) {
        const [key] = (params ?? []) as [string];
        const idx = dbState.core.findIndex((r) => r.key === key);
        if (idx >= 0) { dbState.core.splice(idx, 1); return { rows: [{ key }] }; }
        return { rows: [] };
      }
      // Total chars
      if (sql.includes("SUM(char_length(value))") && sql.includes("FROM core_memory")) {
        return { rows: [{ total: String(totalSize()) }] };
      }
      // Single-entry size
      if (sql.includes("char_length(value)") && sql.includes("WHERE key")) {
        const [key] = (params ?? []) as [string];
        const row = dbState.core.find((r) => r.key === key);
        return { rows: row ? [{ size: row.value.length }] : [] };
      }
      // Read all
      if (sql.includes("FROM core_memory")) {
        return { rows: dbState.core.slice() };
      }
      // Upsert - simulate the DB CHECK constraint.
      if (sql.startsWith("INSERT INTO core_memory")) {
        const [key, value, category] = (params ?? []) as [string, string, string];
        const existing = dbState.core.find((r) => r.key === key);
        const projected = totalSize() - (existing?.value.length ?? 0) + value.length;
        if (projected > DB_LIMIT) {
          throw Object.assign(new Error(`new row for relation "core_memory" violates check constraint "core_memory_max_size"`), { code: "23514" });
        }
        if (existing) { existing.value = value; existing.category = category; }
        else { dbState.core.push({ key, value, category }); }
        return { rows: [] };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const stamp = Date.now();
const core = await import(`../lib/memory/core-memory.js?t=${stamp}`);
const cacheMod = await import(`../lib/prompt/system-prompt-cache.js?t=${stamp}`);

function reset(): void {
  dbState.core = [];
  cacheMod._resetCacheForTests();
}

// Helpers to pre-fill exact totals.
function fill(targetTotal: number, perEntry = 200): void {
  dbState.core = [];
  let placed = 0; let n = 0;
  while (placed + perEntry <= targetTotal) {
    dbState.core.push({ key: `k${n}`, value: "x".repeat(perEntry), category: "preference" });
    placed += perEntry; n++;
  }
  const remainder = targetTotal - placed;
  if (remainder > 0) dbState.core.push({ key: `k${n}`, value: "x".repeat(remainder), category: "preference" });
}

// ─────────────────────────────────────────────────────────────────────────────

test("1. Add under limit succeeds", async () => {
  reset();
  const r = await core.setCoreMemoryBounded("nick", "Alex", "preference");
  assert.equal(r.success, true);
  if (r.success) {
    assert.ok(r.live_state.entries.some((e: Row) => e.key === "nick" && e.value === "Alex"));
    assert.equal(r.capacity_warning, undefined);
  }
});

test("2. Add at 79% does not warn", async () => {
  reset();
  fill(1738); // 79%
  const r = await core.setCoreMemoryBounded("note1", "x".repeat(20));
  assert.equal(r.success, true);
  if (r.success) {
    // 1738 + 20 = 1758 = 79.9% - still under 80%
    assert.equal(r.capacity_warning, undefined, `unexpected warning at ${r.live_state.char_usage}`);
  }
});

test("3. Add at 80% warns", async () => {
  reset();
  fill(1760); // exactly 80%
  const r = await core.setCoreMemoryBounded("note2", "x".repeat(10));
  assert.equal(r.success, true);
  if (r.success) {
    assert.ok(r.capacity_warning, "expected capacity_warning at >=80% usage");
    assert.equal(r.capacity_warning?.tier, "core_memory");
    assert.ok(r.capacity_warning && r.capacity_warning.pct >= 80);
  }
});

test("4. Add over limit fails with structured error", async () => {
  reset();
  fill(2150);
  const r = await core.setCoreMemoryBounded("big", "x".repeat(100));
  assert.equal(r.success, false);
  if (!r.success) {
    assert.ok(r.error.includes("2150") && r.error.includes("2200"), `error missing sizes: ${r.error}`);
    assert.equal(r.limit, 2200);
    assert.equal(r.incoming_size, 100);
    assert.equal(r.current_size, 2150);
    assert.ok(Array.isArray(r.current_entries) && r.current_entries.length > 0);
    assert.match(r.note, /retry/i);
  }
});

test("5. Replace that shrinks succeeds at 100%", async () => {
  reset();
  fill(2200);
  const firstKey = dbState.core[0].key;
  const r = await core.setCoreMemoryBounded(firstKey, "x".repeat(50));
  assert.equal(r.success, true, "replace-shrink must succeed at full capacity");
  if (r.success) {
    const total = dbState.core.reduce((s, e) => s + e.value.length, 0);
    assert.ok(total <= 2200);
  }
});

test("6. Replace that grows past limit fails", async () => {
  reset();
  fill(2200);
  const firstKey = dbState.core[0].key; // 200-char entry
  const r = await core.setCoreMemoryBounded(firstKey, "x".repeat(250));
  assert.equal(r.success, false);
  if (!r.success) assert.equal(r.incoming_size, 250);
});

test("7. Remove always succeeds at 100%", async () => {
  reset();
  fill(2200);
  const firstKey = dbState.core[0].key;
  const ok = await core.deleteCoreMemory(firstKey);
  assert.equal(ok, true);
  assert.ok(!dbState.core.some((r) => r.key === firstKey));
});

test("9. System prompt rendering shows correct bounded header", async () => {
  reset();
  fill(1100); // 50%
  const block = await core.formatCoreMemoryForPrompt();
  assert.match(block, /MEMORY \(your personal notes\) \[50% - 1100\/2200 chars\]/);
  assert.match(block, /═{20,}/, "should contain rule chars");
  assert.match(block, /\n§\n/, "entries should be separated by §");
});

test("10. Frozen snapshot regression - write does not invalidate cache", async () => {
  reset();
  fill(0);

  // Build and freeze a baseline.
  const block1 = await core.formatCoreMemoryForPrompt();
  const frozen1 = cacheMod.freeze({
    conversationId: "conv-bm-10",
    assistantId: "a", modelId: "m", privacy: "cloud", skillSlug: null,
    systemPrompt: `BASE\n\n${block1}`,
    components: { base: "BASE", promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: block1, factsBlock: "" },
    trigger: "session_start",
  });

  // In-session bounded write.
  await core.setCoreMemoryBounded("nick", "Alex");

  // Cache must still hold the original snapshot byte-for-byte.
  const cached = cacheMod.getCachedPrompt("conv-bm-10", "a", "m", "cloud", null);
  assert.ok(cached, "cache entry missing");
  assert.equal(cached?.promptHash, frozen1.promptHash, "frozen snapshot drifted on memory write");
  assert.equal(cached?.systemPrompt, frozen1.systemPrompt);
});

test("11. DB constraint enforces (mock simulates the CHECK)", async () => {
  reset();
  fill(2200);
  // Bypass the app-layer check by calling the legacy unchecked write
  // directly. The mocked db throws a 23514 with the constraint name, the
  // same way Postgres would in production.
  await assert.rejects(
    () => core.setCoreMemory("rogue", "x".repeat(50)),
    /core_memory_max_size/,
  );
});
