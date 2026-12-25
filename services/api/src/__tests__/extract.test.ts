/**
 * File extract - unit tests for the pure mime-resolution helper plus
 * the extension-dispatch part of extractFile that's reachable without
 * mocking pdf-parse / mammoth / xlsx (text + image + binary paths).
 *
 * Real I/O happens via tmp files written by `node:fs/promises` so the
 * actual readFile + extractFile code path runs end-to-end. Mime values
 * exercised here are the ones the upload route actually emits.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveMime, extractFile,
  ALLOWED_MIME, MAX_UPLOAD_BYTES, MAX_FILES_PER_MESSAGE,
} from "../lib/files/extract.js";

// ── resolveMime - pure string logic ───────────────────────────────

test("(1) resolveMime: trustworthy non-generic mime passes through", () => {
  assert.equal(resolveMime("text/plain", "x.txt"), "text/plain");
  assert.equal(resolveMime("application/pdf", "doc.pdf"), "application/pdf");
});

test("(2) resolveMime: octet-stream → infer from extension (.md)", () => {
  assert.equal(resolveMime("application/octet-stream", "notes.md"), "text/markdown");
});

test("(3) resolveMime: octet-stream → infer (.ts)", () => {
  assert.equal(resolveMime("application/octet-stream", "code.ts"), "text/typescript");
});

test("(4) resolveMime: empty mime → infer (.json)", () => {
  assert.equal(resolveMime("", "data.json"), "application/json");
});

test("(5) resolveMime: binary/octet-stream is also generic", () => {
  assert.equal(resolveMime("binary/octet-stream", "x.csv"), "text/csv");
});

test("(6) resolveMime: unknown extension + octet-stream → octet-stream", () => {
  assert.equal(
    resolveMime("application/octet-stream", "file.unknown-ext"),
    "application/octet-stream",
  );
});

test("(7) resolveMime: charset suffix is stripped and normalized", () => {
  assert.equal(resolveMime("text/plain; charset=utf-8", "x.txt"), "text/plain");
  assert.equal(resolveMime("Text/Plain", "x.txt"), "text/plain");
});

test("(8) resolveMime: filename with no extension + generic mime → octet-stream", () => {
  assert.equal(resolveMime("application/octet-stream", "noext"), "application/octet-stream");
});

test("(9) resolveMime: code extensions map to text mimes", () => {
  for (const [ext, expected] of [
    ["py", "text/x-python"],
    ["sh", "text/x-sh"],
    ["yaml", "text/yaml"],
    ["html", "text/html"],
  ] as const) {
    assert.equal(resolveMime("application/octet-stream", `f.${ext}`), expected);
  }
});

// ── ALLOWED_MIME / MAX_* constants ────────────────────────────────

test("(10) ALLOWED_MIME contains common upload types", () => {
  for (const m of [
    "text/plain", "application/json", "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image/png", "application/octet-stream",
  ]) {
    assert.ok(ALLOWED_MIME.has(m), `expected ${m} in ALLOWED_MIME`);
  }
});

test("(11) MAX_UPLOAD_BYTES = 25 MiB", () => {
  assert.equal(MAX_UPLOAD_BYTES, 25 * 1024 * 1024);
});

test("(12) MAX_FILES_PER_MESSAGE is a small positive integer", () => {
  assert.ok(MAX_FILES_PER_MESSAGE > 0);
  assert.ok(MAX_FILES_PER_MESSAGE <= 50);
});

// ── extractFile - real I/O against tmp files ─────────────────────

test("(13) extractFile: text/plain → ready + full_text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "a.txt");
  await writeFile(path, "hello world", "utf8");
  try {
    const r = await extractFile(path, "text/plain");
    assert.equal(r.status, "ready");
    assert.equal(r.preview, "hello world");
    assert.equal(r.full_text, "hello world");
    assert.equal(r.metadata.length, 11);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(14) extractFile: text/html strips tags, keeps content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "a.html");
  await writeFile(path, "<p>hello <b>world</b></p>", "utf8");
  try {
    const r = await extractFile(path, "text/html");
    assert.equal(r.status, "ready");
    // tags stripped; content preserved (whitespace-collapsed)
    assert.match(r.preview ?? "", /hello/);
    assert.match(r.preview ?? "", /world/);
    assert.doesNotMatch(r.preview ?? "", /<p>/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(15) extractFile: text/html drops <script> + <style> blocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "a.html");
  await writeFile(path, "<style>.x{}</style><script>alert(1)</script><p>good</p>", "utf8");
  try {
    const r = await extractFile(path, "text/html");
    assert.match(r.preview ?? "", /good/);
    assert.doesNotMatch(r.preview ?? "", /alert/);
    assert.doesNotMatch(r.preview ?? "", /\.x\{/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(16) extractFile: application/json reads as text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "a.json");
  await writeFile(path, '{"a":1}', "utf8");
  try {
    const r = await extractFile(path, "application/json");
    assert.equal(r.status, "ready");
    assert.equal(r.full_text, '{"a":1}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(17) extractFile: image/png → ready, no preview, kind=image", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  // We never read the bytes for images - path can be empty.
  const path = join(dir, "a.png");
  await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  try {
    const r = await extractFile(path, "image/png");
    assert.equal(r.status, "ready");
    assert.equal(r.preview, null);
    assert.equal(r.full_text, null);
    assert.equal(r.metadata.kind, "image");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(18) extractFile: unknown mime → ready, kind=binary, no preview", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "blob");
  await writeFile(path, Buffer.from([0x00, 0x01]));
  try {
    const r = await extractFile(path, "application/something-unknown");
    assert.equal(r.status, "ready");
    assert.equal(r.preview, null);
    assert.equal(r.metadata.kind, "binary");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("(19) extractFile: missing file → status=failed", async () => {
  const r = await extractFile("/tmp/does-not-exist-sandcastles-test", "text/plain");
  assert.equal(r.status, "failed");
  assert.ok(typeof r.error === "string" && r.error.length > 0);
});

test("(20) extractFile: long text gets truncated full_text, preview always present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sc-extract-"));
  const path = join(dir, "long.txt");
  // Build a >4 MiB string so full_text becomes null (caller writes elsewhere)
  // but preview still survives at 64 KiB.
  const bigText = "x".repeat(5 * 1024 * 1024);
  await writeFile(path, bigText, "utf8");
  try {
    const r = await extractFile(path, "text/plain");
    assert.equal(r.status, "ready");
    assert.ok(r.preview !== null);
    assert.equal((r.preview ?? "").length, 64 * 1024);
    assert.equal(r.full_text, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
