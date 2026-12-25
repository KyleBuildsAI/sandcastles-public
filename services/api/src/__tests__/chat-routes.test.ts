/**
 * Chat route tests (services/api/src/routes/chat.ts).
 *
 * Harness mirrors wallets-routes.test.ts / schedules-routes.test.ts: mount
 * the Router on a bare Express app, hit it with native fetch on a random
 * port. Mocks db.js (in-memory SQL-matching fake) plus EVERY I/O dependency
 * the route statically- or dynamically-imports - llm, queue, observability
 * logger, experiments engine, chat-trigger-fire, messages, model-validation,
 * prompt cache, summarizer, user-context, core-memory, fact-search,
 * message-search, skills (catalog/external/agentskills-v1/skills.js),
 * security memory-scanner, connected-stack, tools registry, artifacts
 * chat-extract. The REAL validation.js (UUID_REGEX) is kept so UUID branches
 * run live. Exercises /v1/chat (+ btw mode), /v1/chat/flow-refine,
 * /v1/chat/craft-prompt, /v1/chat/reflect, /v1/chat/tldr.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface AssistantRow {
  id: string; name: string; slug: string; description: string;
  system_prompt: string; model: string; temperature: number;
  max_tokens: number; is_default: boolean; routing_tier: string;
  enabled: boolean; created_at: string; updated_at: string;
  metadata: Record<string, unknown>;
}

function makeAssistant(over: Partial<AssistantRow> = {}): AssistantRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Default", slug: "default", description: "d",
    system_prompt: "You are a helpful assistant.", model: "claude-sonnet",
    temperature: 0.7, max_tokens: 1024, is_default: true, routing_tier: "balanced",
    enabled: true, created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    metadata: {},
    ...over,
  }
}

interface MessageStoreRow {
  id: string; conversation_id: string; content: string;
  role: string; created_at: string; assistant_id: string | null;
}

const db = {
  assistants: [] as AssistantRow[],
  conversations: [] as Array<{ id: string; project_id: string | null; privacy_tier: string | null; title: string }>,
  projects: [] as Array<{ id: string; slug: string }>,
  messages: [] as MessageStoreRow[],
  tasks: [] as Array<{ id: string; status: string; created_at: string }>,
  // call sinks
  inserted: [] as Array<Record<string, unknown>>,
  queueJobs: [] as Array<{ name: string }>,
  triggersFired: 0,
  // toggles
  throwNext: false,
  modelValidationOk: true,
  llmResponse: "ok-response",
  llmShouldThrow: false,
  insertSeq: 0,
  taskSeq: 0,
  convSeq: 0,
  flowMode: false,
  flowContent: "",
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── conversation lookups ────────────────────────────────────────
      if (s.startsWith("SELECT id, project_id, privacy_tier FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        const c = db.conversations.find((x) => x.id === id)
        return { rows: c ? [{ id: c.id, project_id: c.project_id, privacy_tier: c.privacy_tier }] : [] }
      }
      if (s.startsWith("SELECT id FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        const c = db.conversations.find((x) => x.id === id)
        return { rows: c ? [{ id: c.id }] : [] }
      }
      if (s.startsWith("SELECT project_id FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        const c = db.conversations.find((x) => x.id === id)
        return { rows: c ? [{ project_id: c.project_id }] : [] }
      }
      if (s.startsWith("UPDATE conversations SET updated_at = NOW() WHERE id = $1")) {
        return { rows: [] }
      }
      if (s.startsWith("UPDATE conversations SET title = $1 WHERE id = $2")) {
        const [title, id] = params as [string, string]
        const c = db.conversations.find((x) => x.id === id)
        if (c) c.title = title
        return { rows: [] }
      }
      if (s.startsWith("INSERT INTO conversations")) {
        db.convSeq += 1
        const id = `conv-${db.convSeq}`
        const [title, projectId, privacyTier] = params as [string, string | null, string | null]
        db.conversations.push({ id, project_id: projectId, privacy_tier: privacyTier, title })
        return { rows: [{ id }] }
      }

      // ── assistants ──────────────────────────────────────────────────
      if (s.startsWith("SELECT * FROM assistants WHERE is_default = true AND enabled = true LIMIT 1")) {
        return { rows: db.assistants.filter((a) => a.is_default && a.enabled).slice(0, 1) }
      }
      if (s.startsWith("SELECT * FROM assistants WHERE enabled = true ORDER BY is_default DESC")) {
        return { rows: db.assistants.filter((a) => a.enabled).sort((a, b) => Number(b.is_default) - Number(a.is_default)) }
      }
      if (s.startsWith("SELECT * FROM assistants WHERE id = $1 AND enabled = true")) {
        const [id] = params as [string]
        return { rows: db.assistants.filter((a) => a.id === id && a.enabled) }
      }
      if (s.startsWith("SELECT * FROM assistants WHERE slug = $1 AND enabled = true")) {
        const [slug] = params as [string]
        return { rows: db.assistants.filter((a) => a.slug === slug && a.enabled) }
      }

      // ── projects ────────────────────────────────────────────────────
      if (s.startsWith("SELECT id FROM projects WHERE slug = $1")) {
        const [slug] = params as [string]
        return { rows: db.projects.filter((p) => p.slug === slug).map((p) => ({ id: p.id })) }
      }

      // ── tasks ───────────────────────────────────────────────────────
      if (s.startsWith("INSERT INTO tasks")) {
        db.taskSeq += 1
        const id = `task-${db.taskSeq}`
        db.tasks.push({ id, status: "received", created_at: "2026-05-02T00:00:00Z" })
        return { rows: [{ id }] }
      }
      if (s.startsWith("UPDATE tasks SET status = 'executing' WHERE id = $1")) {
        const [id] = params as [string]
        const t = db.tasks.find((x) => x.id === id)
        if (t) t.status = "executing"
        return { rows: [] }
      }
      if (s.startsWith("UPDATE tasks SET status = 'completed'")) {
        const id = params[6] as string
        const t = db.tasks.find((x) => x.id === id)
        if (t) t.status = "completed"
        return { rows: [] }
      }
      if (s.startsWith("UPDATE tasks SET status = 'failed'")) {
        const [, id] = params as [string, string]
        const t = db.tasks.find((x) => x.id === id)
        if (t) t.status = "failed"
        return { rows: [] }
      }

      // ── skills (skill injection branch) ─────────────────────────────
      if (s.startsWith("SELECT name, display_name, instructions, description")) {
        return { rows: [] }
      }
      if (s.startsWith("SELECT tool_name FROM tool_permissions")) {
        return { rows: [] }
      }

      // ── files / message_attachments ─────────────────────────────────
      if (s.includes("FROM files WHERE id IN")) {
        return { rows: [] }
      }
      if (s.startsWith("INSERT INTO message_attachments")) {
        return { rows: [] }
      }

      // ── artifacts ───────────────────────────────────────────────────
      if (s.includes("FROM artifacts")) {
        return { rows: [] }
      }

      // ── reflect: target assistant message lookup ────────────────────
      if (s.startsWith("SELECT id, content, created_at, assistant_id FROM messages")) {
        const [mid, cid] = params as [string, string]
        const m = db.messages.find((x) => x.id === mid && x.conversation_id === cid && x.role === "assistant")
        return { rows: m ? [{ id: m.id, content: m.content, created_at: m.created_at, assistant_id: m.assistant_id }] : [] }
      }
      // reflect: preceding user message
      if (s.startsWith("SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user'")) {
        const [cid] = params as [string]
        const u = db.messages.filter((x) => x.conversation_id === cid && x.role === "user")
        return { rows: u.map((x) => ({ content: x.content })) }
      }

      return { rows: [] }
    },
  },
})

// ── llm.js (static + dynamic import in multiple handlers) ─────────────────
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model?: string,
    ) => {
      if (db.llmShouldThrow) throw new Error("llm exploded")
      // Inspect the user turn for craft/reflect/flow control flags.
      const userTurn = messages.filter((m) => m.role === "user").map((m) => m.content).join(" ")
      let content = db.llmResponse
      if (userTurn.includes("CRAFT_NONJSON")) content = "this is not json"
      else if (userTurn.includes("CRAFT_FENCED")) content = '```json\n{"ready":true,"confidence":97,"prompt":"go"}\n```'
      else if (userTurn.includes("CRAFT_OK")) content = '{"ready":false,"confidence":40,"question":"q?"}'
      else if (db.flowMode) content = db.flowContent
      return {
        content,
        model: model ?? "claude-test",
        input_tokens: 10,
        output_tokens: 5,
        cost_usd: 0.001,
        routing_reason: "direct",
        fallback_used: false,
        tool_call_count: 0,
      }
    },
  },
})

// ── queue.js ──────────────────────────────────────────────────────────────
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      add: async (name: string) => { db.queueJobs.push({ name }); return { id: name } },
    },
  },
})

// ── observability/logger.js ────────────────────────────────────────────────
mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

// ── experiments/engine.js ───────────────────────────────────────────────────
mock.module("../lib/experiments/engine.js", {
  namedExports: { checkExperiment: async () => null },
})

// ── workflows/chat-trigger-fire.js ──────────────────────────────────────────
mock.module("../lib/workflows/chat-trigger-fire.js", {
  namedExports: {
    fireChatMessageTriggers: async () => { db.triggersFired += 1 },
  },
})

// ── model-validation.js (dynamic import in /v1/chat) ─────────────────────────
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (name: string) =>
      db.modelValidationOk
        ? { ok: true, name, provider: "anthropic", litellm_model: name }
        : { ok: false, reason: "disabled", message: `${name} is disabled`, details: { category: "x" } },
  },
})

// ── messages.js (dynamic import) ─────────────────────────────────────────────
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (input: Record<string, unknown>) => {
      db.insertSeq += 1
      const id = `msg-${db.insertSeq}`
      db.inserted.push(input)
      db.messages.push({
        id,
        conversation_id: String(input.conversation_id ?? ""),
        content: String(input.content ?? ""),
        role: String(input.role ?? ""),
        created_at: "2026-05-02T00:00:00Z",
        assistant_id: (input.assistant_id as string | null) ?? null,
      })
      return { id, created_at: "2026-05-02T00:00:00Z" }
    },
  },
})

// ── prompt/system-prompt-cache.js (dynamic import) ───────────────────────────
mock.module("../lib/prompt/system-prompt-cache.js", {
  namedExports: {
    getCachedPrompt: () => undefined,
    freeze: (args: { systemPrompt: string }) => ({ systemPrompt: args.systemPrompt }),
  },
})

// ── memory/summarizer.js (dynamic import) ────────────────────────────────────
mock.module("../lib/memory/summarizer.js", {
  namedExports: {
    getConversationWithSummary: async () => [] as Array<{ role: string; content: string }>,
  },
})

// ── prompt/user-context.js (dynamic import) ──────────────────────────────────
mock.module("../lib/prompt/user-context.js", {
  namedExports: { renderUserContextBlock: async () => "USER CONTEXT" },
})

// ── memory/core-memory.js (dynamic import) ───────────────────────────────────
mock.module("../lib/memory/core-memory.js", {
  namedExports: { formatCoreMemoryForPrompt: async () => "" },
})

// ── memory/fact-search.js (dynamic import) ───────────────────────────────────
mock.module("../lib/memory/fact-search.js", {
  namedExports: {
    getRelevantFacts: async () => [],
    formatFactsForPrompt: () => "",
  },
})

// ── memory/message-search.js (dynamic import) ────────────────────────────────
mock.module("../lib/memory/message-search.js", {
  namedExports: {
    searchMessageHistory: async () => ({ hits: [], queryEmbeddingModel: null }),
    formatMessageHitsForPrompt: () => "",
  },
})

// ── skills/external.js (dynamic import) ──────────────────────────────────────
mock.module("../lib/skills/external.js", {
  namedExports: { isScanStale: () => false },
})

// ── skills.js (dynamic import - only when scan stale) ─────────────────────────
mock.module("../lib/skills.js", {
  namedExports: { refreshAllSkills: async () => ({ duration_ms: 0 }) },
})

// ── skills/agentskills-v1.js (dynamic import - skill injection) ───────────────
mock.module("../lib/skills/agentskills-v1.js", {
  namedExports: { isSkillVisible: () => ({ visible: true }) },
})

// ── security/memory-scanner.js (dynamic import - skill injection) ────────────
mock.module("../lib/security/memory-scanner.js", {
  namedExports: {
    scanSkillBody: async () => ({ ok: true, findings: [] }),
    buildScannableSkillContent: () => "scannable",
  },
})

// ── skills/catalog.js (dynamic import) ───────────────────────────────────────
mock.module("../lib/skills/catalog.js", {
  namedExports: {
    loadVisibleCatalog: async () => ({ visible: [], total: 0 }),
    renderCatalog: () => "CATALOG",
  },
})

// ── prompt/connected-stack.js (dynamic import) ───────────────────────────────
mock.module("../lib/prompt/connected-stack.js", {
  namedExports: { renderConnectedStack: async () => "CONNECTED" },
})

// ── tools/registry.js (dynamic import) ───────────────────────────────────────
mock.module("../lib/tools/registry.js", {
  namedExports: {
    getToolDefinitions: async () => [],
    executeTool: async () => ({ result: "tool-result", error: null }),
  },
})

// ── artifacts/chat-extract.js (dynamic import) ───────────────────────────────
mock.module("../lib/artifacts/chat-extract.js", {
  namedExports: { extractArtifactsFromMessage: async () => undefined },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const chat = (await import(`../routes/chat.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(chat)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.assistants = []; db.conversations = []; db.projects = []
  db.messages = []; db.tasks = []
  db.inserted = []; db.queueJobs = []; db.triggersFired = 0
  db.throwNext = false; db.modelValidationOk = true
  db.llmResponse = "ok-response"; db.llmShouldThrow = false
  db.insertSeq = 0; db.taskSeq = 0; db.convSeq = 0
  db.flowMode = false; db.flowContent = ""
}

const ID = "11111111-1111-4111-8111-111111111111"
const CONV = "22222222-2222-4222-8222-222222222222"
const MSG = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/chat - validation ───────────────────────────────────────────────
test("POST /v1/chat - missing message → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/chat`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/chat - empty message → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/chat`, j({ message: "   " }))).status, 400) } finally { await close() }
})

test("POST /v1/chat - message too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "x".repeat(50001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat - bad conversation_id uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", conversation_id: BAD }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat - disabled model override → 400", async () => {
  reset()
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", model: "claude-opus" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { reason: string }
    assert.equal(body.reason, "disabled")
  } finally { await close() }
})

// ── POST /v1/chat - assistant resolution ─────────────────────────────────────
test("POST /v1/chat - assistant=none with no default → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", assistant: "none" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

test("POST /v1/chat - assistant=auto with no assistants → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", assistant: "auto" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

test("POST /v1/chat - assistant_id bad uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", assistant_id: BAD }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat - assistant_id not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", assistant_id: ID }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat - assistant slug not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", assistant: "ghost" }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat - no default assistant configured → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

test("POST /v1/chat - project not found → 404", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hi", project: "missing" }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

// ── POST /v1/chat - happy paths ──────────────────────────────────────────────
test("POST /v1/chat - new conversation success → 200 (creates conv/task/messages)", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "tell me about the weather please today friend now" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { response: string; conversation_id: string; task_id: string; assistant_slug: string }
    assert.equal(body.response, "ok-response")
    assert.ok(body.conversation_id)
    assert.ok(body.task_id)
    assert.equal(db.conversations.length, 1)
    assert.equal(db.tasks.length, 1)
    // user + assistant messages persisted
    assert.equal(db.inserted.length, 2)
  } finally { await close() }
})

test("POST /v1/chat - existing conversation success → 200", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hello again", conversation_id: CONV }))
    assert.equal(res.status, 200)
    const body = await res.json() as { conversation_id: string }
    assert.equal(body.conversation_id, CONV)
    // no NEW conversation created
    assert.equal(db.conversations.length, 1)
  } finally { await close() }
})

test("POST /v1/chat - existing conversation not found → 404", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "hello", conversation_id: CONV }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat - auto routing picks coder assistant on code keyword", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID, slug: "default", is_default: true }))
  db.assistants.push(makeAssistant({ id: "44444444-4444-4444-8444-444444444444", slug: "coder", is_default: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "please debug this javascript function for me now", assistant: "auto" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { assistant_slug: string }
    assert.equal(body.assistant_slug, "coder")
  } finally { await close() }
})

test("POST /v1/chat - none mode success uses raw prompt", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "raw mode test message goes here now", assistant: "none" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { assistant_slug: string }
    assert.equal(body.assistant_slug, "none")
  } finally { await close() }
})

test("POST /v1/chat - with project + privacy required success → 200", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  db.projects.push({ id: "proj-1", slug: "myproj" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "do the thing in this project workspace today", project: "myproj", privacy: "required" }))
    assert.equal(res.status, 200)
  } finally { await close() }
})

test("POST /v1/chat - llm throws inside try → 500 + task marked failed", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  db.llmShouldThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "this will explode in the llm call now" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string; task_id: string }
    assert.equal(body.error, "llm exploded")
    assert.equal(db.tasks[0].status, "failed")
  } finally { await close() }
})

// ── POST /v1/chat - btw mode ─────────────────────────────────────────────────
test("POST /v1/chat btw - missing conversation_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat btw - conversation not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw", conversation_id: CONV }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat btw - assistant_id bad uuid → 400", async () => {
  reset()
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw", conversation_id: CONV, assistant_id: BAD }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat btw - assistant_id not found → 404", async () => {
  reset()
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw", conversation_id: CONV, assistant_id: ID }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat btw - slug not found → 404", async () => {
  reset()
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw", conversation_id: CONV, assistant: "ghost" }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat btw - no default assistant → 500", async () => {
  reset()
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "side q", mode: "btw", conversation_id: CONV }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

test("POST /v1/chat btw - success ephemeral → 200 (no persistence)", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "what time is it btw", mode: "btw", conversation_id: CONV }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ephemeral: boolean; task_id: string; conversation_id: string }
    assert.equal(body.ephemeral, true)
    assert.equal(body.task_id, "")
    assert.equal(body.conversation_id, CONV)
    // btw must NOT persist messages or tasks
    assert.equal(db.inserted.length, 0)
    assert.equal(db.tasks.length, 0)
  } finally { await close() }
})

test("POST /v1/chat btw - llm throws → 500", async () => {
  reset()
  db.assistants.push(makeAssistant({ id: ID }))
  db.conversations.push({ id: CONV, project_id: null, privacy_tier: "cloud", title: "t" })
  db.llmShouldThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat`, j({ message: "boom btw question here now", mode: "btw", conversation_id: CONV }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/chat/flow-refine ────────────────────────────────────────────────
test("POST /v1/chat/flow-refine - missing prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/chat/flow-refine`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/chat/flow-refine - short prompt skipped → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/flow-refine`, j({ prompt: "make it better" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { skipped: boolean; refined: boolean }
    assert.equal(body.skipped, true)
    assert.equal(body.refined, false)
  } finally { await close() }
})

test("POST /v1/chat/flow-refine - simple factual question skipped → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/flow-refine`, j({ prompt: "what is the capital of france right now today actually really sir?" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { skipped: boolean }
    assert.equal(body.skipped, true)
  } finally { await close() }
})

test("POST /v1/chat/flow-refine - malformed first rewrite → fallback 200", async () => {
  reset()
  db.flowMode = true
  db.flowContent = "totally not json here"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/flow-refine`, j({ prompt: "please write a long and very detailed multi paragraph essay about the entire history of modern computing machines today" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { fallback: boolean; refined: boolean }
    assert.equal(body.fallback, true)
    assert.equal(body.refined, false)
  } finally { await close() }
})

test("POST /v1/chat/flow-refine - first pass captured all → refined 200", async () => {
  reset()
  db.flowMode = true
  db.flowContent = '{"rewritten_prompt":"Refined version of the prompt.","captured_all_details":true,"missing_or_uncertain":[]}'
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/flow-refine`, j({ prompt: "please write a long and very detailed multi paragraph essay about the entire history of modern computing machines today" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { refined: boolean; retried: boolean; prompt: string }
    assert.equal(body.refined, true)
    assert.equal(body.retried, false)
    assert.equal(body.prompt, "Refined version of the prompt.")
  } finally { await close() }
})

test("POST /v1/chat/flow-refine - uncertain first, retry captured → refined 200 (retried)", async () => {
  reset()
  db.flowMode = true
  // both calls return same content: not-captured. Route then surfaces rewrite with residual uncertainty.
  db.flowContent = '{"rewritten_prompt":"Rewrite attempt.","captured_all_details":false,"missing_or_uncertain":["scope"]}'
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/flow-refine`, j({ prompt: "please write a long and very detailed multi paragraph essay about the entire history of modern computing machines today" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { refined: boolean; retried: boolean; missing_or_uncertain: string[] | null }
    assert.equal(body.refined, true)
    assert.equal(body.retried, true)
    assert.ok(body.missing_or_uncertain)
  } finally { await close() }
})

// ── POST /v1/chat/craft-prompt ───────────────────────────────────────────────
test("POST /v1/chat/craft-prompt - missing description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/chat/craft-prompt`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/chat/craft-prompt - valid JSON parsed → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/craft-prompt`, j({ description: "CRAFT_OK help me" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean; confidence: number }
    assert.equal(body.ready, false)
    assert.equal(body.confidence, 40)
  } finally { await close() }
})

test("POST /v1/chat/craft-prompt - fenced JSON stripped → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/craft-prompt`, j({ description: "CRAFT_FENCED please", context: [{ role: "user", content: "prior" }] }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean }
    assert.equal(body.ready, true)
  } finally { await close() }
})

test("POST /v1/chat/craft-prompt - non-JSON falls back to question → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/craft-prompt`, j({ description: "CRAFT_NONJSON make this prompt" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean; question: string }
    assert.equal(body.ready, false)
    assert.ok(typeof body.question === "string")
  } finally { await close() }
})

test("POST /v1/chat/craft-prompt - llm throws → 500", async () => {
  reset()
  db.llmShouldThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/craft-prompt`, j({ description: "anything", model: "claude-opus" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/chat/reflect ────────────────────────────────────────────────────
test("POST /v1/chat/reflect - bad conversation_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: BAD, message_id: MSG }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat/reflect - bad message_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: CONV, message_id: BAD }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat/reflect - assistant message not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: CONV, message_id: MSG }))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/chat/reflect - no preceding user message → 400", async () => {
  reset()
  db.messages.push({ id: MSG, conversation_id: CONV, content: "assistant reply", role: "assistant", created_at: "2026-05-02T00:00:00Z", assistant_id: ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: CONV, message_id: MSG }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat/reflect - success → 200 (two persisted messages)", async () => {
  reset()
  db.messages.push({ id: MSG, conversation_id: CONV, content: "assistant reply", role: "assistant", created_at: "2026-05-02T00:00:00Z", assistant_id: ID })
  db.messages.push({ id: "55555555-5555-4555-8555-555555555555", conversation_id: CONV, content: "user prompt", role: "user", created_at: "2026-05-01T00:00:00Z", assistant_id: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: CONV, message_id: MSG }))
    assert.equal(res.status, 200)
    const body = await res.json() as { reflection: { id: string }; rewrite: { id: string }; cost_usd: number }
    assert.ok(body.reflection.id)
    assert.ok(body.rewrite.id)
    assert.equal(typeof body.cost_usd, "number")
    // two reflect messages inserted
    assert.equal(db.inserted.length, 2)
  } finally { await close() }
})

test("POST /v1/chat/reflect - llm throws → 500", async () => {
  reset()
  db.messages.push({ id: MSG, conversation_id: CONV, content: "assistant reply", role: "assistant", created_at: "2026-05-02T00:00:00Z", assistant_id: ID })
  db.messages.push({ id: "55555555-5555-4555-8555-555555555555", conversation_id: CONV, content: "user prompt", role: "user", created_at: "2026-05-01T00:00:00Z", assistant_id: null })
  db.llmShouldThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/reflect`, j({ conversation_id: CONV, message_id: MSG }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── POST /v1/chat/tldr ───────────────────────────────────────────────────────
test("POST /v1/chat/tldr - missing content → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/chat/tldr`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/chat/tldr - content too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/tldr`, j({ content: "x".repeat(50001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/chat/tldr - short content echoed → 200 (cost 0)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/tldr`, j({ content: "short message" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { tldr: string; cost_usd: number }
    assert.equal(body.tldr, "short message")
    assert.equal(body.cost_usd, 0)
  } finally { await close() }
})

test("POST /v1/chat/tldr - long content summarized → 200", async () => {
  reset()
  db.llmResponse = "concise summary"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/tldr`, j({ content: "y".repeat(300), model: "claude-opus" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { tldr: string; cost_usd: number }
    assert.equal(body.tldr, "concise summary")
    assert.equal(body.cost_usd, 0.001)
  } finally { await close() }
})

test("POST /v1/chat/tldr - llm throws → 500", async () => {
  reset()
  db.llmShouldThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/chat/tldr`, j({ content: "z".repeat(300) }))
    assert.equal(res.status, 500)
  } finally { await close() }
})
