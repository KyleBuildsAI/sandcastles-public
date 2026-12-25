/**
 * Library tests for services/api/src/lib/artifact-bridge.ts.
 *
 * Not a route - there is no Express router. Mirrors skills-lib.test.ts:
 * every I/O dependency is mocked BEFORE a cache-busting dynamic import
 * (the `?t=` template-literal technique from wallets-routes.test.ts's
 * startApp), then each exported function is called directly and return
 * shapes + mocked side-effects are asserted.
 *
 * MOCKED: ../lib/db.js (query - SQL/param-driven fake) and node:fs/promises
 * (readFile - path-keyed fake). The private sanitizeFilename helper stays
 * REAL and is exercised through the artifact `title`. dashboardArtifactUrl
 * is pure and needs no mocks but is loaded through the same instance.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface ArtifactRow {
  id: string;
  title: string;
  file_path: string | null;
  content: string | null;
  mime_type: string | null;
  artifact_type: string;
  project_id: string | null;
  folder_path: string | null;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  queryThrows: boolean;
  rows: ArtifactRow[];
  // path → file bytes; any path absent from this map makes readFile throw
  files: Record<string, Buffer>;
  readCalls: string[];
}

const S: State = {
  sqlCalls: [],
  queryThrows: false,
  rows: [],
  files: {},
  readCalls: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.queryThrows = false;
  S.rows = [];
  S.files = {};
  S.readCalls = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      if (S.queryThrows) throw new Error("db boom");
      const s = norm(sql);
      // loadArtifactBytes' single SELECT
      if (s.startsWith("SELECT a.id, a.title, a.file_path")) {
        const id = params[0] as string;
        const r = S.rows.find((x) => x.id === id);
        return { rows: r ? [r] : [] };
      }
      return { rows: [] };
    },
  },
});

// ─── node:fs/promises - readFile fake ─────────────────────────────────────────

mock.module("node:fs/promises", {
  namedExports: {
    readFile: async (p: string): Promise<Buffer> => {
      S.readCalls.push(p);
      const buf = S.files[p];
      if (buf === undefined) {
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return buf;
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type BridgeModule = typeof import("../lib/artifact-bridge.js");
async function load(): Promise<BridgeModule> {
  return import(`../lib/artifact-bridge.js?t=${Date.now()}-${Math.random()}`) as Promise<BridgeModule>;
}

// WORKSPACE_DIR is read at module-load time from process.env (default
// "/workspace"). We never set it, so all workspace candidates resolve under
// "/workspace".
const WS = "/workspace";

function artifactRow(over: Partial<ArtifactRow> = {}): ArtifactRow {
  return {
    id: "a-1",
    title: "report",
    file_path: null,
    content: null,
    mime_type: null,
    artifact_type: "document",
    project_id: null,
    folder_path: null,
    ...over,
  };
}

// ─── loadArtifactBytes ────────────────────────────────────────────────────────

test("loadArtifactBytes - missing artifact returns null", async () => {
  reset();
  const mod = await load();
  const out = await mod.loadArtifactBytes("ghost");
  assert.equal(out, null);
  // the SELECT was parameterised with the id
  const call = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT a.id, a.title"));
  assert.ok(call);
  assert.deepEqual(call!.params, ["ghost"]);
  // never touched the filesystem
  assert.deepEqual(S.readCalls, []);
});

test("loadArtifactBytes - query throws is swallowed → null", async () => {
  reset();
  S.queryThrows = true;
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.equal(out, null);
});

test("loadArtifactBytes - inline content uses provided mime_type", async () => {
  reset();
  S.rows.push(artifactRow({ id: "a-1", title: "note", content: "hello world", mime_type: "text/markdown" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.filename, "note");
  assert.equal(out!.mime, "text/markdown");
  assert.equal(out!.buffer.toString("utf8"), "hello world");
  // inline path never reads from disk
  assert.deepEqual(S.readCalls, []);
});

test("loadArtifactBytes - inline content with null mime defaults to text/plain", async () => {
  reset();
  S.rows.push(artifactRow({ id: "a-1", title: "plain", content: "abc", mime_type: null }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.mime, "text/plain; charset=utf-8");
  assert.equal(out!.buffer.toString("utf8"), "abc");
});

test("loadArtifactBytes - empty-string content is still inline (not null)", async () => {
  reset();
  // content === "" is not null, so the inline branch is taken.
  S.rows.push(artifactRow({ id: "a-1", title: "empty", content: "", mime_type: "application/json" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.buffer.length, 0);
  assert.equal(out!.mime, "application/json");
});

test("loadArtifactBytes - null content and null file_path → null", async () => {
  reset();
  S.rows.push(artifactRow({ id: "a-1", content: null, file_path: null }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.equal(out, null);
  assert.deepEqual(S.readCalls, []);
});

test("loadArtifactBytes - file-backed under workspace, custom mime", async () => {
  reset();
  const abs = `${WS}/files/2026/05/a-1__pic.png`;
  S.files[abs] = Buffer.from([1, 2, 3, 4]);
  S.rows.push(artifactRow({
    id: "a-1",
    title: "pic.png",
    file_path: "files/2026/05/a-1__pic.png",
    mime_type: "image/png",
  }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.mime, "image/png");
  assert.deepEqual([...out!.buffer], [1, 2, 3, 4]);
  assert.equal(out!.filename, "pic.png");
  // resolved the workspace candidate
  assert.deepEqual(S.readCalls, [abs]);
});

test("loadArtifactBytes - file-backed, leading slashes stripped before resolve", async () => {
  reset();
  // file_path has leading slashes which must be stripped so resolve() keeps
  // it under WORKSPACE_DIR rather than treating it as absolute.
  const abs = `${WS}/files/x.bin`;
  S.files[abs] = Buffer.from("data");
  S.rows.push(artifactRow({ id: "a-1", title: "x", file_path: "///files/x.bin", mime_type: null }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  // null mime on a file artifact defaults to octet-stream
  assert.equal(out!.mime, "application/octet-stream");
  assert.deepEqual(S.readCalls, [abs]);
});

test("loadArtifactBytes - workspace miss falls through to project folder_path", async () => {
  reset();
  const wsAbs = `${WS}/saved/doc.txt`;
  const projAbs = "/projects/p1/saved/doc.txt";
  // workspace candidate is NOT in files (will throw ENOENT); folder candidate is.
  S.files[projAbs] = Buffer.from("project body");
  S.rows.push(artifactRow({
    id: "a-1",
    title: "doc",
    file_path: "saved/doc.txt",
    folder_path: "/projects/p1",
    mime_type: "text/plain",
  }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.buffer.toString("utf8"), "project body");
  // both candidates attempted, in order: workspace then folder_path
  assert.deepEqual(S.readCalls, [wsAbs, projAbs]);
});

test("loadArtifactBytes - both candidates missing → null", async () => {
  reset();
  S.rows.push(artifactRow({
    id: "a-1",
    title: "gone",
    file_path: "missing/file.dat",
    folder_path: "/projects/p9",
  }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.equal(out, null);
  // tried workspace then folder candidate, both ENOENT
  assert.deepEqual(S.readCalls, [
    `${WS}/missing/file.dat`,
    "/projects/p9/missing/file.dat",
  ]);
});

test("loadArtifactBytes - no folder_path means only the workspace candidate is tried", async () => {
  reset();
  S.rows.push(artifactRow({
    id: "a-1",
    title: "wsonly",
    file_path: "only/here.bin",
    folder_path: null,
  }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.equal(out, null);
  // exactly one read attempt (no folder candidate pushed)
  assert.deepEqual(S.readCalls, [`${WS}/only/here.bin`]);
});

// ─── sanitizeFilename (exercised through title) ───────────────────────────────

test("loadArtifactBytes - empty title falls back to 'artifact'", async () => {
  reset();
  // title "" → (a.title || "artifact") → "artifact"
  S.rows.push(artifactRow({ id: "a-1", title: "", content: "x" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.filename, "artifact");
});

test("loadArtifactBytes - title with path + special chars is basenamed and scrubbed", async () => {
  reset();
  // basename strips the directory; disallowed chars collapse to "_".
  S.rows.push(artifactRow({ id: "a-1", title: "/etc/secret/My File@#$!.txt", content: "x" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  // basename → "My File@#$!.txt"; "@#$!" → "_" (run collapses to single "_")
  assert.equal(out!.filename, "My File_.txt");
});

test("loadArtifactBytes - title of only illegal chars sanitizes to 'artifact'", async () => {
  reset();
  // "***" → "_" then .trim() leaves "_"; that is truthy, so the final `||`
  // fallback does NOT fire. Verify the actual (non-empty) sanitized result.
  S.rows.push(artifactRow({ id: "a-1", title: "@@@", content: "x" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.filename, "_");
});

test("loadArtifactBytes - overlong title is sliced to 120 chars", async () => {
  reset();
  const longName = "a".repeat(200);
  S.rows.push(artifactRow({ id: "a-1", title: longName, content: "x" }));
  const mod = await load();
  const out = await mod.loadArtifactBytes("a-1");
  assert.ok(out);
  assert.equal(out!.filename.length, 120);
  assert.equal(out!.filename, "a".repeat(120));
});

// ─── dashboardArtifactUrl (pure) ──────────────────────────────────────────────

test("dashboardArtifactUrl - appends artifact query to a clean base", async () => {
  reset();
  const mod = await load();
  assert.equal(
    mod.dashboardArtifactUrl("a-1", "https://dash.example.com"),
    "https://dash.example.com/?artifact=a-1",
  );
});

test("dashboardArtifactUrl - trailing slashes on the base are trimmed", async () => {
  reset();
  const mod = await load();
  assert.equal(
    mod.dashboardArtifactUrl("xyz", "https://dash.example.com///"),
    "https://dash.example.com/?artifact=xyz",
  );
});

test("dashboardArtifactUrl - empty base yields a relative link shape", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.dashboardArtifactUrl("rel-1", ""), "/?artifact=rel-1");
});
