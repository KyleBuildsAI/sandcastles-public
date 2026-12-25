/**
 * Chat → Canvas artifact extractor.
 *
 * Scans an assistant message body for fenced code blocks of
 * previewable languages and creates artifact rows automatically.
 * Conservative triggers - every fenced block doesn't become a card:
 *
 *   - Language tag must be: html, svg, markdown/md, mermaid/mmd,
 *                            react/jsx/tsx
 *   - AND content ≥ 8 lines OR ≥ 200 characters
 *   - OR: HTML doctype detected anywhere in the body
 *   - OR: top-level <svg ...> document detected
 *
 * Auto-open follows the classifier's preference (HTML/SVG/Mermaid →
 * 'auto'; Markdown ≥10 lines → 'auto'; React → 'button'). Each
 * extracted block becomes one artifact tied to (conversation_id,
 * message_id) so the inline ArtifactCard renders below the
 * assistant message.
 */

import { query } from "../db.js";
import { classifyArtifact } from "./classify.js";

const FENCE_RE = /^```([a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)\n```/gm;
const PREVIEW_LANGS: Record<string, string> = {
  html: "html",
  htm: "html",
  svg: "svg",
  markdown: "markdown",
  md: "markdown",
  mermaid: "mermaid",
  mmd: "mermaid",
  react: "react",
  jsx: "react",
  tsx: "react",
};

const MIN_CHARS = 200;
const MIN_LINES = 8;

interface Extracted { lang: string; body: string }

function fenceExtract(content: string): Extracted[] {
  const out: Extracted[] = [];
  for (const m of content.matchAll(FENCE_RE)) {
    const langRaw = (m[1] ?? "").toLowerCase();
    const lang = PREVIEW_LANGS[langRaw];
    if (!lang) continue;
    const body = (m[2] ?? "").trim();
    if (body.length < MIN_CHARS && body.split("\n").length < MIN_LINES) continue;
    out.push({ lang, body });
  }
  return out;
}

/**
 * Detect a free-floating HTML document not wrapped in a fence
 * (some assistants emit raw HTML without code fencing). One
 * artifact per message at most for this case to avoid spam.
 */
function unfencedDocs(content: string): Extracted[] {
  const out: Extracted[] = [];
  // Skip if the content was already partially fence-extracted -
  // we don't want to double-count.
  const lower = content.toLowerCase();
  if (/<!doctype\s+html/i.test(content) || /<html[\s>]/i.test(content)) {
    out.push({ lang: "html", body: content });
  } else if (/^<svg[\s>]/i.test(content.trim()) || lower.includes("<svg ") && content.trim().endsWith("</svg>")) {
    out.push({ lang: "svg", body: content });
  }
  return out;
}

export interface ExtractContext {
  conversationId: string;
  messageId: string;
  projectId: string | null;
  /** Optional friendly-title hint, e.g. assistant slug or project name. */
  titleHint?: string;
}

/**
 * Extract previewable artifacts from an assistant message and
 * persist them. Soft-fails on DB errors (caller doesn't care).
 * Returns the count created.
 */
export async function extractArtifactsFromMessage(
  content: string,
  ctx: ExtractContext,
): Promise<number> {
  if (!content || content.length < 100) return 0;
  const fenced = fenceExtract(content);
  const blocks: Extracted[] = fenced.length > 0 ? fenced : unfencedDocs(content);
  if (blocks.length === 0) return 0;

  let created = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    // Synthesize a filename so the classifier picks the right
    // renderer + so the title looks reasonable.
    const ext = b.lang === "html" ? "html"
              : b.lang === "svg" ? "svg"
              : b.lang === "markdown" ? "md"
              : b.lang === "mermaid" ? "mmd"
              : b.lang === "react" ? "tsx"
              : "txt";
    const fileName = `${b.lang}-block-${i + 1}.${ext}`;
    const cls = classifyArtifact(fileName, b.body);
    if (cls.renderer_type === "none") continue;
    const titleBase = ctx.titleHint ? `${ctx.titleHint} · ` : "";
    const title = `${titleBase}${b.lang.toUpperCase()} block (${b.body.split("\n").length} lines)`;
    try {
      await query(
        `INSERT INTO artifacts (
           conversation_id, message_id, project_id, title, content,
           artifact_type, mime_type, renderer_type,
           is_previewable, is_editable, auto_open_preference,
           created_by, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'system','ready')`,
        [ctx.conversationId, ctx.messageId, ctx.projectId, title, b.body,
         cls.artifact_type, cls.mime_type, cls.renderer_type,
         cls.is_previewable, cls.is_editable, cls.auto_open_preference],
      );
      created++;
    } catch { /* soft-fail */ }
  }
  return created;
}
