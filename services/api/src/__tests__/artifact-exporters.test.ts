/**
 * Artifact exporters - pure renderer tests for documents, spreadsheets,
 * meetings, and inline-content artifact types. No DB; the only dep is
 * the shared file generators (docx/xlsx) which is already covered.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  exportArtifact, EXPORT_FORMATS, UnsupportedExportError,
} from "../lib/artifacts/exporters.js";

interface ArtifactRowMin {
  id: string;
  title: string;
  artifact_type: string;
  content: string | null;
  structured_data: unknown;
  mime_type: string | null;
}

function art(overrides: Partial<ArtifactRowMin> = {}): ArtifactRowMin {
  return {
    id: "id-1",
    title: "Test",
    artifact_type: "document",
    content: "<p>hello</p>",
    structured_data: null,
    mime_type: null,
    ...overrides,
  };
}

// ── Document exports ──────────────────────────────────────────────

test("(1) document → md: produces title heading + body", async () => {
  const r = await exportArtifact(art({ title: "Doc", content: "<p>body</p>" }), "md");
  assert.equal(r.extension, "md");
  const text = r.bytes.toString("utf8");
  assert.match(text, /^# Doc/);
  assert.match(text, /body/);
});

test("(2) document → txt: title underlined with ===", async () => {
  const r = await exportArtifact(art({ title: "T", content: "<p>x</p>" }), "txt");
  const text = r.bytes.toString("utf8");
  assert.match(text, /^T\n=/);
  assert.match(text, /x/);
});

test("(3) document → html: wraps body inside <body>", async () => {
  const r = await exportArtifact(art({ title: "T", content: "<p>x</p>" }), "html");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<!DOCTYPE html>/);
  assert.match(text, /<h1>T<\/h1>/);
  assert.match(text, /<p>x<\/p>/);
});

test("(4) document → html: title HTML-escaped", async () => {
  const r = await exportArtifact(art({ title: "<bad>", content: "" }), "html");
  const text = r.bytes.toString("utf8");
  assert.match(text, /<h1>&lt;bad&gt;<\/h1>/);
});

test("(5) document → md: ul becomes '- ' bullets", async () => {
  const r = await exportArtifact(art({ content: "<ul><li>one</li><li>two</li></ul>" }), "md");
  const text = r.bytes.toString("utf8");
  assert.match(text, /- one/);
  assert.match(text, /- two/);
});

test("(6) document → md: ol becomes numbered list", async () => {
  const r = await exportArtifact(art({ content: "<ol><li>a</li><li>b</li></ol>" }), "md");
  const text = r.bytes.toString("utf8");
  assert.match(text, /1\. a/);
  assert.match(text, /2\. b/);
});

test("(7) document → md: <strong>/<em> become **/*", async () => {
  const r = await exportArtifact(art({ content: "<p><strong>bold</strong> <em>italic</em></p>" }), "md");
  const text = r.bytes.toString("utf8");
  assert.match(text, /\*\*bold\*\*/);
  assert.match(text, /\*italic\*/);
});

test("(8) document → docx: returns docx mime + zip-magic bytes", async () => {
  const r = await exportArtifact(art({ title: "T", content: "<p>x</p>" }), "docx");
  assert.equal(r.extension, "docx");
  assert.equal(r.mime, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  // .docx is a zip; first two bytes are PK
  assert.equal(r.bytes[0], 0x50);
  assert.equal(r.bytes[1], 0x4b);
});

test("(9) document → pdf: throws UnsupportedExportError (extension point)", async () => {
  await assert.rejects(
    () => exportArtifact(art(), "pdf"),
    UnsupportedExportError,
  );
});

test("(10) document → unknown format: throws UnsupportedExportError", async () => {
  await assert.rejects(
    () => exportArtifact(art(), "weird"),
    UnsupportedExportError,
  );
});

// ── Spreadsheet exports ───────────────────────────────────────────

test("(11) spreadsheet → csv with cols + rows", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      content: null,
      structured_data: { cols: ["a", "b"], rows: [["1", "2"], ["3", "4"]] },
    }),
    "csv",
  );
  const text = r.bytes.toString("utf8");
  assert.equal(text, "a,b\n1,2\n3,4\n");
});

test("(12) spreadsheet → csv: cells with commas get quoted", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      content: null,
      structured_data: { cols: ["x"], rows: [["a, b"]] },
    }),
    "csv",
  );
  const text = r.bytes.toString("utf8");
  assert.match(text, /"a, b"/);
});

test("(13) spreadsheet → json: cols + rows → array of header-keyed objects", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      content: null,
      structured_data: { cols: ["k"], rows: [["v1"], ["v2"]] },
    }),
    "json",
  );
  const text = r.bytes.toString("utf8");
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, [{ k: "v1" }, { k: "v2" }]);
});

test("(14) spreadsheet → json: no cols → array of arrays", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      content: null,
      structured_data: { rows: [["x", "y"]] },
    }),
    "json",
  );
  const parsed = JSON.parse(r.bytes.toString("utf8"));
  assert.deepEqual(parsed, [["x", "y"]]);
});

test("(15) spreadsheet → html: includes <table>, escaped cells", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      title: "Sheet",
      content: null,
      structured_data: { cols: ["a"], rows: [["<x>"]] },
    }),
    "html",
  );
  const text = r.bytes.toString("utf8");
  assert.match(text, /<table>/);
  assert.match(text, /<th>a<\/th>/);
  assert.match(text, /<td>&lt;x&gt;<\/td>/);
});

test("(16) spreadsheet → xlsx: returns xlsx zip bytes", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "spreadsheet",
      title: "Sheet",
      content: null,
      structured_data: { cols: ["a", "b"], rows: [["1", "2"]] },
    }),
    "xlsx",
  );
  assert.equal(r.extension, "xlsx");
  assert.equal(r.bytes[0], 0x50); // PK
});

test("(17) spreadsheet → null structured_data: empty body but valid output", async () => {
  const r = await exportArtifact(
    art({ artifact_type: "spreadsheet", content: null, structured_data: null }),
    "csv",
  );
  // Single trailing newline from `lines.join("\n") + "\n"`
  assert.equal(r.bytes.toString("utf8"), "\n");
});

// ── Meeting exports ───────────────────────────────────────────────

test("(18) meeting → txt: includes section headers", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "meeting_recording",
      title: "Standup",
      content: null,
      structured_data: { transcript: "T", notes: "N", summary: "S", action_items: ["a1"] },
    }),
    "txt",
  );
  const text = r.bytes.toString("utf8");
  assert.match(text, /Standup/);
  assert.match(text, /TRANSCRIPT/);
  assert.match(text, /NOTES/);
  assert.match(text, /SUMMARY/);
  assert.match(text, /ACTION ITEMS/);
  assert.match(text, /- a1/);
});

test("(19) meeting → md: H1 title + ## section headers", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "meeting_recording",
      title: "M",
      content: null,
      structured_data: { transcript: "x" },
    }),
    "md",
  );
  const text = r.bytes.toString("utf8");
  assert.match(text, /^# M/);
  assert.match(text, /## Transcript/);
});

test("(20) meeting → json: returns structured fields", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "meeting_recording",
      title: "M",
      content: null,
      structured_data: { transcript: "t", action_items: ["a", "b"] },
    }),
    "json",
  );
  const parsed = JSON.parse(r.bytes.toString("utf8"));
  assert.equal(parsed.transcript, "t");
  assert.deepEqual(parsed.action_items, ["a", "b"]);
});

test("(21) meeting → action_items as string: split on newline", async () => {
  const r = await exportArtifact(
    art({
      artifact_type: "meeting_recording",
      title: "M",
      content: null,
      structured_data: { action_items: "- thing one\n- thing two" },
    }),
    "json",
  );
  const parsed = JSON.parse(r.bytes.toString("utf8"));
  assert.deepEqual(parsed.action_items, ["thing one", "thing two"]);
});

test("(22) meeting → unknown format: throws UnsupportedExportError", async () => {
  await assert.rejects(
    () => exportArtifact(art({ artifact_type: "meeting_recording", content: null, structured_data: {} }), "weird"),
    UnsupportedExportError,
  );
});

// ── Inline-content types (markdown, code, json, text, html) ───────

test("(23) markdown artifact → html wraps content in <pre>", async () => {
  const r = await exportArtifact(
    art({ artifact_type: "markdown", title: "T", content: "# Hi" }),
    "html",
  );
  const text = r.bytes.toString("utf8");
  assert.match(text, /<pre># Hi<\/pre>/);
});

test("(24) text artifact → txt verbatim passthrough", async () => {
  const r = await exportArtifact(
    art({ artifact_type: "text", title: "T", content: "raw text" }),
    "txt",
  );
  assert.equal(r.bytes.toString("utf8"), "raw text");
  assert.equal(r.mime, "text/plain; charset=utf-8");
});

test("(25) json artifact → json passthrough with mime", async () => {
  const r = await exportArtifact(
    art({ artifact_type: "json", title: "T", content: '{"a":1}' }),
    "json",
  );
  assert.equal(r.bytes.toString("utf8"), '{"a":1}');
  assert.equal(r.mime, "application/json; charset=utf-8");
});

test("(26) code artifact → txt passthrough", async () => {
  const r = await exportArtifact(
    art({ artifact_type: "code", title: "T", content: "console.log(1)" }),
    "txt",
  );
  assert.equal(r.bytes.toString("utf8"), "console.log(1)");
});

// ── Unknown artifact types ───────────────────────────────────────

test("(27) unknown artifact_type → throws UnsupportedExportError", async () => {
  await assert.rejects(
    () => exportArtifact(art({ artifact_type: "imaginary" }), "txt"),
    UnsupportedExportError,
  );
});

// ── EXPORT_FORMATS map ────────────────────────────────────────────

test("(28) EXPORT_FORMATS exposes core artifact types", () => {
  for (const t of ["document", "spreadsheet", "meeting_recording", "transcript", "notes"]) {
    assert.ok(Array.isArray(EXPORT_FORMATS[t]), `missing ${t} in EXPORT_FORMATS`);
    assert.ok(EXPORT_FORMATS[t].length > 0);
  }
});

test("(29) UnsupportedExportError carries name + message", () => {
  const e = new UnsupportedExportError("doc", "pdf");
  assert.equal(e.name, "UnsupportedExportError");
  assert.match(e.message, /doc/);
  assert.match(e.message, /pdf/);
});

test("(30) format casing is normalized to lowercase", async () => {
  const r = await exportArtifact(art({ content: "<p>x</p>", title: "T" }), "MD");
  assert.equal(r.extension, "md");
});
