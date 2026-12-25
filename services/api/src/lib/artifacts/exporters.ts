/**
 * Artifact exporters - pure renderers from an artifact row to bytes.
 *
 * Supported formats:
 *   document    → md, txt, html, docx
 *   spreadsheet → csv, json, html, xlsx
 *   meeting     → txt, md, json
 *
 * DOCX/XLSX route through the shared lib/files/generators module so
 * the Workflow Output node and Chat artifacts produce byte-identical
 * files from the same code. PDF remains a TODO extension point -
 * dropping in pdfkit + registering in EXPORT_FORMATS would unlock it
 * with no caller changes.
 *
 * Spreadsheets store rows as `structured_data.rows` (array of arrays
 * of strings) and column headers as `structured_data.cols` (array of
 * strings). Meetings store `{title, transcript, notes, summary,
 * action_items, duration_s, recorded_at}`.
 */
import { generateDocx, generateXlsx } from "../files/generators.js";

export interface ArtifactRowMin {
  id: string;
  title: string;
  artifact_type: string;
  content: string | null;
  structured_data: unknown;
  mime_type: string | null;
}

export interface ExportResult {
  bytes: Buffer;
  mime: string;
  extension: string;
}

export class UnsupportedExportError extends Error {
  constructor(artifactType: string, format: string) {
    super(`Cannot export ${artifactType} as ${format}`);
    this.name = "UnsupportedExportError";
  }
}

const HTML_DOC_OPEN =
  "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>" +
  "body{font-family:system-ui,-apple-system,sans-serif;max-width:780px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#222}" +
  "table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}" +
  "th{background:#f4f4f5}h1,h2,h3{line-height:1.25}pre{background:#f4f4f5;padding:8px;border-radius:6px;overflow:auto}" +
  "</style></head><body>";
const HTML_DOC_CLOSE = "</body></html>";

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]!));
}

function stripTags(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>/gi, "")
             .replace(/<script[\s\S]*?<\/script>/gi, "")
             .replace(/<[^>]+>/g, "")
             .replace(/&nbsp;/g, " ")
             .replace(/&amp;/g, "&")
             .replace(/&lt;/g, "<")
             .replace(/&gt;/g, ">")
             .replace(/&quot;/g, "\"")
             .replace(/&#39;/g, "'")
             .replace(/\n{3,}/g, "\n\n")
             .trim();
}

/**
 * Very small html → markdown shim. Only handles the tags the document
 * editor actually emits (h1-h3, p, ul/ol/li, b/strong, i/em, u, br).
 * Round-trips well enough for export; users who want full fidelity
 * should use HTML or DOCX.
 */
function htmlToMarkdown(html: string): string {
  let s = html;
  s = s.replace(/<\s*br\s*\/?\s*>/gi, "\n");
  s = s.replace(/<\s*h1[^>]*>([\s\S]*?)<\s*\/h1\s*>/gi, (_, t) => `\n# ${stripTags(t)}\n\n`);
  s = s.replace(/<\s*h2[^>]*>([\s\S]*?)<\s*\/h2\s*>/gi, (_, t) => `\n## ${stripTags(t)}\n\n`);
  s = s.replace(/<\s*h3[^>]*>([\s\S]*?)<\s*\/h3\s*>/gi, (_, t) => `\n### ${stripTags(t)}\n\n`);
  s = s.replace(/<\s*(strong|b)[^>]*>([\s\S]*?)<\s*\/(strong|b)\s*>/gi, (_, _t, body) => `**${stripTags(body)}**`);
  s = s.replace(/<\s*(em|i)[^>]*>([\s\S]*?)<\s*\/(em|i)\s*>/gi, (_, _t, body) => `*${stripTags(body)}*`);
  s = s.replace(/<\s*u[^>]*>([\s\S]*?)<\s*\/u\s*>/gi, (_, body) => `<u>${stripTags(body)}</u>`);
  // ul / ol
  s = s.replace(/<\s*ul[^>]*>([\s\S]*?)<\s*\/ul\s*>/gi, (_, body) => {
    const items = body.match(/<\s*li[^>]*>([\s\S]*?)<\s*\/li\s*>/gi) ?? [];
    return "\n" + items.map((li: string) => "- " + stripTags(li.replace(/<\s*\/?li[^>]*>/gi, ""))).join("\n") + "\n\n";
  });
  s = s.replace(/<\s*ol[^>]*>([\s\S]*?)<\s*\/ol\s*>/gi, (_, body) => {
    const items = body.match(/<\s*li[^>]*>([\s\S]*?)<\s*\/li\s*>/gi) ?? [];
    return "\n" + items.map((li: string, i: number) => `${i + 1}. ` + stripTags(li.replace(/<\s*\/?li[^>]*>/gi, ""))).join("\n") + "\n\n";
  });
  s = s.replace(/<\s*p[^>]*>([\s\S]*?)<\s*\/p\s*>/gi, (_, body) => `\n${stripTags(body)}\n\n`);
  s = s.replace(/<[^>]+>/g, "");
  return s.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

// ── Document exporters ────────────────────────────────────────────

async function exportDocument(art: ArtifactRowMin, format: string): Promise<ExportResult> {
  const html = art.content ?? "";
  const safeTitle = art.title || "Document";
  switch (format) {
    case "md": case "markdown": {
      const body = htmlToMarkdown(html);
      const md = `# ${safeTitle}\n\n${body}`;
      return { bytes: Buffer.from(md, "utf8"), mime: "text/markdown; charset=utf-8", extension: "md" };
    }
    case "txt": case "text": {
      const txt = `${safeTitle}\n${"=".repeat(safeTitle.length)}\n\n${stripTags(html)}\n`;
      return { bytes: Buffer.from(txt, "utf8"), mime: "text/plain; charset=utf-8", extension: "txt" };
    }
    case "html": {
      const out = `${HTML_DOC_OPEN}<h1>${escapeHtml(safeTitle)}</h1>${html}${HTML_DOC_CLOSE}`;
      return { bytes: Buffer.from(out, "utf8"), mime: "text/html; charset=utf-8", extension: "html" };
    }
    case "docx": {
      // The artifact stores the document body as HTML; convert to the
      // simple markdown shim our docx generator understands.
      const md = htmlToMarkdown(html);
      const r = await generateDocx({ title: safeTitle, content: md });
      return { bytes: r.bytes, mime: r.mime, extension: r.extension };
    }
    case "pdf":
      // Extension point: drop in `pdfkit` here.
      throw new UnsupportedExportError(art.artifact_type, format);
    default:
      throw new UnsupportedExportError(art.artifact_type, format);
  }
}

// ── Spreadsheet exporters ─────────────────────────────────────────

interface SheetData { cols?: string[]; rows: string[][] }

function asSheet(art: ArtifactRowMin): SheetData {
  const sd = art.structured_data as { cols?: unknown; rows?: unknown } | null;
  if (!sd) return { rows: [] };
  const cols = Array.isArray(sd.cols) ? sd.cols.map((c) => String(c ?? "")) : undefined;
  const rows = Array.isArray(sd.rows)
    ? sd.rows.map((r) => Array.isArray(r) ? r.map((c) => String(c ?? "")) : [])
    : [];
  return { cols, rows };
}

function csvEscape(s: string): string {
  if (s == null) return "";
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, "\"\"")}"`;
  return s;
}

function exportSpreadsheet(art: ArtifactRowMin, format: string): ExportResult {
  const sheet = asSheet(art);
  switch (format) {
    case "csv": {
      const lines: string[] = [];
      if (sheet.cols && sheet.cols.length) lines.push(sheet.cols.map(csvEscape).join(","));
      for (const r of sheet.rows) lines.push(r.map(csvEscape).join(","));
      return { bytes: Buffer.from(lines.join("\n") + "\n", "utf8"), mime: "text/csv; charset=utf-8", extension: "csv" };
    }
    case "json": {
      // Emit array of objects keyed by header if cols are present,
      // otherwise array of arrays. Easier downstream consumption.
      let out: unknown;
      if (sheet.cols && sheet.cols.length) {
        out = sheet.rows.map((r) => Object.fromEntries(sheet.cols!.map((c, i) => [c, r[i] ?? ""])));
      } else {
        out = sheet.rows;
      }
      return { bytes: Buffer.from(JSON.stringify(out, null, 2), "utf8"), mime: "application/json; charset=utf-8", extension: "json" };
    }
    case "html": {
      const headerRow = sheet.cols && sheet.cols.length
        ? `<tr>${sheet.cols.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`
        : "";
      const bodyRows = sheet.rows
        .map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join("")}</tr>`)
        .join("");
      const out = `${HTML_DOC_OPEN}<h1>${escapeHtml(art.title || "Spreadsheet")}</h1><table>${headerRow}${bodyRows}</table>${HTML_DOC_CLOSE}`;
      return { bytes: Buffer.from(out, "utf8"), mime: "text/html; charset=utf-8", extension: "html" };
    }
    case "xlsx": {
      const r = generateXlsx({
        sheets: [{
          name: (art.title || "Sheet1").slice(0, 31),
          columns: sheet.cols && sheet.cols.length > 0 ? sheet.cols : undefined,
          rows: sheet.rows,
        }],
      });
      return { bytes: r.bytes, mime: r.mime, extension: r.extension };
    }
    case "pdf":
      throw new UnsupportedExportError(art.artifact_type, format);
    default:
      throw new UnsupportedExportError(art.artifact_type, format);
  }
}

// ── Meeting exporters ─────────────────────────────────────────────

interface MeetingData {
  title?: string;
  transcript?: string;
  notes?: string;
  summary?: string;
  action_items?: string[] | string;
  duration_s?: number;
  recorded_at?: string;
}

function asMeeting(art: ArtifactRowMin): MeetingData {
  const sd = (art.structured_data ?? {}) as MeetingData;
  return {
    title: typeof sd.title === "string" ? sd.title : art.title,
    transcript: typeof sd.transcript === "string" ? sd.transcript : "",
    notes: typeof sd.notes === "string" ? sd.notes : "",
    summary: typeof sd.summary === "string" ? sd.summary : "",
    action_items: Array.isArray(sd.action_items) ? sd.action_items
                 : typeof sd.action_items === "string" ? sd.action_items : [],
    duration_s: typeof sd.duration_s === "number" ? sd.duration_s : undefined,
    recorded_at: typeof sd.recorded_at === "string" ? sd.recorded_at : undefined,
  };
}

function actionItemsToList(items: MeetingData["action_items"]): string[] {
  if (Array.isArray(items)) return items.map(String);
  if (typeof items === "string") {
    return items.split(/\n+/).map((s) => s.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean);
  }
  return [];
}

function exportMeeting(art: ArtifactRowMin, format: string): ExportResult {
  const m = asMeeting(art);
  const items = actionItemsToList(m.action_items);
  switch (format) {
    case "txt": case "text": {
      const parts = [
        m.title ?? art.title,
        m.recorded_at ? `Recorded: ${m.recorded_at}` : "",
        m.duration_s != null ? `Duration: ${Math.round(m.duration_s)}s` : "",
        "",
        "TRANSCRIPT", "----------", m.transcript || "(no transcript)",
        "",
        "NOTES", "-----", m.notes || "(no notes)",
        "",
        "SUMMARY", "-------", m.summary || "(no summary)",
        "",
        "ACTION ITEMS", "------------",
        items.length ? items.map((i) => `- ${i}`).join("\n") : "(none)",
      ];
      return { bytes: Buffer.from(parts.filter(Boolean).join("\n") + "\n", "utf8"), mime: "text/plain; charset=utf-8", extension: "txt" };
    }
    case "md": case "markdown": {
      const parts = [
        `# ${m.title ?? art.title}`,
        m.recorded_at ? `*Recorded ${m.recorded_at}*` : "",
        m.duration_s != null ? `*Duration: ${Math.round(m.duration_s)}s*` : "",
        "",
        "## Transcript", "", m.transcript || "_no transcript_",
        "", "## Notes", "", m.notes || "_no notes_",
        "", "## Summary", "", m.summary || "_no summary_",
        "", "## Action Items", "",
        items.length ? items.map((i) => `- ${i}`).join("\n") : "_none_",
      ];
      return { bytes: Buffer.from(parts.filter(Boolean).join("\n") + "\n", "utf8"), mime: "text/markdown; charset=utf-8", extension: "md" };
    }
    case "json": {
      const out = JSON.stringify({
        title: m.title, transcript: m.transcript, notes: m.notes,
        summary: m.summary, action_items: items,
        duration_s: m.duration_s, recorded_at: m.recorded_at,
      }, null, 2);
      return { bytes: Buffer.from(out, "utf8"), mime: "application/json; charset=utf-8", extension: "json" };
    }
    default:
      throw new UnsupportedExportError(art.artifact_type, format);
  }
}

// ── Public dispatch ───────────────────────────────────────────────

export const EXPORT_FORMATS: Record<string, string[]> = {
  document:           ["md", "txt", "html", "docx"],   // TODO: pdf
  spreadsheet:        ["csv", "json", "html", "xlsx"], // TODO: pdf
  meeting_recording:  ["txt", "md", "json"],
  transcript:         ["txt", "md", "json"],
  notes:              ["md", "txt", "html"],
  // Inline-content artifact types fall back to "save the content as
  // its native extension". These are advisory - the route still calls
  // exportArtifact() which dispatches by type below.
  markdown:           ["md", "html", "txt"],
  html:               ["html", "txt"],
  json:               ["json"],
  text:               ["txt"],
  code:               ["txt"],
};

export async function exportArtifact(art: ArtifactRowMin, format: string): Promise<ExportResult> {
  const fmt = format.toLowerCase();
  switch (art.artifact_type) {
    case "document":          return exportDocument(art, fmt);
    case "spreadsheet":       return exportSpreadsheet(art, fmt);
    case "meeting_recording":
    case "transcript":
    case "notes":             return exportMeeting(art, fmt);
    case "markdown":
    case "html":
    case "text":
    case "json":
    case "code": {
      // Inline-content passthrough - wrap as the requested format if
      // we know how, otherwise emit content bytes verbatim.
      if (fmt === "html" && art.artifact_type === "markdown") {
        // Light wrap. Real markdown rendering happens client-side; we
        // ship raw markdown inside <pre> for fidelity.
        const out = `${HTML_DOC_OPEN}<h1>${escapeHtml(art.title)}</h1><pre>${escapeHtml(art.content ?? "")}</pre>${HTML_DOC_CLOSE}`;
        return { bytes: Buffer.from(out, "utf8"), mime: "text/html; charset=utf-8", extension: "html" };
      }
      const ext = fmt;
      const mime = ext === "json" ? "application/json; charset=utf-8"
                 : ext === "html" ? "text/html; charset=utf-8"
                 : ext === "md"   ? "text/markdown; charset=utf-8"
                 : "text/plain; charset=utf-8";
      return { bytes: Buffer.from(art.content ?? "", "utf8"), mime, extension: ext };
    }
    default:
      throw new UnsupportedExportError(art.artifact_type, fmt);
  }
}
