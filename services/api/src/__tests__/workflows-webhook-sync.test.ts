/**
 * Library tests for services/api/src/lib/workflows/webhook-sync.ts.
 *
 * Not a route. The harness mocks every I/O dependency BEFORE a cache-busting
 * dynamic import (mirrors the `?t=` template-literal technique from
 * wallets-routes.test.ts's startApp), then calls the single exported async
 * function directly and asserts the returned WebhookSyncResult plus the
 * mocked SQL side-effects (DELETE/INSERT) and logEvent sink.
 *
 * MOCKED: ../lib/db.js (in-memory SQL-matching fake), ../lib/observability/
 * logger.js (records logEvent calls). The private extractWebhookTriggers
 * helper is exercised indirectly via syncWebhooksForWorkflow's `desired`
 * computation, covering every parse/validation branch.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface WorkflowRow {
  id: string;
  nodes: unknown;
  enabled: boolean;
}

interface WebhookDbRow {
  id: string;
  workflow_id: string;
  trigger_node_id: string;
  path: string;
  secret: string | null;
}

interface InsertCall {
  workflowId: string;
  triggerNodeId: string;
  path: string;
  secret: string | null;
}

interface LogEntry {
  level: string;
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
}

interface State {
  workflows: WorkflowRow[];
  webhooks: WebhookDbRow[];
  // path → workflow_id that already owns it (simulates a foreign conflict)
  conflictByPath: Record<string, string>;
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  deletedByWorkflow: string[];
  deletedById: string[];
  inserts: InsertCall[];
  logEvents: LogEntry[];
}

const S: State = {
  workflows: [],
  webhooks: [],
  conflictByPath: {},
  sqlCalls: [],
  deletedByWorkflow: [],
  deletedById: [],
  inserts: [],
  logEvents: [],
};

function reset(): void {
  S.workflows = [];
  S.webhooks = [];
  S.conflictByPath = {};
  S.sqlCalls = [];
  S.deletedByWorkflow = [];
  S.deletedById = [];
  S.inserts = [];
  S.logEvents = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // syncWebhooksForWorkflow: load workflow row
      if (s.startsWith("SELECT id, nodes, enabled FROM workflows WHERE id = $1")) {
        const wfId = params[0] as string;
        const wf = S.workflows.find((w) => w.id === wfId);
        return { rows: wf ? [wf] : [] };
      }
      // delete all webhooks for a (missing) workflow
      if (s.startsWith("DELETE FROM workflow_webhooks WHERE workflow_id = $1")) {
        const wfId = params[0] as string;
        S.deletedByWorkflow.push(wfId);
        S.webhooks = S.webhooks.filter((w) => w.workflow_id !== wfId);
        return { rows: [] };
      }
      // existing webhooks for the workflow
      if (s.startsWith("SELECT id, trigger_node_id, path FROM workflow_webhooks WHERE workflow_id = $1")) {
        const wfId = params[0] as string;
        return {
          rows: S.webhooks
            .filter((w) => w.workflow_id === wfId)
            .map((w) => ({ id: w.id, trigger_node_id: w.trigger_node_id, path: w.path })),
        };
      }
      // delete a single stale webhook by id
      if (s.startsWith("DELETE FROM workflow_webhooks WHERE id = $1")) {
        const id = params[0] as string;
        S.deletedById.push(id);
        S.webhooks = S.webhooks.filter((w) => w.id !== id);
        return { rows: [] };
      }
      // conflict probe: another workflow already owns this path
      if (s.startsWith("SELECT workflow_id FROM workflow_webhooks WHERE path = $1 AND workflow_id <> $2")) {
        const path = params[0] as string;
        const owner = S.conflictByPath[path];
        return { rows: owner ? [{ workflow_id: owner }] : [] };
      }
      // upsert
      if (s.startsWith("INSERT INTO workflow_webhooks (")) {
        const [workflowId, triggerNodeId, path, secret] = params as [
          string,
          string,
          string,
          string | null,
        ];
        S.inserts.push({ workflowId, triggerNodeId, path, secret });
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── observability/logger.js ──────────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ) => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type WebhookSyncModule = typeof import("../lib/workflows/webhook-sync.js");
async function load(): Promise<WebhookSyncModule> {
  return import(`../lib/workflows/webhook-sync.js?t=${Date.now()}-${Math.random()}`) as Promise<WebhookSyncModule>;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function triggerNode(
  id: string,
  over: { mode?: string; webhook_path?: unknown; webhook_secret?: unknown; type?: string } = {},
): Record<string, unknown> {
  return {
    id,
    type: over.type ?? "trigger",
    data: {
      label: "Trigger",
      mode: over.mode ?? "webhook",
      ...(over.webhook_path !== undefined ? { webhook_path: over.webhook_path } : {}),
      ...(over.webhook_secret !== undefined ? { webhook_secret: over.webhook_secret } : {}),
    },
  };
}

function webhookRow(over: Partial<WebhookDbRow> = {}): WebhookDbRow {
  return {
    id: "wh-1",
    workflow_id: "wf-1",
    trigger_node_id: "t1",
    path: "old-path",
    secret: null,
    ...over,
  };
}

const WF = "wf-1";

// ─── workflow not found ───────────────────────────────────────────────────────

test("missing workflow → deletes all its webhooks, returns empty result, no further queries", async () => {
  reset();
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result, { upserted: [], removed: [], conflicts: [] });
  assert.deepEqual(S.deletedByWorkflow, [WF]);
  // it should NOT have probed the existing-webhooks SELECT after the early return
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id, trigger_node_id, path FROM workflow_webhooks")),
    false,
  );
  // no info log emitted (nothing upserted/removed)
  assert.equal(S.logEvents.length, 0);
});

// ─── disabled workflow ──────────────────────────────────────────────────────

test("disabled workflow → desired is empty, removes all existing webhooks + logs info", async () => {
  reset();
  S.workflows.push({ id: WF, enabled: false, nodes: [triggerNode("t1", { webhook_path: "hook" })] });
  S.webhooks.push(webhookRow({ id: "wh-1", trigger_node_id: "t1", path: "hook" }));
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.removed, ["hook"]);
  assert.deepEqual(result.upserted, []);
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(S.deletedById, ["wh-1"]);
  // a removal happened → info log
  const info = S.logEvents.find((e) => e.level === "info");
  assert.ok(info);
  assert.equal(info!.component, "workflow-webhook");
  assert.deepEqual(info!.metadata, { upserted: [], removed: ["hook"], conflicts: 0 });
});

// ─── enabled + upsert success ─────────────────────────────────────────────────

test("enabled workflow with a valid webhook trigger → upserts with secret, logs info", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "my-hook", webhook_secret: "s3cr3t" })],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, ["my-hook"]);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.conflicts, []);
  assert.equal(S.inserts.length, 1);
  assert.deepEqual(S.inserts[0], {
    workflowId: WF,
    triggerNodeId: "t1",
    path: "my-hook",
    secret: "s3cr3t",
  });
  assert.ok(S.logEvents.some((e) => e.level === "info" && e.message.includes(WF)));
});

test("valid webhook with no secret → secret persisted as null", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "no-secret-hook" })],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, ["no-secret-hook"]);
  assert.equal(S.inserts[0].secret, null);
});

test("whitespace-only secret → trimmed to empty → persisted as null; path is trimmed", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "  trim-me  ", webhook_secret: "   " })],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, ["trim-me"]);
  assert.equal(S.inserts[0].path, "trim-me");
  assert.equal(S.inserts[0].secret, null);
});

// ─── removal of stale + upsert of new in one pass ─────────────────────────────

test("removes a stale webhook not in desired, then upserts the new one", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t2", { webhook_path: "new-hook" })],
  });
  // existing row for a trigger node (t1) that no longer exists in desired
  S.webhooks.push(webhookRow({ id: "wh-stale", trigger_node_id: "t1", path: "stale-hook" }));
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.removed, ["stale-hook"]);
  assert.deepEqual(result.upserted, ["new-hook"]);
  assert.deepEqual(S.deletedById, ["wh-stale"]);
  assert.equal(S.inserts.length, 1);
  // info log reflects both removed + upserted
  const info = S.logEvents.find((e) => e.level === "info");
  assert.deepEqual(info!.metadata, { upserted: ["new-hook"], removed: ["stale-hook"], conflicts: 0 });
});

test("existing webhook still desired (same trigger_node_id) is NOT removed", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "kept-hook" })],
  });
  S.webhooks.push(webhookRow({ id: "wh-1", trigger_node_id: "t1", path: "old-path" }));
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.upserted, ["kept-hook"]);
  assert.deepEqual(S.deletedById, []);
});

// ─── conflict path ────────────────────────────────────────────────────────────

test("path already owned by another workflow → recorded as conflict, skipped, warn logged", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "taken" })],
  });
  S.conflictByPath["taken"] = "other-wf";
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.conflicts, [{ path: "taken", conflictingWorkflowId: "other-wf" }]);
  assert.deepEqual(result.upserted, []);
  assert.equal(S.inserts.length, 0);
  const warn = S.logEvents.find((e) => e.level === "warn");
  assert.ok(warn);
  assert.equal(warn!.component, "workflow-webhook");
  assert.match(warn!.message, /already used by workflow other-wf/);
  // conflict-only (no upsert/removal) → NO info log
  assert.equal(S.logEvents.some((e) => e.level === "info"), false);
});

test("mixed: one valid upsert + one conflicting path → info log counts conflicts", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [
      triggerNode("t1", { webhook_path: "good" }),
      triggerNode("t2", { webhook_path: "dupe" }),
    ],
  });
  S.conflictByPath["dupe"] = "owner-wf";
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, ["good"]);
  assert.deepEqual(result.conflicts, [{ path: "dupe", conflictingWorkflowId: "owner-wf" }]);
  const info = S.logEvents.find((e) => e.level === "info");
  assert.ok(info);
  assert.deepEqual(info!.metadata, { upserted: ["good"], removed: [], conflicts: 1 });
});

// ─── extractWebhookTriggers branch coverage (via desired) ─────────────────────

test("nodes is not an array → no webhooks, no upsert, no info log", async () => {
  reset();
  S.workflows.push({ id: WF, enabled: true, nodes: { not: "an array" } });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result, { upserted: [], removed: [], conflicts: [] });
  assert.equal(S.inserts.length, 0);
  assert.equal(S.logEvents.length, 0);
});

test("non-trigger node, wrong mode, and missing data are all skipped", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [
      // not a trigger type
      triggerNode("a", { type: "action", webhook_path: "x" }),
      // trigger but mode is not webhook
      triggerNode("b", { mode: "schedule", webhook_path: "y" }),
      // trigger, webhook mode, but data omitted entirely (data ?? {} branch)
      { id: "c", type: "trigger" },
    ],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, []);
  assert.equal(S.inserts.length, 0);
});

test("non-string path, empty path, and regex-invalid path are all skipped", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [
      // webhook_path is a number → typeof !== string → ""
      triggerNode("n1", { webhook_path: 123 }),
      // empty string path
      triggerNode("n2", { webhook_path: "   " }),
      // invalid: starts with a hyphen (PATH_RE requires alnum first char)
      triggerNode("n3", { webhook_path: "-bad" }),
      // invalid: contains a slash
      triggerNode("n4", { webhook_path: "has/slash" }),
    ],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, []);
  assert.equal(S.inserts.length, 0);
});

test("non-string secret (number) is ignored → secret null; underscores/dashes are valid path chars", async () => {
  reset();
  S.workflows.push({
    id: WF,
    enabled: true,
    nodes: [triggerNode("t1", { webhook_path: "a_b-9", webhook_secret: 42 })],
  });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result.upserted, ["a_b-9"]);
  assert.equal(S.inserts[0].secret, null);
});

// ─── no-change path: enabled, nothing desired, nothing existing ───────────────

test("enabled but no webhook triggers and no existing rows → empty result, no info log", async () => {
  reset();
  S.workflows.push({ id: WF, enabled: true, nodes: [triggerNode("a", { type: "action" })] });
  const mod = await load();
  const result = await mod.syncWebhooksForWorkflow(WF);
  assert.deepEqual(result, { upserted: [], removed: [], conflicts: [] });
  assert.equal(S.logEvents.length, 0);
});

// ─── error propagation ────────────────────────────────────────────────────────

test("a thrown db error during the workflow load propagates", async () => {
  reset();
  // No workflow + force the very first query to throw by overriding nothing:
  // instead, push a workflow and make the existing-webhooks SELECT path throw.
  // Simplest: make query throw by leaving a sentinel - use a getter-less hack:
  // we simulate a DB failure by pushing a workflow whose nodes access throws.
  S.workflows.push({
    id: WF,
    enabled: true,
    get nodes(): unknown {
      throw new Error("boom nodes access");
    },
  } as unknown as WorkflowRow);
  const mod = await load();
  await assert.rejects(() => mod.syncWebhooksForWorkflow(WF), /boom nodes access/);
});
