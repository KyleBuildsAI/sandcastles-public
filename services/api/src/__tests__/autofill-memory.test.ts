/**
 * Autofill memory + self-learning (services/api/src/lib/autofill/memory.ts).
 * In-memory db mock + a canned chatCompletion; exercises upsert, exact + fuzzy
 * lookup, the no-hallucination guarantee (unknown -> null), and that feedback
 * learns the corrected value and rewrites the policy.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const store = { mem: [] as Array<Record<string, unknown>>, feedback: [] as Array<Record<string, unknown>>, policy: "" };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("INSERT INTO autofill_memory")) {
        const [field_key, field_label, value, field_type, source] = params as string[];
        const ex = store.mem.find((m) => m.field_key === field_key);
        if (ex) { Object.assign(ex, { field_label, value, field_type, source }); return { rows: [{ inserted: false }] }; }
        store.mem.push({ id: "id" + store.mem.length, field_key, field_label, value, field_type, source, use_count: 0 });
        return { rows: [{ inserted: true }] };
      }
      if (s.startsWith("UPDATE autofill_memory SET use_count") && s.includes("WHERE field_key")) {
        const m = store.mem.find((x) => x.field_key === params[0]);
        if (!m) return { rows: [] };
        m.use_count = (m.use_count as number) + 1;
        return { rows: [{ field_key: m.field_key, field_label: m.field_label, value: m.value }] };
      }
      if (s.startsWith("SELECT id, field_key, field_label, value FROM autofill_memory")) {
        return { rows: store.mem.map((m) => ({ id: m.id, field_key: m.field_key, field_label: m.field_label, value: m.value })) };
      }
      if (s.startsWith("INSERT INTO autofill_feedback")) {
        store.feedback.push({ field_label: params[1], wrong_value: params[2], correct_value: params[3], comment: params[4] });
        return { rows: [] };
      }
      if (s.startsWith("SELECT field_label, wrong_value")) return { rows: store.feedback.slice(-40).reverse() };
      if (s.includes("SELECT instructions FROM autofill_policy")) return { rows: [{ instructions: store.policy }] };
      if (s.startsWith("UPDATE autofill_policy SET instructions")) { store.policy = params[0] as string; return { rows: [] }; }
      if (s.startsWith("DELETE FROM autofill_memory")) { store.mem = store.mem.filter((m) => m.id !== params[0]); return { rows: [] }; }
      return { rows: [] };
    },
  },
});
mock.module("../lib/llm.js", { namedExports: { chatCompletion: async () => ({ content: "- Rule learned from feedback: never invent a value." }) } });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const M = await import("../lib/autofill/memory.js");

test("saveFill inserts, then upserts on the same normalized key", async () => {
  assert.equal((await M.saveFill({ label: "First Name", value: "Alex" })).created, true);
  assert.equal((await M.saveFill({ label: "first  name", value: "Alex D." })).created, false);
  assert.equal((await M.lookupFill("First Name"))?.value, "Alex D.");
});

test("lookupFill returns null for unknown fields (no hallucination)", async () => {
  assert.equal(await M.lookupFill("Blood type"), null);
});

test("lookupFill fuzzy-matches a close label", async () => {
  const r = await M.lookupFill("Legal first name");
  assert.equal(r?.value, "Alex D.");
  assert.ok((r?.score ?? 0) >= 0.6);
});

test("recordFeedback learns the corrected value + rewrites the policy", async () => {
  await M.saveFill({ label: "Desired salary", value: "$50,000" });
  const fb = await M.recordFeedback({ label: "Desired salary", wrongValue: "$50,000", correctValue: "Negotiable", comment: "never put a number here" });
  assert.equal(fb.corrected, true);
  assert.match(fb.policy, /Rule learned/);
  assert.equal((await M.lookupFill("Desired salary"))?.value, "Negotiable");
});
