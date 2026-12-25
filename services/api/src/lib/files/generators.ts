/**
 * Shared file generators - produce real .docx / .xlsx bytes from
 * structured input. Single source of truth used by:
 *
 *   - Workflow Output node (lib/workflows/executor.ts)
 *   - Artifact exporters (lib/artifacts/exporters.ts) - replaces the
 *     "TODO: drop in docx / pdfkit here" stubs that previously threw
 *     UnsupportedExportError for these formats
 *   - Future Chat tool integrations (doc_create / sheet_create →
 *     real downloadable files instead of in-memory artifacts)
 *
 * Naming + return shape matches `ExportResult` from artifacts/exporters
 * so the existing artifact-export code paths can adopt these calls
 * with no shape changes downstream.
 *
 * Word generation uses the `docx` package (DOCX is just a zip of XML -
 * `docx` builds it correctly with proper styles and a real TOC). Excel
 * uses the already-installed `xlsx` package (SheetJS) - no new deps.
 *
 * Both functions return Buffer bytes ready to write to disk or stream
 * to a client; persistence concerns (where to put the file, what
 * filename to give it) are the caller's responsibility - this module
 * is deliberately stateless.
 */
import {
  Document, Packer, Paragraph, HeadingLevel, TextRun,
  PageOrientation, AlignmentType,
} from "docx";
import * as XLSX from "xlsx";
import PDFDocument from "pdfkit";
import * as YAML from "js-yaml";
import JSZip from "jszip";

export type GeneratedExtension =
  | "docx" | "xlsx" | "pdf"
  | "csv" | "tsv" | "json" | "yaml" | "xml"
  | "txt" | "md" | "html"
  | "zip";

export interface GenerateResult {
  bytes: Buffer;
  mime: string;
  extension: GeneratedExtension;
}

// ── MIME table - a single source of truth so the executor and the
//    artifact exporters never disagree on what extension means what.
export const MIME_BY_EXT: Record<string, string> = {
  // Documents
  txt:  "text/plain; charset=utf-8",
  md:   "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf:  "application/pdf",
  rtf:  "application/rtf",
  // Data
  csv:  "text/csv; charset=utf-8",
  tsv:  "text/tab-separated-values; charset=utf-8",
  json: "application/json; charset=utf-8",
  yaml: "application/yaml",
  yml:  "application/yaml",
  xml:  "application/xml",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  // Images (passthrough only - generators don't synthesize these)
  png:  "image/png",
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  svg:  "image/svg+xml",
  gif:  "image/gif",
  // Audio (passthrough only)
  mp3:  "audio/mpeg",
  wav:  "audio/wav",
  m4a:  "audio/mp4",
  // Video (passthrough only)
  mp4:  "video/mp4",
  mov:  "video/quicktime",
  webm: "video/webm",
  // Archives
  zip:  "application/zip",
};

// ── Word document generation ────────────────────────────────────────

export interface DocxOptions {
  /** Document title - rendered as a heading 1 at the top. */
  title?: string;
  /** Document body. Treated as markdown-lite: lines starting with
   *  "# ", "## ", "### " become H1/H2/H3 paragraphs; "- " and "1. "
   *  become bullet/numbered list items; blank lines separate
   *  paragraphs. Anything else is rendered as a normal paragraph. */
  content: string;
  /** Page orientation. Default: portrait. */
  orientation?: "portrait" | "landscape";
  /** When true, render the title centered with a larger size.
   *  Default: true. */
  includeHeadings?: boolean;
}

export async function generateDocx(opts: DocxOptions): Promise<GenerateResult> {
  const orientation = opts.orientation === "landscape"
    ? PageOrientation.LANDSCAPE
    : PageOrientation.PORTRAIT;
  const includeHeadings = opts.includeHeadings !== false;

  const paragraphs: Paragraph[] = [];

  if (includeHeadings && opts.title && opts.title.trim()) {
    paragraphs.push(new Paragraph({
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
      children: [new TextRun({ text: opts.title.trim(), bold: true })],
    }));
    paragraphs.push(new Paragraph({})); // blank spacer
  }

  // Markdown-lite walker. We deliberately keep this small - full
  // markdown rendering is a separate concern; users who want richer
  // formatting can pre-render to HTML and we'll add an html→docx
  // path later if there's demand.
  const lines = (opts.content ?? "").replace(/\r\n/g, "\n").split("\n");
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line === "") {
      paragraphs.push(new Paragraph({}));
      continue;
    }
    let h: typeof HeadingLevel[keyof typeof HeadingLevel] | null = null;
    let text = line;
    if (line.startsWith("# "))      { h = HeadingLevel.HEADING_1; text = line.slice(2); }
    else if (line.startsWith("## "))  { h = HeadingLevel.HEADING_2; text = line.slice(3); }
    else if (line.startsWith("### ")) { h = HeadingLevel.HEADING_3; text = line.slice(4); }
    else if (/^[-*]\s+/.test(line))   {
      paragraphs.push(new Paragraph({
        bullet: { level: 0 },
        children: [new TextRun(line.replace(/^[-*]\s+/, ""))],
      }));
      continue;
    }
    else if (/^\d+\.\s+/.test(line)) {
      paragraphs.push(new Paragraph({
        numbering: { reference: "default-numbering", level: 0 },
        children: [new TextRun(line.replace(/^\d+\.\s+/, ""))],
      }));
      continue;
    }

    paragraphs.push(new Paragraph({
      heading: h ?? undefined,
      children: [new TextRun(text)],
    }));
  }

  const doc = new Document({
    creator: "SandCastles Workflows",
    title: opts.title ?? "Document",
    sections: [{
      properties: {
        page: {
          size: { orientation },
        },
      },
      children: paragraphs,
    }],
  });

  const bytes = await Packer.toBuffer(doc);
  return {
    bytes,
    mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    extension: "docx",
  };
}

// ── Excel spreadsheet generation ────────────────────────────────────

export interface XlsxSheet {
  /** Sheet tab name. Excel caps these at 31 chars; we silently truncate. */
  name: string;
  /** Optional header row. When present, written as the first row and
   *  bold (XLSX library handles styling at write time). */
  columns?: string[];
  /** Body rows. Each cell can be a string, number, boolean, null, or
   *  Date - XLSX picks the right cell type. Non-coercible values are
   *  JSON-stringified to keep the spreadsheet usable. */
  rows: Array<Array<string | number | boolean | null | Date>>;
}

export interface XlsxOptions {
  sheets: XlsxSheet[];
  /** When true, set "freeze pane" so the header row stays visible
   *  while scrolling. Default: true when columns are present. */
  freezeHeader?: boolean;
  /** When true, attempt to auto-size columns based on content width.
   *  Default: true. SheetJS doesn't do real auto-fit (Excel computes
   *  it on open) - we set !cols widths heuristically. */
  autoSize?: boolean;
}

export function generateXlsx(opts: XlsxOptions): GenerateResult {
  if (!opts.sheets || opts.sheets.length === 0) {
    // Empty workbook would be invalid - emit a placeholder sheet.
    opts = { sheets: [{ name: "Sheet1", rows: [] }] };
  }

  const wb = XLSX.utils.book_new();

  for (const sheet of opts.sheets) {
    const safeName = (sheet.name || "Sheet1").slice(0, 31).replace(/[\\/?*[\]]/g, "_");

    // Stringify any non-primitive cell values so Excel doesn't choke
    // on objects or arrays. Real numbers / booleans / Dates pass
    // through unchanged.
    const normalizedRows = sheet.rows.map((row) =>
      row.map((cell) => {
        if (cell == null) return "";
        if (typeof cell === "string") return cell;
        if (typeof cell === "number") return cell;
        if (typeof cell === "boolean") return cell;
        if (cell instanceof Date) return cell;
        return JSON.stringify(cell);
      }),
    );

    const aoa: Array<Array<string | number | boolean | Date>> = [];
    if (sheet.columns && sheet.columns.length > 0) {
      aoa.push(sheet.columns.slice());
    }
    for (const r of normalizedRows) aoa.push(r);

    const ws = XLSX.utils.aoa_to_sheet(aoa);

    // Freeze header pane.
    const freezeHeader = opts.freezeHeader !== false && (sheet.columns?.length ?? 0) > 0;
    if (freezeHeader) {
      ws["!freeze"] = { xSplit: 0, ySplit: 1, topLeftCell: "A2", activePane: "bottomLeft" };
    }

    // Heuristic column widths. Cap at 60 chars wide so a row with a
    // huge cell doesn't push others off-screen.
    if (opts.autoSize !== false) {
      const colCount = aoa.reduce((n, r) => Math.max(n, r.length), 0);
      const widths: { wch: number }[] = [];
      for (let i = 0; i < colCount; i++) {
        let max = 8;
        for (const row of aoa) {
          const v = row[i];
          if (v == null) continue;
          const len = String(v).length;
          if (len > max) max = len;
        }
        widths.push({ wch: Math.min(max + 2, 60) });
      }
      ws["!cols"] = widths;
    }

    XLSX.utils.book_append_sheet(wb, ws, safeName);
  }

  const bytes = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return {
    bytes,
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    extension: "xlsx",
  };
}

// ── Helpers callers may want ────────────────────────────────────────

/**
 * Best-effort coercion of an arbitrary upstream value into a 2-D
 * array of cells suitable for generateXlsx. Handles the common shapes
 * a workflow node might emit:
 *
 *   - Array of objects        → header row from first row's keys
 *   - Array of arrays         → used directly
 *   - { rows, cols }          → matches the existing artifact shape
 *   - { results: [...] }      → unwrap then recurse
 *   - Single object           → one-row sheet
 *
 * Returns { columns, rows } - both arrays. Empty input yields empty
 * arrays so the caller can detect that case for validation.
 */
export function coerceToTabular(value: unknown): { columns: string[]; rows: Array<Array<string | number | boolean | null>> } {
  if (value == null) return { columns: [], rows: [] };

  // { rows, cols } artifact shape
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.rows)) {
      const cols = Array.isArray(obj.cols) ? obj.cols.map((c) => String(c ?? "")) : [];
      const rows = obj.rows.map((r) =>
        Array.isArray(r) ? (r as unknown[]).map(toCell) : [toCell(r)]);
      return { columns: cols, rows };
    }
    // { results: [...] } - common for tool / postgres / api responses
    if (Array.isArray(obj.results)) return coerceToTabular(obj.results);
    if (Array.isArray(obj.data))    return coerceToTabular(obj.data);
    if (Array.isArray(obj.items))   return coerceToTabular(obj.items);
    // Single object → one row, keys = headers
    const keys = Object.keys(obj);
    return { columns: keys, rows: [keys.map((k) => toCell(obj[k]))] };
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return { columns: [], rows: [] };
    const first = value[0];
    // Array of objects
    if (first && typeof first === "object" && !Array.isArray(first)) {
      // Union of keys across rows so partial rows don't lose columns.
      const keySet = new Set<string>();
      for (const r of value) {
        if (r && typeof r === "object" && !Array.isArray(r)) {
          for (const k of Object.keys(r as Record<string, unknown>)) keySet.add(k);
        }
      }
      const columns = Array.from(keySet);
      const rows = value.map((r) => {
        const obj = (r ?? {}) as Record<string, unknown>;
        return columns.map((k) => toCell(obj[k]));
      });
      return { columns, rows };
    }
    // Array of arrays
    if (Array.isArray(first)) {
      const rows = value.map((r) =>
        Array.isArray(r) ? (r as unknown[]).map(toCell) : [toCell(r)]);
      return { columns: [], rows };
    }
    // Array of primitives → single column
    return { columns: ["value"], rows: value.map((v) => [toCell(v)]) };
  }

  // Scalar fallback - one cell.
  return { columns: ["value"], rows: [[toCell(value)]] };
}

function toCell(v: unknown): string | number | boolean | null {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v;
  return JSON.stringify(v);
}

/**
 * Apply a column mapping to coerced tabular data. The mapping dictates
 * the final column order + headers; values are looked up by source
 * path (top-level key on each row, or a dotted path into a row object).
 *
 * Used by the Output node when the user has defined a Columns mapping
 * in the inspector - they get to choose which fields land in the
 * spreadsheet and in what order.
 */
export function applyColumnMapping(
  source: { columns: string[]; rows: Array<Array<string | number | boolean | null>> },
  mapping: Record<string, string>,
  rawObjects?: unknown[],
): { columns: string[]; rows: Array<Array<string | number | boolean | null>> } {
  const headers = Object.keys(mapping);
  if (headers.length === 0) return source;

  // Prefer the original objects (when available) so we can resolve
  // dotted paths into nested fields like "user.email".
  const objects = Array.isArray(rawObjects) ? rawObjects : null;

  const rows = source.rows.map((row, i) => {
    const lookup = objects && objects[i] && typeof objects[i] === "object"
      ? (objects[i] as Record<string, unknown>)
      : Object.fromEntries(source.columns.map((c, ci) => [c, row[ci]]));
    return headers.map((h) => {
      const path = mapping[h];
      if (!path) return null;
      const val = resolvePath(lookup, path);
      return toCell(val);
    });
  });

  return { columns: headers, rows };
}

function resolvePath(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

// ── PDF document generation ─────────────────────────────────────────
//
// Same markdown-lite conventions as generateDocx: lines starting with
// "# ", "## ", "### " are headings; "- " / "1. " are list items;
// blank lines are paragraph breaks. Anything else is body text.
//
// pdfkit streams to a Buffer via its `data` events. We collect chunks
// and resolve once `end` fires.

export interface PdfOptions {
  title?: string;
  content: string;
  orientation?: "portrait" | "landscape";
  /** "letter" | "a4" - pdfkit accepts these strings. Default: "letter". */
  pageSize?: "letter" | "a4" | "legal" | "tabloid";
}

export function generatePdf(opts: PdfOptions): Promise<GenerateResult> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: (opts.pageSize ?? "letter").toUpperCase(),
        layout: opts.orientation === "landscape" ? "landscape" : "portrait",
        info: { Title: opts.title ?? "Document", Creator: "SandCastles Workflows" },
        margins: { top: 72, bottom: 72, left: 72, right: 72 },
      });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve({
        bytes: Buffer.concat(chunks),
        mime: MIME_BY_EXT.pdf,
        extension: "pdf",
      }));
      doc.on("error", reject);

      // Title
      if (opts.title && opts.title.trim()) {
        doc.font("Helvetica-Bold").fontSize(22).text(opts.title.trim(), { align: "center" });
        doc.moveDown(1.2);
      }

      // Body - markdown-lite walker. Same rules as generateDocx so a
      // user can pick PDF or DOCX from the same source content and
      // get visually-equivalent output.
      doc.font("Helvetica").fontSize(11);
      const lines = (opts.content ?? "").replace(/\r\n/g, "\n").split("\n");
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (line === "") { doc.moveDown(0.5); continue; }

        if (line.startsWith("# ")) {
          doc.font("Helvetica-Bold").fontSize(18).text(line.slice(2));
          doc.font("Helvetica").fontSize(11);
          doc.moveDown(0.3);
        } else if (line.startsWith("## ")) {
          doc.font("Helvetica-Bold").fontSize(15).text(line.slice(3));
          doc.font("Helvetica").fontSize(11);
          doc.moveDown(0.3);
        } else if (line.startsWith("### ")) {
          doc.font("Helvetica-Bold").fontSize(13).text(line.slice(4));
          doc.font("Helvetica").fontSize(11);
          doc.moveDown(0.2);
        } else if (/^[-*]\s+/.test(line)) {
          doc.text(`• ${line.replace(/^[-*]\s+/, "")}`, { indent: 18 });
        } else if (/^\d+\.\s+/.test(line)) {
          doc.text(line, { indent: 18 });
        } else {
          doc.text(line);
        }
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// ── Plain-text + markdown + HTML generators ─────────────────────────
// Trivial wrappers that exist so the executor's switch can call one
// uniform generator interface for every text format. UTF-8 only.

export function generateText(content: string): GenerateResult {
  return { bytes: Buffer.from(content ?? "", "utf8"), mime: MIME_BY_EXT.txt, extension: "txt" };
}
export function generateMarkdown(content: string): GenerateResult {
  return { bytes: Buffer.from(content ?? "", "utf8"), mime: MIME_BY_EXT.md, extension: "md" };
}
export function generateHtml(content: string, title?: string): GenerateResult {
  // Wrap the body in a minimal HTML5 document so the file opens
  // cleanly in any browser. Don't escape - caller may have already
  // written tags. If they passed plain text it'll render as one
  // long paragraph, which is fine.
  const safe = title ? title.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!)) : "";
  const wrapped = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${safe}</title></head><body>${content ?? ""}</body></html>`;
  return { bytes: Buffer.from(wrapped, "utf8"), mime: MIME_BY_EXT.html, extension: "html" };
}

// ── CSV / TSV ───────────────────────────────────────────────────────

export interface CsvOptions {
  columns?: string[];
  rows: Array<Array<string | number | boolean | null>>;
  /** "csv" or "tsv" - picks the delimiter. */
  variant?: "csv" | "tsv";
  includeHeader?: boolean;
}

export function generateCsv(opts: CsvOptions): GenerateResult {
  const sep = opts.variant === "tsv" ? "\t" : ",";
  const ext: GeneratedExtension = opts.variant === "tsv" ? "tsv" : "csv";
  const lines: string[] = [];
  const escape = (v: unknown): string => {
    if (v == null) return "";
    const s = typeof v === "string" ? v : String(v);
    // CSV: quote if cell contains the delimiter, quote, or newline.
    // TSV: tab-cells can't contain tabs/newlines without quoting; we
    // escape the same way for consistency.
    if (s.includes(sep) || s.includes("\"") || /[\n\r]/.test(s)) {
      return `"${s.replace(/"/g, "\"\"")}"`;
    }
    return s;
  };
  if (opts.includeHeader !== false && opts.columns && opts.columns.length > 0) {
    lines.push(opts.columns.map(escape).join(sep));
  }
  for (const row of opts.rows) {
    lines.push(row.map(escape).join(sep));
  }
  return {
    bytes: Buffer.from(lines.join("\n") + "\n", "utf8"),
    mime: MIME_BY_EXT[ext],
    extension: ext,
  };
}

// ── JSON / YAML / XML ───────────────────────────────────────────────

export function generateJson(value: unknown, pretty = true): GenerateResult {
  const text = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  return { bytes: Buffer.from((text ?? "null") + "\n", "utf8"), mime: MIME_BY_EXT.json, extension: "json" };
}

export function generateYaml(value: unknown): GenerateResult {
  // js-yaml's `dump` emits proper YAML 1.2 with 2-space indent.
  // `noRefs: true` flattens shared references so the output is
  // self-contained.
  const text = YAML.dump(value, { indent: 2, noRefs: true, lineWidth: 100 });
  return { bytes: Buffer.from(text, "utf8"), mime: MIME_BY_EXT.yaml, extension: "yaml" };
}

/**
 * Tiny recursive XML serializer. No DTD, no schemas - just a
 * shape-preserving conversion from JSON-like input to XML elements.
 *
 *   { name: "Alice", age: 30 }            → <root><name>Alice</name><age>30</age></root>
 *   [{ id: 1 }, { id: 2 }]                → <root><item><id>1</id></item><item><id>2</id></item></root>
 *   { items: [...], total: 2 }            → <root><items><item>...</item>...</items><total>2</total></root>
 *
 * Users who need precise schema control can pre-render to XML in a
 * Transform node and Output as text. This is for the 80% case.
 */
export function generateXml(value: unknown, rootName = "root"): GenerateResult {
  const escape = (s: string) => s.replace(/[<>&'"]/g, (c) => (
    { "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", "\"": "&quot;" }[c]!
  ));
  const safeTag = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_") || "node";

  function emit(name: string, val: unknown, depth: number): string {
    const indent = "  ".repeat(depth);
    if (val == null) return `${indent}<${safeTag(name)}/>`;
    if (Array.isArray(val)) {
      const inner = val.map((v) => emit("item", v, depth + 1)).join("\n");
      return `${indent}<${safeTag(name)}>\n${inner}\n${indent}</${safeTag(name)}>`;
    }
    if (typeof val === "object") {
      const inner = Object.entries(val as Record<string, unknown>)
        .map(([k, v]) => emit(k, v, depth + 1))
        .join("\n");
      return `${indent}<${safeTag(name)}>\n${inner}\n${indent}</${safeTag(name)}>`;
    }
    return `${indent}<${safeTag(name)}>${escape(String(val))}</${safeTag(name)}>`;
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${emit(rootName, value, 0)}\n`;
  return { bytes: Buffer.from(xml, "utf8"), mime: MIME_BY_EXT.xml, extension: "xml" };
}

// ── ZIP archive ─────────────────────────────────────────────────────

export interface ZipEntry {
  /** Path inside the archive. Forward slashes only; jszip honors them. */
  path: string;
  bytes: Buffer | string;
}

export async function generateZip(entries: ZipEntry[]): Promise<GenerateResult> {
  const zip = new JSZip();
  for (const e of entries) {
    zip.file(e.path, e.bytes);
  }
  const bytes = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  return { bytes, mime: MIME_BY_EXT.zip, extension: "zip" };
}

// ── Media passthrough helper ────────────────────────────────────────
//
// The Output node doesn't synthesize images, audio, or video - it just
// persists bytes that an UPSTREAM node already produced. Image-gen
// tools, voice-synthesis tools, and video-rendering tools are the ones
// that produce these bytes; the Output node's job is to copy them into
// the chosen workspace location and register them in the files table
// with the user's chosen name.
//
// This helper interrogates an upstream value and returns the bytes
// + a hint at the source extension. Returns null when the value
// doesn't look like a file reference.
//
// Recognized shapes:
//   { file_id: "uuid" }               → looked up via the files table
//   { storage_path: "rel/path" }      → read from /workspace
//   { path: "rel/path" }              → same
//   { url: "http(s)://..." }          → fetched
//   { bytes: Buffer | base64-string } → used directly
//   "uuid" matching files table       → looked up
//   "rel/workspace/path"              → read from /workspace
//
// The actual file IO happens in the executor (which has the workspace
// path constant + db access). This module just exposes the typing.

export interface MediaPassthroughHint {
  bytes?: Buffer;
  /** Source file id when the upstream emitted a file reference. */
  fileId?: string;
  /** Source workspace-relative path when the upstream emitted one. */
  storagePath?: string;
  /** Remote URL to fetch when the upstream emitted one. */
  url?: string;
  /** Mime type the upstream declared, if any. */
  mimeType?: string;
  /** File extension hint inferred from the source. */
  sourceExtension?: string;
}

export function detectMediaSource(value: unknown): MediaPassthroughHint | null {
  if (value == null) return null;

  // String inputs: looks like a UUID → file_id. Looks like a workspace
  // path → storage_path. Looks like a URL → url. Otherwise null.
  if (typeof value === "string") {
    const v = value.trim();
    if (!v) return null;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
      return { fileId: v };
    }
    if (/^https?:\/\//i.test(v)) return { url: v };
    if (v.startsWith("files/") || v.startsWith("/workspace/")) {
      return { storagePath: v.replace(/^\/workspace\//, "") };
    }
    return null;
  }

  if (typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;

  // Already-bytes payload from an in-process tool.
  if (Buffer.isBuffer(obj.bytes)) {
    return {
      bytes: obj.bytes,
      mimeType: typeof obj.mime_type === "string" ? obj.mime_type : (typeof obj.mime === "string" ? obj.mime : undefined),
      sourceExtension: typeof obj.extension === "string" ? obj.extension : (typeof obj.ext === "string" ? obj.ext : undefined),
    };
  }
  if (typeof obj.bytes === "string") {
    // base64
    try {
      const buf = Buffer.from(obj.bytes, "base64");
      if (buf.length > 0) {
        return {
          bytes: buf,
          mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined,
          sourceExtension: typeof obj.extension === "string" ? obj.extension : undefined,
        };
      }
    } catch { /* not base64 */ }
  }

  // The exact shape our own executor emits when the Output node
  // produces a file. Nested file metadata is one of the most common
  // upstream shapes (chained Output nodes, agent runs that bundle a
  // file blob, etc.).
  if (obj.file && typeof obj.file === "object" && !Array.isArray(obj.file)) {
    return detectMediaSource(obj.file);
  }

  if (typeof obj.file_id === "string") {
    return {
      fileId: obj.file_id,
      mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined,
      sourceExtension: typeof obj.file_extension === "string" ? obj.file_extension : undefined,
    };
  }
  if (typeof obj.id === "string" && typeof obj.storage_path === "string") {
    return {
      fileId: obj.id,
      storagePath: obj.storage_path,
      mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined,
      sourceExtension: typeof obj.file_extension === "string" ? obj.file_extension : undefined,
    };
  }
  if (typeof obj.storage_path === "string") {
    return {
      storagePath: obj.storage_path,
      mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined,
    };
  }
  if (typeof obj.path === "string") {
    return {
      storagePath: obj.path.replace(/^\/workspace\//, ""),
      mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined,
    };
  }
  if (typeof obj.url === "string") {
    return { url: obj.url, mimeType: typeof obj.mime_type === "string" ? obj.mime_type : undefined };
  }

  return null;
}

/** True when an extension represents a passthrough-only format (the
 *  Output node persists upstream bytes; it can't synthesize these). */
export function isPassthroughExtension(ext: string): boolean {
  return ["png", "jpg", "jpeg", "webp", "svg", "gif", "mp3", "wav", "m4a", "mp4", "mov", "webm"].includes(ext.toLowerCase());
}
