import { readdir, readFile, unlink } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import yaml from "js-yaml";
import { query } from "./db.js";
import { generateEmbedding, isEmbeddingEnabled } from "./embeddings.js";
import { validateSkill, resolveDisplayName, type SkillV1, type SandcastlesMeta } from "./skills/agentskills-v1.js";
import { scanSkillsDir, getConfiguredExternalDirs, markScanCompleted } from "./skills/external.js";
import { logEvent } from "./observability/logger.js";

const SKILLS_DIR = "/app/skills";

export { SKILLS_DIR };

interface PersistColumns {
  display_name: string;
  description: string;
  category: string | null;
  instructions: string;
  required_tools: string[];      // legacy column; mirrors metadata.sandcastles.required_tools (alias of requires_tools)
  model_tier: string;
  examples: unknown[];
  enabled: boolean;
  license: string | null;
  compatibility: string | null;
  allowed_tools: string | null;
  requires_tools: string[] | null;
  requires_toolsets: string[] | null;
  fallback_for_tools: string[] | null;
  fallback_for_toolsets: string[] | null;
  requires_modes: string[] | null;
  fallback_for_modes: string[] | null;
  personal: boolean;
  created_by: string | null;
}

function projectColumns(skill: SkillV1): PersistColumns {
  const sc: SandcastlesMeta = skill.metadata?.sandcastles ?? {};
  const reqTools = sc.requires_tools ?? sc.required_tools ?? [];
  return {
    display_name: resolveDisplayName(skill),
    description: skill.description,
    category: sc.category ?? null,
    instructions: skill.body,
    required_tools: reqTools,
    model_tier: sc.model_tier ?? "any",
    examples: sc.examples ?? [],
    enabled: sc.enabled ?? true,
    license: skill.license ?? null,
    compatibility: skill.compatibility ?? null,
    allowed_tools: skill.allowed_tools ?? null,
    requires_tools: sc.requires_tools ?? null,
    requires_toolsets: sc.requires_toolsets ?? null,
    fallback_for_tools: sc.fallback_for_tools ?? null,
    fallback_for_toolsets: sc.fallback_for_toolsets ?? null,
    requires_modes: sc.requires_modes ?? null,
    fallback_for_modes: sc.fallback_for_modes ?? null,
    personal: sc.personal ?? false,
    created_by: sc.created_by ?? null,
  };
}

async function persistSkill(
  slug: string,
  filePath: string,
  cols: PersistColumns,
  origin: { is_external?: boolean; source_path?: string } = {}
): Promise<void> {
  const isExternal = origin.is_external ?? false;
  const sourcePath = origin.source_path ?? filePath;
  const searchText = `${cols.display_name} ${cols.description} ${cols.instructions}`;
  await query(
    `INSERT INTO skills (
       name, slug, description, category, instructions, required_tools, model_tier, examples,
       file_path, search_vector, enabled,
       display_name, license, compatibility, allowed_tools,
       requires_tools, requires_toolsets, fallback_for_tools, fallback_for_toolsets,
       requires_modes, fallback_for_modes, personal, created_by,
       is_external, source_path
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8,
       $9, to_tsvector('english', $10), $11,
       $12, $13, $14, $15,
       $16, $17, $18, $19,
       $20, $21, $22, $23,
       $24, $25
     )
     ON CONFLICT (slug) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       category = EXCLUDED.category,
       instructions = EXCLUDED.instructions,
       required_tools = EXCLUDED.required_tools,
       model_tier = EXCLUDED.model_tier,
       examples = EXCLUDED.examples,
       file_path = EXCLUDED.file_path,
       search_vector = to_tsvector('english', $10),
       enabled = EXCLUDED.enabled,
       display_name = EXCLUDED.display_name,
       license = EXCLUDED.license,
       compatibility = EXCLUDED.compatibility,
       allowed_tools = EXCLUDED.allowed_tools,
       requires_tools = EXCLUDED.requires_tools,
       requires_toolsets = EXCLUDED.requires_toolsets,
       fallback_for_tools = EXCLUDED.fallback_for_tools,
       fallback_for_toolsets = EXCLUDED.fallback_for_toolsets,
       requires_modes = EXCLUDED.requires_modes,
       fallback_for_modes = EXCLUDED.fallback_for_modes,
       personal = EXCLUDED.personal,
       created_by = EXCLUDED.created_by,
       is_external = EXCLUDED.is_external,
       source_path = EXCLUDED.source_path,
       version = skills.version + 1,
       updated_at = NOW()`,
    [
      cols.display_name, slug, cols.description, cols.category, cols.instructions,
      cols.required_tools, cols.model_tier, JSON.stringify(cols.examples), filePath, searchText, cols.enabled,
      cols.display_name, cols.license, cols.compatibility, cols.allowed_tools,
      cols.requires_tools, cols.requires_toolsets, cols.fallback_for_tools, cols.fallback_for_toolsets,
      cols.requires_modes, cols.fallback_for_modes, cols.personal, cols.created_by,
      isExternal, sourcePath,
    ]
  );
  if (isEmbeddingEnabled()) {
    // Match the 1536-dim cloud skills.embedding column (force cloud; the
    // local-first 768 default would fail the vector(1536) update).
    generateEmbedding(searchText.substring(0, 8000), { modelOverride: "cloud" })
      .then(async (embedding) => {
        if (embedding) {
          const vectorStr = `[${embedding.join(",")}]`;
          await query("UPDATE skills SET embedding = $1::vector WHERE slug = $2", [vectorStr, slug]);
        }
      })
      .catch(() => { /* fire-and-forget */ });
  }
}

interface SkillYaml {
  name: string;
  slug: string;
  description: string;
  category?: string;
  instructions: string;
  required_tools?: string[];
  model_tier?: string;
  examples?: Array<{ input: string; output: string }>;
  enabled?: boolean;
}

interface SkillRow {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string | null;
  instructions: string;
  required_tools: string[];
  model_tier: string;
  examples: Array<{ input: string; output: string }>;
  version: number;
  file_path: string | null;
  created_at: Date;
  updated_at: Date;
}

interface SkillListItem {
  id: string;
  name: string;
  slug: string;
  description: string;
  category: string | null;
  required_tools: string[];
  version: number;
  enabled?: boolean;
}

/**
 * Parse one YAML file, validate it against the agentskills.io v1 schema +
 * the metadata.sandcastles namespace, and project it into DB columns.
 *
 * Accepts the SandCastles legacy shape (top-level `slug`, `category`,
 * `model_tier`, `required_tools`, `examples`, `enabled`) so a partially-
 * migrated tree still loads - the migration script promotes legacy
 * top-level fields under `metadata.sandcastles` on disk.
 */
function parseLegacyOrV1(rawDoc: unknown, expectedBasename: string): { slug: string; cols: PersistColumns; warnings: string[]; errors?: { path: string; message: string }[] } | null {
  if (!rawDoc || typeof rawDoc !== "object") return null;
  const doc = rawDoc as Record<string, unknown>;

  // Normalize legacy top-level fields under metadata.sandcastles before
  // validation. Skill files written before this prompt land have these
  // at the root; we keep them at the root in disk too (the migration
  // script handles disk rewrites), but the validator wants them under
  // metadata.sandcastles, so we shadow-promote in memory only.
  const md = (doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata))
    ? { ...(doc.metadata as Record<string, unknown>) } : {} as Record<string, unknown>;
  const sc = (md.sandcastles && typeof md.sandcastles === "object" && !Array.isArray(md.sandcastles))
    ? { ...(md.sandcastles as Record<string, unknown>) } : {} as Record<string, unknown>;

  const promote = (k: string): void => {
    if (sc[k] === undefined && doc[k] !== undefined) sc[k] = doc[k];
  };
  for (const k of ["category", "model_tier", "required_tools", "examples", "enabled", "tags", "version", "personal", "created_by", "requires_tools", "requires_toolsets", "fallback_for_tools", "fallback_for_toolsets", "requires_modes", "fallback_for_modes"]) {
    promote(k);
  }
  // Move legacy `name` (Title Case) into display_name; let v1 validator pick
  // up `slug` as the canonical name.
  if (sc.display_name === undefined && typeof doc.name === "string" && typeof doc.slug === "string" && doc.name !== doc.slug) {
    sc.display_name = doc.name;
  }

  const shadow: Record<string, unknown> = {
    name: typeof doc.slug === "string" ? doc.slug : doc.name,
    description: doc.description,
    license: doc.license,
    compatibility: doc.compatibility,
    "allowed-tools": doc["allowed-tools"],
    instructions: doc.instructions,
    metadata: { ...md, sandcastles: sc },
  };

  const result = validateSkill(shadow, { expectedBasename });
  if (!result.ok) {
    return { slug: typeof doc.slug === "string" ? doc.slug : "", cols: null as unknown as PersistColumns, warnings: result.warnings, errors: result.errors };
  }
  return { slug: result.skill.name, cols: projectColumns(result.skill), warnings: result.warnings };
}

interface ScanOutcome {
  scanned_directories: Array<{ path: string; resolved_path: string; skill_count: number; is_external: boolean }>;
  collisions: Array<{ name: string; winner: "local" | "first_external"; suppressed_path: string; winner_source_path: string }>;
  added: string[];
  updated: string[];
  removed: string[];
}

/**
 * Walk the canonical SKILLS_DIR, then every configured external directory,
 * and return a deduplicated, validated list of (slug, cols, source_path,
 * is_external). Local skills always win on name collision; among multiple
 * external directories, the first listed wins. All collisions are logged
 * once per scan.
 */
async function discoverAllSkills(): Promise<{
  list: Array<{ slug: string; cols: PersistColumns; file_path: string; source_path: string; is_external: boolean }>;
  scanned: ScanOutcome["scanned_directories"];
  collisions: ScanOutcome["collisions"];
}> {
  const list: Array<{ slug: string; cols: PersistColumns; file_path: string; source_path: string; is_external: boolean }> = [];
  const scanned: ScanOutcome["scanned_directories"] = [];
  const collisions: ScanOutcome["collisions"] = [];
  const seen = new Map<string, { source_path: string; is_external: boolean }>();

  const consume = async (rootResolved: string, rawPath: string, isExternal: boolean): Promise<number> => {
    const files = await scanSkillsDir(rootResolved, isExternal);
    let count = 0;
    for (const f of files) {
      const expectedBasename = isExternal && f.source_path.endsWith("/SKILL.md") ||
                               f.source_path.endsWith("/SKILL.yaml") ||
                               f.source_path.endsWith("/SKILL.yml")
        ? basename(dirname(f.source_path))
        : f.slug;
      let parsedDoc: unknown;
      try { parsedDoc = yaml.load(f.content); }
      catch (err) {
        logEvent("warn", "skills", "skill_yaml_parse_failed", { metadata: { source_path: f.source_path, error: err instanceof Error ? err.message : String(err) } });
        continue;
      }
      const parsed = parseLegacyOrV1(parsedDoc, expectedBasename);
      if (!parsed || parsed.errors) {
        logEvent("warn", "skills", "skill_validation_failed", { metadata: { source_path: f.source_path, errors: parsed?.errors ?? "non-object" } });
        continue;
      }
      const slug = parsed.slug;
      const existing = seen.get(slug);
      if (existing) {
        collisions.push({
          name: slug,
          winner: existing.is_external ? "first_external" : "local",
          suppressed_path: f.source_path,
          winner_source_path: existing.source_path,
        });
        continue;
      }
      seen.set(slug, { source_path: f.source_path, is_external: isExternal });
      list.push({
        slug, cols: parsed.cols,
        file_path: f.source_path, // file_path tracks the on-disk source for back-compat
        source_path: f.source_path,
        is_external: isExternal,
      });
      count++;
    }
    scanned.push({ path: rawPath, resolved_path: rootResolved, skill_count: count, is_external: isExternal });
    return count;
  };

  // Canonical first.
  try {
    const canonical = await import("node:fs/promises").then((m) => m.realpath(SKILLS_DIR));
    await consume(canonical, SKILLS_DIR, false);
  } catch {
    logEvent("info", "skills", "canonical_skills_dir_missing", { metadata: { path: SKILLS_DIR } });
    scanned.push({ path: SKILLS_DIR, resolved_path: SKILLS_DIR, skill_count: 0, is_external: false });
  }

  // Externals in declared order.
  for (const ext of await getConfiguredExternalDirs()) {
    await consume(ext.resolved_path, ext.raw_path, true);
  }

  // Log collisions ONCE per scan.
  for (const c of collisions) {
    logEvent("info", "skills", "skill_name_collision", { metadata: { event: "skill_name_collision", ...c } });
  }

  return { list, scanned, collisions };
}

/**
 * Initial sync at startup. Persists every discovered skill via upsert.
 * Does not perform deletion-of-missing - startup never needs to remove
 * skills (the DB is the cache; removal happens via /v1/skills/refresh
 * after the user prunes a file).
 */
export async function syncSkills(): Promise<void> {
  const { list } = await discoverAllSkills();
  for (const { slug, cols, file_path, source_path, is_external } of list) {
    try {
      await persistSkill(slug, file_path, cols, { is_external, source_path });
    } catch (err) {
      logEvent("error", "skills", "skill_persist_failed", { metadata: { slug, source_path, error: err instanceof Error ? err.message : String(err) } });
    }
  }
  markScanCompleted();
}

/**
 * Re-scan all directories and DIFF against the current DB state. Returns
 * a structured summary suitable for the /v1/skills/refresh API response
 * and the dashboard refresh button. Does NOT call invalidateSessionPrompt
 * - refreshes do not invalidate active sessions' cached prompts. New
 * sessions naturally pick up the fresh catalog at session start.
 */
export async function refreshAllSkills(): Promise<ScanOutcome & { duration_ms: number }> {
  const t0 = Date.now();
  const { list, scanned, collisions } = await discoverAllSkills();

  const seenSlugs = new Set(list.map((x) => x.slug));
  const dbRows = await query<{ slug: string }>("SELECT slug FROM skills");
  const dbSlugs = new Set(dbRows.rows.map((r) => r.slug));

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];

  for (const { slug, cols, file_path, source_path, is_external } of list) {
    try {
      await persistSkill(slug, file_path, cols, { is_external, source_path });
      if (dbSlugs.has(slug)) updated.push(slug);
      else added.push(slug);
    } catch (err) {
      logEvent("error", "skills", "skill_persist_failed", { metadata: { slug, source_path, error: err instanceof Error ? err.message : String(err) } });
    }
  }

  // Remove rows that no longer exist on disk.
  for (const slug of dbSlugs) {
    if (!seenSlugs.has(slug)) {
      await query("DELETE FROM skills WHERE slug = $1", [slug]);
      removed.push(slug);
    }
  }

  markScanCompleted();
  return { scanned_directories: scanned, collisions, added, updated, removed, duration_ms: Date.now() - t0 };
}

/** Throws if a skill row is sourced from an external read-only directory.
 *  Wired into PUT/DELETE/enable/disable routes. */
export async function assertSkillWritable(slug: string, op: string): Promise<void> {
  const r = await query<{ is_external: boolean; source_path: string | null }>(
    "SELECT is_external, source_path FROM skills WHERE slug = $1",
    [slug],
  );
  if (r.rows.length === 0) return; // nonexistent - let the caller's not-found path handle it
  const row = r.rows[0];
  if (row.is_external) {
    const err = new Error(`skill is from an external read-only directory: ${row.source_path}`);
    (err as unknown as Record<string, number>).statusCode = 423;
    throw err;
  }
  void op;
}

export async function getSkill(slug: string): Promise<SkillRow | null> {
  const result = await query<SkillRow>(
    "SELECT * FROM skills WHERE slug = $1",
    [slug]
  );
  return result.rows[0] ?? null;
}

export async function searchSkills(searchQuery: string, limit = 5, opts: { includeDisabled?: boolean } = {}): Promise<SkillListItem[]> {
  const enabledFilter = opts.includeDisabled ? "" : "AND enabled = true";
  // Try vector search if embeddings are enabled
  if (isEmbeddingEnabled()) {
    // skills.embedding is vector(1536) cloud; force the cloud model so the
    // query vector matches (local-first 768 would throw a dimension mismatch).
    const embedding = await generateEmbedding(searchQuery, { modelOverride: "cloud" });
    if (embedding) {
      const vectorStr = `[${embedding.join(",")}]`;
      const vecResult = await query<SkillListItem>(
        `SELECT id, name, slug, description, category, required_tools, version, enabled
         FROM skills
         WHERE embedding IS NOT NULL ${enabledFilter}
         ORDER BY embedding <=> $1::vector
         LIMIT $2`,
        [vectorStr, limit]
      );
      if (vecResult.rows.length > 0) return vecResult.rows;
    }
  }

  // Full-text search fallback (tsvector)
  const result = await query<SkillListItem & { rank: number }>(
    `SELECT id, name, slug, description, category, required_tools, version, enabled,
            ts_rank(search_vector, plainto_tsquery('english', $1)) AS rank
     FROM skills
     WHERE search_vector @@ plainto_tsquery('english', $1) ${enabledFilter}
     ORDER BY rank DESC
     LIMIT $2`,
    [searchQuery, limit]
  );

  // If full-text search returns nothing, fall back to ILIKE
  if (result.rows.length === 0) {
    const fallback = await query<SkillListItem>(
      `SELECT id, name, slug, description, category, required_tools, version, enabled
       FROM skills
       WHERE (name ILIKE $1 OR description ILIKE $1 OR slug ILIKE $1) ${enabledFilter}
       ORDER BY name
       LIMIT $2`,
      [`%${searchQuery}%`, limit]
    );
    return fallback.rows;
  }

  return result.rows;
}

export async function listSkills(opts: { includeDisabled?: boolean } = {}): Promise<SkillListItem[]> {
  const where = opts.includeDisabled ? "" : "WHERE enabled = true";
  const result = await query<SkillListItem>(
    `SELECT id, name, slug, description, category, required_tools, version, enabled FROM skills ${where} ORDER BY name`
  );
  return result.rows;
}

export async function syncSkill(slug: string): Promise<void> {
  const filePath = join(SKILLS_DIR, `${slug}.yaml`);
  let raw: unknown;
  try {
    const content = await readFile(filePath, "utf-8");
    raw = yaml.load(content);
  } catch {
    // File deleted - remove DB row.
    await query("DELETE FROM skills WHERE slug = $1", [slug]);
    return;
  }
  const parsed = parseLegacyOrV1(raw, slug);
  if (!parsed || parsed.errors) {
    throw new Error(`Invalid skill file ${filePath}: ${JSON.stringify(parsed?.errors ?? "non-object")}`);
  }
  if (parsed.slug !== slug) {
    throw new Error(`Skill name '${parsed.slug}' does not match file basename '${slug}'`);
  }
  await persistSkill(slug, filePath, parsed.cols);
}

export async function deleteSkill(slug: string): Promise<void> {
  // Read file_path from DB before deleting
  const result = await query<{ file_path: string | null }>(
    "SELECT file_path FROM skills WHERE slug = $1",
    [slug]
  );
  if (result.rows.length === 0) {
    throw new Error("Skill not found");
  }
  const filePath = result.rows[0].file_path;

  // Delete file (ignore if already gone)
  if (filePath) {
    try {
      await unlink(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  // Delete DB row
  await query("DELETE FROM skills WHERE slug = $1", [slug]);
}

interface SkillYamlInput {
  name: string;
  slug: string;
  description: string;
  category?: string | null;
  model_tier?: string;
  required_tools?: string[];
  instructions: string;
  examples?: Array<{ input: string; output: string }>;
  enabled?: boolean;
}

export function generateSkillYaml(data: SkillYamlInput): string {
  // Build object in canonical key order
  const obj: Record<string, unknown> = {
    name: data.name,
    slug: data.slug,
    description: data.description,
  };
  if (data.category != null && data.category !== "") {
    obj.category = data.category;
  }
  obj.model_tier = data.model_tier ?? "any";
  obj.required_tools = data.required_tools ?? [];
  obj.instructions = data.instructions;
  if (data.examples && data.examples.length > 0) {
    obj.examples = data.examples;
  }
  // Only emit `enabled: false` when explicitly disabled. Defaulting to true
  // (the column default) keeps the existing 5 YAML files clean.
  if (data.enabled === false) {
    obj.enabled = false;
  }

  return yaml.dump(obj, { lineWidth: 100, noRefs: true });
}
