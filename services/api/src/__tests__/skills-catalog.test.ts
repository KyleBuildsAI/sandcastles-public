/**
 * Skills catalog (Level 0 progressive disclosure renderer) - pure
 * functions only. Skips loadVisibleCatalog (DB-dependent); covers
 * estimateTokens, renderCatalog, recordSkillLoad/getLoadedSkills, and
 * the deterministic drop-priority truncation.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  estimateTokens, renderCatalog,
  recordSkillLoad, getLoadedSkills, _resetLoadedSkillsForTests,
  CATALOG_TOKEN_CEILING, BODY_TOKEN_WARNING, RESOURCE_TOKEN_CEILING,
} from "../lib/skills/catalog.js";

// Mirror the un-exported shape; structural typing makes this safe.
interface Entry { slug: string; display_name: string; description: string; category: string }

function entry(overrides: Partial<Entry> = {}): Entry {
  return {
    slug: "demo",
    display_name: "Demo",
    description: "A demo skill",
    category: "code",
    ...overrides,
  };
}

beforeEach(() => _resetLoadedSkillsForTests());

// ── estimateTokens ────────────────────────────────────────────────

test("(1) estimateTokens: empty string → 0 tokens", () => {
  assert.equal(estimateTokens(""), 0);
});

test("(2) estimateTokens: 4 ascii bytes ≈ 1 token (ceil)", () => {
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
});

test("(3) estimateTokens: multi-byte chars use byte length", () => {
  // "é" = 2 utf-8 bytes → 1 token after ceil
  assert.equal(estimateTokens("é"), 1);
  // 3-byte char "中" → 1 token; two of them → 2 tokens (6 bytes / 4)
  assert.equal(estimateTokens("中中"), 2);
});

// ── exported constants ────────────────────────────────────────────

test("(4) defaults: CATALOG_TOKEN_CEILING ~ 3500", () => {
  assert.equal(CATALOG_TOKEN_CEILING, 3500);
});

test("(5) defaults: BODY_TOKEN_WARNING and RESOURCE_TOKEN_CEILING are positive ints", () => {
  assert.ok(BODY_TOKEN_WARNING > 0);
  assert.ok(RESOURCE_TOKEN_CEILING > 0);
});

// ── recordSkillLoad / getLoadedSkills ─────────────────────────────

test("(6) recordSkillLoad → getLoadedSkills returns the slug", () => {
  recordSkillLoad("conv-A", "skill-1");
  assert.deepEqual(getLoadedSkills("conv-A"), ["skill-1"]);
});

test("(7) recordSkillLoad: duplicates collapse", () => {
  recordSkillLoad("conv-A", "skill-1");
  recordSkillLoad("conv-A", "skill-1");
  assert.deepEqual(getLoadedSkills("conv-A"), ["skill-1"]);
});

test("(8) recordSkillLoad: multiple skills accumulate", () => {
  recordSkillLoad("conv-A", "alpha");
  recordSkillLoad("conv-A", "beta");
  const loaded = getLoadedSkills("conv-A").sort();
  assert.deepEqual(loaded, ["alpha", "beta"]);
});

test("(9) recordSkillLoad: per-conversation isolation", () => {
  recordSkillLoad("conv-A", "x");
  recordSkillLoad("conv-B", "y");
  assert.deepEqual(getLoadedSkills("conv-A"), ["x"]);
  assert.deepEqual(getLoadedSkills("conv-B"), ["y"]);
});

test("(10) getLoadedSkills: unknown conversation → empty", () => {
  assert.deepEqual(getLoadedSkills("never-seen"), []);
});

test("(11) _resetLoadedSkillsForTests clears all conversations", () => {
  recordSkillLoad("conv-A", "x");
  _resetLoadedSkillsForTests();
  assert.deepEqual(getLoadedSkills("conv-A"), []);
});

// ── renderCatalog (pure) ──────────────────────────────────────────

test("(12) renderCatalog: empty visible list shows '(no skills available)' line", () => {
  const out = renderCatalog([], 0);
  assert.match(out, /SKILLS CATALOG \[0 of 0\]/);
  assert.match(out, /\(no skills available in this session\)/);
  assert.match(out, /Progressive disclosure/);
});

test("(13) renderCatalog: header shows visible/total counts", () => {
  const out = renderCatalog([entry({ slug: "a" })], 5);
  assert.match(out, /SKILLS CATALOG \[1 of 5\]/);
});

test("(14) renderCatalog: groups skills under [category] labels", () => {
  const out = renderCatalog(
    [entry({ slug: "a", category: "code" }), entry({ slug: "b", category: "data" })],
    2,
  );
  assert.match(out, /\[code\]/);
  assert.match(out, /\[data\]/);
});

test("(15) renderCatalog: each entry rendered with bullet + slug + display_name", () => {
  const out = renderCatalog([entry({ slug: "the-slug", display_name: "The Skill" })], 1);
  assert.match(out, /• the-slug - The Skill/);
});

test("(16) renderCatalog: '_uncategorized' slug rendered as [uncategorized]", () => {
  const out = renderCatalog([entry({ slug: "x", category: "_uncategorized" })], 1);
  assert.match(out, /\[uncategorized\]/);
});

test("(17) renderCatalog: deterministic - same input twice yields byte-identical output", () => {
  const list = [entry({ slug: "z", category: "data" }), entry({ slug: "a", category: "code" })];
  assert.equal(renderCatalog(list, 2), renderCatalog(list, 2));
});

test("(18) renderCatalog: instructions footer always present", () => {
  const out = renderCatalog([entry()], 1);
  assert.match(out, /skill_load\(name="<slug>"\)/);
  assert.match(out, /skill_resource/);
});

// ── renderCatalog truncation under token ceiling ──────────────────

test("(19) renderCatalog: oversized library drops categories until under ceiling", () => {
  // Build many entries with very long descriptions across multiple
  // categories so the rendered text exceeds CATALOG_TOKEN_CEILING.
  // After truncation, the output must include the 'N skills not shown'
  // tail line and stay within the ceiling.
  const big: Entry[] = [];
  const longDesc = "lorem ipsum ".repeat(80); // ~960 chars
  for (let i = 0; i < 40; i++) {
    big.push(entry({
      slug: `skill-${i}`,
      display_name: `Skill ${i}`,
      description: longDesc,
      category: i % 4 === 0 ? "personal" : i % 3 === 0 ? "social" : i % 2 === 0 ? "code" : "data",
    }));
  }
  const out = renderCatalog(big, big.length);
  assert.ok(estimateTokens(out) <= CATALOG_TOKEN_CEILING * 1.05,
    `expected output <=${CATALOG_TOKEN_CEILING} tokens, got ${estimateTokens(out)}`);
  assert.match(out, /skills not shown - query with skills_search/);
});

test("(20) renderCatalog: when EVERYTHING fits, no 'skills not shown' tail", () => {
  const small = [entry({ slug: "a" }), entry({ slug: "b" })];
  const out = renderCatalog(small, 2);
  assert.doesNotMatch(out, /skills not shown/);
});
