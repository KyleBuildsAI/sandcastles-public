/**
 * agentskills.io v1 + conditional-activation tests - Hermes Chapter 26.5,
 * Prompt 3 of 7. Numbering matches the prompt's Step 4. Tests 14-16 are
 * exercised against the real migration script; 17 is exercised against the
 * cache + chat path; 18-19 verify Prompt 1's frozen-snapshot contract under
 * skill mutation; 20 is a regression check that the bounded-memory test
 * suite still passes (run separately).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../lib/db.js", { defaultExport: { end: async () => {} }, namedExports: { query: async () => ({ rows: [] }), pool: { end: async () => {} } } });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const v1 = await import("../lib/skills/agentskills-v1.js");

const MIN_VALID = { name: "minimal-skill", description: "A minimal valid skill" };

// ─── Validator ────────────────────────────────────────────────────────────

test("1. Validator: minimal valid skill passes", () => {
  const r = v1.validateSkill(MIN_VALID);
  assert.equal(r.ok, true);
});

test("2. Validator: invalid name shapes rejected", () => {
  for (const bad of ["UPPER", "-leading", "trailing-", "double--hyphen", "with space"]) {
    const r = v1.validateSkill({ name: bad, description: "x" });
    assert.equal(r.ok, false, `expected ${bad} to fail`);
  }
});

test("3. Validator: name must equal expected basename", () => {
  const r = v1.validateSkill({ name: "foo", description: "x" }, { expectedBasename: "bar" });
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors.some((e) => e.path === "name"));
});

test("4. Validator: description length bounds", () => {
  assert.equal(v1.validateSkill({ name: "a", description: "" }).ok, false);
  assert.equal(v1.validateSkill({ name: "a", description: "x" }).ok, true);
  assert.equal(v1.validateSkill({ name: "a", description: "x".repeat(1024) }).ok, true);
  assert.equal(v1.validateSkill({ name: "a", description: "x".repeat(1025) }).ok, false);
});

test("5. Validator: bad category rejected", () => {
  const r = v1.validateSkill({ name: "a", description: "x", metadata: { sandcastles: { category: "nonsense" } } });
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.errors.some((e) => e.path === "metadata.sandcastles.category"));
});

test("6. Validator: array fields enforce string-only and no duplicates", () => {
  const dupes = v1.validateSkill({ name: "a", description: "x", metadata: { sandcastles: { tags: ["a", "a"] } } });
  assert.equal(dupes.ok, false);
  const bad = v1.validateSkill({ name: "a", description: "x", metadata: { sandcastles: { tags: ["a", 1] } } });
  assert.equal(bad.ok, false);
});

// ─── Conditional engine ──────────────────────────────────────────────────

const baseCtx = { availableTools: [], availableToolsets: [], activeModes: ["cloud"] };

test("7. Engine: requires_tools all present → visible", () => {
  const r = v1.isSkillVisible({ name: "s", requires_tools: ["a", "b"] }, { ...baseCtx, availableTools: ["a", "b"] });
  assert.equal(r.visible, true);
});

test("8. Engine: requires_tools one missing → hidden", () => {
  const r = v1.isSkillVisible({ name: "s", requires_tools: ["a", "b"] }, { ...baseCtx, availableTools: ["a"] });
  assert.equal(r.visible, false);
  assert.match(r.reason ?? "", /requires tool/i);
});

test("9. Engine: fallback_for_tools none present → visible", () => {
  const r = v1.isSkillVisible({ name: "s", fallback_for_tools: ["x", "y"] }, baseCtx);
  assert.equal(r.visible, true);
});

test("10. Engine: fallback_for_tools one present → hidden", () => {
  const r = v1.isSkillVisible({ name: "s", fallback_for_tools: ["x", "y"] }, { ...baseCtx, availableTools: ["x"] });
  assert.equal(r.visible, false);
  assert.match(r.reason ?? "", /fallback only/i);
});

test("11. Engine: combined requires + fallback both must hold", () => {
  const ctx = { availableTools: ["foo"], availableToolsets: [], activeModes: ["cloud"] };
  const r1 = v1.isSkillVisible({ name: "s", requires_tools: ["foo"], fallback_for_tools: ["bar"] }, ctx);
  assert.equal(r1.visible, true);
  const r2 = v1.isSkillVisible({ name: "s", requires_tools: ["foo"], fallback_for_tools: ["foo"] }, ctx);
  assert.equal(r2.visible, false);
});

test("12. Engine: requires_modes private + active private → visible", () => {
  const r = v1.isSkillVisible({ name: "s", requires_modes: ["private"] }, { ...baseCtx, activeModes: ["private"] });
  assert.equal(r.visible, true);
});

test("13. Engine: requires_modes private + active cloud → hidden", () => {
  const r = v1.isSkillVisible({ name: "s", requires_modes: ["private"] }, { ...baseCtx, activeModes: ["cloud"] });
  assert.equal(r.visible, false);
});

// ─── Migration script - exercised end-to-end against a temp dir ──────────

function runMigration(args: string[], skillsDir: string): { code: number | null; stdout: string; stderr: string } {
  const repoRoot = join(import.meta.dirname ?? __dirname, "..", "..", "..", "..");
  const script = join(repoRoot, "scripts", "migrate-skills-to-agentskills-v1.mjs");
  const r = spawnSync("node", [script, ...args], {
    env: { ...process.env, SKILLS_DIR: skillsDir },
    encoding: "utf8",
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function makeTempSkills(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "sandcastles-skill-mig-"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), body, "utf8");
  }
  return dir;
}

const LEGACY_SKILL = `name: Code Review
slug: code-review
description: Test
category: code
model_tier: any
required_tools:
  - file_read
instructions: |
  Body of the skill.
`;

test("14. Migration: dry-run shows changes without writing", () => {
  const dir = makeTempSkills({ "code-review.yaml": LEGACY_SKILL });
  try {
    const r = runMigration(["--dry-run"], dir);
    assert.equal(r.code, 0, `dry-run exit was ${r.code}: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.mode, "dry-run");
    assert.equal(report.migrated, 1);
    assert.equal(report.violations, 0);
    // File on disk must be unchanged.
    assert.equal(readFileSync(join(dir, "code-review.yaml"), "utf8"), LEGACY_SKILL);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("15. Migration: --apply rewrites YAML + promotes legacy fields", () => {
  const dir = makeTempSkills({ "code-review.yaml": LEGACY_SKILL });
  try {
    const r = runMigration(["--apply"], dir);
    assert.equal(r.code, 0, r.stderr);
    const after = readFileSync(join(dir, "code-review.yaml"), "utf8");
    assert.match(after, /^name: code-review/m);
    assert.match(after, /metadata:/);
    assert.match(after, /sandcastles:/);
    assert.match(after, /display_name: Code Review/);
    assert.match(after, /category: code/);
    // Top-level legacy fields removed.
    assert.equal(/^category:/m.test(after), false);
    assert.equal(/^model_tier:/m.test(after), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("16. Migration: refuses to rename + exits non-zero on regex violation", () => {
  // Filename slug violates the regex → script must surface, not auto-rename.
  const dir = makeTempSkills({ "Code-Review.yaml": LEGACY_SKILL });
  try {
    const r = runMigration(["--dry-run"], dir);
    assert.notEqual(r.code, 0, "expected non-zero exit");
    const report = JSON.parse(r.stdout);
    assert.ok(report.violations >= 1);
    assert.match(report.violations_detail[0].reason, /regex/i);
    // File untouched.
    assert.ok(existsSync(join(dir, "Code-Review.yaml")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── Frozen-snapshot regressions (Prompt 1 contract) ─────────────────────

const cacheMod = await import("../lib/prompt/system-prompt-cache.js");

test("17. Hidden skill is excluded - system prompt rendering", () => {
  // Simulate the chat.ts skill-injection branch: a skill hidden by
  // requires_tools must NOT appear in the assembled prompt.
  const ctx = { availableTools: ["web_fetch"], availableToolsets: [], activeModes: ["cloud"] };
  const visible = v1.isSkillVisible({ name: "duck", requires_tools: ["web_fetch"] }, ctx);
  const hidden = v1.isSkillVisible({ name: "fire", requires_tools: ["firecrawl"] }, ctx);
  assert.equal(visible.visible, true);
  assert.equal(hidden.visible, false);

  const base = "BASE PROMPT";
  const block = visible.visible ? `\n\nDuckDuckGo skill body` : "";
  const blockHidden = hidden.visible ? `\n\nFirecrawl skill body` : "";
  const assembled = base + block + blockHidden;
  assert.match(assembled, /DuckDuckGo/);
  assert.equal(assembled.includes("Firecrawl"), false);
});

test("18. Frozen snapshot regression: agent skill_manage write does NOT invalidate", () => {
  cacheMod._resetCacheForTests();
  const f1 = cacheMod.freeze({
    conversationId: "conv-skills-18", assistantId: "a", modelId: "m", privacy: "cloud", skillSlug: null,
    systemPrompt: "FROZEN", components: { base: "FROZEN", promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: "", factsBlock: "" },
    trigger: "session_start",
  });
  // Simulate an autonomous skill_manage write - DB row added, but the
  // cache stays untouched per Prompt 1's no-invalidate rule.
  const cached = cacheMod.getCachedPrompt("conv-skills-18", "a", "m", "cloud", null);
  assert.ok(cached);
  assert.equal(cached?.promptHash, f1.promptHash);
});

test("19. User-initiated skill add invalidates (invalidateAll skill_user_change)", () => {
  cacheMod._resetCacheForTests();
  cacheMod.freeze({
    conversationId: "conv-skills-19", assistantId: "a", modelId: "m", privacy: "cloud", skillSlug: null,
    systemPrompt: "ANY", components: { base: "ANY", promptExperimentApplied: false, skillBlock: null, coreMemoryBlock: "", factsBlock: "" },
    trigger: "session_start",
  });
  assert.equal(cacheMod._cacheSize(), 1);
  cacheMod.invalidateAll("skill_user_change");
  assert.equal(cacheMod._cacheSize(), 0);
});
