/**
 * Library tests for services/api/src/lib/tools/registry.ts.
 *
 * Not a route - there is no Express router. Every I/O dependency is mocked
 * BEFORE a cache-busting dynamic import (the `?t=` template-literal technique
 * from wallets-routes.test.ts's startApp / skills-lib.test.ts's load), then we
 * call the exported functions (getToolDefinitions, executeTool) directly and
 * assert return shapes + mocked side-effects.
 *
 * registry.ts statically imports a large set of local tool modules + db.js,
 * and the synthesizer dispatch paths use dynamic `import("../synthesizer/*")`.
 * All of those are mocked here. globalThis.fetch is stubbed (telegram path).
 * The permission/preflight gate is driven through the db.js query fake, and
 * tool_executions logging is captured for side-effect assertions.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface ToolResult {
  success: boolean;
  result: string;
  error?: string;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // permission gate: name → allowed (row absent if undefined)
  perms: Record<string, boolean>;
  // tool name → handler ('widget:<slug>' routes to invokeWidget); plus
  // description/config used to synthesize widget tool definitions.
  handlers: Record<string, string>;
  descriptions: Record<string, string>;
  configs: Record<string, unknown>;
  // widget-invoke: slug → widget row (id/state/manifest/enabled)
  widgets: Record<
    string,
    | {
        id: string;
        state: Record<string, unknown>;
        manifest: { tier: string; inputs: { type: string; properties: Record<string, unknown>; required?: string[] } };
        enabled: boolean;
      }
    | undefined
  >;
  // memory_search query results
  facts: Array<{ subject: string; predicate: string; object: string }>;
  taskHits: Array<{ id: string }>;
  taskRows: Record<string, { input_message: string; result: string | null } | undefined>;
  // resolveSubtaskId - set of subtask ids that exist
  subtaskIds: string[];
  // image_generate / doc / sheet INSERT ... RETURNING ids (FIFO)
  insertedIds: string[];
  // transcribe_audio: files lookup row
  fileRow: { storage_path: string; mime_type: string } | null;
  // postgres_query passthrough rows / fields / throw
  pgRows: unknown[];
  pgFields: Array<{ name: string }> | undefined;
  pgRowCount: number | null;
  pgThrows: boolean;
  // generic INSERT/UPDATE side-effect capture
  toolExecInserts: Array<{ status: string; toolName: string; error: string | null; output: string | null }>;

  // delegated tool fakes
  codeExecuteResult: ToolResult;
  fileReadResult: ToolResult;
  fileWriteResult: ToolResult;
  fileListResult: ToolResult;
  webFetchResult: ToolResult;
  webSearchResult: ToolResult;
  calendarResult: string;
  contextResult: ToolResult;
  emailResult: string;
  skillLoadResult: { success: boolean; error?: string };
  skillResourceResult: { success: boolean; error?: string };
  recallResult: { success: boolean; error?: string };
  imageSearchResult: ToolResult;
  emitVisualResult: { success: boolean; result: string };

  // image generation
  generateImageThrows: "provider" | "generic" | null;
  generateImageResult: { bytes: Buffer; mime: string; provider: string; model: string };
  mkdirCalls: string[];
  writeFileCalls: Array<{ path: string; bytes: Buffer }>;

  // embeddings.searchSimilar
  embeddingEnabled: boolean;

  // telegram fetch
  fetchOk: boolean;
  fetchThrows: boolean;
  fetchResponse: { ok: boolean; result?: { message_id: number }; description?: string };
  fetchStatus: number;
  fetchCalls: Array<{ url: string; body: string }>;

  // synthesizer dynamic-import fakes
  paletteThrows: boolean;
  saveWorkflowThrows: boolean;
  mockExecuteThrows: boolean;
  submitGapThrows: boolean;
  saveProjectThrows: boolean;

  // captured calls into delegated modules
  calendarCalls: Array<{ name: string; input: unknown }>;
  emailCalls: Array<{ name: string; input: unknown }>;
  contextCalls: Array<{ name: string; input: unknown }>;
}

const S: State = {
  sqlCalls: [],
  perms: {},
  handlers: {},
  descriptions: {},
  configs: {},
  widgets: {},
  facts: [],
  taskHits: [],
  taskRows: {},
  subtaskIds: [],
  insertedIds: ["file-id-1", "art-id-1"],
  fileRow: null,
  pgRows: [],
  pgFields: undefined,
  pgRowCount: null,
  pgThrows: false,
  toolExecInserts: [],
  codeExecuteResult: { success: true, result: "ran" },
  fileReadResult: { success: true, result: "file body" },
  fileWriteResult: { success: true, result: "written" },
  fileListResult: { success: true, result: "[]" },
  webFetchResult: { success: true, result: "fetched" },
  webSearchResult: { success: true, result: "results" },
  calendarResult: "ok calendar",
  contextResult: { success: true, result: "datetime" },
  emailResult: "ok email",
  skillLoadResult: { success: true },
  skillResourceResult: { success: true },
  recallResult: { success: true },
  imageSearchResult: { success: true, result: "img results" },
  emitVisualResult: { success: true, result: "ok" },
  generateImageThrows: null,
  generateImageResult: { bytes: Buffer.from("PNGDATA"), mime: "image/png", provider: "gemini", model: "nano" },
  mkdirCalls: [],
  writeFileCalls: [],
  embeddingEnabled: true,
  fetchOk: true,
  fetchThrows: false,
  fetchResponse: { ok: true, result: { message_id: 99 } },
  fetchStatus: 200,
  fetchCalls: [],
  paletteThrows: false,
  saveWorkflowThrows: false,
  mockExecuteThrows: false,
  submitGapThrows: false,
  saveProjectThrows: false,
  calendarCalls: [],
  emailCalls: [],
  contextCalls: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.perms = {};
  S.handlers = {};
  S.descriptions = {};
  S.configs = {};
  S.widgets = {};
  S.facts = [];
  S.taskHits = [];
  S.taskRows = {};
  // Default to the orchestrated DAG path. tools-registry exercises dispatch /
  // logging plumbing, not the Phase-2b hard-limit gate (which has its own
  // suites in hard-limit-*.test.ts). A resolving subtaskId makes the identity
  // gate stand down so these dispatch assertions are unaffected by it; the
  // off-DAG / stale-subtask tests override S.subtaskIds + the CTX subtaskId.
  S.subtaskIds = ["__dag__"];
  S.insertedIds = ["file-id-1", "art-id-1"];
  S.fileRow = null;
  S.pgRows = [];
  S.pgFields = undefined;
  S.pgRowCount = null;
  S.pgThrows = false;
  S.toolExecInserts = [];
  S.codeExecuteResult = { success: true, result: "ran" };
  S.fileReadResult = { success: true, result: "file body" };
  S.fileWriteResult = { success: true, result: "written" };
  S.fileListResult = { success: true, result: "[]" };
  S.webFetchResult = { success: true, result: "fetched" };
  S.webSearchResult = { success: true, result: "results" };
  S.calendarResult = "ok calendar";
  S.contextResult = { success: true, result: "datetime" };
  S.emailResult = "ok email";
  S.skillLoadResult = { success: true };
  S.skillResourceResult = { success: true };
  S.recallResult = { success: true };
  S.imageSearchResult = { success: true, result: "img results" };
  S.emitVisualResult = { success: true, result: "ok" };
  S.generateImageThrows = null;
  S.generateImageResult = { bytes: Buffer.from("PNGDATA"), mime: "image/png", provider: "gemini", model: "nano" };
  S.mkdirCalls = [];
  S.writeFileCalls = [];
  S.embeddingEnabled = true;
  S.fetchOk = true;
  S.fetchThrows = false;
  S.fetchResponse = { ok: true, result: { message_id: 99 } };
  S.fetchStatus = 200;
  S.fetchCalls = [];
  S.paletteThrows = false;
  S.saveWorkflowThrows = false;
  S.mockExecuteThrows = false;
  S.submitGapThrows = false;
  S.saveProjectThrows = false;
  S.calendarCalls = [];
  S.emailCalls = [];
  S.contextCalls = [];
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

      // executeTool permission gate (also selects t.handler for widget routing)
      if (s.startsWith("SELECT tp.allowed") && s.includes("FROM tool_permissions tp")) {
        const toolName = params[1] as string;
        if (S.perms[toolName] === undefined) return { rows: [] };
        return { rows: [{ allowed: S.perms[toolName], handler: S.handlers[toolName] ?? `registry:${toolName}` }] };
      }
      // getToolDefinitions grant list (now selects name, description, handler, config)
      if (s.startsWith("SELECT t.name") && s.includes("FROM tool_permissions tp")) {
        return {
          rows: Object.keys(S.perms)
            .filter((n) => S.perms[n])
            .map((name) => ({
              name,
              description: S.descriptions[name] ?? "",
              handler: S.handlers[name] ?? `registry:${name}`,
              config: S.configs[name] ?? {},
            })),
        };
      }
      // widget-invoke: load widget by slug
      if (s.startsWith("SELECT id") && s.includes("FROM widgets WHERE slug")) {
        const slug = params[0] as string;
        const w = S.widgets[slug];
        return { rows: w ? [w] : [] };
      }
      // widget-invoke: persist merged state
      if (s.startsWith("UPDATE widgets SET state")) {
        return { rows: [] };
      }
      // resolveSubtaskId
      if (s.startsWith("SELECT id FROM subtasks WHERE id = $1")) {
        const id = params[0] as string;
        return { rows: S.subtaskIds.includes(id) ? [{ id }] : [] };
      }
      // tool_executions log (denied or completed)
      if (s.startsWith("INSERT INTO tool_executions")) {
        // denied path has 7 cols (no output); completed has 8
        if (s.includes("output, error")) {
          S.toolExecInserts.push({
            status: params[7] as string,
            toolName: params[2] as string,
            output: (params[4] as string | null) ?? null,
            error: (params[5] as string | null) ?? null,
          });
        } else {
          S.toolExecInserts.push({
            status: "failed",
            toolName: params[2] as string,
            output: null,
            error: (params[4] as string | null) ?? null,
          });
        }
        return { rows: [] };
      }
      // memory_search - facts
      if (s.startsWith("SELECT input_message, result FROM tasks WHERE id = $1")) {
        const id = params[0] as string;
        const row = S.taskRows[id];
        return { rows: row ? [row] : [] };
      }
      // image_generate - INSERT INTO files ... RETURNING id
      if (s.startsWith("INSERT INTO files (")) {
        return { rows: [{ id: S.insertedIds[0] }] };
      }
      // image_generate - UPDATE files SET stored_filename
      if (s.startsWith("UPDATE files SET stored_filename")) {
        return { rows: [] };
      }
      // image_generate / doc / sheet - INSERT INTO artifacts ... RETURNING id
      if (s.startsWith("INSERT INTO artifacts (")) {
        return { rows: [{ id: S.insertedIds[1] }] };
      }
      // transcribe_audio - files lookup
      if (s.startsWith("SELECT storage_path, mime_type FROM files WHERE id = $1")) {
        return { rows: S.fileRow ? [S.fileRow] : [] };
      }
      // postgres_query passthrough (the wrapped SELECT)
      if (S.pgThrows && s.includes("__PGMARK__")) {
        throw new Error("pg boom");
      }
      if (s.includes("__PGMARK__")) {
        return { rows: S.pgRows, rowCount: S.pgRowCount, fields: S.pgFields };
      }
      return { rows: [] };
    },
  },
});

// ─── Delegated tool modules ───────────────────────────────────────────────────

mock.module("../lib/tools/code-execute.js", {
  namedExports: { executeCode: async () => S.codeExecuteResult },
});
mock.module("../lib/tools/file-ops.js", {
  namedExports: {
    fileRead: async () => S.fileReadResult,
    fileWrite: async () => S.fileWriteResult,
    fileList: async () => S.fileListResult,
  },
});
mock.module("../lib/tools/web-fetch.js", {
  namedExports: { webFetch: async () => S.webFetchResult },
});
mock.module("../lib/tools/web-search.js", {
  namedExports: { webSearch: async () => S.webSearchResult },
});
mock.module("../lib/tools/calendar.js", {
  namedExports: {
    executeCalendarTool: async (name: string, input: unknown) => {
      S.calendarCalls.push({ name, input });
      return S.calendarResult;
    },
  },
});
mock.module("../lib/tools/context.js", {
  namedExports: {
    executeContextTool: async (name: string, input: unknown) => {
      S.contextCalls.push({ name, input });
      return S.contextResult;
    },
  },
});
mock.module("../lib/tools/email.js", {
  namedExports: {
    executeEmailTool: async (name: string, input: unknown) => {
      S.emailCalls.push({ name, input });
      return S.emailResult;
    },
  },
});
mock.module("../lib/memory/fact-search.js", {
  namedExports: { getRelevantFacts: async () => S.facts },
});
mock.module("../lib/embeddings.js", {
  namedExports: {
    isEmbeddingEnabled: () => S.embeddingEnabled,
    searchSimilar: async () => S.taskHits,
  },
});
mock.module("../lib/tools/skills.js", {
  namedExports: {
    skillLoad: async () => S.skillLoadResult,
    skillResource: async () => S.skillResourceResult,
  },
});
mock.module("../lib/tools/recall.js", {
  namedExports: { recallSearch: async () => S.recallResult },
});
class FakeImageProviderError extends Error {
  constructor(public provider: string, public status: number, message: string) {
    super(message);
    this.name = "ImageProviderError";
  }
}
mock.module("../lib/images/generate.js", {
  namedExports: {
    ImageProviderError: FakeImageProviderError,
    generateImage: async () => {
      if (S.generateImageThrows === "provider") throw new FakeImageProviderError("openai", 0, "no key");
      if (S.generateImageThrows === "generic") throw new Error("boom generate");
      return S.generateImageResult;
    },
  },
});
mock.module("../lib/artifacts/transcription.js", {
  namedExports: {
    transcribeAudio: async () => ({ error: "not configured", provider: "auto", hint: "wire it up" }),
    isTranscribeErr: (r: unknown) => (r as { error?: string }).error !== undefined,
  },
});
mock.module("../lib/tools/emit-visual.js", {
  namedExports: { validateVisualArtifact: () => S.emitVisualResult },
});
mock.module("../lib/tools/image-search.js", {
  namedExports: { imageSearch: async () => S.imageSearchResult },
});

// node:fs/promises - registry statically imports mkdir + writeFile.
mock.module("node:fs/promises", {
  namedExports: {
    mkdir: async (p: string) => { S.mkdirCalls.push(p); },
    writeFile: async (p: string, bytes: Buffer) => { S.writeFileCalls.push({ path: p, bytes }); },
  },
});

// Synthesizer modules - loaded via dynamic import() inside dispatch.
mock.module("../lib/synthesizer/discovery.js", {
  namedExports: {
    enumeratePalette: async () => {
      if (S.paletteThrows) throw new Error("palette boom");
      return { counts: { nodes: 3 }, items: ["a"] };
    },
    formatPaletteForPrompt: (_snap: unknown) => "FORMATTED-PALETTE",
  },
});
mock.module("../lib/synthesizer/draft.js", {
  namedExports: {
    saveWorkflowCandidate: async () => {
      if (S.saveWorkflowThrows) throw new Error("draft boom");
      return { candidate_id: "cand-1", approval_id: "appr-1" };
    },
  },
});
mock.module("../lib/synthesizer/mock.js", {
  namedExports: {
    mockExecuteWorkflow: async () => {
      if (S.mockExecuteThrows) throw new Error("mock boom");
      return { ok: true, steps: 2 };
    },
  },
});
mock.module("../lib/synthesizer/gaps.js", {
  namedExports: {
    submitGap: async () => {
      if (S.submitGapThrows) throw new Error("gap boom");
      return { gap_id: "gap-1" };
    },
  },
});
mock.module("../lib/synthesizer/project-draft.js", {
  namedExports: {
    saveProjectCandidate: async () => {
      if (S.saveProjectThrows) throw new Error("project boom");
      return { candidate_id: "pcand-1", approval_id: "pappr-1" };
    },
  },
});

// ─── globalThis.fetch (telegram) ──────────────────────────────────────────────

const REAL_FETCH = globalThis.fetch;
function installFetch(): void {
  (globalThis as unknown as { fetch: unknown }).fetch = async (url: string, init?: { body?: string }) => {
    S.fetchCalls.push({ url, body: init?.body ?? "" });
    if (S.fetchThrows) throw new Error("network boom");
    return {
      status: S.fetchStatus,
      json: async () => S.fetchResponse,
    };
  };
}
function restoreFetch(): void {
  (globalThis as unknown as { fetch: unknown }).fetch = REAL_FETCH;
}

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type RegistryModule = typeof import("../lib/tools/registry.js");
async function load(): Promise<RegistryModule> {
  return import(`../lib/tools/registry.js?t=${Date.now()}-${Math.random()}`) as Promise<RegistryModule>;
}

const CTX = (over: Record<string, unknown> = {}): import("../lib/tools/registry.js").ToolContext => ({
  assistantId: "asst-1",
  workspaceDir: "/workspace",
  subtaskId: "__dag__", // DAG path by default (see reset()); override for off-DAG / stale-subtask cases
  ...over,
} as import("../lib/tools/registry.js").ToolContext);

// Grant a tool through the permission gate.
function grant(name: string): void {
  S.perms[name] = true;
}

// ════════════════════════════════════════════════════════════════════════════
// TOOL_DEFINITIONS export
// ════════════════════════════════════════════════════════════════════════════

test("TOOL_DEFINITIONS - canonical table exposes function-typed entries", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.TOOL_DEFINITIONS.code_execute.type, "function");
  assert.equal(mod.TOOL_DEFINITIONS.code_execute.function.name, "code_execute");
  assert.ok(mod.TOOL_DEFINITIONS.web_fetch.function.description.length > 0);
  // a sampling of the breadth
  assert.ok(mod.TOOL_DEFINITIONS.image_search);
  assert.ok(mod.TOOL_DEFINITIONS.emit_visual);
});

// ════════════════════════════════════════════════════════════════════════════
// getToolDefinitions
// ════════════════════════════════════════════════════════════════════════════

test("getToolDefinitions - maps granted+enabled rows to definitions, drops unknown names", async () => {
  reset();
  grant("code_execute");
  grant("file_read");
  // Inject a granted name that has no definition in the table → filtered out.
  S.perms["nonexistent_tool"] = true;
  const mod = await load();
  const defs = await mod.getToolDefinitions("asst-1");
  const names = defs.map((d) => d.function.name).sort();
  assert.deepEqual(names, ["code_execute", "file_read"]);
});

test("getToolDefinitions - no grants returns empty array", async () => {
  reset();
  const mod = await load();
  const defs = await mod.getToolDefinitions("asst-1");
  assert.deepEqual(defs, []);
});

// ════════════════════════════════════════════════════════════════════════════
// executeTool - permission gate
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - permission denied logs a failed tool_execution and returns error", async () => {
  reset();
  // no grant
  const mod = await load();
  const out = await mod.executeTool("code_execute", { language: "python", code: "x" }, CTX({ taskId: "task-1" }));
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /Permission denied/);
  assert.equal(typeof out.duration_ms, "number");
  // a failed tool_execution was logged
  assert.equal(S.toolExecInserts.length, 1);
  assert.equal(S.toolExecInserts[0].status, "failed");
  assert.equal(S.toolExecInserts[0].error, "Permission denied");
  // delegated code-execute never ran (no INSERT artifacts etc.)
});

test("executeTool - permission row present but allowed=false is denied", async () => {
  reset();
  S.perms["file_read"] = false;
  const mod = await load();
  const out = await mod.executeTool("file_read", { path: "a" }, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /Permission denied/);
});

test("executeTool - bypassPermissions skips the gate entirely", async () => {
  reset();
  const mod = await load();
  const out = await mod.executeTool("file_read", { path: "a" }, CTX({ bypassPermissions: true }));
  assert.equal(out.success, true);
  assert.equal(out.result, "file body");
  // no permission SELECT issued
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT tp.allowed")), false);
});

test("executeTool - resolveSubtaskId resolves a real subtask, logs completed execution", async () => {
  reset();
  grant("file_read");
  S.subtaskIds = ["sub-real"];
  const mod = await load();
  const out = await mod.executeTool("file_read", { path: "a" }, CTX({ subtaskId: "sub-real", taskId: "t-1" }));
  assert.equal(out.success, true);
  // completed log with output
  const exec = S.toolExecInserts.find((e) => e.toolName === "file_read");
  assert.ok(exec);
  assert.equal(exec!.status, "completed");
  assert.equal(exec!.output, "file body");
});

test("executeTool - stale subtaskId resolves to NULL (soft-fail) but execution still logged", async () => {
  reset();
  grant("file_list");
  S.subtaskIds = []; // "sub-stale" not present → resolved to null
  const mod = await load();
  const out = await mod.executeTool("file_list", {}, CTX({ subtaskId: "sub-stale" }));
  assert.equal(out.success, true);
  // the logging INSERT carried a null subtask_id (params[0])
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO tool_executions") && norm(c.sql).includes("output, error"));
  assert.ok(ins);
  assert.equal(ins!.params[0], null);
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - simple passthrough tools
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - code_execute passthrough", async () => {
  reset();
  grant("code_execute");
  S.codeExecuteResult = { success: true, result: "42" };
  const mod = await load();
  const out = await mod.executeTool("code_execute", { language: "python", code: "print(42)" }, CTX());
  assert.equal(out.result, "42");
  assert.equal(out.success, true);
});

test("executeTool - file_write passthrough", async () => {
  reset();
  grant("file_write");
  const mod = await load();
  const out = await mod.executeTool("file_write", { path: "x", content: "y" }, CTX());
  assert.equal(out.result, "written");
});

test("executeTool - web_fetch + web_search passthrough", async () => {
  reset();
  grant("web_fetch");
  grant("web_search");
  const mod = await load();
  const f = await mod.executeTool("web_fetch", { url: "https://x", source: "user_provided" }, CTX());
  const w = await mod.executeTool("web_search", { query: "q" }, CTX());
  assert.equal(f.result, "fetched");
  assert.equal(w.result, "results");
});

test("executeTool - image_search maps success", async () => {
  reset();
  grant("image_search");
  S.imageSearchResult = { success: true, result: "imgs" };
  const mod = await load();
  const ok = await mod.executeTool("image_search", { query: "panda" }, CTX());
  assert.equal(ok.success, true);
  assert.equal(ok.result, "imgs");
});

test("executeTool - image_search failure surfaces result as error", async () => {
  reset();
  grant("image_search");
  S.imageSearchResult = { success: false, result: "searx down" };
  const mod = await load();
  const bad = await mod.executeTool("image_search", { query: "panda" }, CTX());
  assert.equal(bad.success, false);
  assert.equal(bad.error, "searx down");
});

test("executeTool - emit_visual returns validator status", async () => {
  reset();
  grant("emit_visual");
  S.emitVisualResult = { success: false, result: "parse_error" };
  const mod = await load();
  const out = await mod.executeTool("emit_visual", { format: "svg", content: "<svg>" }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.result, "parse_error");
});

test("executeTool - unknown tool returns 'Unknown tool' error", async () => {
  reset();
  grant("totally_made_up");
  const mod = await load();
  const out = await mod.executeTool("totally_made_up", {}, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /Unknown tool: totally_made_up/);
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - calendar / context / email string-result branches
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - calendar success (no Error prefix) maps to success:true", async () => {
  reset();
  grant("calendar_list_events");
  S.calendarResult = "3 events";
  const mod = await load();
  const out = await mod.executeTool("calendar_list_events", { date: "2026-05-01" }, CTX());
  assert.equal(out.success, true);
  assert.equal(out.result, "3 events");
  assert.equal(out.error, undefined);
  assert.equal(S.calendarCalls[0].name, "calendar_list_events");
});

test("executeTool - calendar 'Error:' prefix maps to failure", async () => {
  reset();
  grant("calendar_create_event");
  S.calendarResult = "Error: token expired";
  const mod = await load();
  const out = await mod.executeTool("calendar_create_event", { summary: "s", start: "a", end: "b" }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "Error: token expired");
});

test("executeTool - calendar 'Calendar error:' prefix maps to failure", async () => {
  reset();
  grant("calendar_delete_event");
  S.calendarResult = "Calendar error: nope";
  const mod = await load();
  const out = await mod.executeTool("calendar_delete_event", { event_id: "e" }, CTX());
  assert.equal(out.success, false);
});

test("executeTool - get_current_datetime via context", async () => {
  reset();
  grant("get_current_datetime");
  S.contextResult = { success: true, result: "now" };
  const mod = await load();
  const out = await mod.executeTool("get_current_datetime", { timezone: "UTC" }, CTX());
  assert.equal(out.result, "now");
  assert.equal(S.contextCalls[0].name, "get_current_datetime");
});

test("executeTool - email success vs 'Email error:' prefix", async () => {
  reset();
  grant("email_list_unread");
  grant("email_send");
  const mod = await load();
  S.emailResult = "5 unread";
  const ok = await mod.executeTool("email_list_unread", {}, CTX());
  assert.equal(ok.success, true);
  S.emailResult = "Email error: smtp down";
  const bad = await mod.executeTool("email_send", { to: "a", subject: "s", body: "b" }, CTX());
  assert.equal(bad.success, false);
  assert.equal(bad.error, "Email error: smtp down");
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - skill_load / skill_resource / recall_search (JSON-wrapped)
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - skill_load success wraps result as JSON, privacy=required → private mode", async () => {
  reset();
  grant("skill_load");
  S.skillLoadResult = { success: true };
  const mod = await load();
  const out = await mod.executeTool("skill_load", { name: "x" }, CTX({ privacy: "required", conversationId: "c1" }));
  assert.equal(out.success, true);
  assert.deepEqual(JSON.parse(out.result), { success: true });
});

test("executeTool - skill_load failure surfaces default error message", async () => {
  reset();
  grant("skill_load");
  S.skillLoadResult = { success: false };
  const mod = await load();
  const out = await mod.executeTool("skill_load", { name: "x" }, CTX({ privacy: "preferred" }));
  assert.equal(out.success, false);
  assert.equal(out.error, "skill_load failed");
});

test("executeTool - skill_resource failure uses explicit error", async () => {
  reset();
  grant("skill_resource");
  S.skillResourceResult = { success: false, error: "bad path" };
  const mod = await load();
  const out = await mod.executeTool("skill_resource", { name: "x", path: "p" }, CTX());
  assert.equal(out.error, "bad path");
});

test("executeTool - recall_search success wraps JSON", async () => {
  reset();
  grant("recall_search");
  S.recallResult = { success: true };
  const mod = await load();
  const out = await mod.executeTool("recall_search", { query: "q" }, CTX({ conversationId: "c" }));
  assert.equal(out.success, true);
  assert.deepEqual(JSON.parse(out.result), { success: true });
});

test("executeTool - recall_search failure default message", async () => {
  reset();
  grant("recall_search");
  S.recallResult = { success: false };
  const mod = await load();
  const out = await mod.executeTool("recall_search", { query: "q" }, CTX());
  assert.equal(out.error, "recall_search failed");
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - memory_search (facts + tasks + scopes)
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - memory_search all scope joins facts + task details", async () => {
  reset();
  grant("memory_search");
  S.facts = [{ subject: "Alex", predicate: "likes", object: "coffee" }];
  S.taskHits = [{ id: "task-9" }];
  S.taskRows["task-9"] = { input_message: "build a thing", result: "built it" };
  const mod = await load();
  const out = await mod.executeTool("memory_search", { query: "coffee" }, CTX());
  assert.equal(out.success, true);
  assert.match(out.result, /## Facts/);
  assert.match(out.result, /Alex likes coffee/);
  assert.match(out.result, /## Past Tasks/);
  assert.match(out.result, /build a thing/);
});

test("executeTool - memory_search facts scope skips task query", async () => {
  reset();
  grant("memory_search");
  S.facts = [{ subject: "A", predicate: "is", object: "B" }];
  const mod = await load();
  const out = await mod.executeTool("memory_search", { query: "x", scope: "facts" }, CTX());
  assert.match(out.result, /## Facts/);
  assert.equal(out.result.includes("## Past Tasks"), false);
  // no tasks-table lookup happened
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT input_message, result FROM tasks")), false);
});

test("executeTool - memory_search tasks scope with no hits → 'No relevant results found.'", async () => {
  reset();
  grant("memory_search");
  S.taskHits = [];
  const mod = await load();
  const out = await mod.executeTool("memory_search", { query: "x", scope: "tasks" }, CTX());
  assert.equal(out.result, "No relevant results found.");
});

test("executeTool - memory_search empty everything → default message", async () => {
  reset();
  grant("memory_search");
  const mod = await load();
  const out = await mod.executeTool("memory_search", {}, CTX());
  assert.equal(out.result, "No relevant results found.");
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - image_generate
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - image_generate empty prompt → error", async () => {
  reset();
  grant("image_generate");
  const mod = await load();
  const out = await mod.executeTool("image_generate", { prompt: "   " }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "prompt is required");
});

test("executeTool - image_generate persists file + artifact when conversation present", async () => {
  reset();
  grant("image_generate");
  S.insertedIds = ["file-77", "art-88"];
  const mod = await load();
  const out = await mod.executeTool(
    "image_generate",
    { prompt: "a red panda", model: "gemini", size: "1792x1024" },
    CTX({ conversationId: "conv-1" }),
  );
  assert.equal(out.success, true);
  const payload = JSON.parse(out.result) as { file_id: string; artifact_id: string | null; provider: string; note: string };
  assert.equal(payload.file_id, "file-77");
  assert.equal(payload.artifact_id, "art-88");
  assert.equal(payload.provider, "gemini");
  assert.match(payload.note, /opened in Canvas/);
  // file was written + dir made
  assert.equal(S.mkdirCalls.length, 1);
  assert.equal(S.writeFileCalls.length, 1);
});

test("executeTool - image_generate without conversation skips artifact", async () => {
  reset();
  grant("image_generate");
  const mod = await load();
  const out = await mod.executeTool("image_generate", { prompt: "cat" }, CTX());
  const payload = JSON.parse(out.result) as { artifact_id: string | null; note: string };
  assert.equal(payload.artifact_id, null);
  assert.match(payload.note, /not attached as an artifact/);
  // no INSERT INTO artifacts issued
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO artifacts (")), false);
});

test("executeTool - image_generate ImageProviderError maps to 'provider: message'", async () => {
  reset();
  grant("image_generate");
  S.generateImageThrows = "provider";
  const mod = await load();
  const out = await mod.executeTool("image_generate", { prompt: "x" }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "openai: no key");
});

test("executeTool - image_generate generic error message", async () => {
  reset();
  grant("image_generate");
  S.generateImageThrows = "generic";
  const mod = await load();
  const out = await mod.executeTool("image_generate", { prompt: "x" }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "boom generate");
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - doc_create / sheet_create
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - doc_create requires conversation context", async () => {
  reset();
  grant("doc_create");
  const mod = await load();
  const out = await mod.executeTool("doc_create", { title: "T" }, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /requires a conversation context/);
});

test("executeTool - doc_create success with title + content", async () => {
  reset();
  grant("doc_create");
  S.insertedIds = ["x", "doc-id"];
  const mod = await load();
  const out = await mod.executeTool("doc_create", { title: "My Doc", content: "<p>hi</p>" }, CTX({ conversationId: "c" }));
  const payload = JSON.parse(out.result) as { artifact_id: string; title: string };
  assert.equal(payload.artifact_id, "doc-id");
  assert.equal(payload.title, "My Doc");
});

test("executeTool - doc_create defaults the title when blank", async () => {
  reset();
  grant("doc_create");
  S.insertedIds = ["x", "doc-id"];
  const mod = await load();
  const out = await mod.executeTool("doc_create", { title: "   " }, CTX({ conversationId: "c" }));
  const payload = JSON.parse(out.result) as { title: string };
  assert.equal(payload.title, "Untitled Document");
});

test("executeTool - sheet_create requires conversation context", async () => {
  reset();
  grant("sheet_create");
  const mod = await load();
  const out = await mod.executeTool("sheet_create", {}, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /requires a conversation context/);
});

test("executeTool - sheet_create with cols + ragged rows pads to col count", async () => {
  reset();
  grant("sheet_create");
  S.insertedIds = ["x", "sheet-id"];
  const mod = await load();
  const out = await mod.executeTool(
    "sheet_create",
    { title: "Budget", cols: ["A", "B", "C"], rows: [["1"], ["2", "3", "4"], "notarow"] },
    CTX({ conversationId: "c" }),
  );
  const payload = JSON.parse(out.result) as { artifact_id: string; rows: number; cols: number };
  assert.equal(payload.artifact_id, "sheet-id");
  assert.equal(payload.cols, 3);
  assert.equal(payload.rows, 3);
  // The structured_data param had every row padded to 3 cells.
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO artifacts ("));
  const structured = JSON.parse(ins!.params[2] as string) as { cols: string[]; rows: string[][] };
  assert.deepEqual(structured.rows[0], ["1", "", ""]);
  assert.deepEqual(structured.rows[2], ["", "", ""]); // non-array row → empty padded
});

test("executeTool - sheet_create defaults cols + rows when omitted", async () => {
  reset();
  grant("sheet_create");
  S.insertedIds = ["x", "sheet-id"];
  const mod = await load();
  const out = await mod.executeTool("sheet_create", {}, CTX({ conversationId: "c" }));
  const payload = JSON.parse(out.result) as { rows: number; cols: number };
  assert.equal(payload.cols, 4);
  assert.equal(payload.rows, 8);
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - transcribe_audio
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - transcribe_audio missing file_id → error", async () => {
  reset();
  grant("transcribe_audio");
  const mod = await load();
  const out = await mod.executeTool("transcribe_audio", {}, CTX());
  assert.equal(out.error, "file_id is required");
});

test("executeTool - transcribe_audio file not found → error", async () => {
  reset();
  grant("transcribe_audio");
  S.fileRow = null;
  const mod = await load();
  const out = await mod.executeTool("transcribe_audio", { file_id: "f" }, CTX());
  assert.equal(out.error, "file not found");
});

test("executeTool - transcribe_audio non-audio mime → error", async () => {
  reset();
  grant("transcribe_audio");
  S.fileRow = { storage_path: "files/x.txt", mime_type: "text/plain" };
  const mod = await load();
  const out = await mod.executeTool("transcribe_audio", { file_id: "f" }, CTX());
  assert.match(out.error ?? "", /expected audio/);
});

test("executeTool - transcribe_audio not-configured provider returns err+hint", async () => {
  reset();
  grant("transcribe_audio");
  S.fileRow = { storage_path: "files/a.mp3", mime_type: "audio/mpeg" };
  const mod = await load();
  const out = await mod.executeTool("transcribe_audio", { file_id: "f", language: "en-US" }, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /not configured - wire it up/);
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - telegram_send_message
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - telegram missing chat_id → error", async () => {
  reset();
  grant("telegram_send_message");
  const mod = await load();
  const out = await mod.executeTool("telegram_send_message", { text: "hi" }, CTX());
  assert.equal(out.error, "chat_id is required");
});

test("executeTool - telegram missing text → error", async () => {
  reset();
  grant("telegram_send_message");
  const mod = await load();
  const out = await mod.executeTool("telegram_send_message", { chat_id: "123" }, CTX());
  assert.equal(out.error, "text is required");
});

test("executeTool - telegram missing token → error", async () => {
  reset();
  grant("telegram_send_message");
  delete process.env.TELEGRAM_BOT_TOKEN;
  const mod = await load();
  const out = await mod.executeTool("telegram_send_message", { chat_id: "123", text: "hi" }, CTX());
  assert.equal(out.error, "TELEGRAM_BOT_TOKEN not configured");
});

test("executeTool - telegram success returns message_id, omits parse_mode 'none'", async () => {
  reset();
  grant("telegram_send_message");
  process.env.TELEGRAM_BOT_TOKEN = "tok";
  S.fetchResponse = { ok: true, result: { message_id: 555 } };
  installFetch();
  try {
    const mod = await load();
    const out = await mod.executeTool(
      "telegram_send_message",
      { chat_id: 123, text: "hello", parse_mode: "none" },
      CTX(),
    );
    assert.equal(out.success, true);
    const payload = JSON.parse(out.result) as { message_id: number; sent: boolean };
    assert.equal(payload.message_id, 555);
    assert.equal(payload.sent, true);
    // chat_id coerced from number, parse_mode 'none' not sent
    const body = JSON.parse(S.fetchCalls[0].body) as Record<string, unknown>;
    assert.equal(body.chat_id, "123");
    assert.equal("parse_mode" in body, false);
  } finally {
    restoreFetch();
    delete process.env.TELEGRAM_BOT_TOKEN;
  }
});

test("executeTool - telegram includes parse_mode when set to HTML", async () => {
  reset();
  grant("telegram_send_message");
  process.env.TELEGRAM_BOT_TOKEN = "tok";
  S.fetchResponse = { ok: true, result: { message_id: 1 } };
  installFetch();
  try {
    const mod = await load();
    await mod.executeTool("telegram_send_message", { chat_id: "1", text: "x", parse_mode: "HTML" }, CTX());
    const body = JSON.parse(S.fetchCalls[0].body) as Record<string, unknown>;
    assert.equal(body.parse_mode, "HTML");
  } finally {
    restoreFetch();
    delete process.env.TELEGRAM_BOT_TOKEN;
  }
});

test("executeTool - telegram API !ok returns description", async () => {
  reset();
  grant("telegram_send_message");
  process.env.TELEGRAM_BOT_TOKEN = "tok";
  S.fetchResponse = { ok: false, description: "chat not found" };
  installFetch();
  try {
    const mod = await load();
    const out = await mod.executeTool("telegram_send_message", { chat_id: "1", text: "x" }, CTX());
    assert.equal(out.success, false);
    assert.equal(out.error, "chat not found");
  } finally {
    restoreFetch();
    delete process.env.TELEGRAM_BOT_TOKEN;
  }
});

test("executeTool - telegram fetch throws → caught error", async () => {
  reset();
  grant("telegram_send_message");
  process.env.TELEGRAM_BOT_TOKEN = "tok";
  S.fetchThrows = true;
  installFetch();
  try {
    const mod = await load();
    const out = await mod.executeTool("telegram_send_message", { chat_id: "1", text: "x" }, CTX());
    assert.equal(out.success, false);
    assert.equal(out.error, "network boom");
  } finally {
    restoreFetch();
    delete process.env.TELEGRAM_BOT_TOKEN;
  }
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - postgres_query guardrails
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - postgres_query empty query → error", async () => {
  reset();
  grant("postgres_query");
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "  " }, CTX());
  assert.equal(out.error, "query is required");
});

test("executeTool - postgres_query multiple statements rejected", async () => {
  reset();
  grant("postgres_query");
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "SELECT 1; SELECT 2" }, CTX());
  assert.equal(out.error, "Multiple statements not allowed");
});

test("executeTool - postgres_query non-SELECT rejected", async () => {
  reset();
  grant("postgres_query");
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "SHOW TABLES" }, CTX());
  assert.match(out.error ?? "", /Only SELECT \/ WITH \/ EXPLAIN/);
});

test("executeTool - postgres_query mutating keyword rejected", async () => {
  reset();
  grant("postgres_query");
  // Runs on the DAG path by default (see reset()/CTX), so the gate stands down
  // and this exercises postgres_query's OWN mutating-keyword guard.
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "SELECT 1 FROM t WHERE x IN (DELETE FROM y)" }, CTX());
  assert.match(out.error ?? "", /Mutating keyword detected/);
});

test("executeTool - postgres_query success wraps LIMIT + returns rows/columns", async () => {
  reset();
  grant("postgres_query");
  S.pgRows = [{ a: 1 }];
  S.pgFields = [{ name: "a" }];
  S.pgRowCount = 1;
  const mod = await load();
  // include marker so our db fake recognizes the wrapped passthrough query
  const out = await mod.executeTool("postgres_query", { query: "SELECT a FROM __PGMARK__", limit: 5 }, CTX());
  assert.equal(out.success, true);
  const payload = JSON.parse(out.result) as { rowCount: number; columns: string[]; rows: unknown[] };
  assert.equal(payload.rowCount, 1);
  assert.deepEqual(payload.columns, ["a"]);
  // LIMIT 5 was appended (no existing LIMIT)
  const passthrough = S.sqlCalls.find((c) => c.sql.includes("__PGMARK__"));
  assert.match(passthrough!.sql, /LIMIT 5$/);
});

test("executeTool - postgres_query keeps caller LIMIT, falls back rowCount to rows.length", async () => {
  reset();
  grant("postgres_query");
  S.pgRows = [{ a: 1 }, { a: 2 }];
  S.pgRowCount = null; // → rows.length fallback
  S.pgFields = undefined; // → [] columns
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "SELECT a FROM __PGMARK__ LIMIT 2" }, CTX());
  const payload = JSON.parse(out.result) as { rowCount: number; columns: string[] };
  assert.equal(payload.rowCount, 2);
  assert.deepEqual(payload.columns, []);
  const passthrough = S.sqlCalls.find((c) => c.sql.includes("__PGMARK__"));
  // no extra LIMIT appended
  assert.equal((passthrough!.sql.match(/LIMIT/g) ?? []).length, 1);
});

test("executeTool - postgres_query db throw is caught", async () => {
  reset();
  grant("postgres_query");
  S.pgThrows = true;
  const mod = await load();
  const out = await mod.executeTool("postgres_query", { query: "SELECT a FROM __PGMARK__" }, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "pg boom");
});

// ════════════════════════════════════════════════════════════════════════════
// dispatch - synthesizer tools (dynamic imports)
// ════════════════════════════════════════════════════════════════════════════

test("executeTool - synthesizer_enumerate_palette success", async () => {
  reset();
  grant("synthesizer_enumerate_palette");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_enumerate_palette", {}, CTX());
  assert.equal(out.success, true);
  const payload = JSON.parse(out.result) as { formatted: string; counts: { nodes: number } };
  assert.equal(payload.formatted, "FORMATTED-PALETTE");
  assert.equal(payload.counts.nodes, 3);
});

test("executeTool - synthesizer_enumerate_palette error is caught", async () => {
  reset();
  grant("synthesizer_enumerate_palette");
  S.paletteThrows = true;
  const mod = await load();
  const out = await mod.executeTool("synthesizer_enumerate_palette", {}, CTX());
  assert.equal(out.success, false);
  assert.equal(out.error, "palette boom");
});

test("executeTool - synthesizer_draft_workflow missing required fields", async () => {
  reset();
  grant("synthesizer_draft_workflow");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_draft_workflow", { summary: "s" }, CTX());
  assert.match(out.error ?? "", /requires source_prompt, summary, proposed_name, proposed_slug/);
});

test("executeTool - synthesizer_draft_workflow missing nodes/edges arrays", async () => {
  reset();
  grant("synthesizer_draft_workflow");
  const mod = await load();
  const out = await mod.executeTool(
    "synthesizer_draft_workflow",
    { source_prompt: "p", summary: "s", proposed_name: "n", proposed_slug: "sl" },
    CTX(),
  );
  assert.match(out.error ?? "", /requires nodes\[\] and edges\[\]/);
});

test("executeTool - synthesizer_draft_workflow success returns candidate id", async () => {
  reset();
  grant("synthesizer_draft_workflow");
  const mod = await load();
  const out = await mod.executeTool(
    "synthesizer_draft_workflow",
    { source_prompt: "p", summary: "s", proposed_name: "n", proposed_slug: "sl", nodes: [], edges: [] },
    CTX(),
  );
  assert.equal(out.success, true);
  const payload = JSON.parse(out.result) as { candidate_id: string; approval_id: string };
  assert.equal(payload.candidate_id, "cand-1");
  assert.equal(payload.approval_id, "appr-1");
});

test("executeTool - synthesizer_draft_workflow save error caught", async () => {
  reset();
  grant("synthesizer_draft_workflow");
  S.saveWorkflowThrows = true;
  const mod = await load();
  const out = await mod.executeTool(
    "synthesizer_draft_workflow",
    { source_prompt: "p", summary: "s", proposed_name: "n", proposed_slug: "sl", nodes: [], edges: [] },
    CTX(),
  );
  assert.equal(out.error, "draft boom");
});

test("executeTool - synthesizer_mock_execute missing arrays", async () => {
  reset();
  grant("synthesizer_mock_execute");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_mock_execute", { nodes: "x" }, CTX());
  assert.match(out.error ?? "", /requires nodes\[\] and edges\[\]/);
});

test("executeTool - synthesizer_mock_execute success", async () => {
  reset();
  grant("synthesizer_mock_execute");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_mock_execute", { nodes: [], edges: [] }, CTX());
  assert.equal(out.success, true);
  assert.deepEqual(JSON.parse(out.result), { ok: true, steps: 2 });
});

test("executeTool - synthesizer_mock_execute error caught", async () => {
  reset();
  grant("synthesizer_mock_execute");
  S.mockExecuteThrows = true;
  const mod = await load();
  const out = await mod.executeTool("synthesizer_mock_execute", { nodes: [], edges: [] }, CTX());
  assert.equal(out.error, "mock boom");
});

test("executeTool - synthesizer_submit_gap missing description", async () => {
  reset();
  grant("synthesizer_submit_gap");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_submit_gap", {}, CTX());
  assert.match(out.error ?? "", /requires description/);
});

test("executeTool - synthesizer_submit_gap invalid desired_kind", async () => {
  reset();
  grant("synthesizer_submit_gap");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_submit_gap", { description: "d", desired_kind: "banana" }, CTX());
  assert.match(out.error ?? "", /desired_kind must be one of/);
});

test("executeTool - synthesizer_submit_gap success (default kind skill)", async () => {
  reset();
  grant("synthesizer_submit_gap");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_submit_gap", { description: "need a thing" }, CTX());
  assert.equal(out.success, true);
  assert.deepEqual(JSON.parse(out.result), { gap_id: "gap-1" });
});

test("executeTool - synthesizer_submit_gap error caught", async () => {
  reset();
  grant("synthesizer_submit_gap");
  S.submitGapThrows = true;
  const mod = await load();
  const out = await mod.executeTool("synthesizer_submit_gap", { description: "d", desired_kind: "tool" }, CTX());
  assert.equal(out.error, "gap boom");
});

test("executeTool - synthesizer_draft_project missing required fields", async () => {
  reset();
  grant("synthesizer_draft_project");
  const mod = await load();
  const out = await mod.executeTool("synthesizer_draft_project", { summary: "s" }, CTX());
  assert.match(out.error ?? "", /requires source_prompt, summary, proposed_name, proposed_slug/);
});

test("executeTool - synthesizer_draft_project success", async () => {
  reset();
  grant("synthesizer_draft_project");
  const mod = await load();
  const out = await mod.executeTool(
    "synthesizer_draft_project",
    { source_prompt: "p", summary: "s", proposed_name: "n", proposed_slug: "sl" },
    CTX(),
  );
  assert.equal(out.success, true);
  const payload = JSON.parse(out.result) as { candidate_id: string; approval_id: string };
  assert.equal(payload.candidate_id, "pcand-1");
  assert.equal(payload.approval_id, "pappr-1");
});

test("executeTool - synthesizer_draft_project save error caught", async () => {
  reset();
  grant("synthesizer_draft_project");
  S.saveProjectThrows = true;
  const mod = await load();
  const out = await mod.executeTool(
    "synthesizer_draft_project",
    { source_prompt: "p", summary: "s", proposed_name: "n", proposed_slug: "sl" },
    CTX(),
  );
  assert.equal(out.error, "project boom");
});

// ════════════════════════════════════════════════════════════════════════════
// Widgets - widget-backed tools (Migration 105)
// ════════════════════════════════════════════════════════════════════════════

test("getToolDefinitions - synthesizes a definition for a widget-backed tool", async () => {
  reset();
  grant("widget_counter");
  S.handlers["widget_counter"] = "widget:counter";
  S.descriptions["widget_counter"] = "Counter widget";
  S.configs["widget_counter"] = {
    inputs: { type: "object", properties: { delta: { type: "number" } }, required: ["delta"] },
  };
  const mod = await load();
  const defs = await mod.getToolDefinitions("asst-1");
  const def = defs.find((d) => d.function.name === "widget_counter");
  assert.ok(def, "widget tool should be present despite not being in TOOL_DEFINITIONS");
  assert.equal(def.function.description, "Counter widget");
  assert.deepEqual(def.function.parameters, {
    type: "object",
    properties: { delta: { type: "number" } },
    required: ["delta"],
  });
});

test("getToolDefinitions - widget tool with empty config falls back to an empty object schema", async () => {
  reset();
  grant("widget_blank");
  S.handlers["widget_blank"] = "widget:blank";
  const mod = await load();
  const defs = await mod.getToolDefinitions("asst-1");
  const def = defs.find((d) => d.function.name === "widget_blank");
  assert.ok(def);
  assert.deepEqual(def.function.parameters, { type: "object", properties: {} });
});

test("executeTool - routes a widget-backed tool to invokeWidget and persists state", async () => {
  reset();
  grant("widget_counter");
  S.handlers["widget_counter"] = "widget:counter";
  S.widgets["counter"] = {
    id: "w-1",
    state: {},
    manifest: { tier: "A", inputs: { type: "object", properties: { delta: { type: "number" } }, required: ["delta"] } },
    enabled: true,
  };
  const mod = await load();
  const out = await mod.executeTool("widget_counter", { delta: 5 }, CTX());
  assert.equal(out.success, true);
  assert.match(out.result, /state updated/);
  // It must NOT have fallen through to the static dispatch switch.
  assert.doesNotMatch(out.error ?? "", /Unknown tool/);
  // The widget state UPDATE was issued.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE widgets SET state")));
});

test("executeTool - widget invoke rejects when a required input is missing", async () => {
  reset();
  grant("widget_counter");
  S.handlers["widget_counter"] = "widget:counter";
  S.widgets["counter"] = {
    id: "w-1",
    state: {},
    manifest: { tier: "A", inputs: { type: "object", properties: { delta: { type: "number" } }, required: ["delta"] } },
    enabled: true,
  };
  const mod = await load();
  const out = await mod.executeTool("widget_counter", {}, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /Missing required input: delta/);
});

test("executeTool - widget invoke fails clearly for a disabled widget", async () => {
  reset();
  grant("widget_off");
  S.handlers["widget_off"] = "widget:off";
  S.widgets["off"] = {
    id: "w-2",
    state: {},
    manifest: { tier: "A", inputs: { type: "object", properties: {} } },
    enabled: false,
  };
  const mod = await load();
  const out = await mod.executeTool("widget_off", {}, CTX());
  assert.equal(out.success, false);
  assert.match(out.error ?? "", /disabled/);
});
