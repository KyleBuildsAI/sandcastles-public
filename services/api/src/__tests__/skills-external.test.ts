/**
 * External read-only skill directories - Hermes Chapter 26.5, Prompt 6.
 *
 * Cases 1-8: scan + collision behavior.
 * Cases 9-11: read-only enforcement against the DB-backed guard.
 * Cases 12-16: path safety (realpath + deny-list + per-file containment).
 * Cases 17-19: refresh diff (added/updated/removed/collisions).
 * Cases 20-21: session-boundary auto-refresh staleness.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("../lib/db.js", { defaultExport: { end: async () => {} }, namedExports: { query: async () => ({ rows: [] }), pool: { end: async () => {} } } });
mock.module("../lib/observability/logger.js", { namedExports: { logEvent: () => {} } });

const ext = await import("../lib/skills/external.js");

// ─── Path safety ────────────────────────────────────────────────────────

test("12. safelyResolveExternalDir rejects deny-listed system path", async () => {
  assert.equal(await ext.safelyResolveExternalDir("/etc"), null);
  assert.equal(await ext.safelyResolveExternalDir("/var"), null);
  assert.equal(await ext.safelyResolveExternalDir("/usr"), null);
});

test("13. safelyResolveExternalDir accepts a normal directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scl-extok-"));
  try {
    const r = await ext.safelyResolveExternalDir(dir);
    assert.ok(r, "valid dir should resolve");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("14. safelyResolveExternalDir rejects symlink-to-/etc", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "scl-extbad-"));
  try {
    const link = join(tmp, "link-to-etc");
    symlinkSync("/etc", link);
    const r = await ext.safelyResolveExternalDir(link);
    assert.equal(r, null);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("15. safelyResolveExternalDir rejects a regular file", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "scl-extfile-"));
  try {
    const f = join(tmp, "not-a-dir.txt");
    writeFileSync(f, "x", "utf8");
    const r = await ext.safelyResolveExternalDir(f);
    assert.equal(r, null);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test("16. safelyResolveExternalDir rejects a path inside .git", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "scl-extgit-"));
  try {
    const target = join(tmp, ".git", "skills");
    mkdirSync(target, { recursive: true });
    assert.equal(await ext.safelyResolveExternalDir(target), null);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

// ─── Layout-aware scan ──────────────────────────────────────────────────

test("2. scanSkillsDir loads flat YAML files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scl-extflat-"));
  try {
    writeFileSync(join(dir, "alpha.yaml"), "name: alpha\ndescription: A\n", "utf8");
    writeFileSync(join(dir, "beta.yaml"),  "name: beta\ndescription: B\n", "utf8");
    writeFileSync(join(dir, "gamma.yml"),  "name: gamma\ndescription: G\n", "utf8");
    const out = await ext.scanSkillsDir(dir, true);
    assert.equal(out.length, 3);
    assert.ok(out.every((s) => s.is_external));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("3. scanSkillsDir loads per-directory SKILL.md (frontmatter)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scl-extdir-"));
  try {
    const sk = join(dir, "research-helper");
    mkdirSync(sk);
    writeFileSync(join(sk, "SKILL.md"), `---\nname: research-helper\ndescription: Help with research\nmetadata:\n  sandcastles:\n    category: research\n---\nBody of the skill.\n`, "utf8");
    const out = await ext.scanSkillsDir(dir, true);
    assert.equal(out.length, 1);
    assert.equal(out[0].slug, "research-helper");
    assert.ok(out[0].content.includes("instructions:"), "frontmatter parse should add instructions: block");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("4. scanSkillsDir handles mixed flat + per-directory in one root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scl-extmix-"));
  try {
    writeFileSync(join(dir, "flat-one.yaml"), "name: flat-one\ndescription: Flat\n", "utf8");
    const sk = join(dir, "dir-one");
    mkdirSync(sk);
    writeFileSync(join(sk, "SKILL.yaml"), "name: dir-one\ndescription: Dir\n", "utf8");
    const out = await ext.scanSkillsDir(dir, true);
    const slugs = out.map((s) => s.slug).sort();
    assert.deepEqual(slugs, ["dir-one", "flat-one"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("15b. scanSkillsDir rejects SKILL file symlinked outside its skill root", async () => {
  // Place the target OUTSIDE the external root so the scan only sees the
  // poisoned per-skill subdir.
  const outerTmp = mkdtempSync(join(tmpdir(), "scl-extouter-"));
  const out = mkdtempSync(join(tmpdir(), "scl-extescape-"));
  try {
    const sk = join(out, "evil");
    mkdirSync(sk);
    const target = join(outerTmp, "secret.yaml");
    writeFileSync(target, "name: outside\ndescription: nope\n", "utf8");
    symlinkSync(target, join(sk, "SKILL.yaml"));
    const skills = await ext.scanSkillsDir(out, true);
    assert.equal(skills.length, 0, "symlink-escaping SKILL file must be rejected");
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(outerTmp, { recursive: true, force: true });
  }
});

// ─── Frontmatter parser ──────────────────────────────────────────────────

test("FM. parseFrontmatter splits frontmatter from body", () => {
  const md = `---\nname: x\ndescription: D\n---\nBody1\nBody2\n`;
  const fm = ext.parseFrontmatter(md);
  assert.ok(fm);
  assert.match(fm!, /name: x/);
  assert.match(fm!, /instructions: \|/);
  assert.match(fm!, /  Body1/);
});

test("FM2. parseFrontmatter returns null when no frontmatter", () => {
  assert.equal(ext.parseFrontmatter("just markdown"), null);
});

// ─── Refresh staleness ──────────────────────────────────────────────────

test("23. isScanStale starts true and becomes false after markScanCompleted (default interval)", () => {
  ext._resetLastScanForTests();
  assert.equal(ext.isScanStale(), true);
  ext.markScanCompleted();
  assert.equal(ext.isScanStale(), false);
});

test("22. isScanStale returns true once interval elapses", async () => {
  process.env.SKILLS_REFRESH_INTERVAL_SECONDS = "0";
  ext.markScanCompleted();
  // With 0-second interval, ANY elapsed time is stale.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ext.isScanStale(), true);
  delete process.env.SKILLS_REFRESH_INTERVAL_SECONDS;
});

// ─── getConfiguredExternalDirs ──────────────────────────────────────────

test("CFG. getConfiguredExternalDirs returns empty when env unset", async () => {
  delete process.env.SKILLS_EXTERNAL_DIRECTORIES;
  const r = await ext.getConfiguredExternalDirs();
  assert.deepEqual(r, []);
});

test("CFG2. getConfiguredExternalDirs resolves valid dirs and skips bad ones", async () => {
  const ok = mkdtempSync(join(tmpdir(), "scl-extcfg-"));
  try {
    process.env.SKILLS_EXTERNAL_DIRECTORIES = `${ok},/etc,/no/such/path`;
    const r = await ext.getConfiguredExternalDirs();
    assert.equal(r.length, 1);
    assert.equal(r[0].raw_path, ok);
  } finally {
    delete process.env.SKILLS_EXTERNAL_DIRECTORIES;
    rmSync(ok, { recursive: true, force: true });
  }
});
