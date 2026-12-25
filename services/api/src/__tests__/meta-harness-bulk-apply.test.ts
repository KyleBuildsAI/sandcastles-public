/**
 * Bulk-apply route logic tests.
 *
 * The route mounts on the live express router with db.query mocked. Tests
 * exercise the in-route filter logic that decides applied / skipped / failed:
 *   (1) only pending rows are applied; already-applied/rejected → skipped
 *   (2) high-risk rows are skipped by default; opt-in via include_risk_levels
 *   (3) recommendation_ids filter narrows the candidate set
 *   (4) UPDATE rowCount === 0 (race) → skipped, never falsely reported as applied
 *   (5) per-row exception → entry in failed, doesn't fail the whole call
 *   (6) invalid include_risk_levels → 400
 *   (7) summary counts match arrays
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";

interface FakeRow {
  id: string;
  status: "pending" | "applied" | "rejected" | "dismissed";
  risk_level: "low" | "medium" | "high";
  title: string;
}

let fakeRows: FakeRow[] = [];
let throwOnUpdateFor: Set<string> = new Set();
let raceUpdateFor: Set<string> = new Set();

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      const trimmed = sql.trim();
      if (trimmed.startsWith("SELECT id, status, risk_level, title FROM meta_harness_changes")) {
        if (trimmed.includes("WHERE id = ANY")) {
          const ids = (params?.[0] ?? []) as string[];
          return { rows: fakeRows.filter((r) => ids.includes(r.id)) };
        }
        return { rows: [...fakeRows] };
      }
      if (trimmed.startsWith("UPDATE meta_harness_changes")) {
        const id = (params ?? [])[1] as string;
        if (throwOnUpdateFor.has(id)) throw new Error("simulated db failure");
        if (raceUpdateFor.has(id)) return { rowCount: 0 };
        const target = fakeRows.find((r) => r.id === id);
        if (!target || target.status !== "pending") return { rowCount: 0 };
        target.status = "applied";
        return { rowCount: 1 };
      }
      return { rows: [] };
    },
  },
});

const { default: router } = await import("../routes/meta-harness.js");

const app = express();
app.use(express.json());
app.use(router);

const server = app.listen(0);
const port = (server.address() as AddressInfo).port;

async function bulkApply(payload: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const r = await fetch(`http://127.0.0.1:${port}/v1/meta-harness/recommendations/bulk-apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: r.status, body: await r.json() };
}

function seed(rows: FakeRow[]): void {
  fakeRows = rows.map((r) => ({ ...r }));
  throwOnUpdateFor = new Set();
  raceUpdateFor = new Set();
}

test("(1) only pending rows are applied; non-pending → skipped", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "low", title: "A" },
    { id: "22222222-2222-2222-2222-222222222222", status: "applied", risk_level: "low", title: "B" },
    { id: "33333333-3333-3333-3333-333333333333", status: "rejected", risk_level: "low", title: "C" },
  ]);
  const { status, body } = await bulkApply({});
  assert.equal(status, 200);
  assert.equal(body.summary.applied_count, 1);
  assert.equal(body.summary.skipped_count, 2);
  assert.equal(body.applied[0].title, "A");
  const reasons = body.skipped.map((s: { reason: string }) => s.reason).sort();
  assert.deepEqual(reasons, ["already applied", "already rejected"]);
});

test("(2a) high-risk skipped by default", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "high", title: "Risky" },
    { id: "22222222-2222-2222-2222-222222222222", status: "pending", risk_level: "medium", title: "Safe" },
  ]);
  const { body } = await bulkApply({});
  assert.equal(body.summary.applied_count, 1);
  assert.equal(body.applied[0].title, "Safe");
  assert.equal(body.skipped[0].reason, "risk=high not included");
});

test("(2b) high-risk applied when include_risk_levels opts in", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "high", title: "Risky" },
  ]);
  const { body } = await bulkApply({ include_risk_levels: ["low", "medium", "high"] });
  assert.equal(body.summary.applied_count, 1);
  assert.equal(body.summary.skipped_count, 0);
});

test("(3) recommendation_ids narrows the candidate set", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "low", title: "A" },
    { id: "22222222-2222-2222-2222-222222222222", status: "pending", risk_level: "low", title: "B" },
    { id: "33333333-3333-3333-3333-333333333333", status: "pending", risk_level: "low", title: "C" },
  ]);
  const { body } = await bulkApply({ recommendation_ids: ["22222222-2222-2222-2222-222222222222"] });
  assert.equal(body.summary.applied_count, 1);
  assert.equal(body.applied[0].title, "B");
});

test("(4) update rowCount=0 (race) → skipped, not falsely applied", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "low", title: "Raced" },
  ]);
  raceUpdateFor.add("11111111-1111-1111-1111-111111111111");
  const { body } = await bulkApply({});
  assert.equal(body.summary.applied_count, 0);
  assert.equal(body.summary.skipped_count, 1);
  assert.equal(body.skipped[0].reason, "raced with another apply");
});

test("(5) per-row exception goes to failed; siblings still apply", async () => {
  seed([
    { id: "11111111-1111-1111-1111-111111111111", status: "pending", risk_level: "low", title: "Boom" },
    { id: "22222222-2222-2222-2222-222222222222", status: "pending", risk_level: "low", title: "Ok" },
  ]);
  throwOnUpdateFor.add("11111111-1111-1111-1111-111111111111");
  const { status, body } = await bulkApply({});
  assert.equal(status, 200);
  assert.equal(body.summary.applied_count, 1);
  assert.equal(body.summary.failed_count, 1);
  assert.equal(body.applied[0].title, "Ok");
  assert.equal(body.failed[0].title, "Boom");
  assert.match(body.failed[0].error, /simulated db failure/);
});

test("(6) invalid include_risk_levels → 400", async () => {
  seed([]);
  const { status, body } = await bulkApply({ include_risk_levels: ["bogus"] });
  assert.equal(status, 400);
  assert.match(body.error, /include_risk_levels/);
});

test("(7) recommendation_ids with no valid UUIDs → 400", async () => {
  seed([]);
  const { status, body } = await bulkApply({ recommendation_ids: ["not-a-uuid"] });
  assert.equal(status, 400);
  assert.match(body.error, /recommendation_ids/);
});

test.after(() => server.close());
