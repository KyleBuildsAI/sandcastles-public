/**
 * File generators - pure-function unit tests. No DB, no network.
 * Covers every public generator + the helpers (coerceToTabular,
 * applyColumnMapping, detectMediaSource, isPassthroughExtension).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateText, generateMarkdown, generateHtml,
  generateCsv, generateJson, generateYaml, generateXml,
  generateXlsx, generateZip,
  coerceToTabular, applyColumnMapping,
  detectMediaSource, isPassthroughExtension,
  MIME_BY_EXT,
} from "../lib/files/generators.js";

// ── generateText / generateMarkdown ───────────────────────────────

test("(1) generateText returns utf8 bytes + txt mime", () => {
  const r = generateText("hello world");
  assert.equal(r.extension, "txt");
  assert.equal(r.mime, MIME_BY_EXT.txt);
  assert.equal(r.bytes.toString("utf8"), "hello world");
});

test("(2) generateText handles empty input", () => {
  const r = generateText("");
  assert.equal(r.bytes.length, 0);
});

test("(3) generateMarkdown returns md mime", () => {
  const r = generateMarkdown("# heading\n\nbody");
  assert.equal(r.extension, "md");
  assert.equal(r.mime, MIME_BY_EXT.md);
  assert.equal(r.bytes.toString("utf8"), "# heading\n\nbody");
});

// ── generateHtml ──────────────────────────────────────────────────

test("(4) generateHtml wraps content in HTML5 skeleton", () => {
  const r = generateHtml("<p>hi</p>", "Title");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<!DOCTYPE html>/);
  assert.match(text, /<title>Title<\/title>/);
  assert.match(text, /<body><p>hi<\/p><\/body>/);
});

test("(5) generateHtml escapes < > & in title only", () => {
  const r = generateHtml("body", "<bad>&go");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<title>&lt;bad&gt;&amp;go<\/title>/);
});

test("(6) generateHtml works without title", () => {
  const r = generateHtml("just body");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<title><\/title>/);
});

// ── generateCsv / TSV ─────────────────────────────────────────────

test("(7) generateCsv: header + rows with comma delimiter", () => {
  const r = generateCsv({
    columns: ["name", "age"],
    rows: [["Alice", 30], ["Bob", 25]],
  });
  assert.equal(r.extension, "csv");
  const text = r.bytes.toString("utf8");
  assert.equal(text, "name,age\nAlice,30\nBob,25\n");
});

test("(8) generateCsv: tsv variant uses tab delimiter", () => {
  const r = generateCsv({
    variant: "tsv",
    columns: ["a", "b"],
    rows: [["x", "y"]],
  });
  assert.equal(r.extension, "tsv");
  const text = r.bytes.toString("utf8");
  assert.equal(text, "a\tb\nx\ty\n");
});

test("(9) generateCsv: cells with commas are quoted", () => {
  const r = generateCsv({
    columns: ["text"],
    rows: [["hello, world"]],
  });
  const text = r.bytes.toString("utf8");
  assert.match(text, /"hello, world"/);
});

test("(10) generateCsv: cells with quotes are double-escaped", () => {
  const r = generateCsv({
    columns: ["q"],
    rows: [['she said "hi"']],
  });
  const text = r.bytes.toString("utf8");
  assert.match(text, /"she said ""hi"""/);
});

test("(11) generateCsv: cells with newlines are quoted", () => {
  const r = generateCsv({
    columns: ["c"],
    rows: [["line1\nline2"]],
  });
  const text = r.bytes.toString("utf8");
  assert.match(text, /"line1\nline2"/);
});

test("(12) generateCsv: null cells render as empty", () => {
  const r = generateCsv({
    columns: ["a", "b"],
    rows: [[null, "x"]],
  });
  const text = r.bytes.toString("utf8");
  assert.equal(text, "a,b\n,x\n");
});

test("(13) generateCsv: includeHeader=false omits the header row", () => {
  const r = generateCsv({
    includeHeader: false,
    columns: ["x"],
    rows: [["y"]],
  });
  const text = r.bytes.toString("utf8");
  assert.equal(text, "y\n");
});

// ── generateJson / YAML ───────────────────────────────────────────

test("(14) generateJson: pretty=true emits 2-space indent", () => {
  const r = generateJson({ a: 1 });
  const text = r.bytes.toString("utf8");
  assert.equal(text, "{\n  \"a\": 1\n}\n");
});

test("(15) generateJson: pretty=false emits compact", () => {
  const r = generateJson({ a: 1 }, false);
  const text = r.bytes.toString("utf8");
  assert.equal(text, '{"a":1}\n');
});

test("(16) generateJson: undefined value emits 'null\\n'", () => {
  const r = generateJson(undefined);
  // JSON.stringify(undefined) is undefined - generator falls back to "null"
  assert.equal(r.bytes.toString("utf8"), "null\n");
});

test("(17) generateYaml: emits valid yaml with 2-space indent", () => {
  const r = generateYaml({ a: 1, b: { c: 2 } });
  const text = r.bytes.toString("utf8");
  assert.match(text, /a: 1/);
  assert.match(text, /b:\n {2}c: 2/);
  assert.equal(r.extension, "yaml");
});

// ── generateXml ───────────────────────────────────────────────────

test("(18) generateXml: object → flat tags", () => {
  const r = generateXml({ name: "Alice", age: 30 });
  const text = r.bytes.toString("utf8");
  assert.match(text, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(text, /<name>Alice<\/name>/);
  assert.match(text, /<age>30<\/age>/);
});

test("(19) generateXml: array → <item> elements", () => {
  const r = generateXml([1, 2, 3], "nums");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<nums>/);
  assert.match(text, /<item>1<\/item>/);
  assert.match(text, /<item>3<\/item>/);
});

test("(20) generateXml: special chars are escaped", () => {
  const r = generateXml({ k: "<a&b>" });
  const text = r.bytes.toString("utf8");
  assert.match(text, /<k>&lt;a&amp;b&gt;<\/k>/);
});

test("(21) generateXml: invalid tag chars are sanitized to _", () => {
  const r = generateXml({ "bad name!": "v" });
  const text = r.bytes.toString("utf8");
  assert.match(text, /<bad_name_>/);
});

test("(22) generateXml: null value → self-closing tag", () => {
  const r = generateXml({ k: null });
  const text = r.bytes.toString("utf8");
  assert.match(text, /<k\/>/);
});

// ── coerceToTabular ───────────────────────────────────────────────

test("(23) coerceToTabular: array of objects → header from union of keys", () => {
  const out = coerceToTabular([{ a: 1 }, { b: 2 }]);
  assert.deepEqual(out.columns.sort(), ["a", "b"]);
  assert.equal(out.rows.length, 2);
});

test("(24) coerceToTabular: array of arrays → no headers", () => {
  const out = coerceToTabular([[1, 2], [3, 4]]);
  assert.deepEqual(out.columns, []);
  assert.deepEqual(out.rows, [[1, 2], [3, 4]]);
});

test("(25) coerceToTabular: array of primitives → single 'value' column", () => {
  const out = coerceToTabular([1, 2, 3]);
  assert.deepEqual(out.columns, ["value"]);
  assert.deepEqual(out.rows, [[1], [2], [3]]);
});

test("(26) coerceToTabular: { rows, cols } artifact shape passes through", () => {
  const out = coerceToTabular({ cols: ["x", "y"], rows: [[1, 2], [3, 4]] });
  assert.deepEqual(out.columns, ["x", "y"]);
  assert.deepEqual(out.rows, [[1, 2], [3, 4]]);
});

test("(27) coerceToTabular: { results } → unwrap and recurse", () => {
  const out = coerceToTabular({ results: [{ a: 1 }, { a: 2 }] });
  assert.deepEqual(out.columns, ["a"]);
  assert.equal(out.rows.length, 2);
});

test("(28) coerceToTabular: single object → one row, keys=headers", () => {
  const out = coerceToTabular({ x: 1, y: 2 });
  assert.deepEqual(out.columns, ["x", "y"]);
  assert.deepEqual(out.rows, [[1, 2]]);
});

test("(29) coerceToTabular: null → empty", () => {
  const out = coerceToTabular(null);
  assert.deepEqual(out.columns, []);
  assert.deepEqual(out.rows, []);
});

test("(30) coerceToTabular: empty array → empty", () => {
  const out = coerceToTabular([]);
  assert.deepEqual(out.columns, []);
  assert.deepEqual(out.rows, []);
});

test("(31) coerceToTabular: scalar → one cell", () => {
  const out = coerceToTabular("hello");
  assert.deepEqual(out.columns, ["value"]);
  assert.deepEqual(out.rows, [["hello"]]);
});

test("(32) coerceToTabular: array of objects with nested values stringifies", () => {
  const out = coerceToTabular([{ a: { nested: 1 } }]);
  assert.equal(out.rows[0][0], '{"nested":1}');
});

// ── applyColumnMapping ────────────────────────────────────────────

test("(33) applyColumnMapping: empty mapping → returns source unchanged", () => {
  const src = { columns: ["a"], rows: [[1]] as Array<Array<string | number | boolean | null>> };
  const out = applyColumnMapping(src, {});
  assert.equal(out, src);
});

test("(34) applyColumnMapping: re-orders columns by mapping order", () => {
  const src = { columns: ["a", "b"], rows: [[1, 2], [3, 4]] as Array<Array<string | number | boolean | null>> };
  const out = applyColumnMapping(src, { B: "b", A: "a" });
  assert.deepEqual(out.columns, ["B", "A"]);
  assert.deepEqual(out.rows, [[2, 1], [4, 3]]);
});

test("(35) applyColumnMapping: dotted-path lookup uses raw objects", () => {
  const src = { columns: ["user"], rows: [[null]] as Array<Array<string | number | boolean | null>> };
  const out = applyColumnMapping(src, { Email: "user.email" }, [{ user: { email: "a@b.c" } }]);
  assert.deepEqual(out.rows, [["a@b.c"]]);
});

test("(36) applyColumnMapping: missing dotted path → null", () => {
  const out = applyColumnMapping(
    { columns: ["x"], rows: [[null]] },
    { K: "x.missing" },
    [{ x: {} }],
  );
  assert.deepEqual(out.rows, [[null]]);
});

// ── detectMediaSource ─────────────────────────────────────────────

test("(37) detectMediaSource: null/undefined returns null", () => {
  assert.equal(detectMediaSource(null), null);
  assert.equal(detectMediaSource(undefined), null);
});

test("(38) detectMediaSource: UUID string → fileId", () => {
  const out = detectMediaSource("12345678-1234-1234-1234-123456789012");
  assert.deepEqual(out, { fileId: "12345678-1234-1234-1234-123456789012" });
});

test("(39) detectMediaSource: http(s) URL → url", () => {
  const out = detectMediaSource("https://example.com/a.png");
  assert.deepEqual(out, { url: "https://example.com/a.png" });
});

test("(40) detectMediaSource: workspace-prefixed path → storagePath", () => {
  const out = detectMediaSource("/workspace/files/x.bin");
  assert.deepEqual(out, { storagePath: "files/x.bin" });
});

test("(41) detectMediaSource: 'files/...' path → storagePath", () => {
  const out = detectMediaSource("files/foo.bin");
  assert.deepEqual(out, { storagePath: "files/foo.bin" });
});

test("(42) detectMediaSource: random string → null", () => {
  assert.equal(detectMediaSource("not-a-uuid-or-path"), null);
});

test("(43) detectMediaSource: { bytes: Buffer } → bytes", () => {
  const buf = Buffer.from("ok");
  const out = detectMediaSource({ bytes: buf, mime: "text/plain" });
  assert.equal(out?.bytes, buf);
  assert.equal(out?.mimeType, "text/plain");
});

test("(44) detectMediaSource: { bytes: base64 string } → decoded bytes", () => {
  const b64 = Buffer.from("hello").toString("base64");
  const out = detectMediaSource({ bytes: b64 });
  assert.equal(out?.bytes?.toString("utf8"), "hello");
});

test("(45) detectMediaSource: { file_id } → fileId", () => {
  const out = detectMediaSource({ file_id: "abc", mime_type: "image/png", file_extension: "png" });
  assert.equal(out?.fileId, "abc");
  assert.equal(out?.sourceExtension, "png");
});

test("(46) detectMediaSource: { storage_path } → storagePath", () => {
  const out = detectMediaSource({ storage_path: "files/y.bin" });
  assert.equal(out?.storagePath, "files/y.bin");
});

test("(47) detectMediaSource: nested { file: {...} } recurses", () => {
  const out = detectMediaSource({ file: { file_id: "nested-id" } });
  assert.equal(out?.fileId, "nested-id");
});

// ── isPassthroughExtension ────────────────────────────────────────

test("(48) isPassthroughExtension: image/audio/video extensions are true", () => {
  for (const ext of ["png", "jpg", "jpeg", "webp", "svg", "gif", "mp3", "wav", "m4a", "mp4", "mov", "webm"]) {
    assert.equal(isPassthroughExtension(ext), true, `expected ${ext} to be passthrough`);
  }
});

test("(49) isPassthroughExtension: case-insensitive", () => {
  assert.equal(isPassthroughExtension("PNG"), true);
  assert.equal(isPassthroughExtension("Mp3"), true);
});

test("(50) isPassthroughExtension: non-media extensions are false", () => {
  for (const ext of ["pdf", "docx", "csv", "json", "txt", "html"]) {
    assert.equal(isPassthroughExtension(ext), false, `expected ${ext} to NOT be passthrough`);
  }
});

// ── generateXlsx (coarse - verify zip header) ─────────────────────

test("(51) generateXlsx: returns xlsx mime + non-empty bytes", () => {
  const r = generateXlsx({
    sheets: [
      { name: "Sheet1", columns: ["a", "b"], rows: [[1, 2], [3, 4]] },
    ],
  });
  assert.equal(r.extension, "xlsx");
  assert.equal(r.mime, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  // .xlsx is a zip file → starts with the PK\x03\x04 signature.
  assert.equal(r.bytes[0], 0x50);
  assert.equal(r.bytes[1], 0x4b);
});

test("(52) generateXlsx: empty sheets array gets a placeholder", () => {
  const r = generateXlsx({ sheets: [] });
  assert.ok(r.bytes.length > 0);
});

test("(53) generateXlsx: sheet name >31 chars truncates without throwing", () => {
  const longName = "a".repeat(50);
  const r = generateXlsx({
    sheets: [{ name: longName, rows: [["x"]] }],
  });
  assert.ok(r.bytes.length > 0);
});

// ── generateZip ───────────────────────────────────────────────────

test("(54) generateZip: empty entries → valid zip", async () => {
  const r = await generateZip([]);
  assert.equal(r.extension, "zip");
  // PK\x03\x04 OR PK\x05\x06 (empty central dir)
  assert.equal(r.bytes[0], 0x50);
  assert.equal(r.bytes[1], 0x4b);
});

test("(55) generateZip: single text entry round-trips", async () => {
  const r = await generateZip([{ path: "hello.txt", bytes: "world" }]);
  assert.equal(r.extension, "zip");
  assert.equal(r.mime, MIME_BY_EXT.zip);
  // Zip should contain the filename
  assert.match(r.bytes.toString("binary"), /hello\.txt/);
});
