/**
 * One-shot migration: existing SandCastles YAML skills → agentskills.io v1
 * field contract under metadata.sandcastles.
 *
 * Run as preview:   SKILLS_DIR=./skills node scripts/migrate-skills-to-agentskills-v1.mjs --dry-run
 * Run with apply:   SKILLS_DIR=./skills node scripts/migrate-skills-to-agentskills-v1.mjs --apply [--re-index]
 *
 * Behavior, per the prompt's "Migration safety reminder":
 *   - Any skill whose existing slug fails the v1 regex surfaces and the
 *     script exits non-zero. Slugs are NEVER auto-renamed.
 *   - Top-level tags / category / version / model_tier / required_tools /
 *     examples / enabled / personal / created_by / requires_* / fallback_*
 *     get moved under metadata.sandcastles when missing there.
 *   - Top-level `name` (Title-Case display) moves to
 *     metadata.sandcastles.display_name when distinct from slug.
 *   - Unknown top-level fields are flagged in the report and left in place.
 *
 * Re-index: with --re-index, after applying, reload every skill into the
 * DB by hitting POST /v1/skills/sync (or by calling syncSkill directly via
 * the CLI). For SandCastles this script just rewrites the YAML; running
 * the API restart picks them up via syncSkills() at startup.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
// Resolve js-yaml from services/api/node_modules so we don't need a
// separate install at the repo root.
const here = dirname(fileURLToPath(import.meta.url));
const apiPkg = join(here, "..", "services", "api", "package.json");
const apiRequire = createRequire(apiPkg);
const yaml = apiRequire("js-yaml");

const SKILLS_DIR = process.env.SKILLS_DIR ?? "/opt/sandcastles/skills";

const SLUG_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const KNOWN_TOP_LEVEL = new Set([
  "name", "slug", "description", "license", "compatibility", "instructions",
  "metadata", "allowed-tools",
]);

const PROMOTE_KEYS = [
  "tags", "category", "version", "model_tier", "required_tools", "examples",
  "enabled", "personal", "created_by",
  "requires_tools", "requires_toolsets",
  "fallback_for_tools", "fallback_for_toolsets",
  "requires_modes", "fallback_for_modes",
];

async function main() {
  const args = new Set(process.argv.slice(2));
  const apply = args.has("--apply");
  const dryRun = args.has("--dry-run") || !apply;

  let entries;
  try {
    entries = (await readdir(SKILLS_DIR)).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
  } catch (err) {
    console.error(`Failed to read SKILLS_DIR=${SKILLS_DIR}: ${err instanceof Error ? err.message : err}`);
    process.exit(2);
  }

  const changes = [];
  const violations = [];

  for (const file of entries) {
    const filePath = join(SKILLS_DIR, file);
    const slug = basename(file).replace(/\.(ya?ml)$/, "");
    if (!SLUG_REGEX.test(slug) || slug.length > 64) {
      violations.push({ file: filePath, slug, reason: `filename '${slug}' violates v1 name regex; rename the file (and matching DB row + file_path) by hand` });
      continue;
    }
    const raw = await readFile(filePath, "utf-8");
    const doc = yaml.load(raw);
    if (!doc || typeof doc !== "object") {
      violations.push({ file: filePath, slug, reason: "not a YAML object" });
      continue;
    }
    const docSlug = typeof doc.slug === "string" ? doc.slug : slug;
    if (docSlug !== slug) {
      violations.push({ file: filePath, slug, reason: `YAML slug '${docSlug}' does not equal file basename '${slug}'` });
      continue;
    }
    if (!SLUG_REGEX.test(docSlug)) {
      violations.push({ file: filePath, slug: docSlug, reason: `YAML slug '${docSlug}' violates v1 name regex` });
      continue;
    }

    const before = Object.keys(doc);
    const md = (doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata))
      ? { ...doc.metadata } : {};
    const sc = (md.sandcastles && typeof md.sandcastles === "object" && !Array.isArray(md.sandcastles))
      ? { ...md.sandcastles } : {};

    const promoted = [];
    for (const k of PROMOTE_KEYS) {
      if (doc[k] !== undefined && sc[k] === undefined) { sc[k] = doc[k]; promoted.push(k); }
    }
    let displayNameSet = false;
    if (sc.display_name === undefined && typeof doc.name === "string" && doc.name !== docSlug) {
      sc.display_name = doc.name;
      displayNameSet = true;
    }

    // Build the migrated doc. Unknown top-level fields stay in place.
    const next = {
      name: docSlug, // canonical v1 name
      description: doc.description,
    };
    if (doc.license !== undefined) next.license = doc.license;
    if (doc.compatibility !== undefined) next.compatibility = doc.compatibility;
    if (doc["allowed-tools"] !== undefined) next["allowed-tools"] = doc["allowed-tools"];
    if (doc.instructions !== undefined) next.instructions = doc.instructions;
    md.sandcastles = sc;
    next.metadata = md;

    const unknown = [];
    for (const k of before) {
      if (KNOWN_TOP_LEVEL.has(k)) continue;
      if (PROMOTE_KEYS.includes(k)) continue;
      // Anything else stays; surface it.
      unknown.push(k);
      next[k] = doc[k];
    }

    changes.push({
      file: filePath, slug: docSlug,
      promoted, display_name_set: displayNameSet,
      unknown_fields: unknown,
      before_keys: before, after_keys: Object.keys(next),
    });

    if (apply) {
      const out = yaml.dump(next, { lineWidth: 120, noRefs: true });
      await writeFile(filePath, out, "utf-8");
    }
  }

  const report = {
    skills_dir: SKILLS_DIR,
    mode: apply ? "apply" : "dry-run",
    total_files: entries.length,
    migrated: changes.length,
    violations: violations.length,
    changes,
    violations_detail: violations,
  };
  console.log(JSON.stringify(report, null, 2));

  if (violations.length > 0) {
    process.exit(1);
  }
  if (apply && args.has("--re-index")) {
    console.log("(re-index): restart the API container to trigger syncSkills() at startup");
  }
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(2); });
