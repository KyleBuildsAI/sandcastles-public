/**
 * Library tests for services/api/src/lib/artifacts/chat-extract.ts.
 *
 * Not a route - a pure-ish library module. The only I/O dependency is
 * `query` from ../db.js, which we mock BEFORE a cache-busting dynamic
 * import (the `?t=` template-literal technique from
 * wallets-routes.test.ts's startApp). classify.js is the REAL pure
 * classifier (kept for free coverage of the renderer/auto-open paths).
 *
 * Each test asserts the returned created-count, the SQL captured by the
 * db mock (params + statement), and the soft-fail behaviour on DB error.
 */
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the db mock ──────────────────────────────

interface InsertCall {
  sql: string;
  params: unknown[];
}

interface DbState {
  inserts: InsertCall[];
  throwOnInsert: boolean;
  throwOnNth: number | null; // throw only on the Nth insert (1-based); else throw all when throwOnInsert
}

const dbState: DbState = {
  inserts: [],
  throwOnInsert: false,
  throwOnNth: null,
};

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("INSERT INTO artifacts")) {
        dbState.inserts.push({ sql: s, params });
        const idx = dbState.inserts.length; // 1-based
        if (dbState.throwOnNth !== null) {
          if (idx === dbState.throwOnNth) throw new Error("boom insert");
        } else if (dbState.throwOnInsert) {
          throw new Error("boom insert");
        }
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type ChatExtractModule = typeof import("../lib/artifacts/chat-extract.js");
async function load(): Promise<ChatExtractModule> {
  return import(`../lib/artifacts/chat-extract.js?t=${Date.now()}-${Math.random()}`) as Promise<ChatExtractModule>;
}

interface Ctx {
  conversationId: string;
  messageId: string;
  projectId: string | null;
  titleHint?: string;
}

function makeCtx(over: Partial<Ctx> = {}): Ctx {
  return {
    conversationId: "conv-1",
    messageId: "msg-1",
    projectId: "proj-1",
    ...over,
  };
}

beforeEach(() => {
  dbState.inserts = [];
  dbState.throwOnInsert = false;
  dbState.throwOnNth = null;
});

// A fence block helper. lang tag + body. Caller controls body size.
function fence(lang: string, body: string): string {
  return "```" + lang + "\n" + body + "\n```";
}

// ─── Guard: empty / too-short content ─────────────────────────────────────────

test("returns 0 for empty string", async () => {
  const mod = await load();
  const n = await mod.extractArtifactsFromMessage("", makeCtx());
  assert.equal(n, 0);
  assert.equal(dbState.inserts.length, 0);
});

test("returns 0 for content shorter than 100 chars", async () => {
  const mod = await load();
  // Even with a valid-looking fence, the length guard fires first.
  const short = fence("html", "<div>hi</div>");
  assert.ok(short.length < 100);
  const n = await mod.extractArtifactsFromMessage(short, makeCtx());
  assert.equal(n, 0);
  assert.equal(dbState.inserts.length, 0);
});

// ─── Fenced extraction - preview langs ────────────────────────────────────────

test("extracts an HTML fenced block (≥200 chars) → 1 artifact, correct params", async () => {
  const mod = await load();
  const body = "<section>" + "x".repeat(250) + "</section>";
  const content = "Here is some HTML:\n\n" + fence("html", body) + "\n\nthat is all done here.";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts.length, 1);
  const call = dbState.inserts[0];
  assert.match(call.sql, /INSERT INTO artifacts/);
  // params: conv, msg, project, title, content, type, mime, renderer, prev, edit, autoopen
  const p = call.params;
  assert.equal(p[0], "conv-1");
  assert.equal(p[1], "msg-1");
  assert.equal(p[2], "proj-1");
  assert.match(String(p[3]), /^HTML block \(\d+ lines\)$/);
  assert.equal(p[4], body); // trimmed body persisted verbatim
  assert.equal(p[5], "html"); // artifact_type from classifier
  assert.equal(p[7], "iframe"); // renderer_type
  assert.equal(p[8], true); // is_previewable
  assert.equal(p[10], "auto"); // auto_open_preference for html
});

test("titleHint prefixes the artifact title", async () => {
  const mod = await load();
  const body = "<div>" + "y".repeat(250) + "</div>";
  const content = "intro text padding padding padding padding\n" + fence("html", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx({ titleHint: "MyAgent" }));
  assert.equal(n, 1);
  assert.match(String(dbState.inserts[0].params[3]), /^MyAgent · HTML block \(\d+ lines\)$/);
});

test("qualifies a short-body fence by line count (≥8 lines, <200 chars)", async () => {
  const mod = await load();
  // 8 short lines, each "ab" → well under 200 chars but ≥ MIN_LINES.
  const body = Array.from({ length: 8 }, () => "ab").join("\n");
  assert.ok(body.length < 200);
  const content = "lots of leading text to clear the 100-character outer guard here ok padding padding\n" + fence("md", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  // md → markdown renderer; <=10 lines → 'button'
  const p = dbState.inserts[0].params;
  assert.equal(p[5], "markdown");
  assert.equal(p[7], "markdown");
  assert.equal(p[10], "button");
});

test("markdown ≥11 lines → auto_open_preference 'auto'", async () => {
  const mod = await load();
  const body = Array.from({ length: 12 }, (_v, i) => `line ${i}`).join("\n");
  const content = "preamble that is long enough to pass the 100 char gate padding pad\n" + fence("markdown", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[10], "auto");
});

test("skips fenced blocks that are both too short AND too few lines", async () => {
  const mod = await load();
  // 3 lines, < 200 chars → filtered out by fenceExtract.
  const tiny = fence("html", "<p>1</p>\n<p>2</p>\n<p>3</p>");
  // Pad surrounding text so the 100-char outer guard passes.
  const content = "padding ".repeat(20) + "\n" + tiny;
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 0);
  assert.equal(dbState.inserts.length, 0);
});

test("ignores fences with non-preview language tags", async () => {
  const mod = await load();
  const body = "print('hello')\n".repeat(20); // long python block
  const content = "explanatory text long enough to pass guard padding padding pad\n" + fence("python", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 0);
  assert.equal(dbState.inserts.length, 0);
});

test("handles fence with no language tag (falls through to no preview)", async () => {
  const mod = await load();
  const body = "x".repeat(250);
  const content = "padding padding padding padding padding padding padding pad\n```\n" + body + "\n```";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  // No lang tag → langRaw "" → not in PREVIEW_LANGS → skipped.
  assert.equal(n, 0);
});

test("covers each preview-lang ext synthesis (svg, mermaid, react)", async () => {
  const mod = await load();
  const big = "z".repeat(250);
  // svg fence
  const svgContent = "padding padding padding padding padding padding pad\n" + fence("svg", "<g>" + big + "</g>");
  assert.equal(await mod.extractArtifactsFromMessage(svgContent, makeCtx()), 1);
  assert.equal(dbState.inserts[0].params[5], "svg");
  assert.equal(dbState.inserts[0].params[7], "svg");
  assert.equal(dbState.inserts[0].params[10], "auto");

  dbState.inserts = [];
  const mmdContent = "padding padding padding padding padding padding pad\n" + fence("mermaid", "graph TD\n" + big);
  assert.equal(await mod.extractArtifactsFromMessage(mmdContent, makeCtx()), 1);
  assert.equal(dbState.inserts[0].params[5], "mermaid");
  assert.equal(dbState.inserts[0].params[7], "mermaid");

  dbState.inserts = [];
  const reactContent = "padding padding padding padding padding padding pad\n" + fence("jsx", "export default () => <div>" + big + "</div>");
  assert.equal(await mod.extractArtifactsFromMessage(reactContent, makeCtx()), 1);
  // react classifies as react / code renderer, button
  assert.equal(dbState.inserts[0].params[5], "react");
  assert.equal(dbState.inserts[0].params[7], "code");
  assert.equal(dbState.inserts[0].params[10], "button");
});

test("multiple qualifying fenced blocks → multiple artifacts with indexed filenames", async () => {
  const mod = await load();
  const big = "q".repeat(250);
  const content =
    "lead text padding padding padding padding padding\n" +
    fence("html", "<a>" + big + "</a>") +
    "\nbetween\n" +
    fence("svg", "<svg-inner>" + big + "</svg-inner>");
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 2);
  assert.equal(dbState.inserts.length, 2);
  assert.equal(dbState.inserts[0].params[5], "html");
  assert.equal(dbState.inserts[1].params[5], "svg");
});

// ─── Unfenced document detection (only when no fenced blocks qualify) ─────────

test("detects unfenced HTML doctype document", async () => {
  const mod = await load();
  const content = "<!DOCTYPE html>\n<html><head><title>T</title></head><body>" + "h".repeat(80) + "</body></html>";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[5], "html");
  // whole content persisted (not trimmed-fence body) for the unfenced case
  assert.equal(dbState.inserts[0].params[4], content);
});

test("detects unfenced <html> tag without doctype", async () => {
  const mod = await load();
  const content = "Some preamble.\n<html lang=\"en\"><body>" + "b".repeat(120) + "</body></html>";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[5], "html");
});

test("detects a top-level unfenced <svg> document", async () => {
  const mod = await load();
  const content = "<svg xmlns=\"http://www.w3.org/2000/svg\">" + "<rect/>".repeat(40) + "</svg>";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[5], "svg");
});

test("detects inline-<svg> branch (contains '<svg ' and ends with </svg>)", async () => {
  const mod = await load();
  // Does NOT start with <svg, but contains "<svg " and trimmed content ends with </svg>.
  const content = "Diagram below:\n<div><svg width=\"10\">" + "<line/>".repeat(40) + "</svg>\n";
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[5], "svg");
});

test("non-doc, non-svg unfenced content with no qualifying fences → 0", async () => {
  const mod = await load();
  // Long plain prose, no fences, no html/svg markers.
  const content = "This is just a long paragraph of plain text. ".repeat(6);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 0);
  assert.equal(dbState.inserts.length, 0);
});

test("fenced blocks take precedence; unfenced docs not double-counted", async () => {
  const mod = await load();
  const big = "w".repeat(250);
  // Body contains an html fence AND a raw <html>; fenced wins, unfenced ignored.
  const content =
    "<html><body>raw</body></html>\n" +
    "padding padding padding padding padding\n" +
    fence("html", "<main>" + big + "</main>");
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1); // only the fenced block, not the raw doc
});

// ─── DB soft-fail behaviour ───────────────────────────────────────────────────

test("soft-fails when the INSERT throws → returns 0 created, does not propagate", async () => {
  const mod = await load();
  dbState.throwOnInsert = true;
  const body = "<x>" + "e".repeat(250) + "</x>";
  const content = "padding padding padding padding padding padding pad\n" + fence("html", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 0); // created not incremented when insert throws
  assert.equal(dbState.inserts.length, 1); // insert was attempted
});

test("partial failure: only the throwing block is dropped from the count", async () => {
  const mod = await load();
  dbState.throwOnNth = 1; // first insert throws, second succeeds
  const big = "p".repeat(250);
  const content =
    "lead padding padding padding padding padding\n" +
    fence("html", "<a>" + big + "</a>") +
    "\nmid\n" +
    fence("svg", "<svg-inner>" + big + "</svg-inner>");
  const n = await mod.extractArtifactsFromMessage(content, makeCtx());
  assert.equal(n, 1); // first failed (soft), second succeeded
  assert.equal(dbState.inserts.length, 2);
});

// ─── projectId null + status/created_by literals in SQL ───────────────────────

test("persists with null projectId and system/ready literals in SQL", async () => {
  const mod = await load();
  const body = "<p>" + "n".repeat(250) + "</p>";
  const content = "padding padding padding padding padding padding pad\n" + fence("html", body);
  const n = await mod.extractArtifactsFromMessage(content, makeCtx({ projectId: null }));
  assert.equal(n, 1);
  assert.equal(dbState.inserts[0].params[2], null);
  assert.match(dbState.inserts[0].sql, /'system','ready'/);
});
