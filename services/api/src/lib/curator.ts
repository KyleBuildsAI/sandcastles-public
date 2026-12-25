/**
 * Curator — watches chat conversations and files unfiled ones into the
 * best-fit project folder.
 *
 * Folders == projects (conversations.project_id). "Filing" a conversation is
 * setting its project_id; the Curator classifies which folder each unfiled
 * conversation belongs in, in a single cheap (fast-tier) LLM call per scan,
 * and either moves it automatically or surfaces it as a suggestion.
 *
 * This module is the Drizzle exemplar (Phase 2 of the architecture upgrade):
 * simple reads/writes go through the typed schema (src/db/schema.ts), so
 * column renames and numeric-as-string surprises are compile errors instead of
 * runtime bugs. The one genuinely complex query (correlated string_agg
 * preview) deliberately stays raw SQL — that's the intended pattern, not a
 * migration leftover.
 */
import { and, asc, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { query } from "./db.js";
import { db } from "./drizzle.js";
import { conversations, curatorConfig, curatorLog, projects } from "../db/schema.js";
import { chatCompletion } from "./llm.js";
import { logEvent } from "./observability/logger.js";
import { taskQueue } from "./queue.js";

/** BullMQ repeatable that drives the "monitor" (periodic auto-scan). */
export const CURATOR_SCAN_JOB = "curator-scan";

export interface Folder {
  id: string;
  name: string;
  slug: string;
  description: string | null;
}

export interface UnfiledConversation {
  id: string;
  title: string | null;
  preview: string;
}

export interface Suggestion {
  conversation_id: string;
  title: string | null;
  to_project_id: string | null;
  to_project_name: string | null;
  to_project_slug: string | null;
  confidence: number;
  reason: string;
  applied: boolean;
}

export interface CuratorConfig {
  enabled: boolean;
  auto_apply: boolean;
  confidence_threshold: number;
  interval_hours: number;
  last_scan_at: string | null;
}

const MAX_PER_SCAN = 40;

function safeJson<T>(raw: string): T | null {
  const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Grab the outermost object if the model wrapped it in prose.
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]) as T; } catch { /* fall through */ } }
    return null;
  }
}

export async function getConfig(): Promise<CuratorConfig> {
  const rows = await db.select().from(curatorConfig).where(eq(curatorConfig.id, 1)).limit(1);
  const row = rows[0];
  return {
    enabled: row?.enabled ?? false,
    auto_apply: row?.autoApply ?? false,
    // numeric columns come back as strings (Drizzle makes that explicit in
    // the type, which is exactly the drift-protection we adopted it for).
    confidence_threshold: row ? Number(row.confidenceThreshold) : 0.75,
    interval_hours: row?.intervalHours ?? 6,
    // mode:'string' timestamps are pg text format ("2026-07-11 18:00:13+00");
    // normalize to ISO so Safari's stricter Date parsing on the dashboard
    // doesn't NaN (V8 tolerates the space form, WebKit does not).
    last_scan_at: row?.lastScanAt ? new Date(row.lastScanAt).toISOString() : null,
  };
}

export async function getFolders(): Promise<Folder[]> {
  return db
    .select({ id: projects.id, name: projects.name, slug: projects.slug, description: projects.description })
    .from(projects)
    .where(eq(projects.archived, false))
    .orderBy(asc(projects.name));
}

export async function getUnfiledConversations(limit = MAX_PER_SCAN): Promise<UnfiledConversation[]> {
  // Correlated string_agg subquery — intentionally raw SQL (see module doc).
  const r = await query<{ id: string; title: string | null; preview: string | null }>(
    `SELECT c.id, c.title,
            (SELECT string_agg(substr(sub.content, 1, 400), ' | ' ORDER BY sub.created_at)
               FROM (SELECT content, created_at FROM messages
                      WHERE conversation_id = c.id AND role IN ('user','assistant') AND content <> ''
                      ORDER BY created_at ASC LIMIT 4) sub) AS preview
       FROM conversations c
      WHERE c.project_id IS NULL AND c.archived = false
        AND c.metadata->>'source' IS DISTINCT FROM 'sandy-voice'
        AND EXISTS (SELECT 1 FROM messages mm WHERE mm.conversation_id = c.id)
      ORDER BY c.updated_at DESC
      LIMIT $1`,
    [limit],
  );
  return r.rows
    .filter((row) => (row.preview ?? "").trim().length > 0 || (row.title ?? "").trim().length > 0)
    .map((row) => ({ id: row.id, title: row.title, preview: (row.preview ?? "").slice(0, 1000) }));
}

/**
 * One fast-tier, JSON-mode call classifies the whole batch: each conversation
 * gets the single best folder (or null) with a confidence and a short reason.
 */
async function classifyBatch(convs: UnfiledConversation[], folders: Folder[]): Promise<Map<string, { slug: string | null; confidence: number; reason: string }>> {
  const out = new Map<string, { slug: string | null; confidence: number; reason: string }>();
  if (convs.length === 0 || folders.length === 0) return out;

  const folderList = folders.map((f, i) => `${i + 1}. slug="${f.slug}" name="${f.name}"${f.description ? ` — ${f.description}` : ""}`).join("\n");
  const convList = convs.map((c, i) => `#${i}: title=${JSON.stringify(c.title ?? "(untitled)")} preview=${JSON.stringify(c.preview.slice(0, 600))}`).join("\n");

  const system = "You file chat conversations into folders. You are given FOLDERS (each with a slug, name, and optional description) and unfiled CONVERSATIONS (each with a title and a short preview). For each conversation, pick the SINGLE best-fit folder slug, or null when no folder is a clear match. Only assign a folder when the conversation's topic clearly belongs there; prefer null over a weak guess. Respond with strict JSON only.";
  const user = `FOLDERS:\n${folderList}\n\nCONVERSATIONS:\n${convList}\n\nReturn exactly:\n{"assignments":[{"index":<conversation #>,"folder_slug":<slug string or null>,"confidence":<number 0..1>,"reason":<one short sentence>}]}`;

  const resp = await chatCompletion(
    [{ role: "system", content: system }, { role: "user", content: user }],
    undefined,
    { jsonMode: true, costContext: "curator:scan", routingContext: { assistantTier: "fast", context: "curator" } },
  );
  const parsed = safeJson<{ assignments?: Array<{ index: number; folder_slug: string | null; confidence: number; reason: string }> }>(resp.content);
  const validSlugs = new Set(folders.map((f) => f.slug));
  for (const a of parsed?.assignments ?? []) {
    const conv = convs[a.index];
    if (!conv) continue;
    const slug = a.folder_slug && validSlugs.has(a.folder_slug) ? a.folder_slug : null;
    const confidence = Math.max(0, Math.min(1, Number(a.confidence) || 0));
    out.set(conv.id, { slug, confidence, reason: (a.reason ?? "").slice(0, 300) });
  }
  return out;
}

/** Move a conversation into a folder and record it in the progress log. */
export async function applyMove(opts: {
  conversationId: string; title: string | null;
  toProjectId: string; toProjectName: string;
  confidence: number; reason: string; auto: boolean;
}): Promise<void> {
  const cur = await db
    .select({ projectId: conversations.projectId })
    .from(conversations)
    .where(eq(conversations.id, opts.conversationId))
    .limit(1);
  const fromProjectId = cur[0]?.projectId ?? null;

  await db
    .update(conversations)
    .set({ projectId: opts.toProjectId, updatedAt: sql`NOW()` })
    .where(eq(conversations.id, opts.conversationId));

  await db.insert(curatorLog).values({
    conversationId: opts.conversationId,
    conversationTitle: opts.title,
    fromProjectId,
    toProjectId: opts.toProjectId,
    toProjectName: opts.toProjectName,
    confidence: opts.confidence.toFixed(2),
    reason: opts.reason,
    auto: opts.auto,
  });
}

/**
 * Scan unfiled conversations and return per-conversation suggestions. When
 * `apply` is set, any suggestion at/above `threshold` is moved immediately.
 */
export async function scanAndSuggest(opts: { apply?: boolean; threshold?: number } = {}): Promise<{ suggestions: Suggestion[]; applied: number; scanned: number; folders: number }> {
  const [folders, convs] = await Promise.all([getFolders(), getUnfiledConversations()]);
  if (folders.length === 0 || convs.length === 0) {
    return { suggestions: [], applied: 0, scanned: convs.length, folders: folders.length };
  }
  const bySlug = new Map(folders.map((f) => [f.slug, f]));
  const classified = await classifyBatch(convs, folders);
  const threshold = opts.threshold ?? 0.75;

  const suggestions: Suggestion[] = [];
  let applied = 0;
  for (const conv of convs) {
    const c = classified.get(conv.id);
    if (!c || !c.slug) continue; // no confident folder → leave unfiled
    const folder = bySlug.get(c.slug);
    if (!folder) continue;
    const doApply = Boolean(opts.apply) && c.confidence >= threshold;
    if (doApply) {
      await applyMove({ conversationId: conv.id, title: conv.title, toProjectId: folder.id, toProjectName: folder.name, confidence: c.confidence, reason: c.reason, auto: true });
      applied++;
    }
    suggestions.push({
      conversation_id: conv.id, title: conv.title,
      to_project_id: folder.id, to_project_name: folder.name, to_project_slug: folder.slug,
      confidence: c.confidence, reason: c.reason, applied: doApply,
    });
  }
  suggestions.sort((a, b) => b.confidence - a.confidence);
  return { suggestions, applied, scanned: convs.length, folders: folders.length };
}

/**
 * Register (or remove) the repeatable monitor to match the current config.
 * Called at startup and whenever the config changes. Removes any existing
 * curator-scan repeatable first so the interval never duplicates.
 */
export async function syncCuratorSchedule(): Promise<void> {
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const j of jobs) if (j.name === CURATOR_SCAN_JOB) await taskQueue.removeRepeatableByKey(j.key);
  } catch { /* ignore */ }
  const cfg = await getConfig();
  if (!cfg.enabled) return;
  const hours = Math.max(1, cfg.interval_hours);
  try {
    await taskQueue.add(CURATOR_SCAN_JOB, {}, { repeat: { every: hours * 3_600_000 }, removeOnComplete: true, removeOnFail: false });
    logEvent("info", "curator", `Curator monitor scheduled every ${hours}h`);
  } catch (err) {
    logEvent("warn", "curator", `Failed to schedule curator monitor: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Scheduled entry: honours config (auto_apply + threshold), stamps last_scan_at. */
export async function runCuratorScan(): Promise<void> {
  const cfg = await getConfig();
  try {
    const r = await scanAndSuggest({ apply: cfg.auto_apply, threshold: cfg.confidence_threshold });
    await db
      .update(curatorConfig)
      .set({ lastScanAt: sql`NOW()`, updatedAt: sql`NOW()` })
      .where(and(eq(curatorConfig.id, 1)));
    logEvent("info", "curator", `Curator scan: ${r.scanned} unfiled, ${r.suggestions.length} matched, ${r.applied} auto-filed`, {
      metadata: { scanned: r.scanned, matched: r.suggestions.length, applied: r.applied },
    });
  } catch (err) {
    logEvent("error", "curator", `Curator scan failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
