/**
 * Library tests for services/api/src/lib/skills.ts.
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the
 * `?t=` technique from wallets-routes.test.ts's startApp), then calls each
 * exported function directly and asserts return shapes + mocked side-effects.
 *
 * REAL (kept for free coverage): ./skills/agentskills-v1.js (pure validator),
 * js-yaml (pure parser). MOCKED: db.js, embeddings.js, skills/external.js,
 * observability/logger.js, and node:fs/promises (skills.ts dynamically
 * imports node:fs/promises for realpath() inside discoverAllSkills, and
 * statically imports readFile/unlink/readdir).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface SkillDbRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string | null;
  instructions: string;
  required_tools: string[];
  model_tier: string;
  examples: Array<{ input: string; output: string }>;
  version: number;
  file_path: string | null;
  is_external: boolean;
  source_path: string | null;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

interface ScannedFile {
  slug: string;
  source_path: string;
  content: string;
  is_external: boolean;
}

interface ExternalDir {
  raw_path: string;
  resolved_path: string;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  rows: SkillDbRow[];
  // queued canonical-dir scan result; null → realpath throws (canonical missing)
  canonicalFiles: ScannedFile[] | null;
  externalDirs: ExternalDir[];
  // keyed by resolved root path → scanned files
  scanByRoot: Record<string, ScannedFile[]>;
  embeddingEnabled: boolean;
  embeddingVector: number[] | null;
  embeddingThrows: boolean;
  vecRows: unknown[];
  ftsRows: unknown[];
  ilikeRows: unknown[];
  markScanCalls: number;
  logEvents: Array<{ level: string; component: string; message: string; metadata?: Record<string, unknown> }>;
  readFileContent: string | null;
  readFileThrows: boolean;
  unlinkCalls: string[];
  unlinkError: NodeJS.ErrnoException | null;
  realpathThrows: boolean;
  persistThrowSlug: string | null;
}

const S: State = {
  sqlCalls: [],
  rows: [],
  canonicalFiles: [],
  externalDirs: [],
  scanByRoot: {},
  embeddingEnabled: false,
  embeddingVector: null,
  embeddingThrows: false,
  vecRows: [],
  ftsRows: [],
  ilikeRows: [],
  markScanCalls: 0,
  logEvents: [],
  readFileContent: null,
  readFileThrows: false,
  unlinkCalls: [],
  unlinkError: null,
  realpathThrows: false,
  persistThrowSlug: null,
};

function reset(): void {
  S.sqlCalls = [];
  S.rows = [];
  S.canonicalFiles = [];
  S.externalDirs = [];
  S.scanByRoot = {};
  S.embeddingEnabled = false;
  S.embeddingVector = null;
  S.embeddingThrows = false;
  S.vecRows = [];
  S.ftsRows = [];
  S.ilikeRows = [];
  S.markScanCalls = 0;
  S.logEvents = [];
  S.readFileContent = null;
  S.readFileThrows = false;
  S.unlinkCalls = [];
  S.unlinkError = null;
  S.realpathThrows = false;
  S.persistThrowSlug = null;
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

      // persistSkill main upsert
      if (s.startsWith("INSERT INTO skills (")) {
        const slug = params[1] as string;
        if (S.persistThrowSlug !== null && slug === S.persistThrowSlug) {
          throw new Error(`persist boom for ${slug}`);
        }
        return { rows: [] };
      }
      // persistSkill embedding update
      if (s.startsWith("UPDATE skills SET embedding")) {
        return { rows: [] };
      }
      // refreshAllSkills: list of existing db slugs
      if (s.startsWith("SELECT slug FROM skills")) {
        return { rows: S.rows.map((r) => ({ slug: r.slug })) };
      }
      // assertSkillWritable
      if (s.startsWith("SELECT is_external, source_path FROM skills WHERE slug = $1")) {
        const slug = params[0] as string;
        const r = S.rows.find((x) => x.slug === slug);
        return { rows: r ? [{ is_external: r.is_external, source_path: r.source_path }] : [] };
      }
      // getSkill
      if (s.startsWith("SELECT * FROM skills WHERE slug = $1")) {
        const slug = params[0] as string;
        const r = S.rows.find((x) => x.slug === slug);
        return { rows: r ? [r] : [] };
      }
      // searchSkills - vector branch
      if (s.includes("ORDER BY embedding <=> $1::vector")) {
        return { rows: S.vecRows };
      }
      // searchSkills - full-text branch
      if (s.includes("plainto_tsquery")) {
        return { rows: S.ftsRows };
      }
      // searchSkills - ILIKE fallback
      if (s.includes("ILIKE $1")) {
        return { rows: S.ilikeRows };
      }
      // listSkills
      if (s.startsWith("SELECT id, name, slug, description, category, required_tools, version, enabled FROM skills")) {
        let rows = S.rows;
        if (s.includes("WHERE enabled = true")) rows = rows.filter((r) => r.enabled);
        return { rows };
      }
      // deleteSkill: read file_path
      if (s.startsWith("SELECT file_path FROM skills WHERE slug = $1")) {
        const slug = params[0] as string;
        const r = S.rows.find((x) => x.slug === slug);
        return { rows: r ? [{ file_path: r.file_path }] : [] };
      }
      // DELETE FROM skills
      if (s.startsWith("DELETE FROM skills WHERE slug = $1")) {
        const slug = params[0] as string;
        const before = S.rows.length;
        S.rows = S.rows.filter((r) => r.slug !== slug);
        return { rows: [], rowCount: before - S.rows.length };
      }
      return { rows: [] };
    },
  },
});

// ─── embeddings.js ────────────────────────────────────────────────────────────

mock.module("../lib/embeddings.js", {
  namedExports: {
    isEmbeddingEnabled: () => S.embeddingEnabled,
    generateEmbedding: async (_text: string) => {
      if (S.embeddingThrows) throw new Error("embed boom");
      return S.embeddingVector;
    },
  },
});

// ─── skills/external.js ───────────────────────────────────────────────────────

mock.module("../lib/skills/external.js", {
  namedExports: {
    scanSkillsDir: async (rootResolved: string, _isExternal: boolean) => {
      return S.scanByRoot[rootResolved] ?? [];
    },
    getConfiguredExternalDirs: async () => S.externalDirs,
    markScanCompleted: () => { S.markScanCalls += 1; },
  },
});

// ─── observability/logger.js ──────────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string, options?: { metadata?: Record<string, unknown> }) => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── node:fs/promises ─────────────────────────────────────────────────────────
// skills.ts statically imports { readdir, readFile, unlink } and dynamically
// imports realpath inside discoverAllSkills. We must mock all four.

mock.module("node:fs/promises", {
  namedExports: {
    realpath: async (p: string) => {
      if (S.realpathThrows) throw new Error("ENOENT canonical missing");
      return p; // identity: resolved path === input path
    },
    readFile: async (_p: string, _enc: string) => {
      if (S.readFileThrows) {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return S.readFileContent ?? "";
    },
    unlink: async (p: string) => {
      S.unlinkCalls.push(p);
      if (S.unlinkError) throw S.unlinkError;
    },
    readdir: async () => [],
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SkillsModule = typeof import("../lib/skills.js");
async function load(): Promise<SkillsModule> {
  return import(`../lib/skills.js?t=${Date.now()}-${Math.random()}`) as Promise<SkillsModule>;
}

const SKILLS_DIR = "/app/skills";

// A minimal, valid SandCastles-legacy YAML doc. The REAL agentskills-v1
// validator must accept this: name (kebab) === expectedBasename, description.
function legacyYaml(slug: string, opts: { description?: string; category?: string } = {}): string {
  return [
    `name: ${slug}`,
    `slug: ${slug}`,
    `description: ${opts.description ?? `A ${slug} skill`}`,
    ...(opts.category ? [`category: ${opts.category}`] : []),
    `instructions: do the ${slug} thing`,
  ].join("\n");
}

function dbRow(over: Partial<SkillDbRow> = {}): SkillDbRow {
  return {
    id: "id-1",
    name: "alpha",
    slug: "alpha",
    description: "desc",
    category: null,
    instructions: "do",
    required_tools: [],
    model_tier: "any",
    examples: [],
    version: 1,
    file_path: "/app/skills/alpha.yaml",
    is_external: false,
    source_path: "/app/skills/alpha.yaml",
    enabled: true,
    created_at: new Date("2026-05-01T00:00:00Z"),
    updated_at: new Date("2026-05-01T00:00:00Z"),
    ...over,
  };
}

// ─── SKILLS_DIR export ────────────────────────────────────────────────────────

test("SKILLS_DIR is the canonical /app/skills constant", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.SKILLS_DIR, "/app/skills");
});

// ─── generateSkillYaml (pure; no I/O) ─────────────────────────────────────────

test("generateSkillYaml - full input emits canonical keys + examples", async () => {
  reset();
  const mod = await load();
  const out = mod.generateSkillYaml({
    name: "Alpha Skill",
    slug: "alpha-skill",
    description: "Does alpha things",
    category: "code",
    model_tier: "sonnet",
    required_tools: ["bash", "edit"],
    instructions: "Step 1. Step 2.",
    examples: [{ input: "in", output: "out" }],
  });
  const yaml = (await import("js-yaml")).default;
  const parsed = yaml.load(out) as Record<string, unknown>;
  assert.equal(parsed.name, "Alpha Skill");
  assert.equal(parsed.slug, "alpha-skill");
  assert.equal(parsed.description, "Does alpha things");
  assert.equal(parsed.category, "code");
  assert.equal(parsed.model_tier, "sonnet");
  assert.deepEqual(parsed.required_tools, ["bash", "edit"]);
  assert.equal(parsed.instructions, "Step 1. Step 2.");
  assert.deepEqual(parsed.examples, [{ input: "in", output: "out" }]);
  // enabled NOT emitted when not explicitly false
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "enabled"), false);
});

test("generateSkillYaml - defaults: no category, empty tools, no examples, enabled:false emitted", async () => {
  reset();
  const mod = await load();
  const out = mod.generateSkillYaml({
    name: "Bare",
    slug: "bare",
    description: "minimal",
    category: null,
    instructions: "go",
    enabled: false,
  });
  const yaml = (await import("js-yaml")).default;
  const parsed = yaml.load(out) as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "category"), false);
  assert.equal(parsed.model_tier, "any");
  assert.deepEqual(parsed.required_tools, []);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "examples"), false);
  assert.equal(parsed.enabled, false);
});

test("generateSkillYaml - empty-string category is dropped, empty examples array dropped", async () => {
  reset();
  const mod = await load();
  const out = mod.generateSkillYaml({
    name: "C",
    slug: "c",
    description: "d",
    category: "",
    instructions: "go",
    examples: [],
  });
  const yaml = (await import("js-yaml")).default;
  const parsed = yaml.load(out) as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "category"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, "examples"), false);
});

// ─── getSkill ─────────────────────────────────────────────────────────────────

test("getSkill - found returns the row", async () => {
  reset();
  S.rows.push(dbRow({ slug: "alpha" }));
  const mod = await load();
  const r = await mod.getSkill("alpha");
  assert.ok(r);
  assert.equal(r?.slug, "alpha");
});

test("getSkill - not found returns null", async () => {
  reset();
  const mod = await load();
  const r = await mod.getSkill("missing");
  assert.equal(r, null);
});

// ─── listSkills ───────────────────────────────────────────────────────────────

test("listSkills - default filters to enabled only", async () => {
  reset();
  S.rows.push(dbRow({ slug: "on", enabled: true }), dbRow({ slug: "off", enabled: false }));
  const mod = await load();
  const list = await mod.listSkills();
  assert.equal(list.length, 1);
  assert.equal(list[0].slug, "on");
  // assert the WHERE clause was used
  const call = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id, name, slug"));
  assert.ok(norm(call!.sql).includes("WHERE enabled = true"));
});

test("listSkills - includeDisabled returns all (no WHERE)", async () => {
  reset();
  S.rows.push(dbRow({ slug: "on", enabled: true }), dbRow({ slug: "off", enabled: false }));
  const mod = await load();
  const list = await mod.listSkills({ includeDisabled: true });
  assert.equal(list.length, 2);
  const call = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id, name, slug"));
  assert.equal(norm(call!.sql).includes("WHERE enabled = true"), false);
});

// ─── searchSkills ─────────────────────────────────────────────────────────────

test("searchSkills - embeddings disabled → full-text branch returns rows", async () => {
  reset();
  S.embeddingEnabled = false;
  S.ftsRows = [{ id: "1", name: "n", slug: "fts", description: "d", category: null, required_tools: [], version: 1, enabled: true, rank: 0.9 }];
  const mod = await load();
  const out = await mod.searchSkills("hello");
  assert.equal(out.length, 1);
  assert.equal(out[0].slug, "fts");
  // No vector query was issued
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("embedding <=> $1::vector")), false);
});

test("searchSkills - full-text empty → ILIKE fallback", async () => {
  reset();
  S.embeddingEnabled = false;
  S.ftsRows = [];
  S.ilikeRows = [{ id: "2", name: "n", slug: "ilike", description: "d", category: null, required_tools: [], version: 1, enabled: true }];
  const mod = await load();
  const out = await mod.searchSkills("zzz", 3);
  assert.equal(out.length, 1);
  assert.equal(out[0].slug, "ilike");
  const ilikeCall = S.sqlCalls.find((c) => norm(c.sql).includes("ILIKE $1"));
  assert.ok(ilikeCall);
  assert.deepEqual(ilikeCall!.params, ["%zzz%", 3]);
});

test("searchSkills - embeddings enabled + vector hits → vector branch", async () => {
  reset();
  S.embeddingEnabled = true;
  S.embeddingVector = [0.1, 0.2, 0.3];
  S.vecRows = [{ id: "3", name: "n", slug: "vec", description: "d", category: null, required_tools: [], version: 1, enabled: true }];
  const mod = await load();
  const out = await mod.searchSkills("query", 7);
  assert.equal(out.length, 1);
  assert.equal(out[0].slug, "vec");
  const vecCall = S.sqlCalls.find((c) => norm(c.sql).includes("embedding <=> $1::vector"));
  assert.ok(vecCall);
  assert.deepEqual(vecCall!.params, ["[0.1,0.2,0.3]", 7]);
});

test("searchSkills - embeddings enabled but vector empty → falls through to full-text", async () => {
  reset();
  S.embeddingEnabled = true;
  S.embeddingVector = [0.5];
  S.vecRows = [];
  S.ftsRows = [{ id: "4", name: "n", slug: "fts2", description: "d", category: null, required_tools: [], version: 1, enabled: true, rank: 0.5 }];
  const mod = await load();
  const out = await mod.searchSkills("q");
  assert.equal(out[0].slug, "fts2");
});

test("searchSkills - embeddings enabled but generateEmbedding returns null → full-text", async () => {
  reset();
  S.embeddingEnabled = true;
  S.embeddingVector = null;
  S.ftsRows = [{ id: "5", name: "n", slug: "fts3", description: "d", category: null, required_tools: [], version: 1, enabled: true, rank: 0.1 }];
  const mod = await load();
  const out = await mod.searchSkills("q");
  assert.equal(out[0].slug, "fts3");
  // never issued a vector query
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("embedding <=> $1::vector")), false);
});

test("searchSkills - includeDisabled drops the enabled filter in full-text query", async () => {
  reset();
  S.embeddingEnabled = false;
  S.ftsRows = [{ id: "6", name: "n", slug: "any", description: "d", category: null, required_tools: [], version: 1, enabled: false, rank: 0.2 }];
  const mod = await load();
  await mod.searchSkills("q", 5, { includeDisabled: true });
  const ftsCall = S.sqlCalls.find((c) => norm(c.sql).includes("plainto_tsquery"));
  assert.ok(ftsCall);
  assert.equal(norm(ftsCall!.sql).includes("AND enabled = true"), false);
});

// ─── assertSkillWritable ──────────────────────────────────────────────────────

test("assertSkillWritable - nonexistent slug is a no-op (returns)", async () => {
  reset();
  const mod = await load();
  await mod.assertSkillWritable("ghost", "delete"); // must not throw
});

test("assertSkillWritable - local (non-external) skill passes", async () => {
  reset();
  S.rows.push(dbRow({ slug: "local", is_external: false }));
  const mod = await load();
  await mod.assertSkillWritable("local", "update"); // must not throw
});

test("assertSkillWritable - external skill throws with statusCode 423", async () => {
  reset();
  S.rows.push(dbRow({ slug: "ext", is_external: true, source_path: "/ext/ext.yaml" }));
  const mod = await load();
  await assert.rejects(
    () => mod.assertSkillWritable("ext", "delete"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /external read-only directory: \/ext\/ext\.yaml/);
      assert.equal((err as unknown as Record<string, number>).statusCode, 423);
      return true;
    },
  );
});

// ─── deleteSkill ──────────────────────────────────────────────────────────────

test("deleteSkill - not found throws 'Skill not found'", async () => {
  reset();
  const mod = await load();
  await assert.rejects(() => mod.deleteSkill("nope"), /Skill not found/);
});

test("deleteSkill - success unlinks file then deletes row", async () => {
  reset();
  S.rows.push(dbRow({ slug: "del", file_path: "/app/skills/del.yaml" }));
  const mod = await load();
  await mod.deleteSkill("del");
  assert.deepEqual(S.unlinkCalls, ["/app/skills/del.yaml"]);
  assert.equal(S.rows.some((r) => r.slug === "del"), false);
});

test("deleteSkill - null file_path skips unlink, still deletes row", async () => {
  reset();
  S.rows.push(dbRow({ slug: "nofile", file_path: null }));
  const mod = await load();
  await mod.deleteSkill("nofile");
  assert.deepEqual(S.unlinkCalls, []);
  assert.equal(S.rows.some((r) => r.slug === "nofile"), false);
});

test("deleteSkill - ENOENT on unlink is swallowed, row still deleted", async () => {
  reset();
  S.rows.push(dbRow({ slug: "gone", file_path: "/app/skills/gone.yaml" }));
  const err = new Error("missing") as NodeJS.ErrnoException;
  err.code = "ENOENT";
  S.unlinkError = err;
  const mod = await load();
  await mod.deleteSkill("gone"); // must not throw
  assert.equal(S.rows.some((r) => r.slug === "gone"), false);
});

test("deleteSkill - non-ENOENT unlink error propagates", async () => {
  reset();
  S.rows.push(dbRow({ slug: "perm", file_path: "/app/skills/perm.yaml" }));
  const err = new Error("EACCES") as NodeJS.ErrnoException;
  err.code = "EACCES";
  S.unlinkError = err;
  const mod = await load();
  await assert.rejects(() => mod.deleteSkill("perm"), /EACCES/);
  // row NOT deleted because the throw happened before the delete query
  assert.equal(S.rows.some((r) => r.slug === "perm"), true);
});

// ─── syncSkill ────────────────────────────────────────────────────────────────

test("syncSkill - file read fails → deletes DB row", async () => {
  reset();
  S.rows.push(dbRow({ slug: "vanished" }));
  S.readFileThrows = true;
  const mod = await load();
  await mod.syncSkill("vanished");
  assert.equal(S.rows.some((r) => r.slug === "vanished"), false);
  const del = S.sqlCalls.find((c) => norm(c.sql).startsWith("DELETE FROM skills WHERE slug = $1"));
  assert.ok(del);
});

test("syncSkill - valid file persists via upsert", async () => {
  reset();
  S.readFileContent = legacyYaml("good-skill");
  const mod = await load();
  await mod.syncSkill("good-skill");
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO skills ("));
  assert.ok(ins, "upsert issued");
  assert.equal(ins!.params[1], "good-skill"); // slug param
});

test("syncSkill - invalid skill doc throws Invalid skill file", async () => {
  reset();
  // description missing → validator fails
  S.readFileContent = "name: bad-skill\nslug: bad-skill\ninstructions: x";
  const mod = await load();
  await assert.rejects(() => mod.syncSkill("bad-skill"), /Invalid skill file/);
});

test("syncSkill - name/basename mismatch is caught by the validator (Invalid skill file)", async () => {
  reset();
  // A doc whose `name`/`slug` does not match the requested basename. The
  // validator is given expectedBasename=slug, so it FAILS validation first
  // (the `parsed.slug !== slug` branch below it is unreachable for this
  // input). Real behavior: throws "Invalid skill file ..." whose error
  // payload mentions the basename rule.
  S.readFileContent = legacyYaml("other-name");
  const mod = await load();
  await assert.rejects(
    () => mod.syncSkill("requested-slug"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Invalid skill file/);
      assert.match(err.message, /must equal the file basename/);
      return true;
    },
  );
});

// ─── syncSkills (startup) ─────────────────────────────────────────────────────

test("syncSkills - persists each discovered skill + marks scan completed", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "one", source_path: "/app/skills/one.yaml", content: legacyYaml("one"), is_external: false },
    { slug: "two", source_path: "/app/skills/two.yaml", content: legacyYaml("two"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  await mod.syncSkills();
  const inserts = S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO skills ("));
  assert.equal(inserts.length, 2);
  assert.deepEqual(inserts.map((c) => c.params[1]).sort(), ["one", "two"]);
  assert.equal(S.markScanCalls, 1);
});

test("syncSkills - persist failure is logged, scan still completes", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "boom", source_path: "/app/skills/boom.yaml", content: legacyYaml("boom"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  S.persistThrowSlug = "boom";
  const mod = await load();
  await mod.syncSkills();
  assert.equal(S.markScanCalls, 1);
  assert.ok(S.logEvents.some((e) => e.message === "skill_persist_failed"));
});

test("syncSkills - canonical realpath missing logs info + still marks scan", async () => {
  reset();
  S.realpathThrows = true; // realpath(SKILLS_DIR) throws → canonical missing branch
  const mod = await load();
  await mod.syncSkills();
  assert.ok(S.logEvents.some((e) => e.message === "canonical_skills_dir_missing"));
  assert.equal(S.markScanCalls, 1);
});

test("syncSkills - invalid YAML in a discovered file is logged + skipped", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "ok", source_path: "/app/skills/ok.yaml", content: legacyYaml("ok"), is_external: false },
    // Unparseable YAML → yaml.load throws → skill_yaml_parse_failed
    { slug: "broke", source_path: "/app/skills/broke.yaml", content: "key: [unclosed", is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  await mod.syncSkills();
  assert.ok(S.logEvents.some((e) => e.message === "skill_yaml_parse_failed"));
  // only the valid one persisted
  const inserts = S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO skills ("));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].params[1], "ok");
});

test("syncSkills - validation failure (bad doc) is logged + skipped", async () => {
  reset();
  S.canonicalFiles = [
    // valid YAML but invalid skill: missing description
    { slug: "invalid", source_path: "/app/skills/invalid.yaml", content: "name: invalid\nslug: invalid\ninstructions: x", is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  await mod.syncSkills();
  assert.ok(S.logEvents.some((e) => e.message === "skill_validation_failed"));
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO skills (")), false);
});

test("syncSkills - name collision: local wins over external duplicate", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "dup", source_path: "/app/skills/dup.yaml", content: legacyYaml("dup"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  S.externalDirs = [{ raw_path: "/ext", resolved_path: "/ext" }];
  S.scanByRoot["/ext"] = [
    { slug: "dup", source_path: "/ext/dup.yaml", content: legacyYaml("dup"), is_external: true },
  ];
  const mod = await load();
  await mod.syncSkills();
  // only the local copy persisted
  const inserts = S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO skills ("));
  assert.equal(inserts.length, 1);
  // collision logged once
  assert.ok(S.logEvents.some((e) => e.message === "skill_name_collision"));
});

test("syncSkills - external dir contributes a unique skill", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "local-only", source_path: "/app/skills/local-only.yaml", content: legacyYaml("local-only"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  S.externalDirs = [{ raw_path: "/ext", resolved_path: "/ext" }];
  S.scanByRoot["/ext"] = [
    { slug: "ext-only", source_path: "/ext/ext-only.yaml", content: legacyYaml("ext-only"), is_external: true },
  ];
  const mod = await load();
  await mod.syncSkills();
  const inserts = S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO skills ("));
  assert.deepEqual(inserts.map((c) => c.params[1]).sort(), ["ext-only", "local-only"]);
  // external persisted with is_external true (param index 23 in the VALUES list)
  const extInsert = inserts.find((c) => c.params[1] === "ext-only");
  assert.equal(extInsert!.params[23], true);
});

test("syncSkills - embeddings enabled triggers fire-and-forget vector update", async () => {
  reset();
  S.embeddingEnabled = true;
  S.embeddingVector = [0.1, 0.2];
  S.canonicalFiles = [
    { slug: "emb", source_path: "/app/skills/emb.yaml", content: legacyYaml("emb"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  await mod.syncSkills();
  // allow the fire-and-forget .then() to flush
  await new Promise((r) => setImmediate(r));
  const vecUpdate = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE skills SET embedding"));
  assert.ok(vecUpdate, "embedding update issued");
  assert.deepEqual(vecUpdate!.params, ["[0.1,0.2]", "emb"]);
});

test("syncSkills - embeddings enabled but generateEmbedding throws is swallowed", async () => {
  reset();
  S.embeddingEnabled = true;
  S.embeddingThrows = true;
  S.canonicalFiles = [
    { slug: "embx", source_path: "/app/skills/embx.yaml", content: legacyYaml("embx"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  await mod.syncSkills(); // must not throw
  await new Promise((r) => setImmediate(r));
  // no embedding update because generation rejected
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE skills SET embedding")), false);
});

// ─── refreshAllSkills (diff against DB) ───────────────────────────────────────

test("refreshAllSkills - computes added/updated/removed + duration", async () => {
  reset();
  // DB already has 'stale' (will be removed) and 'keep' (will be updated)
  S.rows.push(dbRow({ slug: "stale" }), dbRow({ slug: "keep" }));
  S.canonicalFiles = [
    { slug: "keep", source_path: "/app/skills/keep.yaml", content: legacyYaml("keep"), is_external: false },
    { slug: "fresh", source_path: "/app/skills/fresh.yaml", content: legacyYaml("fresh"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  const mod = await load();
  const result = await mod.refreshAllSkills();
  assert.deepEqual(result.added, ["fresh"]);
  assert.deepEqual(result.updated, ["keep"]);
  assert.deepEqual(result.removed, ["stale"]);
  assert.equal(typeof result.duration_ms, "number");
  assert.ok(result.duration_ms >= 0);
  assert.equal(result.scanned_directories.length >= 1, true);
  assert.deepEqual(result.collisions, []);
  // removal issued a DELETE for 'stale'
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("DELETE FROM skills WHERE slug = $1") && c.params[0] === "stale"));
  assert.equal(S.markScanCalls, 1);
});

test("refreshAllSkills - persist failure logged, slug excluded from added/updated", async () => {
  reset();
  S.canonicalFiles = [
    { slug: "willfail", source_path: "/app/skills/willfail.yaml", content: legacyYaml("willfail"), is_external: false },
  ];
  S.scanByRoot[SKILLS_DIR] = S.canonicalFiles;
  S.persistThrowSlug = "willfail";
  const mod = await load();
  const result = await mod.refreshAllSkills();
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.updated, []);
  assert.ok(S.logEvents.some((e) => e.message === "skill_persist_failed"));
});

test("refreshAllSkills - empty disk + empty DB → all-empty summary", async () => {
  reset();
  S.scanByRoot[SKILLS_DIR] = [];
  const mod = await load();
  const result = await mod.refreshAllSkills();
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.updated, []);
  assert.deepEqual(result.removed, []);
});
