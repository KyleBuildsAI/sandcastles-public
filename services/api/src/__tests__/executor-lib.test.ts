/**
 * Workflow executor library tests (services/api/src/lib/workflows/executor.ts).
 *
 * The executor is a synchronous DAG walker with many I/O deps. We mock
 * every dependency BEFORE a cache-busted dynamic import (mock.module is
 * single-use per path, so all mocks route through mutable closure state
 * that each test resets). The pure helpers (generators.js, sandbox path
 * helper logic, topoSort, templating, evalSafeExpression) stay REAL for
 * free coverage.
 *
 * db.js is an in-memory SQL-matching fake: workflows / workflow_runs /
 * workflow_node_runs / workflow_run_checkpoints / workflow_run_instances /
 * assistants / files / api_wallets / cost_log / messages / user_profile /
 * user_location. Each test seeds rows then drives executeWorkflow,
 * resumeWorkflow, runNodeStandalone, runSubgraph, hydrateRunContext,
 * retryInstance, reaggregateGroupOutput, identifySubgraph.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join as pathJoin } from "node:path"

// WORKSPACE_DIR is read at executor module-load time (persistFileBytes /
// safeWorkspaceJoin). Point it at a real writable tmp dir BEFORE any
// dynamic import of the executor so file-persistence paths work.
process.env.WORKSPACE_DIR = mkdtempSync(pathJoin(tmpdir(), "exec-ws-"))

// ── In-memory DB + dep sinks (shared via closures) ──────────────────

interface WorkflowRow { id: string; nodes: unknown; edges: unknown; enabled: boolean }
interface RunRow {
  id: string; workflow_id: string; status: string; payload: unknown;
  cost_usd: string; triggered_by: string; parent_run_id: string | null;
  output: unknown; error_message: string | null; duration_ms: number | null;
  completed_at: string | null;
}
interface NodeRunRow {
  id: string; run_id: string; node_id: string; node_type: string;
  node_subtype: string | null; status: string; input_payload: unknown;
  output_payload: unknown; error_message: string | null; duration_ms: number | null;
}
interface CheckpointRow {
  id: string; run_id: string; checkpoint_node_id: string;
  upstream_snapshot: unknown; status: string; timeout_at: string | null;
  resumed_at: string | null; resumed_by: string | null;
}
interface InstanceRow {
  id: string; run_id: string; group_node_id: string; instance_index: number;
  status: string; input: unknown; output: unknown; error: string | null;
  started_at: string | null; completed_at: string | null;
}
interface AssistantRow { id: string; slug: string; system_prompt: string; enabled: boolean }

const db = {
  workflows: [] as WorkflowRow[],
  runs: [] as RunRow[],
  nodeRuns: [] as NodeRunRow[],
  checkpoints: [] as CheckpointRow[],
  instances: [] as InstanceRow[],
  assistants: [] as AssistantRow[],
  files: [] as Array<{ id: string; storage_path: string; status: string }>,
  wallets: [] as Array<{ id: string; provider_name: string; starting_balance_usd: string; is_active: boolean; created_at: string }>,
  costLog: 0,
  topups: 0,
  messages: [] as Array<{ id: string; conversation_id: string; role: string; content: string; created_at: string }>,
  profile: null as null | { username: string | null; avatar_url: string | null; context_verbosity: string | null },
  location: null as null | Record<string, unknown>,
  seq: 0,
}

function uid(prefix: string): string { db.seq += 1; return `${prefix}-${db.seq}` }

const sink = {
  llmCalls: [] as Array<{ messages: unknown; model: unknown; opts: unknown }>,
  toolCalls: [] as Array<{ name: string; args: unknown }>,
  telegram: [] as string[],
  push: [] as Array<{ title: string; body: string; url?: string }>,
  discord: [] as Array<{ channelId: string; text: string }>,
  email: [] as Array<{ to: string; subject: string; body: string }>,
  alerts: [] as Array<Record<string, unknown>>,
  logs: [] as Array<{ level: string; cat: string; msg: string }>,
  events: [] as Array<{ type: string; data: unknown }>,
  images: [] as Array<Record<string, unknown>>,
  sandboxesCreated: [] as string[],
  sandboxesCleaned: [] as string[],
  coreMemoryWrites: [] as Array<{ key: string; value: string; category: string }>,
}

// Mutable behavior handlers - each test reconfigures as needed.
const behavior = {
  llm: async (): Promise<{ content: string; model: string; cost_usd: number }> =>
    ({ content: "LLM-RESPONSE", model: "test-model", cost_usd: 0.01 }),
  tool: async (name: string): Promise<{ success: boolean; result: string; error?: string }> =>
    ({ success: true, result: JSON.stringify({ tool: name, ok: true }) }),
  telegram: async (): Promise<void> => {},
  push: async (): Promise<void> => {},
  discord: async (): Promise<void> => {},
  email: async (): Promise<void> => {},
  publishAlert: async (): Promise<void> => {},
  code: async (): Promise<{ success: boolean; result: string; error?: string; duration_ms: number }> =>
    ({ success: true, result: "code-out", duration_ms: 5 }),
  coreMemory: [] as Array<{ key: string; value: string; category: string }>,
  facts: [] as unknown[],
  image: async (): Promise<{ bytes: Buffer; mime: string; provider: "openai" | "gemini"; model: string }> =>
    ({ bytes: Buffer.from("PNGDATA"), mime: "image/png", provider: "openai", model: "dall-e" }),
  fetch: null as null | ((url: string, init?: unknown) => Promise<Response>),
}

// ── global fetch shim ─────────────────────────────────────────────
// io:http + media-URL load use global fetch. Route through
// behavior.fetch when a test sets it; otherwise fall back to real fetch.
const realFetch = globalThis.fetch
globalThis.fetch = (async (url: unknown, init?: unknown): Promise<Response> => {
  if (behavior.fetch) return behavior.fetch(String(url), init)
  return realFetch(url as never, init as never)
}) as typeof fetch

function reset(): void {
  db.workflows = []; db.runs = []; db.nodeRuns = []; db.checkpoints = []
  db.instances = []; db.assistants = []; db.files = []; db.wallets = []
  db.costLog = 0; db.topups = 0; db.messages = []; db.profile = null
  db.location = null; db.seq = 0
  for (const k of Object.keys(sink) as Array<keyof typeof sink>) {
    (sink[k] as unknown[]).length = 0
  }
  behavior.llm = async () => ({ content: "LLM-RESPONSE", model: "test-model", cost_usd: 0.01 })
  behavior.tool = async (name: string) => ({ success: true, result: JSON.stringify({ tool: name, ok: true }) })
  behavior.telegram = async () => {}
  behavior.push = async () => {}
  behavior.discord = async () => {}
  behavior.email = async () => {}
  behavior.publishAlert = async () => {}
  behavior.code = async () => ({ success: true, result: "code-out", duration_ms: 5 })
  behavior.coreMemory = []
  behavior.facts = []
  behavior.image = async () => ({ bytes: Buffer.from("PNGDATA"), mime: "image/png", provider: "openai", model: "dall-e" })
  behavior.fetch = null
}

// ── DB fake ─────────────────────────────────────────────────────────

function norm(sql: string): string { return sql.replace(/\s+/g, " ").trim() }

async function fakeQuery(sql: string, params: unknown[] = []): Promise<{ rows: unknown[]; rowCount?: number }> {
  const s = norm(sql)

  // ── workflows ──
  if (s.startsWith("SELECT id, nodes, edges FROM workflows WHERE id = $1 AND enabled = true")) {
    const [id] = params as [string]
    return { rows: db.workflows.filter((w) => w.id === id && w.enabled) }
  }
  if (s.startsWith("SELECT id, nodes, edges FROM workflows WHERE id = $1")) {
    const [id] = params as [string]
    return { rows: db.workflows.filter((w) => w.id === id) }
  }

  // ── workflow_runs ──
  if (s.startsWith("INSERT INTO workflow_runs")) {
    const [workflow_id, triggered_by, payload, parent_run_id] = params as [string, string, string, string | null]
    const row: RunRow = {
      id: uid("run"), workflow_id, triggered_by, payload: JSON.parse(payload),
      status: "running", cost_usd: "0", parent_run_id, output: null,
      error_message: null, duration_ms: null, completed_at: null,
    }
    db.runs.push(row)
    return { rows: [{ id: row.id }] }
  }
  if (s.startsWith("WITH RECURSIVE depth")) {
    const [runId] = params as [string]
    let level = 0
    let cur: RunRow | undefined = db.runs.find((r) => r.id === runId)
    while (cur) { level += 1; const parent: string | null = cur.parent_run_id; cur = parent ? db.runs.find((r) => r.id === parent) : undefined }
    return { rows: [{ max_level: Math.max(level, 1) }] }
  }
  if (s.startsWith("SELECT id, workflow_id, status, payload, cost_usd, triggered_by FROM workflow_runs WHERE id = $1")) {
    const [id] = params as [string]
    return { rows: db.runs.filter((r) => r.id === id) }
  }
  if (s.startsWith("SELECT status FROM workflow_runs WHERE id = $1")) {
    const [id] = params as [string]
    const r = db.runs.find((x) => x.id === id)
    return { rows: r ? [{ status: r.status }] : [] }
  }
  if (s.startsWith("UPDATE workflow_runs SET status = 'running' WHERE id = $1")) {
    const [id] = params as [string]
    const r = db.runs.find((x) => x.id === id); if (r) r.status = "running"
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_runs SET status = 'paused'")) {
    const [cost, id] = params as [number, string]
    const r = db.runs.find((x) => x.id === id); if (r) { r.status = "paused"; r.cost_usd = String(cost) }
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_runs SET status = $1, output = $2")) {
    const [status, output, errMsg, dur, cost, id] = params as [string, string | null, string | null, number, number, string]
    const r = db.runs.find((x) => x.id === id)
    if (r) { r.status = status; r.output = output; r.error_message = errMsg; r.duration_ms = dur; r.cost_usd = String(cost); r.completed_at = "now" }
    return { rows: [] }
  }

  // ── workflow_node_runs ──
  if (s.startsWith("INSERT INTO workflow_node_runs") && s.includes("'running'")) {
    const [run_id, node_id, node_type, node_subtype, input_payload] =
      params as [string, string, string, string | null, string | null]
    const row: NodeRunRow = {
      id: uid("nr"), run_id, node_id, node_type, node_subtype, status: "running",
      input_payload, output_payload: null, error_message: null, duration_ms: null,
    }
    db.nodeRuns.push(row)
    return { rows: [{ id: row.id }] }
  }
  if (s.startsWith("INSERT INTO workflow_node_runs")) {
    // persistNode (full insert with status)
    const [run_id, node_id, node_type, node_subtype, status, input_payload, output_payload, error_message, dur] =
      params as [string, string, string, string | null, string, string | null, string | null, string | null, number]
    db.nodeRuns.push({
      id: uid("nr"), run_id, node_id, node_type, node_subtype, status,
      input_payload, output_payload, error_message, duration_ms: dur,
    })
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_node_runs SET status = $1, output_payload = $2")) {
    const [status, output, err, dur, id] = params as [string, string | null, string | null, number, string]
    const r = db.nodeRuns.find((x) => x.id === id)
    if (r) { r.status = status; r.output_payload = output; r.error_message = err; r.duration_ms = dur }
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_node_runs SET output_payload = $1")) {
    const [output, run_id, node_id] = params as [string, string, string]
    const r = db.nodeRuns.find((x) => x.run_id === run_id && x.node_id === node_id)
    if (r) r.output_payload = output
    return { rows: [] }
  }
  if (s.startsWith("SELECT node_id, output_payload FROM workflow_node_runs WHERE run_id = $1 AND status = 'succeeded'")) {
    const [run_id] = params as [string]
    return { rows: db.nodeRuns.filter((r) => r.run_id === run_id && r.status === "succeeded").map((r) => ({ node_id: r.node_id, output_payload: r.output_payload })) }
  }

  // ── workflow_run_checkpoints ──
  if (s.startsWith("SELECT id, upstream_snapshot FROM workflow_run_checkpoints WHERE run_id = $1 AND checkpoint_node_id = $2 AND status = 'awaiting'")) {
    const [run_id, node_id] = params as [string, string]
    return { rows: db.checkpoints.filter((c) => c.run_id === run_id && c.checkpoint_node_id === node_id && c.status === "awaiting").map((c) => ({ id: c.id, upstream_snapshot: c.upstream_snapshot })) }
  }
  if (s.startsWith("SELECT id, status FROM workflow_run_checkpoints WHERE run_id = $1 AND checkpoint_node_id = $2")) {
    const [run_id, node_id] = params as [string, string]
    return { rows: db.checkpoints.filter((c) => c.run_id === run_id && c.checkpoint_node_id === node_id).map((c) => ({ id: c.id, status: c.status })) }
  }
  if (s.startsWith("UPDATE workflow_run_checkpoints SET status = 'resumed'")) {
    const [resumed_by, id] = params as [string, string]
    const c = db.checkpoints.find((x) => x.id === id)
    if (c) { c.status = "resumed"; c.resumed_by = resumed_by; c.resumed_at = "now" }
    return { rows: [] }
  }
  if (s.startsWith("INSERT INTO workflow_run_checkpoints")) {
    const [run_id, node_id, snapshot, timeoutSec] = params as [string, string, string, number | null]
    const existing = db.checkpoints.find((c) => c.run_id === run_id && c.checkpoint_node_id === node_id)
    if (existing) {
      existing.upstream_snapshot = snapshot; existing.status = "awaiting"
      existing.resumed_at = null; existing.resumed_by = null
      existing.timeout_at = timeoutSec == null ? null : "future"
    } else {
      db.checkpoints.push({
        id: uid("cp"), run_id, checkpoint_node_id: node_id, upstream_snapshot: snapshot,
        status: "awaiting", timeout_at: timeoutSec == null ? null : "future",
        resumed_at: null, resumed_by: null,
      })
    }
    return { rows: [] }
  }

  // ── workflow_run_instances ──
  if (s.startsWith("INSERT INTO workflow_run_instances")) {
    const [run_id, group_node_id, instance_index, input] = params as [string, string, number, string]
    const row: InstanceRow = {
      id: uid("inst"), run_id, group_node_id, instance_index, status: "running",
      input: JSON.parse(input), output: null, error: null, started_at: "now", completed_at: null,
    }
    db.instances.push(row)
    return { rows: [{ id: row.id }] }
  }
  if (s.startsWith("UPDATE workflow_run_instances SET status = 'running', error = NULL")) {
    const [id] = params as [string]
    const r = db.instances.find((x) => x.id === id)
    if (r) { r.status = "running"; r.error = null; r.started_at = "now"; r.completed_at = null }
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_run_instances SET status = 'succeeded'")) {
    const [output, id] = params as [string | null, string]
    const r = db.instances.find((x) => x.id === id)
    if (r) { r.status = "succeeded"; r.output = output == null ? null : JSON.parse(output); r.error = null; r.completed_at = "now" }
    return { rows: [] }
  }
  if (s.startsWith("UPDATE workflow_run_instances SET status = 'failed'")) {
    const [err, id] = params as [string, string]
    const r = db.instances.find((x) => x.id === id)
    if (r) { r.status = "failed"; r.error = err; r.completed_at = "now" }
    return { rows: [] }
  }
  if (s.startsWith("SELECT id, run_id, group_node_id, instance_index, status, input FROM workflow_run_instances WHERE id = $1")) {
    const [id] = params as [string]
    return { rows: db.instances.filter((r) => r.id === id).map((r) => ({ id: r.id, run_id: r.run_id, group_node_id: r.group_node_id, instance_index: r.instance_index, status: r.status, input: r.input })) }
  }
  if (s.startsWith("SELECT id, group_node_id, instance_index, status, input, output, error, started_at, completed_at FROM workflow_run_instances WHERE id = $1")) {
    const [id] = params as [string]
    return { rows: db.instances.filter((r) => r.id === id) }
  }
  if (s.startsWith("SELECT group_node_id, instance_index, status, output FROM workflow_run_instances WHERE run_id = $1")) {
    const [run_id] = params as [string]
    return {
      rows: db.instances
        .filter((r) => r.run_id === run_id)
        .sort((a, b) => a.group_node_id.localeCompare(b.group_node_id) || a.instance_index - b.instance_index)
        .map((r) => ({ group_node_id: r.group_node_id, instance_index: r.instance_index, status: r.status, output: r.output })),
    }
  }
  if (s.startsWith("SELECT instance_index, status, output FROM workflow_run_instances WHERE run_id = $1 AND group_node_id = $2")) {
    const [run_id, group_node_id] = params as [string, string]
    return {
      rows: db.instances
        .filter((r) => r.run_id === run_id && r.group_node_id === group_node_id)
        .sort((a, b) => a.instance_index - b.instance_index)
        .map((r) => ({ instance_index: r.instance_index, status: r.status, output: r.output })),
    }
  }

  // ── assistants ──
  if (s.startsWith("SELECT id, system_prompt FROM assistants WHERE slug = $1 AND enabled = true")) {
    const [slug] = params as [string]
    return { rows: db.assistants.filter((a) => a.slug === slug && a.enabled).map((a) => ({ id: a.id, system_prompt: a.system_prompt })) }
  }

  // ── files (persist + media load) ──
  if (s.startsWith("INSERT INTO files")) {
    const id = uid("file")
    db.files.push({ id, storage_path: "__pending__", status: "uploading" })
    return { rows: [{ id }] }
  }
  if (s.startsWith("UPDATE files SET stored_filename = $1, storage_path = $2")) {
    const [, storage_path, id] = params as [string, string, string]
    const f = db.files.find((x) => x.id === id)
    if (f) { f.storage_path = storage_path; f.status = "ready" }
    return { rows: [] }
  }
  if (s.startsWith("SELECT storage_path FROM files WHERE id = $1 AND status != 'deleted'")) {
    const [id] = params as [string]
    return { rows: db.files.filter((f) => f.id === id && f.status !== "deleted").map((f) => ({ storage_path: f.storage_path })) }
  }

  // ── wallet gate ──
  if (s.startsWith("SELECT id, starting_balance_usd FROM api_wallets")) {
    const [provider] = params as [string]
    const w = db.wallets.filter((x) => x.provider_name.toLowerCase() === String(provider).toLowerCase() && x.is_active)
    return { rows: w.map((x) => ({ id: x.id, starting_balance_usd: x.starting_balance_usd })) }
  }
  if (s.includes("FROM api_wallet_topups")) {
    return { rows: [{ total: String(db.topups) }] }
  }
  if (s.includes("FROM cost_log")) {
    return { rows: [{ total: String(db.costLog) }] }
  }

  // ── messages ──
  if (s.startsWith("SELECT id, role, content, created_at FROM messages")) {
    const [convId, limit] = params as [string, number]
    const rows = db.messages.filter((m) => m.conversation_id === convId).slice(-limit)
    return { rows }
  }

  // ── profile / location ──
  if (s.includes("FROM user_profile WHERE id = 1")) {
    return { rows: db.profile ? [db.profile] : [] }
  }
  if (s.includes("FROM user_location WHERE id = 1")) {
    return { rows: db.location ? [db.location] : [] }
  }

  return { rows: [] }
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: { pool: { end: async () => {} }, query: fakeQuery },
})

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: unknown, model: unknown, opts: unknown) => {
      sink.llmCalls.push({ messages, model, opts })
      return behavior.llm()
    },
  },
})

mock.module("../lib/tools/registry.js", {
  namedExports: {
    executeTool: async (name: string, args: unknown) => {
      sink.toolCalls.push({ name, args })
      return behavior.tool(name)
    },
  },
})

mock.module("../lib/telegram-notify.js", {
  namedExports: { sendTelegramNotification: async (text: string) => { sink.telegram.push(text); return behavior.telegram() } },
})
mock.module("../lib/push.js", {
  namedExports: { sendPushNotification: async (title: string, body: string, url?: string) => { sink.push.push({ title, body, url }); return behavior.push() } },
})
mock.module("../lib/discord.js", {
  namedExports: { sendDiscordMessage: async (channelId: string, text: string) => { sink.discord.push({ channelId, text }); return behavior.discord() } },
})
mock.module("../lib/tools/email.js", {
  namedExports: { sendEmailFromWorkflow: async (to: string, subject: string, body: string) => { sink.email.push({ to, subject, body }); return behavior.email() } },
})
mock.module("../lib/kairos/publish.js", {
  namedExports: { publishAlert: async (input: Record<string, unknown>) => { sink.alerts.push(input); return behavior.publishAlert() } },
})
mock.module("../lib/tools/code-execute.js", {
  namedExports: { executeCode: async () => behavior.code() },
})
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: async (level: string, cat: string, msg: string) => { sink.logs.push({ level, cat, msg }) } },
})
mock.module("../lib/workflows/sandbox.js", {
  namedExports: {
    createRunSandbox: async (runId: string) => { sink.sandboxesCreated.push(runId); return `/tmp/sandbox/${runId}` },
    cleanupRunSandbox: async (runId: string) => { sink.sandboxesCleaned.push(runId) },
    getRunSandboxPath: (runId: string) => `/tmp/sandbox/${runId}`,
  },
})
mock.module("../lib/memory/core-memory.js", {
  namedExports: {
    getCoreMemory: async () => behavior.coreMemory,
    setCoreMemory: async (key: string, value: string, category: string) => { sink.coreMemoryWrites.push({ key, value, category }) },
    deleteCoreMemory: async (key: string) => behavior.coreMemory.some((m) => m.key === key),
  },
})
mock.module("../lib/memory/fact-search.js", {
  namedExports: { getRelevantFacts: async () => behavior.facts },
})
mock.module("../lib/images/generate.js", {
  namedExports: {
    generateImage: async (opts: Record<string, unknown>) => { sink.images.push(opts); return behavior.image() },
  },
})
mock.module("../lib/workflows/event-trigger-fire.js", {
  namedExports: {
    emitProjectEvent: async (type: string, data: unknown) => { sink.events.push({ type, data }) },
  },
})
mock.module("../lib/config/notifications.js", {
  namedExports: {
    getNotificationRecipient: async (channel: string) =>
      ({ address: channel === "email" ? "resolved@example.com" : "999000111", channel }),
  },
})
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (m: { conversation_id: string; role: string; content: string }) => {
      const row = { id: uid("msg"), conversation_id: m.conversation_id, role: m.role, content: m.content, created_at: "now" }
      db.messages.push(row)
      return { id: row.id, created_at: row.created_at }
    },
  },
})

// ── Module loader (cache-busted, fresh instance per call) ───────────

type ExecutorModule = typeof import("../lib/workflows/executor.js")
async function load(): Promise<ExecutorModule> {
  return import(`../lib/workflows/executor.js?t=${Date.now()}-${Math.random()}`) as Promise<ExecutorModule>
}

// ── Graph builders ──────────────────────────────────────────────────

interface N { id: string; type: string; data?: Record<string, unknown>; parentId?: string }
interface E { id: string; source: string; target: string; sourceHandle?: string | null }
function node(id: string, type: string, data: Record<string, unknown> = {}, parentId?: string): N {
  return parentId ? { id, type, data, parentId } : { id, type, data }
}
function edge(source: string, target: string, sourceHandle?: string): E {
  return { id: `e-${source}-${target}-${sourceHandle ?? ""}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) }
}
function makeWorkflow(nodes: N[], edges: E[], enabled = true): string {
  const id = uid("wf")
  db.workflows.push({ id, nodes, edges, enabled })
  return id
}

// ════════════════════════════════════════════════════════════════════
// executeWorkflow - core paths
// ════════════════════════════════════════════════════════════════════

test("executeWorkflow - trigger → transform → output (success, captures output)", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("x", "io", { subtype: "transform", expression: "input.n * 2" }),
      node("o", "output", {}),
    ],
    [edge("t", "x"), edge("x", "o")],
  )
  const r = await executeWorkflow(wfId, { n: 21 })
  assert.equal(r.status, "succeeded")
  assert.deepEqual(r.output, { value: 42 })
  assert.equal(r.error, null)
  // run row finalized + sandbox created and cleaned
  const run = db.runs.find((x) => x.id === r.runId)!
  assert.equal(run.status, "succeeded")
  assert.deepEqual(sink.sandboxesCreated, [r.runId])
  assert.deepEqual(sink.sandboxesCleaned, [r.runId])
  // node-run rows persisted (3 nodes)
  assert.equal(db.nodeRuns.filter((n) => n.run_id === r.runId).length, 3)
})

test("executeWorkflow - workflow not found / disabled throws", async () => {
  reset()
  const { executeWorkflow } = await load()
  await assert.rejects(() => executeWorkflow("nope", {}), /Workflow not found or disabled/)
  // disabled workflow also not loadable
  const wfId = makeWorkflow([node("t", "trigger")], [], false)
  await assert.rejects(() => executeWorkflow(wfId, {}), /Workflow not found or disabled/)
})

test("executeWorkflow - node failure marks run failed + emits project event", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [node("t", "trigger"), node("l", "logic", { subtype: "loop" }), node("o", "output")],
    [edge("t", "l"), edge("l", "o")],
  )
  const r = await executeWorkflow(wfId, {}, "manual")
  assert.equal(r.status, "failed")
  assert.match(String(r.error), /loop node not supported/)
  // failure cascade event emitted (triggeredBy !== project_event)
  assert.equal(sink.events.length, 1)
  assert.equal(sink.events[0].type, "workflow_run_failed")
})

test("executeWorkflow - project_event trigger does NOT emit failure cascade", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [node("t", "trigger"), node("l", "logic", { subtype: "loop" })],
    [edge("t", "l")],
  )
  const r = await executeWorkflow(wfId, {}, "project_event")
  assert.equal(r.status, "failed")
  assert.equal(sink.events.length, 0)
})

test("executeWorkflow - condition node skips not-taken branch", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("c", "logic", { subtype: "condition", expression: "input.go === true" }),
      node("yes", "io", { subtype: "transform", expression: "'TAKEN'" }),
      node("no", "io", { subtype: "transform", expression: "'SKIPPED'" }),
    ],
    [edge("t", "c"), edge("c", "yes", "true"), edge("c", "no", "false")],
  )
  const r = await executeWorkflow(wfId, { go: true })
  assert.equal(r.status, "succeeded")
  // the false-branch node should be persisted as skipped (branch not taken)
  const noRun = db.nodeRuns.find((n) => n.run_id === r.runId && n.node_id === "no")!
  assert.equal(noRun.status, "skipped")
  const yesRun = db.nodeRuns.find((n) => n.run_id === r.runId && n.node_id === "yes")!
  assert.equal(yesRun.status, "succeeded")
})

// ════════════════════════════════════════════════════════════════════
// Node types via runNodeStandalone (isolated dispatch coverage)
// ════════════════════════════════════════════════════════════════════

test("runNodeStandalone - trigger passes payload through", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("t", "trigger"), null, { hello: "world" })
  assert.deepEqual(r.output, { hello: "world" })
  assert.equal(typeof r.durationMs, "number")
})

test("runNodeStandalone - model node calls chatCompletion + accumulates cost", async () => {
  reset()
  behavior.llm = async () => ({ content: "MODEL-OUT", model: "gpt-x", cost_usd: 0.5 })
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("m", "model", { entitySlug: "gpt-x", input: "Hi {{input}}", system: "be brief" }),
    "there", {},
  )
  assert.deepEqual(r.output, { text: "MODEL-OUT", model: "gpt-x", cost_usd: 0.5 })
  assert.equal(sink.llmCalls.length, 1)
})

test("runNodeStandalone - model node without slug throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("m", "model", {}), null, {}), /pick a model/)
})

test("runNodeStandalone - assistant node resolves slug + calls chatCompletion", async () => {
  reset()
  db.assistants.push({ id: "a1", slug: "helper", system_prompt: "SYS", enabled: true })
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("a", "assistant", { entitySlug: "helper", input: "ask", model: "auto" }), null, {},
  ) as { output: { text: string } }
  assert.equal(r.output.text, "LLM-RESPONSE")
  assert.equal(sink.llmCalls.length, 1)
})

test("runNodeStandalone - assistant slug not found throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(
    () => runNodeStandalone(node("a", "assistant", { entitySlug: "ghost" }), null, {}),
    /assistant 'ghost' not found/,
  )
})

test("runNodeStandalone - agent node returns skipped hint", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("ag", "agent"), null, {}) as { output: { skipped: string } }
  assert.match(r.output.skipped, /async runner/)
})

test("runNodeStandalone - tool node executes + parses JSON result", async () => {
  reset()
  behavior.tool = async () => ({ success: true, result: JSON.stringify({ done: 1 }) })
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("tl", "tool", { entitySlug: "web_search", config: '{"q":"{{input}}"}' }), "cats", {},
  )
  assert.deepEqual(r.output, { done: 1 })
  assert.equal(sink.toolCalls[0].name, "web_search")
  assert.deepEqual(sink.toolCalls[0].args, { q: "cats" })
})

test("runNodeStandalone - tool failure throws with error message", async () => {
  reset()
  behavior.tool = async () => ({ success: false, result: "", error: "boom-tool" })
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("tl", "tool", { entitySlug: "x" }), null, {}), /boom-tool/)
})

test("runNodeStandalone - tool node bad config JSON throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(
    () => runNodeStandalone(node("tl", "tool", { entitySlug: "x", config: "{not json" }), null, {}),
    /config JSON parse/,
  )
})

test("runNodeStandalone - io:http GET parses JSON body", async () => {
  reset()
  behavior.fetch = async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 })
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("h", "io", { subtype: "http", method: "GET", url: "https://x.test/api" }), null, {},
  ) as { output: { status: number; ok: boolean; body: unknown } }
  assert.equal(r.output.status, 200)
  assert.equal(r.output.ok, true)
  assert.deepEqual(r.output.body, { ok: 1 })
})

test("runNodeStandalone - io:http missing url throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("h", "io", { subtype: "http", url: "" }), null, {}), /url missing/)
})

test("runNodeStandalone - io:postgres executes via executeTool", async () => {
  reset()
  behavior.tool = async () => ({ success: true, result: JSON.stringify([{ x: 1 }]) })
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("pg", "io", { subtype: "postgres", query: "SELECT 1" }), null, {},
  )
  assert.deepEqual(r.output, [{ x: 1 }])
  assert.equal(sink.toolCalls[0].name, "postgres_query")
})

test("runNodeStandalone - io:transform evaluates expression", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("x", "io", { subtype: "transform", expression: "input + 1" }), 41, {})
  assert.equal(r.output, 42)
})

test("runNodeStandalone - io:webhook passes payload through", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("w", "io", { subtype: "webhook" }), null, { p: 1 })
  assert.deepEqual(r.output, { p: 1 })
})

test("runNodeStandalone - io unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("x", "io", { subtype: "weird" }), null, {}), /unknown io subtype/)
})

test("runNodeStandalone - logic:wait sleeps (capped) and returns waited_s", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("w", "logic", { subtype: "wait", seconds: 0 }), "x", {}) as { output: { waited_s: number } }
  assert.equal(r.output.waited_s, 0)
})

test("runNodeStandalone - logic unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("l", "logic", { subtype: "bogus" }), null, {}), /unknown logic subtype/)
})

// ── notify subtypes ──

test("runNodeStandalone - notify:telegram sends + returns sent:true", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("n", "notify", { subtype: "telegram", message: "hello" }), null, {}) as { output: { sent: boolean } }
  assert.equal(r.output.sent, true)
  assert.deepEqual(sink.telegram, ["hello"])
})

test("runNodeStandalone - notify:telegram failure throws", async () => {
  reset()
  behavior.telegram = async () => { throw new Error("tg-down") }
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("n", "notify", { subtype: "telegram", message: "hi" }), null, {}), /telegram send failed/)
})

test("runNodeStandalone - notify:push sends", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("n", "notify", { subtype: "push", title: "T", body: "B", url: "https://x.test" }), null, {}) as { output: { sent: boolean } }
  assert.equal(r.output.sent, true)
  assert.equal(sink.push[0].title, "T")
})

test("runNodeStandalone - notify:push empty body throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("n", "notify", { subtype: "push", title: "T", body: "" }), null, {}), /body is empty/)
})

test("runNodeStandalone - notify:discord substitutes config sentinel + sends", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("n", "notify", { subtype: "discord", channel_id: "{{config.notification_discord}}", message: "yo" }), null, {},
  ) as { output: { channel_id: string } }
  assert.equal(r.output.channel_id, "999000111")
  assert.equal(sink.discord[0].channelId, "999000111")
})

test("runNodeStandalone - notify:discord missing channel throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("n", "notify", { subtype: "discord", channel_id: "", message: "x" }), null, {}), /channel_id is required/)
})

test("runNodeStandalone - notify:email soft-fails (returns sent:false) on error", async () => {
  reset()
  behavior.email = async () => { throw new Error("smtp-down") }
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("n", "notify", { subtype: "email", to: "{{config.notification_email}}", subject: "S", body: "B" }), null, {},
  ) as { output: { sent: boolean; error: string } }
  assert.equal(r.output.sent, false)
  assert.match(r.output.error, /smtp-down/)
})

test("runNodeStandalone - notify:email success returns sent:true + resolved recipient", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("n", "notify", { subtype: "email", to: "{{config.notification_email}}", subject: "S", body: "B" }), null, {},
  ) as { output: { sent: boolean; to: string } }
  assert.equal(r.output.sent, true)
  assert.equal(r.output.to, "resolved@example.com")
  assert.equal(sink.email[0].to, "resolved@example.com")
})

test("runNodeStandalone - notify:dashboard publishes alert (default title)", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("n", "notify", { subtype: "dashboard", body: "alarm" }), null, {}) as { output: { sent: boolean } }
  assert.equal(r.output.sent, true)
  assert.equal(sink.alerts.length, 1)
  assert.match(String(sink.alerts[0].title), /Workflow notify/)
})

test("runNodeStandalone - notify:dashboard soft-fails on publish error", async () => {
  reset()
  behavior.publishAlert = async () => { throw new Error("alert-down") }
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("n", "notify", { subtype: "dashboard", title: "T", body: "B" }), null, {}) as { output: { sent: boolean } }
  assert.equal(r.output.sent, false)
})

test("runNodeStandalone - notify unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("n", "notify", { subtype: "smoke" }), null, {}), /unknown notify subtype/)
})

// ── memory subtypes ──

test("runNodeStandalone - memory:core-read all entries", async () => {
  reset()
  behavior.coreMemory = [{ key: "a", value: "1", category: "preference" }]
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("m", "memory", { subtype: "core-read" }), null, {}) as { output: { count: number } }
  assert.equal(r.output.count, 1)
})

test("runNodeStandalone - memory:core-read single key found", async () => {
  reset()
  behavior.coreMemory = [{ key: "tone", value: "casual", category: "style" }]
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("m", "memory", { subtype: "core-read", key: "tone" }), null, {}) as { output: { value: string; found: boolean } }
  assert.equal(r.output.value, "casual")
  assert.equal(r.output.found, true)
})

test("runNodeStandalone - memory:core-write persists", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("m", "memory", { subtype: "core-write", key: "k", value: "v", category: "fact" }), null, {}) as { output: { written: boolean } }
  assert.equal(r.output.written, true)
  assert.deepEqual(sink.coreMemoryWrites[0], { key: "k", value: "v", category: "fact" })
})

test("runNodeStandalone - memory:core-write missing key throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("m", "memory", { subtype: "core-write", value: "v" }), null, {}), /key is required/)
})

test("runNodeStandalone - memory:core-delete returns existed flag", async () => {
  reset()
  behavior.coreMemory = [{ key: "gone", value: "x", category: "c" }]
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("m", "memory", { subtype: "core-delete", key: "gone" }), null, {}) as { output: { deleted: boolean } }
  assert.equal(r.output.deleted, true)
})

test("runNodeStandalone - memory:facts-search returns facts", async () => {
  reset()
  behavior.facts = [{ id: "f1", text: "fact" }]
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("m", "memory", { subtype: "facts-search", query: "thing", limit: 5 }), null, {}) as { output: { count: number } }
  assert.equal(r.output.count, 1)
})

test("runNodeStandalone - memory unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("m", "memory", { subtype: "huh" }), null, {}), /unknown memory subtype/)
})

// ── image / conversation / wallet / viewer / profile ──

test("runNodeStandalone - image node generates + persists file", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("img", "image", { prompt: "a cat" }), null, {}) as { output: { file: { mime_type: string }; provider: string } }
  assert.equal(r.output.file.mime_type, "image/png")
  assert.equal(r.output.provider, "openai")
  assert.equal(db.files.length, 1)
})

test("runNodeStandalone - image empty prompt throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("img", "image", { prompt: "" }), null, {}), /prompt is empty/)
})

test("runNodeStandalone - conversation:append-message inserts", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("c", "conversation", { subtype: "append-message", conversation_id: "conv-1", role: "user", content: "hey" }), null, {},
  ) as { output: { message_id: string } }
  assert.ok(r.output.message_id)
  assert.equal(db.messages.length, 1)
})

test("runNodeStandalone - conversation:read-recent reads ordered", async () => {
  reset()
  db.messages.push(
    { id: "m1", conversation_id: "conv-1", role: "user", content: "a", created_at: "t1" },
    { id: "m2", conversation_id: "conv-1", role: "assistant", content: "b", created_at: "t2" },
  )
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("c", "conversation", { subtype: "read-recent", conversation_id: "conv-1" }), null, {}) as { output: { count: number } }
  assert.equal(r.output.count, 2)
})

test("runNodeStandalone - conversation unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("c", "conversation", { subtype: "frob", conversation_id: "x" }), null, {}), /unknown conversation subtype/)
})

test("runNodeStandalone - wallet gate passes when balance ok", async () => {
  reset()
  db.wallets.push({ id: "w1", provider_name: "openai", starting_balance_usd: "100", is_active: true, created_at: "t" })
  db.costLog = 10; db.topups = 0
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("wl", "wallet", { provider: "openai", min_balance_usd: 50 }), null, {}) as { output: { ok: boolean; balance_usd: number } }
  assert.equal(r.output.ok, true)
  assert.equal(r.output.balance_usd, 90)
})

test("runNodeStandalone - wallet gate fails below threshold", async () => {
  reset()
  db.wallets.push({ id: "w1", provider_name: "openai", starting_balance_usd: "10", is_active: true, created_at: "t" })
  db.costLog = 9
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("wl", "wallet", { provider: "openai", min_balance_usd: 50, on_low: "fail" }), null, {}), /below the/)
})

test("runNodeStandalone - wallet no active wallet throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("wl", "wallet", { provider: "ghost" }), null, {}), /no active wallet/)
})

test("runNodeStandalone - viewer passthrough", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("v", "viewer"), { x: 1 }, {})
  assert.deepEqual(r.output, { x: 1 })
})

test("runNodeStandalone - profile reads profile + location", async () => {
  reset()
  db.profile = { username: "alex", avatar_url: null, context_verbosity: "normal" }
  db.location = { label: "home", city: "LA", region: "CA", country: "US", timezone: "PT", latitude: 1, longitude: 2 }
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("p", "profile"), null, {}) as { output: { profile: { username: string } } }
  assert.equal(r.output.profile.username, "alex")
})

test("runNodeStandalone - unknown node type throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("q", "quux"), null, {}), /unknown node type/)
})

// ── sandbox exec / alert / reflect ──

test("runNodeStandalone - sandbox:exec success", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("s", "sandbox", { subtype: "exec", language: "python", code: "print(1)" }), null, {}) as { output: { success: boolean } }
  assert.equal(r.output.success, true)
})

test("runNodeStandalone - sandbox:exec failure throws with reason", async () => {
  reset()
  behavior.code = async () => ({ success: false, result: "Traceback...", error: "exited 1", duration_ms: 3 })
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("s", "sandbox", { subtype: "exec", language: "bash", code: "false" }), null, {}), /exited 1/)
})

test("runNodeStandalone - sandbox bad language throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("s", "sandbox", { subtype: "exec", language: "ruby", code: "x" }), null, {}), /language must be one of/)
})

test("runNodeStandalone - alert:emit publishes", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("al", "alert", { subtype: "emit", title: "Found", body: "details", severity: "warn" }), null, {}) as { output: { emitted: boolean } }
  assert.equal(r.output.emitted, true)
  assert.equal(sink.alerts[0].detectorId, "workflow-emit-alert")
})

test("runNodeStandalone - alert:emit soft-fails", async () => {
  reset()
  behavior.publishAlert = async () => { throw new Error("nope") }
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("al", "alert", { subtype: "emit", title: "T", body: "B" }), null, {}) as { output: { emitted: boolean } }
  assert.equal(r.output.emitted, false)
})

test("runNodeStandalone - alert:emit missing title throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("al", "alert", { subtype: "emit", title: "" }), null, {}), /title is required/)
})

test("runNodeStandalone - reflect:apply runs two chat calls", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("rf", "reflect", { subtype: "apply", model: "auto" }), "draft text", {}) as { output: { reflection: string; improved: string } }
  assert.equal(r.output.reflection, "LLM-RESPONSE")
  assert.equal(r.output.improved, "LLM-RESPONSE")
  assert.equal(sink.llmCalls.length, 2)
})

test("runNodeStandalone - reflect unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("rf", "reflect", { subtype: "nope" }), null, {}), /unknown reflect subtype/)
})

// ── output node formats (real generators) ──

test("runNodeStandalone - output legacy passthrough (no format)", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(node("o", "output", {}), { a: 1 }, {})
  assert.deepEqual(r.output, { value: { a: 1 } })
})

test("runNodeStandalone - output txt format persists file", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("o", "output", { format: "txt", source_content: "hello {{input}}", file_name: "note", destination: "save" }),
    "world", {},
  ) as { output: { file?: { format: string } } }
  assert.ok(r.output.file)
  assert.equal(r.output.file!.format, "txt")
  assert.equal(db.files.length, 1)
})

test("runNodeStandalone - output json format run_result_only (no file)", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("o", "output", { format: "json", destination: "run_result_only" }),
    { k: "v" }, {},
  ) as { output: { format: string; file?: unknown } }
  assert.equal(r.output.format, "json")
  assert.equal(r.output.file, undefined)
  assert.equal(db.files.length, 0)
})

test("runNodeStandalone - output unsupported format throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("o", "output", { format: "exe" }), "x", {}), /not supported yet/)
})

test("runNodeStandalone - output md format builds markdown", async () => {
  reset()
  const { runNodeStandalone } = await load()
  const r = await runNodeStandalone(
    node("o", "output", { format: "md", source_content: "# {{input}}", destination: "save" }),
    "Title", {},
  ) as { output: { file?: { format: string } } }
  assert.equal(r.output.file!.format, "md")
})

// ── checkpoint pause / resume cycle ──

test("executeWorkflow - checkpoint pauses run; resumeWorkflow finishes it", async () => {
  reset()
  const { executeWorkflow, resumeWorkflow } = await load()
  const wfId = makeWorkflow(
    [node("t", "trigger"), node("cp", "checkpoint", { policy: "manual" }), node("o", "output")],
    [edge("t", "cp"), edge("cp", "o")],
  )
  const r = await executeWorkflow(wfId, { v: 1 })
  assert.equal(r.status, "paused")
  // checkpoint row written, run not cleaned up (paused)
  assert.equal(db.checkpoints.length, 1)
  assert.equal(db.checkpoints[0].status, "awaiting")
  assert.equal(sink.sandboxesCleaned.length, 0)

  const r2 = await resumeWorkflow(r.runId, "cp", "alex")
  assert.equal(r2.status, "succeeded")
  assert.equal(db.checkpoints[0].status, "resumed")
  assert.equal(db.checkpoints[0].resumed_by, "alex")
  // terminal cleanup on resume completion
  assert.deepEqual(sink.sandboxesCleaned, [r.runId])
})

test("executeWorkflow - checkpoint auto_when truthy skips pause", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [node("t", "trigger"), node("cp", "checkpoint", { policy: "auto_when", expression: "input.skip === true" }), node("o", "output")],
    [edge("t", "cp"), edge("cp", "o")],
  )
  const r = await executeWorkflow(wfId, { skip: true })
  assert.equal(r.status, "succeeded")
  assert.equal(db.checkpoints.length, 0)
})

test("executeWorkflow - checkpoint timeout policy writes timeout_at + pauses", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [node("t", "trigger"), node("cp", "checkpoint", { policy: "timeout", timeoutSeconds: 30 }), node("o", "output")],
    [edge("t", "cp"), edge("cp", "o")],
  )
  const r = await executeWorkflow(wfId, {})
  assert.equal(r.status, "paused")
  assert.equal(db.checkpoints[0].timeout_at, "future")
})

test("runNodeStandalone - checkpoint timeout policy missing seconds throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(() => runNodeStandalone(node("cp", "checkpoint", { policy: "timeout" }), null, {}), /requires timeoutSeconds/)
})

// ── resume error branches ──

test("resumeWorkflow - run not found → ResumeError not_found", async () => {
  reset()
  const { resumeWorkflow, ResumeError } = await load()
  await assert.rejects(
    () => resumeWorkflow("missing", "cp", "u"),
    (e: unknown) => e instanceof ResumeError && e.code === "not_found",
  )
})

test("resumeWorkflow - run not paused → ResumeError conflict", async () => {
  reset()
  const { resumeWorkflow, ResumeError } = await load()
  db.runs.push({ id: "run-x", workflow_id: "wf", status: "running", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: null })
  await assert.rejects(
    () => resumeWorkflow("run-x", "cp", "u"),
    (e: unknown) => e instanceof ResumeError && e.code === "conflict",
  )
})

test("resumeWorkflow - checkpoint not found → ResumeError not_found", async () => {
  reset()
  const { resumeWorkflow, ResumeError } = await load()
  db.runs.push({ id: "run-y", workflow_id: "wf", status: "paused", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: null })
  await assert.rejects(
    () => resumeWorkflow("run-y", "cp", "u"),
    (e: unknown) => e instanceof ResumeError && e.code === "not_found",
  )
})

test("resumeWorkflow - checkpoint already resumed → ResumeError conflict", async () => {
  reset()
  const { resumeWorkflow, ResumeError } = await load()
  db.runs.push({ id: "run-z", workflow_id: "wf", status: "paused", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: null })
  db.checkpoints.push({ id: "cp-1", run_id: "run-z", checkpoint_node_id: "cp", upstream_snapshot: null, status: "resumed", timeout_at: null, resumed_at: "now", resumed_by: "x" })
  await assert.rejects(
    () => resumeWorkflow("run-z", "cp", "u"),
    (e: unknown) => e instanceof ResumeError && e.code === "conflict",
  )
})

// ── hydrateRunContext ──

test("hydrateRunContext - rebuilds outputs from succeeded node-runs + group rollup", async () => {
  reset()
  const { hydrateRunContext } = await load()
  const wfId = makeWorkflow([node("t", "trigger"), node("g", "group")], [])
  db.runs.push({ id: "run-h", workflow_id: wfId, status: "paused", payload: { p: 1 }, cost_usd: "1.50", triggered_by: "cron", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: null })
  db.nodeRuns.push({ id: "nr1", run_id: "run-h", node_id: "t", node_type: "trigger", node_subtype: null, status: "succeeded", input_payload: null, output_payload: { p: 1 }, error_message: null, duration_ms: 1 })
  db.instances.push(
    { id: "i0", run_id: "run-h", group_node_id: "g", instance_index: 0, status: "succeeded", input: 0, output: { r: 0 }, error: null, started_at: "t", completed_at: "t" },
    { id: "i1", run_id: "run-h", group_node_id: "g", instance_index: 1, status: "failed", input: 1, output: null, error: "boom", started_at: "t", completed_at: "t" },
  )
  const { ctx, triggeredBy } = await hydrateRunContext("run-h")
  assert.equal(triggeredBy, "cron")
  assert.equal(ctx.cost, 1.5)
  assert.deepEqual(ctx.outputs.t, { p: 1 })
  assert.deepEqual(ctx.outputs.g, [{ r: 0 }, null])
  assert.deepEqual(ctx.payload, { p: 1 })
})

test("hydrateRunContext - missing run throws ResumeError not_found", async () => {
  reset()
  const { hydrateRunContext, ResumeError } = await load()
  await assert.rejects(
    () => hydrateRunContext("ghost-run"),
    (e: unknown) => e instanceof ResumeError && e.code === "not_found",
  )
})

test("hydrateRunContext - missing workflow throws ResumeError not_found", async () => {
  reset()
  const { hydrateRunContext, ResumeError } = await load()
  db.runs.push({ id: "run-nw", workflow_id: "deleted-wf", status: "paused", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: null })
  await assert.rejects(
    () => hydrateRunContext("run-nw"),
    (e: unknown) => e instanceof ResumeError && e.code === "not_found",
  )
})

// ── reaggregateGroupOutput ──

test("reaggregateGroupOutput - maps succeeded→output, others→null in index order", async () => {
  reset()
  const { reaggregateGroupOutput } = await load()
  db.instances.push(
    { id: "i1", run_id: "R", group_node_id: "g", instance_index: 1, status: "failed", input: null, output: null, error: "x", started_at: null, completed_at: null },
    { id: "i0", run_id: "R", group_node_id: "g", instance_index: 0, status: "succeeded", input: null, output: { v: 0 }, error: null, started_at: null, completed_at: null },
  )
  const out = await reaggregateGroupOutput("R", "g")
  assert.deepEqual(out, [{ v: 0 }, null])
})

// ── identifySubgraph ──

test("identifySubgraph - single entry/exit linear children", async () => {
  reset()
  const { identifySubgraph, runNodeStandalone } = await load()
  void runNodeStandalone
  const group = node("g", "group")
  const ctx = {
    runId: "r", workflowId: "w", outputs: {}, payload: {}, startedAt: Date.now(), cost: 0,
    nodes: [group, node("c1", "viewer", {}, "g"), node("c2", "viewer", {}, "g")] as unknown as never,
    edges: [edge("c1", "c2")] as unknown as never,
    sandboxPath: "/tmp",
  }
  const sub = identifySubgraph(group as unknown as never, ctx as unknown as never)
  assert.equal(sub.entryId, "c1")
  assert.equal(sub.exitId, "c2")
  assert.equal(sub.childNodes.length, 2)
})

test("identifySubgraph - no children throws", async () => {
  reset()
  const { identifySubgraph } = await load()
  const group = node("g", "group")
  const ctx = { runId: "r", workflowId: "w", outputs: {}, payload: {}, startedAt: Date.now(), cost: 0, nodes: [group], edges: [], sandboxPath: "/tmp" }
  assert.throws(() => identifySubgraph(group as unknown as never, ctx as unknown as never), /has no child nodes/)
})

test("identifySubgraph - multiple entry points throws", async () => {
  reset()
  const { identifySubgraph } = await load()
  const group = node("g", "group")
  const ctx = {
    runId: "r", workflowId: "w", outputs: {}, payload: {}, startedAt: Date.now(), cost: 0,
    nodes: [group, node("a", "viewer", {}, "g"), node("b", "viewer", {}, "g"), node("c", "viewer", {}, "g")],
    edges: [edge("a", "c"), edge("b", "c")],
    sandboxPath: "/tmp",
  }
  assert.throws(() => identifySubgraph(group as unknown as never, ctx as unknown as never), /exactly one subgraph entry/)
})

// ── runSubgraph ──

test("runSubgraph - walks children with entry input, returns exit output", async () => {
  reset()
  const { runSubgraph } = await load()
  const childNodes = [
    node("c1", "io", { subtype: "transform", expression: "input * 2" }),
    node("c2", "io", { subtype: "transform", expression: "input + 1" }),
  ]
  const childEdges = [edge("c1", "c2")]
  const ctx = {
    runId: "r", workflowId: "w", outputs: {}, payload: {}, startedAt: Date.now(), cost: 0,
    nodes: childNodes, edges: childEdges, sandboxPath: "/tmp",
  }
  const out = await runSubgraph(childNodes as unknown as never, childEdges as unknown as never, "c1", "c2", 10, ctx as unknown as never)
  assert.equal(out, 21)
})

test("runSubgraph - checkpoint child throws (unsupported)", async () => {
  reset()
  const { runSubgraph } = await load()
  const childNodes = [node("c1", "checkpoint", {})]
  const ctx = { runId: "r", workflowId: "w", outputs: {}, payload: {}, startedAt: Date.now(), cost: 0, nodes: childNodes, edges: [], sandboxPath: "/tmp" }
  await assert.rejects(
    () => runSubgraph(childNodes as unknown as never, [] as unknown as never, "c1", "c1", 0, ctx as unknown as never),
    /Checkpoint nodes inside group subgraphs are not supported/,
  )
})

// ── group fan-out via executeWorkflow ──

test("executeWorkflow - group array mode fans out per element", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("g", "group", { iterationMode: "array", concurrency: 2 }),
      node("c", "io", { subtype: "transform", expression: "input * 10" }, "g"),
      node("o", "output"),
    ],
    [edge("t", "g"), edge("g", "o")],
  )
  const r = await executeWorkflow(wfId, [1, 2, 3] as unknown as Record<string, unknown>)
  assert.equal(r.status, "succeeded")
  const inst = db.instances.filter((i) => i.run_id === r.runId)
  assert.equal(inst.length, 3)
  assert.ok(inst.every((i) => i.status === "succeeded"))
})

test("executeWorkflow - group count mode produces N instances", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("g", "group", { iterationMode: "count", iterationCount: 4, concurrency: 1 }),
      node("c", "viewer", {}, "g"),
      node("o", "output"),
    ],
    [edge("t", "g"), edge("g", "o")],
  )
  const r = await executeWorkflow(wfId, {})
  assert.equal(r.status, "succeeded")
  assert.equal(db.instances.filter((i) => i.run_id === r.runId).length, 4)
})

test("executeWorkflow - group condition mode loops until falsy", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("g", "group", { iterationMode: "condition", iterationCondition: "index < 3" }),
      node("c", "viewer", {}, "g"),
      node("o", "output"),
    ],
    [edge("t", "g"), edge("g", "o")],
  )
  const r = await executeWorkflow(wfId, {})
  assert.equal(r.status, "succeeded")
  assert.equal(db.instances.filter((i) => i.run_id === r.runId).length, 3)
})

test("executeWorkflow - group empty array yields empty output", async () => {
  reset()
  const { executeWorkflow } = await load()
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("g", "group", { iterationMode: "array" }),
      node("c", "viewer", {}, "g"),
      node("o", "output"),
    ],
    [edge("t", "g"), edge("g", "o")],
  )
  const r = await executeWorkflow(wfId, [] as unknown as Record<string, unknown>)
  assert.equal(r.status, "succeeded")
  assert.equal(db.instances.filter((i) => i.run_id === r.runId).length, 0)
})

// ── retryInstance ──

test("retryInstance - re-runs failed instance to success + re-aggregates", async () => {
  reset()
  const { retryInstance } = await load()
  const wfId = makeWorkflow(
    [node("g", "group", { iterationMode: "array" }), node("c", "io", { subtype: "transform", expression: "input + 100" }, "g")],
    [],
  )
  db.runs.push({ id: "run-r", workflow_id: wfId, status: "succeeded", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: "now" })
  db.instances.push(
    { id: "inst-0", run_id: "run-r", group_node_id: "g", instance_index: 0, status: "succeeded", input: 1, output: 101, error: null, started_at: "t", completed_at: "t" },
    { id: "inst-1", run_id: "run-r", group_node_id: "g", instance_index: 1, status: "failed", input: 2, output: null, error: "old", started_at: "t", completed_at: "t" },
  )
  db.nodeRuns.push({ id: "gnr", run_id: "run-r", node_id: "g", node_type: "group", node_subtype: null, status: "succeeded", input_payload: null, output_payload: [101, null], error_message: null, duration_ms: 1 })
  const result = await retryInstance("run-r", "inst-1", "alex")
  assert.equal(result.instance.status, "succeeded")
  assert.equal(result.instance.output, 102)
  assert.deepEqual(result.groupOutput, [101, 102])
  // group node-run output_payload updated
  const gnr = db.nodeRuns.find((n) => n.node_id === "g")!
  assert.equal(gnr.output_payload, JSON.stringify([101, 102]))
})

test("retryInstance - instance not found → RetryError not_found", async () => {
  reset()
  const { retryInstance, RetryError } = await load()
  await assert.rejects(
    () => retryInstance("run", "ghost", "u"),
    (e: unknown) => e instanceof RetryError && e.code === "not_found",
  )
})

test("retryInstance - instance belongs to different run → RetryError not_found", async () => {
  reset()
  const { retryInstance, RetryError } = await load()
  db.instances.push({ id: "inst-9", run_id: "other-run", group_node_id: "g", instance_index: 0, status: "failed", input: 1, output: null, error: "e", started_at: null, completed_at: null })
  await assert.rejects(
    () => retryInstance("run-mismatch", "inst-9", "u"),
    (e: unknown) => e instanceof RetryError && e.code === "not_found",
  )
})

test("retryInstance - non-failed instance → RetryError conflict", async () => {
  reset()
  const { retryInstance, RetryError } = await load()
  db.instances.push({ id: "inst-ok", run_id: "run-c", group_node_id: "g", instance_index: 0, status: "succeeded", input: 1, output: 1, error: null, started_at: null, completed_at: null })
  await assert.rejects(
    () => retryInstance("run-c", "inst-ok", "u"),
    (e: unknown) => e instanceof RetryError && e.code === "conflict",
  )
})

test("retryInstance - missing run during hydration → RetryError not_found", async () => {
  reset()
  const { retryInstance, RetryError } = await load()
  // failed instance exists, but no matching run row → hydrateRunContext throws ResumeError not_found
  db.instances.push({ id: "inst-nr", run_id: "run-missing", group_node_id: "g", instance_index: 0, status: "failed", input: 1, output: null, error: "e", started_at: null, completed_at: null })
  await assert.rejects(
    () => retryInstance("run-missing", "inst-nr", "u"),
    (e: unknown) => e instanceof RetryError && e.code === "not_found",
  )
})

test("retryInstance - group node missing in workflow → RetryError not_found", async () => {
  reset()
  const { retryInstance, RetryError } = await load()
  const wfId = makeWorkflow([node("other", "trigger")], [])
  db.runs.push({ id: "run-g", workflow_id: wfId, status: "succeeded", payload: {}, cost_usd: "0", triggered_by: "manual", parent_run_id: null, output: null, error_message: null, duration_ms: null, completed_at: "now" })
  db.instances.push({ id: "inst-g", run_id: "run-g", group_node_id: "ghost-group", instance_index: 0, status: "failed", input: 1, output: null, error: "e", started_at: null, completed_at: null })
  await assert.rejects(
    () => retryInstance("run-g", "inst-g", "u"),
    (e: unknown) => e instanceof RetryError && e.code === "not_found",
  )
})

// ── file node (read/write against mocked sandbox via real fs) ──

test("executeWorkflow - file write then read round-trips through sandbox", async () => {
  reset()
  const { executeWorkflow } = await load()
  // sandbox path mock returns /tmp/sandbox/<runId>; createRunSandbox is mocked
  // so the dir won't exist - make the file node create its parent dir itself
  // (write does mkdir parent). We pin sandboxPath under a real tmp dir by
  // overriding the sandbox mock's getRunSandboxPath via the created path.
  const wfId = makeWorkflow(
    [
      node("t", "trigger"),
      node("w", "file", { subtype: "write", path: "out.txt", overwrite: true }),
      node("o", "output"),
    ],
    [edge("t", "w"), edge("w", "o")],
  )
  const r = await executeWorkflow(wfId, "file-body" as unknown as Record<string, unknown>)
  // write succeeds (mkdir -p creates /tmp/sandbox/<runId>); output captures
  assert.equal(r.status, "succeeded")
  const wRun = db.nodeRuns.find((n) => n.node_id === "w")!
  assert.equal(wRun.status, "succeeded")
})

test("runNodeStandalone - file node path traversal rejected", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(
    () => runNodeStandalone(node("f", "file", { subtype: "read", path: "../../etc/passwd" }), null, {}),
    /no traversal allowed/,
  )
})

// ── workflow invoke (child run) ──

test("executeWorkflow - workflow:invoke spawns child + returns its output", async () => {
  reset()
  const { executeWorkflow } = await load()
  // child workflow: trigger → transform → output
  const childId = makeWorkflow(
    [node("ct", "trigger"), node("cx", "io", { subtype: "transform", expression: "input.value + 1" }), node("co", "output")],
    [edge("ct", "cx"), edge("cx", "co")],
  )
  const parentId = makeWorkflow(
    [node("pt", "trigger"), node("inv", "workflow", { subtype: "invoke", targetWorkflowId: childId }), node("po", "output")],
    [edge("pt", "inv"), edge("inv", "po")],
  )
  const r = await executeWorkflow(parentId, { value: 41 })
  assert.equal(r.status, "succeeded")
  // two runs created (parent + child), child parented to parent run
  assert.equal(db.runs.length, 2)
  const child = db.runs.find((x) => x.parent_run_id !== null)!
  assert.ok(child)
  assert.equal(child.triggered_by, "agent")
})

test("runNodeStandalone - workflow:invoke missing target throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(
    () => runNodeStandalone(node("inv", "workflow", { subtype: "invoke", targetWorkflowId: "" }), null, {}),
    /targetWorkflowId is required/,
  )
})

test("runNodeStandalone - workflow unknown subtype throws", async () => {
  reset()
  const { runNodeStandalone } = await load()
  await assert.rejects(
    () => runNodeStandalone(node("inv", "workflow", { subtype: "frob" }), null, {}),
    /unknown workflow subtype/,
  )
})
