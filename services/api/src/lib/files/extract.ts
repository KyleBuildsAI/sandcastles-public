/**
 * Per-file text extraction.
 *
 * Mime-first dispatch with extension fallback - browsers routinely
 * send application/octet-stream for files the OS doesn't have a
 * registered type for (.md, .ts, .py, .rs, …). For those we infer
 * from the extension before falling back to "binary, no preview."
 *
 * Backends:
 *   text/*, application/json/yaml/xml/javascript    → readFile + utf8 + html-strip
 *   application/pdf                                 → pdf-parse (lazy import)
 *   application/vnd.openxmlformats…wordprocessing   → mammoth (lazy import)
 *   application/vnd.openxmlformats…spreadsheet      → xlsx (lazy import)
 *   application/vnd.ms-excel                        → xlsx (legacy .xls)
 *   image/*                                         → no text; status ready
 *   else                                            → binary; status ready, no preview
 *
 * Caps:
 *   - 64 KB inline preview (extracted_text_preview column)
 *   - 4 MB on-disk extracted text file (extracted_text_path)
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export interface ExtractResult {
  status: "ready" | "processing" | "failed";
  preview: string | null;
  full_text: string | null;
  metadata: Record<string, unknown>;
  error?: string;
}

const PREVIEW_CHARS = 64 * 1024;
const FULL_TEXT_CHARS = 4 * 1024 * 1024;

const TEXT_LIKE = new Set<string>([
  "text/plain", "text/markdown", "text/csv", "text/html", "text/css",
  "text/xml", "text/yaml",
  "text/typescript", "text/javascript", "text/x-python", "text/x-sh",
  "application/json", "application/xml", "application/yaml",
  "application/javascript", "application/x-yaml",
]);

// Extension → canonical mime map. Used when the upstream Content-Type
// is missing or generic (octet-stream). Lowercase, no leading dot.
const EXT_MIME: Record<string, string> = {
  txt: "text/plain", text: "text/plain", log: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdown: "text/markdown",
  csv: "text/csv",
  json: "application/json", jsonl: "application/json", ndjson: "application/json",
  yaml: "text/yaml", yml: "text/yaml",
  xml: "application/xml",
  html: "text/html", htm: "text/html",
  css: "text/css",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  ts: "text/typescript", tsx: "text/typescript", jsx: "text/javascript",
  py: "text/x-python", rb: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", c: "text/plain", h: "text/plain",
  cpp: "text/plain", cc: "text/plain", hpp: "text/plain",
  cs: "text/plain", swift: "text/plain", php: "text/plain", lua: "text/plain",
  sh: "text/x-sh", bash: "text/x-sh", zsh: "text/x-sh", fish: "text/x-sh",
  sql: "text/plain", graphql: "text/plain", gql: "text/plain",
  toml: "text/plain", ini: "text/plain", env: "text/plain", conf: "text/plain",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  png: "image/png",
  jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

/** Resolve mime + filename into a canonical mime. Untrustworthy
 *  client values like application/octet-stream and empty strings
 *  are replaced with the extension-derived guess. */
export function resolveMime(rawMime: string, filename: string): string {
  const m = (rawMime ?? "").toLowerCase().split(";")[0].trim();
  const isGeneric = !m || m === "application/octet-stream" || m === "binary/octet-stream";
  if (!isGeneric) return m;
  const ext = extname(filename).slice(1).toLowerCase();
  if (ext && EXT_MIME[ext]) return EXT_MIME[ext];
  return m || "application/octet-stream";
}

function looksLikeText(mime: string): boolean {
  if (TEXT_LIKE.has(mime)) return true;
  return mime.startsWith("text/");
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function extractPdf(absPath: string): Promise<ExtractResult> {
  try {
    // Import the inner module directly. The pdf-parse v1 index.js
    // runs a debug self-test against ./test/data/05-versions-space.pdf
    // when require.main === module - bundlers and ESM-via-import can
    // trigger this branch in some Node setups, so we bypass index.js
    // entirely and pull lib/pdf-parse.js. Lazy-imported so non-PDF
    // uploads don't pay the load cost.
    // @ts-expect-error - deep import has no types but the runtime path is stable.
    const mod = (await import("pdf-parse/lib/pdf-parse.js")) as unknown as {
      default?: (b: Buffer) => Promise<{ text: string; numpages?: number; info?: unknown }>;
    } & ((b: Buffer) => Promise<{ text: string; numpages?: number; info?: unknown }>);
    const fn = (mod.default ?? mod) as (b: Buffer) => Promise<{ text: string; numpages?: number; info?: unknown }>;
    const buf = await readFile(absPath);
    const r = await fn(buf);
    const text = (r.text ?? "").trim();
    return {
      status: "ready",
      preview: text.slice(0, PREVIEW_CHARS),
      full_text: text.length <= FULL_TEXT_CHARS ? text : null,
      metadata: { pages: r.numpages ?? null, length: text.length, kind: "pdf" },
    };
  } catch (err) {
    return { status: "failed", preview: null, full_text: null, metadata: { kind: "pdf" }, error: err instanceof Error ? err.message : String(err) };
  }
}

async function extractDocx(absPath: string): Promise<ExtractResult> {
  try {
    const mammoth = (await import("mammoth")) as unknown as {
      extractRawText: (input: { path: string }) => Promise<{ value: string; messages: unknown[] }>;
    };
    const r = await mammoth.extractRawText({ path: absPath });
    const text = (r.value ?? "").trim();
    return {
      status: "ready",
      preview: text.slice(0, PREVIEW_CHARS),
      full_text: text.length <= FULL_TEXT_CHARS ? text : null,
      metadata: { length: text.length, kind: "docx", warnings: (r.messages ?? []).length },
    };
  } catch (err) {
    return { status: "failed", preview: null, full_text: null, metadata: { kind: "docx" }, error: err instanceof Error ? err.message : String(err) };
  }
}

async function extractXlsx(absPath: string): Promise<ExtractResult> {
  try {
    // xlsx is published as CommonJS; under ESM dynamic import it lands
    // on .default. Pick whichever shape exposes readFile + utils.
    type XlsxApi = {
      readFile: (path: string, opts?: Record<string, unknown>) => {
        SheetNames: string[]; Sheets: Record<string, unknown>;
      };
      read?: (data: Buffer, opts?: Record<string, unknown>) => {
        SheetNames: string[]; Sheets: Record<string, unknown>;
      };
      utils: { sheet_to_csv: (ws: unknown, opts?: Record<string, unknown>) => string };
    };
    const mod = (await import("xlsx")) as unknown as XlsxApi & { default?: XlsxApi };
    const xlsx: XlsxApi = (mod.default ?? mod) as XlsxApi;
    // Prefer reading from a buffer - readFile dies when the API
    // process is sandboxed and can't see /workspace via xlsx's own fs
    // shim. read(buffer) sidesteps that.
    let wb: { SheetNames: string[]; Sheets: Record<string, unknown> };
    if (typeof xlsx.read === "function") {
      const buf = await readFile(absPath);
      wb = xlsx.read(buf, { type: "buffer", cellDates: true });
    } else {
      wb = xlsx.readFile(absPath, { cellDates: true });
    }
    const parts: string[] = [];
    for (const name of wb.SheetNames) {
      const csv = xlsx.utils.sheet_to_csv(wb.Sheets[name]);
      parts.push(`# ${name}\n${csv}`);
    }
    const text = parts.join("\n\n").trim();
    return {
      status: "ready",
      preview: text.slice(0, PREVIEW_CHARS),
      full_text: text.length <= FULL_TEXT_CHARS ? text : null,
      metadata: { sheets: wb.SheetNames, kind: "xlsx", length: text.length },
    };
  } catch (err) {
    return { status: "failed", preview: null, full_text: null, metadata: { kind: "xlsx" }, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function extractFile(absPath: string, mime: string): Promise<ExtractResult> {
  try {
    if (looksLikeText(mime)
        || mime === "application/json" || mime === "application/yaml"
        || mime === "application/x-yaml" || mime === "application/xml"
        || mime === "application/javascript") {
      const buf = await readFile(absPath);
      const raw = buf.toString("utf8");
      const text = mime === "text/html" ? stripHtml(raw) : raw;
      const preview = text.slice(0, PREVIEW_CHARS);
      const full = text.length <= FULL_TEXT_CHARS ? text : null;
      return { status: "ready", preview, full_text: full, metadata: { length: text.length } };
    }

    if (mime === "application/pdf") return extractPdf(absPath);
    if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return extractDocx(absPath);
    if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        || mime === "application/vnd.ms-excel") return extractXlsx(absPath);

    if (mime.startsWith("image/")) {
      // Vision/OCR is the extension point. The file is still
      // usable as a thumbnail; status stays 'ready'.
      return { status: "ready", preview: null, full_text: null, metadata: { kind: "image" } };
    }
    // Unknown / binary → no preview but the file is still served as-is.
    return { status: "ready", preview: null, full_text: null, metadata: { kind: "binary" } };
  } catch (err) {
    return {
      status: "failed",
      preview: null,
      full_text: null,
      metadata: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export const ALLOWED_MIME = new Set<string>([
  "text/plain", "text/markdown", "text/csv", "text/html", "text/css",
  "text/xml", "text/yaml",
  "text/typescript", "text/javascript", "text/x-python", "text/x-sh",
  "application/json", "application/xml", "application/yaml",
  "application/javascript", "application/x-yaml",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/svg+xml",
  "application/octet-stream",
]);

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;
