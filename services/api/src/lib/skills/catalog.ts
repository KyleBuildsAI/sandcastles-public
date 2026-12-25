/**
 * Progressive disclosure - Level 0 catalog renderer (Hermes Chapter 26.5,
 * Prompt 4 of 7).
 *
 * The system prompt carries only skill identity (name, display_name,
 * description, category). Full bodies are loaded on demand via the
 * skill_load tool; reference files via skill_resource. This caps the
 * always-on cost at ~3,500 tokens regardless of library size.
 *
 * Ordering is deterministic (category alpha, then name alpha within
 * category) so two builds with identical visible-skill state produce
 * byte-identical output - preserves prompt prefix-cache hits.
 */

import { query } from "../db.js";
import { isSkillVisible, type SessionActivationContext } from "./agentskills-v1.js";

// Configurable. Defaults match the Hermes spec.
export const CATALOG_TOKEN_CEILING = parseInt(process.env.SKILLS_CATALOG_TOKEN_CEILING ?? "3500", 10);
export const BODY_TOKEN_WARNING = parseInt(process.env.SKILLS_BODY_TOKEN_WARNING ?? "5000", 10);
export const RESOURCE_TOKEN_CEILING = parseInt(process.env.SKILLS_RESOURCE_TOKEN_CEILING ?? "25000", 10);

/** Drop-order for truncation. First entries are kept LONGEST (highest
 *  priority); last entries drop FIRST when over budget. */
const DEFAULT_CATEGORY_PRIORITY = [
  "system", "code", "data", "research", "comms",
  "web", "files", "finance", "devops", "social", "personal",
  // SandCastles-historical categories - appended at low priority
  "communication", "design", "orchestration", "productivity", "writing",
];

function categoryPriority(): string[] {
  const env = process.env.SKILLS_CATEGORY_PRIORITY;
  if (!env) return DEFAULT_CATEGORY_PRIORITY;
  return env.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Cheap byte-based token estimator. 4 bytes ≈ 1 token. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

interface CatalogRow {
  slug: string;
  display_name: string | null;
  description: string;
  category: string | null;
  enabled: boolean;
  requires_tools: string[] | null;
  requires_toolsets: string[] | null;
  fallback_for_tools: string[] | null;
  fallback_for_toolsets: string[] | null;
  requires_modes: string[] | null;
  fallback_for_modes: string[] | null;
}

const RULE = "═".repeat(46);
const UNCATEGORIZED_KEY = "_uncategorized";

interface CatalogEntry { slug: string; display_name: string; description: string; category: string }

function renderEntry(e: CatalogEntry): string {
  return `  • ${e.slug} - ${e.display_name}\n    ${e.description}`;
}

function renderCategoryBlock(category: string, entries: CatalogEntry[]): string {
  const label = category === UNCATEGORIZED_KEY ? "[uncategorized]" : `[${category}]`;
  return `${label}\n${entries.map(renderEntry).join("\n\n")}`;
}

function header(visibleCount: number, totalCount: number): string {
  return `${RULE}\nSKILLS CATALOG [${visibleCount} of ${totalCount}]\n${RULE}\nUse skill_load(name=...) to get full instructions for any skill below.`;
}

function instructions(): string {
  return `**Progressive disclosure.** The skills catalog above shows only names, display names, and descriptions. Call skill_load(name="<slug>") to get the full instructions for a skill before using it. Loaded skill content stays in this conversation - you do not need to re-load. Some skills also have reference files; skill_load will tell you what's available, and you can fetch them with skill_resource(name="<slug>", path="<relative-path>").`;
}

/**
 * Pull all enabled skills with their activation columns, then run them
 * through the visibility engine. Returns the visible set in deterministic
 * order plus the total enabled count for the header.
 */
export async function loadVisibleCatalog(ctx: SessionActivationContext): Promise<{ visible: CatalogEntry[]; total: number }> {
  const result = await query<CatalogRow>(
    `SELECT slug, display_name, description, category, enabled,
            requires_tools, requires_toolsets, fallback_for_tools, fallback_for_toolsets,
            requires_modes, fallback_for_modes
     FROM skills
     WHERE enabled = true
     ORDER BY category NULLS LAST, slug`
  );
  const entries: CatalogEntry[] = [];
  for (const r of result.rows) {
    const v = isSkillVisible(
      {
        name: r.slug,
        requires_tools: r.requires_tools, requires_toolsets: r.requires_toolsets,
        fallback_for_tools: r.fallback_for_tools, fallback_for_toolsets: r.fallback_for_toolsets,
        requires_modes: r.requires_modes, fallback_for_modes: r.fallback_for_modes,
      },
      ctx,
    );
    if (!v.visible) continue;
    entries.push({
      slug: r.slug,
      display_name: r.display_name ?? r.slug,
      description: r.description,
      category: r.category ?? UNCATEGORIZED_KEY,
    });
  }
  return { visible: entries, total: result.rows.length };
}

/**
 * Render the Level 0 catalog as plain text. Truncates by category priority
 * when the rendered size exceeds CATALOG_TOKEN_CEILING. Stable ordering
 * is preserved within each kept category.
 */
export function renderCatalog(visible: CatalogEntry[], total: number): string {
  if (visible.length === 0) {
    return `${header(0, total)}\n(no skills available in this session)\n\n${instructions()}`;
  }

  const byCategory = new Map<string, CatalogEntry[]>();
  for (const e of visible) {
    const arr = byCategory.get(e.category) ?? [];
    arr.push(e);
    byCategory.set(e.category, arr);
  }

  // Determine drop order: anything not in the priority list drops first
  // (treated as lowest priority), in alphabetical order.
  const priority = categoryPriority();
  const known = new Set(priority);
  const present = Array.from(byCategory.keys());
  const unknownCats = present.filter((c) => !known.has(c)).sort();
  const dropOrderLowToHigh = [...unknownCats, ...[...priority].reverse().filter((c) => byCategory.has(c))];

  const kept = new Set<string>(present);
  const tryRender = (): { text: string; droppedCount: number } => {
    const orderedCategories = present
      .filter((c) => kept.has(c))
      .slice()
      .sort((a, b) => a.localeCompare(b));
    const blocks = orderedCategories.map((c) => renderCategoryBlock(c, byCategory.get(c) ?? []));
    const droppedSkills = present
      .filter((c) => !kept.has(c))
      .reduce((n, c) => n + (byCategory.get(c)?.length ?? 0), 0);
    const visibleCount = visible.length - droppedSkills;
    let text = `${header(visibleCount, total)}\n\n${blocks.join("\n\n")}`;
    if (droppedSkills > 0) {
      text += `\n\n[${droppedSkills} skills not shown - query with skills_search(category=...)]`;
    }
    text += `\n\n${instructions()}`;
    return { text, droppedCount: droppedSkills };
  };

  let attempt = tryRender();
  for (const c of dropOrderLowToHigh) {
    if (estimateTokens(attempt.text) <= CATALOG_TOKEN_CEILING) break;
    if (kept.size <= 1) break; // never drop the last category
    kept.delete(c);
    attempt = tryRender();
  }

  // If still over budget after dropping every droppable category, trim
  // skills from the tail of the largest surviving category until the
  // rendered text fits. Stable ordering preserved (we drop the alphabetical
  // tail), and the [N skills not shown ...] tail line counts the trims.
  while (estimateTokens(attempt.text) > CATALOG_TOKEN_CEILING) {
    let target: string | null = null;
    let targetSize = 0;
    for (const c of kept) {
      const sz = byCategory.get(c)?.length ?? 0;
      if (sz > targetSize) { target = c; targetSize = sz; }
    }
    if (!target || targetSize <= 1) break;
    const arr = byCategory.get(target);
    if (!arr) break;
    arr.pop();
    attempt = tryRender();
  }
  return attempt.text;
}

// ─── Loaded-skills working memory (session-scoped) ───────────────────────────
// Used for Meta-Harness analysis (Layer 13) - which skills get loaded, how
// often. Observation only; rendering is unaffected.

const loadedSkillsByConversation = new Map<string, Set<string>>();

export function recordSkillLoad(conversationId: string, slug: string): void {
  const set = loadedSkillsByConversation.get(conversationId) ?? new Set<string>();
  set.add(slug);
  loadedSkillsByConversation.set(conversationId, set);
}

export function getLoadedSkills(conversationId: string): string[] {
  return Array.from(loadedSkillsByConversation.get(conversationId) ?? new Set<string>());
}

/** Test-only: clear the loaded-skills tracking between tests. */
export function _resetLoadedSkillsForTests(): void {
  loadedSkillsByConversation.clear();
}
