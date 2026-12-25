/**
 * Library tests for services/api/src/lib/autoskill/generator.ts.
 *
 * Not a route - there is no Express router. Mirrors the openrouter-refresh /
 * skills-lib harness: every I/O dependency is mocked BEFORE a cache-busting
 * dynamic import (the `?t=` suffix from wallets-routes.test.ts's startApp),
 * then the single export `generateSkillCandidate` is called directly and we
 * assert DB side-effects, the queue enqueue, and logger calls.
 *
 * MOCKED (all I/O):
 *   ../lib/db.js                     - SQL-matching in-memory fake
 *   ../lib/llm.js                    - chatCompletion returns a canned YAML body
 *   ../lib/queue.js                  - taskQueue.add (module-load `new Queue()`
 *                                      lives here, so it MUST be mocked or
 *                                      bullmq opens a Redis connection)
 *   ../lib/observability/logger.js   - logEvent (count + assert)
 *
 * REAL (kept for free coverage): the YAML field-extraction regex helpers
 * inside generateSkillCandidate are pure and exercised through every call.
 *
 * NOTE: generateSkillCandidate enqueues `test-skill` fire-and-forget
 * (`taskQueue.add(...).catch(() => {})`). The mocked `add` resolves
 * synchronously-ish on the microtask queue, so tests that assert the enqueue
 * await a microtask flush before reading the sink.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface PatternRow {
  id: string;
  task_ids: string[];
  task_count: number;
  pattern_description: string | null;
  status?: string;
}

interface TaskRow {
  id: string;
  input_message: string;
  output_message: string | null;
  result: string | null;
}

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface State {
  sqlCalls: SqlCall[];
  patterns: PatternRow[];
  tasks: TaskRow[];
  // slugs already present in the `skills` table
  existingSkillSlugs: string[];
  // slugs already present in the `skill_candidates` table
  existingCandidateSlugs: string[];
  // pattern_id → final status set by the last status UPDATE
  patternStatus: Record<string, string>;
  // inserted candidate rows (params captured)
  candidateInserts: SqlCall[];
  // generated candidate id returned by the INSERT ... RETURNING id
  candidateId: string;
  // LLM behavior
  llmContent: string;
  llmThrows: boolean;
  llmCalls: Array<{ messages: unknown; model: unknown; options: unknown }>;
  // make a specific INSERT throw (drives the outer catch path)
  throwOnCandidateInsert: boolean;
  logEvents: Array<{ level: string; component: string; message: string; metadata?: Record<string, unknown> }>;
  // queue enqueue sink
  queueAdds: Array<{ name: string; data: unknown }>;
  queueAddThrows: boolean;
}

const S: State = {
  sqlCalls: [],
  patterns: [],
  tasks: [],
  existingSkillSlugs: [],
  existingCandidateSlugs: [],
  patternStatus: {},
  candidateInserts: [],
  candidateId: "cand-1",
  llmContent: "",
  llmThrows: false,
  llmCalls: [],
  throwOnCandidateInsert: false,
  logEvents: [],
  queueAdds: [],
  queueAddThrows: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.patterns = [];
  S.tasks = [];
  S.existingSkillSlugs = [];
  S.existingCandidateSlugs = [];
  S.patternStatus = {};
  S.candidateInserts = [];
  S.candidateId = "cand-1";
  S.llmContent = "";
  S.llmThrows = false;
  S.llmCalls = [];
  S.throwOnCandidateInsert = false;
  S.logEvents = [];
  S.queueAdds = [];
  S.queueAddThrows = false;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// Capture the status from a `SET status = '<x>'` fragment.
function statusFrom(sql: string): string | null {
  const m = sql.match(/SET status = '([^']+)'/);
  return m ? m[1] : null;
}

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // 1. Load pattern
      if (s.startsWith("SELECT id, task_ids, task_count, pattern_description FROM prompt_patterns")) {
        const [id] = params as [string];
        const p = S.patterns.find((x) => x.id === id);
        return { rows: p ? [p] : [] };
      }

      // 2 / 5 / 7 / catch. status UPDATE on prompt_patterns
      if (s.startsWith("UPDATE prompt_patterns SET status =")) {
        const [id] = params as [string];
        const status = statusFrom(s);
        if (status) S.patternStatus[id] = status;
        return { rows: [] };
      }

      // Load associated tasks
      if (s.startsWith("SELECT id, input_message, output_message, result FROM tasks WHERE id = ANY")) {
        const [ids] = params as [string[]];
        const idSet = new Set(ids);
        return { rows: S.tasks.filter((t) => idSet.has(t.id)) };
      }

      // 5. slug collision - skills table single lookup
      if (s.startsWith("SELECT slug FROM skills WHERE slug = $1") && !s.includes("UNION")) {
        const [slug] = params as [string];
        return { rows: S.existingSkillSlugs.includes(slug) ? [{ slug }] : [] };
      }

      // 5. slug collision - skill_candidates table single lookup
      if (s.startsWith("SELECT slug FROM skill_candidates WHERE slug = $1")) {
        const [slug] = params as [string];
        return { rows: S.existingCandidateSlugs.includes(slug) ? [{ slug }] : [] };
      }

      // 5. slug collision - combined UNION probe for `${slug}-vN`
      if (s.includes("FROM skills WHERE slug = $1 UNION SELECT slug FROM skill_candidates")) {
        const [slug] = params as [string];
        const taken = S.existingSkillSlugs.includes(slug) || S.existingCandidateSlugs.includes(slug);
        return { rows: taken ? [{ slug }] : [] };
      }

      // 6. Insert candidate
      if (s.startsWith("INSERT INTO skill_candidates")) {
        if (S.throwOnCandidateInsert) throw new Error("insert boom");
        S.candidateInserts.push({ sql: s, params });
        return { rows: [{ id: S.candidateId }] };
      }

      return { rows: [] };
    },
  },
});

// ─── llm.js - chatCompletion fake ─────────────────────────────────────────────

interface LLMResponse {
  content: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  routing_reason: string;
  fallback_used: boolean;
  tool_call_count: number;
}

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: unknown, model: unknown, options: unknown): Promise<LLMResponse> => {
      S.llmCalls.push({ messages, model, options });
      if (S.llmThrows) throw new Error("llm boom");
      return {
        content: S.llmContent,
        model: "test-model",
        input_tokens: 1,
        output_tokens: 1,
        cost_usd: 0,
        routing_reason: "direct",
        fallback_used: false,
        tool_call_count: 0,
      };
    },
  },
});

// ─── queue.js - taskQueue fake (module-load-time `new Queue()` lives here) ─────

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      add: async (name: string, data: unknown): Promise<{ id: string; name: string }> => {
        if (S.queueAddThrows) throw new Error("queue add boom");
        S.queueAdds.push({ name, data });
        return { id: `job-${S.queueAdds.length}`, name };
      },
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
    ): Promise<void> => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type GeneratorModule = typeof import("../lib/autoskill/generator.js");
async function load(): Promise<GeneratorModule> {
  return import(`../lib/autoskill/generator.js?t=${Date.now()}-${Math.random()}`) as Promise<GeneratorModule>;
}

// Flush the fire-and-forget `taskQueue.add(...).catch()` microtask chain so a
// following assertion on S.queueAdds is deterministic.
async function flush(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const PATTERN_ID = "pat-1";

function pattern(over: Partial<PatternRow> = {}): PatternRow {
  return {
    id: PATTERN_ID,
    task_ids: ["task-1"],
    task_count: 1,
    pattern_description: "Recurring summarize pattern",
    ...over,
  };
}

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task-1",
    input_message: "Summarize this document",
    output_message: "Here is the summary",
    result: null,
    ...over,
  };
}

// A complete, well-formed YAML body (inline required_tools list).
function fullYaml(slug = "summarize-doc"): string {
  return [
    "name: Summarize Document",
    `slug: ${slug}`,
    "description: Summarizes a document into key points",
    "category: writing",
    "model_tier: balanced",
    "required_tools: [read, write]",
    "instructions: |",
    "  Read the document.",
    "  Produce a concise summary.",
    "examples:",
    "  - input: A long article",
    "    output: A short summary",
  ].join("\n");
}

// ════════════════════════════════════════════════════════════════════════════
// 1. Pattern not found → early return (no further queries)
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - pattern not found returns early, no status update", async () => {
  reset();
  const mod = await load();
  await mod.generateSkillCandidate("ghost");
  // only the initial SELECT was issued
  assert.equal(S.sqlCalls.length, 1);
  assert.ok(norm(S.sqlCalls[0].sql).startsWith("SELECT id, task_ids"));
  assert.equal(S.llmCalls.length, 0);
  assert.deepEqual(S.queueAdds, []);
});

// ════════════════════════════════════════════════════════════════════════════
// 2. No associated tasks → dismissed, no LLM call
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - no tasks dismisses the pattern", async () => {
  reset();
  S.patterns.push(pattern({ task_ids: ["nope"] }));
  // S.tasks empty → tasks.rows.length === 0
  const mod = await load();
  await mod.generateSkillCandidate(PATTERN_ID);
  // status went generating then dismissed
  assert.equal(S.patternStatus[PATTERN_ID], "dismissed");
  assert.equal(S.llmCalls.length, 0, "no LLM call when no tasks");
  assert.deepEqual(S.candidateInserts, []);
});

// ════════════════════════════════════════════════════════════════════════════
// 3. Happy path - full YAML → candidate inserted, pattern testing, enqueued
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - full YAML inserts candidate, marks testing, enqueues self-test", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = fullYaml("summarize-doc");
  S.candidateId = "cand-42";
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  // candidate inserted exactly once
  assert.equal(S.candidateInserts.length, 1);
  const p = S.candidateInserts[0].params;
  // VALUES ($1 pattern_id, $2 name, $3 slug, $4 description, $5 category,
  //         $6 instructions, $7 required_tools, $8 model_tier, $9 examples,
  //         $10 yaml_content)
  assert.equal(p[0], PATTERN_ID);
  assert.equal(p[1], "Summarize Document");
  assert.equal(p[2], "summarize-doc");
  assert.equal(p[3], "Summarizes a document into key points");
  assert.equal(p[4], "writing");
  assert.match(p[5] as string, /Read the document\./);
  assert.match(p[5] as string, /Produce a concise summary\./);
  assert.deepEqual(p[6], ["read", "write"]);
  assert.equal(p[7], "balanced");
  // NOTE: the source's example extractor uses /examples:\s*\n([\s\S]*?)$/m -
  // the lazy + multiline `$` captures only the FIRST line of the block, so a
  // conventional `input:` / `output:` pair on separate lines never matches
  // BOTH regexes → examplesJson stays []. See the same-line test below for the
  // push branch.
  const examples = JSON.parse(p[8] as string) as Array<{ input: string; output: string }>;
  assert.deepEqual(examples, []);
  assert.match(p[9] as string, /^name: Summarize Document/);

  // pattern ended in 'testing'
  assert.equal(S.patternStatus[PATTERN_ID], "testing");

  // info log emitted with candidate id
  const info = S.logEvents.find((e) => e.level === "info" && /Skill candidate generated/.test(e.message));
  assert.ok(info);
  assert.equal(info?.metadata?.candidate_id, "cand-42");
  assert.equal(info?.metadata?.slug, "summarize-doc");

  // self-test enqueued
  assert.equal(S.queueAdds.length, 1);
  assert.equal(S.queueAdds[0].name, "test-skill");
  assert.deepEqual(S.queueAdds[0].data, { candidateId: "cand-42" });

  // chatCompletion got the routing/options the source passes
  assert.equal(S.llmCalls.length, 1);
  const opts = S.llmCalls[0].options as { maxTokens: number; temperature: number; routingContext: { context: string } };
  assert.equal(opts.maxTokens, 2048);
  assert.equal(opts.temperature, 0.3);
  assert.equal(opts.routingContext.context, "skill-generation");
});

// ════════════════════════════════════════════════════════════════════════════
// 4. result preferred over output_message; output truncated; ```fences``` stripped
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - strips markdown fences and uses task.result over output_message", async () => {
  reset();
  S.patterns.push(pattern({ pattern_description: null, task_ids: ["task-1"] }));
  // result present → preferred over output_message; long → truncated to 1500 in prompt
  S.tasks.push(task({ result: "R".repeat(2000), output_message: "ignored" }));
  // YAML wrapped in ```yaml fences to exercise the fence-strip path
  S.llmContent = "```yaml\n" + fullYaml("fenced-skill") + "\n```";
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  // slug parsed despite the fences
  assert.equal(S.candidateInserts[0].params[2], "fenced-skill");
  // the system prompt embedded the truncated (1500-char) result, not 2000
  const messages = S.llmCalls[0].messages as Array<{ role: string; content: string }>;
  const sys = messages.find((m) => m.role === "system");
  assert.ok(sys);
  assert.ok((sys?.content ?? "").includes("R".repeat(1500)));
  assert.equal((sys?.content ?? "").includes("R".repeat(1501)), false, "result truncated to 1500 chars");
  // pattern_description null → user message uses the fallback string
  const user = messages.find((m) => m.role === "user");
  assert.match(user?.content ?? "", /Recurring task pattern/);
});

// ════════════════════════════════════════════════════════════════════════════
// 5. No output at all → "(no output)" placeholder in prompt
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - task with no result/output uses (no output) placeholder", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task({ result: null, output_message: null }));
  S.llmContent = fullYaml("no-output-skill");
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  const messages = S.llmCalls[0].messages as Array<{ role: string; content: string }>;
  const sys = messages.find((m) => m.role === "system");
  assert.match(sys?.content ?? "", /\(no output\)/);
  assert.equal(S.candidateInserts.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// 6. Invalid YAML (missing required fields) → warn log + dismissed, no insert
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - missing YAML fields logs warn and dismisses", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  // name + slug present, but description AND instructions missing
  S.llmContent = "name: X\nslug: x\ncategory: code";
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 0);
  assert.equal(S.patternStatus[PATTERN_ID], "dismissed");
  assert.ok(
    S.logEvents.some((e) => e.level === "warn" && /invalid YAML \(missing fields\)/.test(e.message)),
    "warn logged for missing fields",
  );
  // no self-test enqueued
  assert.deepEqual(S.queueAdds, []);
});

// ════════════════════════════════════════════════════════════════════════════
// 7. Slug collision against skills table → falls back to `${slug}-v2`
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - slug taken in skills, picks next free -vN variant", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = fullYaml("dup-skill");
  S.existingSkillSlugs.push("dup-skill"); // base slug collides; -v2 is free
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  assert.equal(S.candidateInserts[0].params[2], "dup-skill-v2");
  // the UNION probe was issued for the variant
  assert.ok(
    S.sqlCalls.some((c) => norm(c.sql).includes("UNION SELECT slug FROM skill_candidates") && c.params[0] === "dup-skill-v2"),
  );
});

// ════════════════════════════════════════════════════════════════════════════
// 8. Slug collision against skill_candidates table → also bumps version
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - slug taken in skill_candidates, multiple variants occupied", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = fullYaml("busy-slug");
  // base + v2 + v3 occupied across both tables → first free is v4
  S.existingCandidateSlugs.push("busy-slug", "busy-slug-v2");
  S.existingSkillSlugs.push("busy-slug-v3");
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  assert.equal(S.candidateInserts[0].params[2], "busy-slug-v4");
});

// ════════════════════════════════════════════════════════════════════════════
// 9. Multi-line required_tools list + defaults (no category / model_tier)
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - multi-line tools list and category/tier defaults", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  // No category, no model_tier → defaults 'general' / 'any'.
  // required_tools given as a YAML block list (exercises the multi-line branch).
  S.llmContent = [
    "name: Block Tools",
    "slug: block-tools",
    "description: Uses a block list of tools",
    "required_tools:",
    "  - bash",
    "  - edit",
    "  - grep",
    "instructions: |",
    "  Do the thing.",
    "examples:",
    "  - input: in",
    "    output: out",
  ].join("\n");
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  const p = S.candidateInserts[0].params;
  assert.deepEqual(p[6], ["bash", "edit", "grep"]); // multi-line tools parsed
  assert.equal(p[4], "general"); // category default
  assert.equal(p[7], "any");     // model_tier default
});

// ════════════════════════════════════════════════════════════════════════════
// 10. Single-line instructions (no block scalar) still extracted
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - single-line instructions extracted via fallback regex", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = [
    "name: Inline Instr",
    "slug: inline-instr",
    "description: Inline instructions skill",
    "instructions: just do it now",
  ].join("\n");
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  assert.equal(S.candidateInserts[0].params[5], "just do it now");
  // no examples block → empty examples JSON array
  assert.deepEqual(JSON.parse(S.candidateInserts[0].params[8] as string), []);
});

// ════════════════════════════════════════════════════════════════════════════
// 10b. Same-line input/output → examplesJson.push branch is exercised
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - same-line example input+output populates examples JSON", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  // The example extractor only captures the first line of the block, and needs
  // BOTH `input:` and `output:` to match within it. Putting them on one line
  // makes the push branch fire (input greedily swallows the trailing text).
  S.llmContent = [
    "name: Same Line",
    "slug: same-line",
    "description: example on a single line",
    "instructions: do it",
    "examples:",
    "  - input: foo output: bar",
  ].join("\n");
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1);
  const examples = JSON.parse(S.candidateInserts[0].params[8] as string) as Array<{ input: string; output: string }>;
  assert.equal(examples.length, 1, "push branch fired");
  assert.equal(examples[0].output, "bar");
  // greedy input capture includes the inline `output:` text
  assert.match(examples[0].input, /foo/);
});

// ════════════════════════════════════════════════════════════════════════════
// 11. LLM throws → outer catch logs error + dismisses pattern
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - LLM failure caught, logs error and dismisses", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmThrows = true;
  const mod = await load();

  // must not throw - the outer try/catch swallows
  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 0);
  assert.equal(S.patternStatus[PATTERN_ID], "dismissed");
  assert.ok(
    S.logEvents.some((e) => e.level === "error" && /Skill generation failed: llm boom/.test(e.message)),
    "error logged with the thrown message",
  );
});

// ════════════════════════════════════════════════════════════════════════════
// 12. Candidate INSERT throws → outer catch path (post-LLM failure)
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - insert failure is caught, error logged, pattern dismissed", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = fullYaml("will-fail-insert");
  S.throwOnCandidateInsert = true;
  const mod = await load();

  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 0, "insert never recorded (threw)");
  assert.equal(S.patternStatus[PATTERN_ID], "dismissed");
  assert.ok(S.logEvents.some((e) => e.level === "error" && /Skill generation failed/.test(e.message)));
  assert.deepEqual(S.queueAdds, [], "no enqueue on failure");
});

// ════════════════════════════════════════════════════════════════════════════
// 13. taskQueue.add rejecting is swallowed (.catch) - happy path still completes
// ════════════════════════════════════════════════════════════════════════════
test("generateSkillCandidate - queue enqueue rejection is swallowed, candidate still committed", async () => {
  reset();
  S.patterns.push(pattern());
  S.tasks.push(task());
  S.llmContent = fullYaml("queue-reject");
  S.queueAddThrows = true;
  const mod = await load();

  // The fire-and-forget enqueue rejects, but `.catch(() => {})` swallows it.
  await mod.generateSkillCandidate(PATTERN_ID);
  await flush();

  assert.equal(S.candidateInserts.length, 1, "candidate committed before enqueue");
  assert.equal(S.patternStatus[PATTERN_ID], "testing");
  assert.deepEqual(S.queueAdds, [], "enqueue threw, nothing recorded");
  // No error log - the rejection is swallowed, not routed through the catch.
  assert.equal(S.logEvents.some((e) => e.level === "error"), false);
});
