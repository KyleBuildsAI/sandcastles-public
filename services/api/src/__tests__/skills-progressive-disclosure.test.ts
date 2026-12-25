/**
 * Progressive disclosure - Hermes Chapter 26.5, Prompt 4 of 7.
 * Tests 1-18 directly; 19-20 are regression sanity checks driven from
 * separate test files (workflow runs them all together).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ─── DB mock ────────────────────────────────────────────────────────────

interface SkillRow {
  slug: string;
  display_name: string | null;
  description: string;
  category: string | null;
  enabled: boolean;
  instructions: string;
  requires_tools: string[] | null;
  requires_toolsets: string[] | null;
  fallback_for_tools: string[] | null;
  fallback_for_toolsets: string[] | null;
  requires_modes: string[] | null;
  fallback_for_modes: string[] | null;
}

const dbState: { skills: SkillRow[] } = { skills: [] };

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM skills WHERE slug")) {
        const [slug] = (params ?? []) as [string];
        const r = dbState.skills.find((s) => s.slug === slug);
        return { rows: r ? [r] : [] };
      }
      if (sql.includes("FROM skills")) {
        return { rows: dbState.skills.filter((s) => s.enabled) };
      }
      return { rows: [] };
    },
    pool: { end: async () => {} },
  },
});
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

// Use a temp SKILLS_DIR so the file-system tests don't touch the real tree.
const TMP_SKILLS = mkdtempSync(join(tmpdir(), "sandcastles-skills-pd-"));
process.env.SKILLS_DIR = TMP_SKILLS;
// Tighten ceilings so tests don't have to construct gigantic fixtures.
process.env.SKILLS_CATALOG_TOKEN_CEILING = "3500";
process.env.SKILLS_BODY_TOKEN_WARNING = "5000";
process.env.SKILLS_RESOURCE_TOKEN_CEILING = "25000";

// Plain imports (no cache-bust) so skillTools sees the SAME catalog module
// instance as the test reads from. recordSkillLoad and getLoadedSkills must
// share state.
const catalog = await import("../lib/skills/catalog.js");
const skillTools = await import("../lib/tools/skills.js");

function makeSkill(slug: string, opts: Partial<SkillRow> = {}): SkillRow {
  return {
    slug,
    display_name: slug.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" "),
    description: opts.description ?? `Description for ${slug}`,
    category: opts.category ?? "code",
    enabled: opts.enabled ?? true,
    instructions: opts.instructions ?? `Body of ${slug}`,
    requires_tools: opts.requires_tools ?? null,
    requires_toolsets: opts.requires_toolsets ?? null,
    fallback_for_tools: opts.fallback_for_tools ?? null,
    fallback_for_toolsets: opts.fallback_for_toolsets ?? null,
    requires_modes: opts.requires_modes ?? null,
    fallback_for_modes: opts.fallback_for_modes ?? null,
  };
}

const ctxCloud = { availableTools: [], availableToolsets: [], activeModes: ["cloud"] };

// ─── Catalog renderer ──────────────────────────────────────────────────

test("1. Catalog renders only Level 0 fields (name, display_name, description, category)", async () => {
  dbState.skills = [
    makeSkill("alpha", { description: "Alpha desc", instructions: "ALPHA-BODY-SECRET" }),
    makeSkill("beta",  { description: "Beta desc",  instructions: "BETA-BODY-SECRET" }),
  ];
  const cat = await catalog.loadVisibleCatalog(ctxCloud);
  const text = catalog.renderCatalog(cat.visible, cat.total);
  assert.match(text, /alpha - Alpha/);
  assert.match(text, /Alpha desc/);
  assert.match(text, /\[code\]/);
  assert.equal(text.includes("ALPHA-BODY-SECRET"), false);
  assert.equal(text.includes("BETA-BODY-SECRET"), false);
});

test("2. Catalog respects visibility filter", async () => {
  dbState.skills = [
    makeSkill("vis"),
    makeSkill("hide", { requires_tools: ["nonexistent-tool"] }),
  ];
  const cat = await catalog.loadVisibleCatalog(ctxCloud);
  const text = catalog.renderCatalog(cat.visible, cat.total);
  assert.match(text, /vis/);
  assert.equal(text.includes("hide"), false);
});

test("3. Catalog ordering is stable", async () => {
  dbState.skills = [
    makeSkill("zzz", { category: "code" }),
    makeSkill("aaa", { category: "code" }),
    makeSkill("mmm", { category: "data" }),
  ];
  const c1 = await catalog.loadVisibleCatalog(ctxCloud);
  const c2 = await catalog.loadVisibleCatalog(ctxCloud);
  assert.equal(catalog.renderCatalog(c1.visible, c1.total), catalog.renderCatalog(c2.visible, c2.total));
});

test("4. Catalog truncation triggers above ceiling", async () => {
  // 100 skills with verbose descriptions pushes well past 3,500 tokens.
  dbState.skills = [];
  for (let i = 0; i < 100; i++) {
    dbState.skills.push(makeSkill(`skill-${String(i).padStart(3, "0")}`, {
      category: i < 30 ? "personal" : (i < 60 ? "writing" : "code"),
      description: `Verbose padding `.repeat(20) + `entry ${i}`,
    }));
  }
  const cat = await catalog.loadVisibleCatalog(ctxCloud);
  const text = catalog.renderCatalog(cat.visible, cat.total);
  assert.match(text, /skills not shown - query with skills_search/);
  assert.ok(catalog.estimateTokens(text) <= 3500 + 200, `over-budget: ${catalog.estimateTokens(text)}`);
});

test("5. Catalog truncation respects category_priority (low priority drops first)", async () => {
  dbState.skills = [];
  // High-priority `code` should survive; low-priority `personal` should drop first.
  for (let i = 0; i < 100; i++) {
    dbState.skills.push(makeSkill(`personal-${i}`, { category: "personal", description: "Padding ".repeat(40) }));
  }
  for (let i = 0; i < 5; i++) {
    dbState.skills.push(makeSkill(`code-${i}`, { category: "code", description: "Code skill" }));
  }
  const cat = await catalog.loadVisibleCatalog(ctxCloud);
  const text = catalog.renderCatalog(cat.visible, cat.total);
  assert.match(text, /\[code\]/);
  assert.equal(text.includes("[personal]"), false, "personal should have been dropped first");
});

// ─── skill_load ──────────────────────────────────────────────────────────

test("6. skill_load returns visible skill body and resources", async () => {
  dbState.skills = [makeSkill("foo", { instructions: "FOO body" })];
  const r = await skillTools.skillLoad({ name: "foo" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, true);
  if (r.success) {
    assert.equal(r.name, "foo");
    assert.equal(r.body, "FOO body");
    assert.deepEqual(r.resources, []);
  }
});

test("7. skill_load rejects hidden skill with reason", async () => {
  dbState.skills = [makeSkill("hidden", { requires_tools: ["missing"] })];
  const r = await skillTools.skillLoad({ name: "hidden" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /not available/);
  assert.match(r.reason ?? "", /requires tool/);
});

test("8. skill_load rejects unknown skill", async () => {
  dbState.skills = [];
  const r = await skillTools.skillLoad({ name: "nope" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /not found/);
});

test("9. skill_load warns on oversized body", async () => {
  // Body over 5,000 token estimate (>20,000 bytes).
  dbState.skills = [makeSkill("huge", { instructions: "x".repeat(25000) })];
  const r = await skillTools.skillLoad({ name: "huge" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, true);
  if (r.success) assert.match(r.warning ?? "", /exceeds/i);
});

test("10. skill_load updates loaded_skills working memory", async () => {
  catalog._resetLoadedSkillsForTests();
  dbState.skills = [makeSkill("again")];
  await skillTools.skillLoad({ name: "again" }, { conversationId: "c10", activation: ctxCloud });
  await skillTools.skillLoad({ name: "again" }, { conversationId: "c10", activation: ctxCloud });
  const loaded = catalog.getLoadedSkills("c10");
  assert.deepEqual(loaded, ["again"]);
});

// ─── skill_resource ──────────────────────────────────────────────────────

test("11. skill_resource rejects path traversal", async () => {
  dbState.skills = [makeSkill("flat")];
  const r = await skillTools.skillResource({ name: "flat", path: "../../../etc/passwd" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /invalid resource path/);
});

test("12. skill_resource rejects absolute path", async () => {
  dbState.skills = [makeSkill("flat")];
  const r = await skillTools.skillResource({ name: "flat", path: "/etc/passwd" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /invalid resource path/);
});

test("13. skill_resource rejects tilde path", async () => {
  dbState.skills = [makeSkill("flat")];
  const r = await skillTools.skillResource({ name: "flat", path: "~/foo" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /invalid resource path/);
});

test("14. skill_resource returns valid file from per-directory skill", async () => {
  dbState.skills = [makeSkill("dir-skill")];
  const root = join(TMP_SKILLS, "dir-skill");
  mkdirSync(join(root, "references"), { recursive: true });
  writeFileSync(join(root, "references", "REFERENCE.md"), "REF CONTENT", "utf8");
  try {
    const r = await skillTools.skillResource({ name: "dir-skill", path: "references/REFERENCE.md" }, { conversationId: "c1", activation: ctxCloud });
    assert.equal(r.success, true);
    if (r.success) {
      assert.equal(r.content, "REF CONTENT");
      assert.equal(r.path, "references/REFERENCE.md");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("15. skill_resource returns flat-YAML error when no directory", async () => {
  dbState.skills = [makeSkill("flat")];
  const r = await skillTools.skillResource({ name: "flat", path: "references/foo.md" }, { conversationId: "c1", activation: ctxCloud });
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /no resources/);
  assert.match(r.note ?? "", /flat-YAML/);
});

test("16. skill_resource rejects binary mime (extension-based)", async () => {
  dbState.skills = [makeSkill("dir-bin")];
  const root = join(TMP_SKILLS, "dir-bin");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "assets", "logo.png"), "fakebytes", "utf8");
  try {
    const r = await skillTools.skillResource({ name: "dir-bin", path: "assets/logo.png" }, { conversationId: "c1", activation: ctxCloud });
    assert.equal(r.success, false);
    assert.match(r.error ?? "", /binary resource/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("17. skill_resource rejects oversized resource", async () => {
  dbState.skills = [makeSkill("dir-big")];
  const root = join(TMP_SKILLS, "dir-big");
  mkdirSync(join(root, "references"), { recursive: true });
  // > RESOURCE_TOKEN_CEILING (25k tokens × 4 bytes = ~100KB threshold).
  writeFileSync(join(root, "references", "big.md"), "x".repeat(150_000), "utf8");
  try {
    const r = await skillTools.skillResource({ name: "dir-big", path: "references/big.md" }, { conversationId: "c1", activation: ctxCloud });
    assert.equal(r.success, false);
    assert.match(r.error ?? "", /size limit/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ─── Frozen-snapshot regression (Prompt 1) ───────────────────────────────

const cacheMod = await import("../lib/prompt/system-prompt-cache.js");

test("18. Frozen snapshot regression - skill_load does NOT invalidate", async () => {
  cacheMod._resetCacheForTests();
  catalog._resetLoadedSkillsForTests();
  dbState.skills = [makeSkill("regress")];
  const f1 = cacheMod.freeze({
    conversationId: "conv-pd-18", assistantId: "a", modelId: "m", privacy: "cloud", skillSlug: null,
    systemPrompt: "FROZEN", components: { base: "FROZEN", promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: "", factsBlock: "" },
    trigger: "session_start",
  });
  await skillTools.skillLoad({ name: "regress" }, { conversationId: "conv-pd-18", activation: ctxCloud });
  const cached = cacheMod.getCachedPrompt("conv-pd-18", "a", "m", "cloud", null);
  assert.ok(cached);
  assert.equal(cached?.promptHash, f1.promptHash);
  assert.equal(cached?.systemPrompt, f1.systemPrompt);
});
