/**
 * Central YAML config loader (Prompt 8).
 *
 * 11 cases per spec. Every test snapshots and restores process.env so the
 * loader's mutation is contained.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const loaderMod = await import("../lib/config/loader.js");
const { loadConfig, _internal } = loaderMod;

interface EnvSnap { [k: string]: string | undefined }
function snapshot(): EnvSnap { return { ...process.env }; }
function restore(snap: EnvSnap): void {
  for (const k of Object.keys(process.env)) {
    if (!(k in snap)) delete process.env[k];
  }
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function tmpYamlDir(): string {
  return mkdtempSync(join(tmpdir(), "sc-config-"));
}

// ─────────────────────────────────────────────────────────────────────────

test("1. loads valid YAML and hydrates env", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "memory:\n  core_char_limit: 2200\n", "utf8");
    delete process.env.MEMORY_CORE_CHAR_LIMIT;
    const r = loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(r.loaded, true);
    assert.equal(r.hydrated_keys, 1);
    assert.equal(process.env.MEMORY_CORE_CHAR_LIMIT, "2200");
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("2. env override wins (skipped, value preserved)", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "memory:\n  core_char_limit: 2200\n", "utf8");
    process.env.MEMORY_CORE_CHAR_LIMIT = "999";
    const r = loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(r.loaded, true);
    assert.equal(r.skipped_keys, 1);
    assert.equal(r.hydrated_keys, 0);
    assert.equal(process.env.MEMORY_CORE_CHAR_LIMIT, "999");
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("3. missing file is a no-op", () => {
  const snap = snapshot();
  try {
    const r = loadConfig({ configPath: "/tmp/does-not-exist-sandcastles.yaml" });
    assert.equal(r.loaded, false);
    assert.equal(r.source_path, null);
    assert.equal(r.errors.length, 0);
  } finally { restore(snap); }
});

test("4. empty YAML is a no-op (root must be object)", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "", "utf8");
    const r = loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(r.loaded, false);
    assert.equal(r.hydrated_keys, 0);
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("5. nested keys flatten with deterministic env mapping", () => {
  assert.equal(_internal.envNameFor(["recall", "summarizer", "primary_model"]), "RECALL_SUMMARIZER_PRIMARY_MODEL");
  assert.equal(_internal.envNameFor(["skills", "category-priority"]), "SKILLS_CATEGORY_PRIORITY");
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, 'recall:\n  summarizer:\n    primary_model: "gemini/gemini-2.5-flash"\n', "utf8");
    delete process.env.RECALL_SUMMARIZER_PRIMARY_MODEL;
    loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(process.env.RECALL_SUMMARIZER_PRIMARY_MODEL, "gemini/gemini-2.5-flash");
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("6. arrays of scalars join with comma", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, 'skills:\n  external_directories:\n    - "/a"\n    - "/b"\n', "utf8");
    delete process.env.SKILLS_EXTERNAL_DIRECTORIES;
    loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(process.env.SKILLS_EXTERNAL_DIRECTORIES, "/a,/b");
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("7. booleans serialize as 'true'/'false'", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "recall:\n  gemini_enabled: false\nfact_extraction_enabled: true\n", "utf8");
    delete process.env.RECALL_GEMINI_ENABLED;
    delete process.env.FACT_EXTRACTION_ENABLED;
    loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(process.env.RECALL_GEMINI_ENABLED, "false");
    assert.equal(process.env.FACT_EXTRACTION_ENABLED, "true");
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("8. nested objects-in-array yield error but don't crash", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "weird:\n  - { a: 1 }\n  - { b: 2 }\n", "utf8");
    const r = loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    assert.equal(r.loaded, true);
    assert.ok(r.errors.length >= 1);
    assert.match(r.errors[0], /Cannot serialize/);
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("9. deterministic mapping - same YAML loaded twice produces identical env", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "memory:\n  core_char_limit: 2200\nrecall:\n  gemini_enabled: true\n", "utf8");
    delete process.env.MEMORY_CORE_CHAR_LIMIT;
    delete process.env.RECALL_GEMINI_ENABLED;
    loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    const after1 = { a: process.env.MEMORY_CORE_CHAR_LIMIT, b: process.env.RECALL_GEMINI_ENABLED };
    loadConfig({ configPath: file, additionalAllowedRoots: [tmpdir()] });
    const after2 = { a: process.env.MEMORY_CORE_CHAR_LIMIT, b: process.env.RECALL_GEMINI_ENABLED };
    assert.deepEqual(after1, after2);
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("10. path safety - refuses YAML outside allowed roots", () => {
  const dir = tmpYamlDir();
  const snap = snapshot();
  try {
    const file = join(dir, "sandcastles.yaml");
    writeFileSync(file, "memory:\n  core_char_limit: 2200\n", "utf8");
    // Default allowed roots: process.cwd(), /app, /opt/sandcastles. Our
    // /tmp temp dir is none of those - and we deliberately DO NOT pass
    // additionalAllowedRoots → loader refuses.
    const r = loadConfig({ configPath: file });
    assert.equal(r.loaded, false);
    assert.match((r.errors[0] ?? ""), /outside the allowed roots/);
  } finally { restore(snap); rmSync(dir, { recursive: true, force: true }); }
});

test("11. SANDCASTLES_CONFIG_PATH env is honored when set and inside an allowed root", () => {
  const snap = snapshot();
  try {
    // Build a YAML inside cwd so it passes the safety check.
    const file = join(process.cwd(), `.sc-config-test-${process.pid}.yaml`);
    writeFileSync(file, "memory:\n  core_char_limit: 2200\n", "utf8");
    process.env.SANDCASTLES_CONFIG_PATH = file;
    delete process.env.MEMORY_CORE_CHAR_LIMIT;
    try {
      const r = loadConfig();
      assert.equal(r.loaded, true);
      assert.equal(process.env.MEMORY_CORE_CHAR_LIMIT, "2200");
    } finally { rmSync(file, { force: true }); }
  } finally { restore(snap); }
});
