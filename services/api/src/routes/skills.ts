import { Router } from "express";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import yaml from "js-yaml";
import { getSkill, searchSkills, listSkills, syncSkill, deleteSkill, generateSkillYaml, SKILLS_DIR, refreshAllSkills, assertSkillWritable } from "../lib/skills.js";
import { query } from "../lib/db.js";
import { SLUG_REGEX, SKILL_TIERS, UUID_REGEX } from "../lib/validation.js";
import { invalidateAll } from "../lib/prompt/system-prompt-cache.js";

const router = Router();

const VALID_TIERS: string[] = [...SKILL_TIERS];


interface SkillInput {
  name?: string;
  slug?: string;
  description?: string;
  category?: string | null;
  model_tier?: string;
  required_tools?: string[];
  instructions?: string;
  examples?: Array<{ input: string; output: string }>;
  enabled?: boolean;
}

function validateSkillInput(body: SkillInput, isUpdate: boolean): string | null {
  if (!isUpdate) {
    if (!body.name || !body.slug || !body.description || !body.instructions) {
      return "name, slug, description, instructions are required";
    }
  }

  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !SLUG_REGEX.test(body.slug)) {
      return "slug must be 2-40 chars, lowercase letters/digits/hyphens, starting with a letter";
    }
  }

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.length < 1 || body.name.length > 100) {
      return "name must be 1-100 characters";
    }
  }

  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length < 1 || body.description.length > 500) {
      return "description must be 1-500 characters";
    }
  }

  if (body.instructions !== undefined) {
    if (typeof body.instructions !== "string" || body.instructions.length < 1 || body.instructions.length > 50000) {
      return "instructions must be 1-50000 characters";
    }
  }

  if (body.category !== undefined && body.category !== null && body.category !== "") {
    if (typeof body.category !== "string" || body.category.length > 50) {
      return "category must be 1-50 characters when present";
    }
  }

  if (body.model_tier !== undefined) {
    if (typeof body.model_tier !== "string" || !VALID_TIERS.includes(body.model_tier)) {
      return `model_tier must be one of: ${VALID_TIERS.join(", ")}`;
    }
  }

  if (body.required_tools !== undefined) {
    if (!Array.isArray(body.required_tools) || !body.required_tools.every((t) => typeof t === "string")) {
      return "required_tools must be an array of strings";
    }
  }

  if (body.examples !== undefined) {
    if (!Array.isArray(body.examples)) {
      return "examples must be an array";
    }
    for (const ex of body.examples) {
      if (typeof ex !== "object" || ex === null || typeof ex.input !== "string" || typeof ex.output !== "string") {
        return "each example must be an object with string 'input' and 'output' fields";
      }
    }
  }

  return null;
}

async function verifyToolsExist(toolNames: string[]): Promise<string | null> {
  if (toolNames.length === 0) return null;
  const result = await query<{ name: string }>(
    "SELECT name FROM tools WHERE name = ANY($1::text[])",
    [toolNames]
  );
  const found = new Set(result.rows.map((r) => r.name));
  const missing = toolNames.find((n) => !found.has(n));
  return missing ?? null;
}

// GET /v1/skills - list skills.
//   ?include_disabled=true → also return enabled=false rows
//   ?include_hidden=true   → also return rows hidden by the conditional-
//                            activation engine (each annotated with hide_reason)
//   ?privacy=required|preferred → simulate that mode's active set when
//                            evaluating visibility; default is the cloud mode
router.get("/v1/skills", async (req, res) => {
  try {
    const includeDisabled = req.query.include_disabled === "true";
    const includeHidden = req.query.include_hidden === "true";
    const privacy = req.query.privacy === "required" ? "required" : "preferred";

    const visible: Array<Record<string, unknown>> = [];
    const hidden: Array<Record<string, unknown>> = [];
    if (includeHidden) {
      // Need the activation columns to compute visibility - do a deeper read
      // and run the engine here.
      const result = await query<{
        id: string; name: string; slug: string; description: string; category: string | null;
        required_tools: string[]; version: number; enabled: boolean; display_name: string | null;
        requires_tools: string[] | null; requires_toolsets: string[] | null;
        fallback_for_tools: string[] | null; fallback_for_toolsets: string[] | null;
        requires_modes: string[] | null; fallback_for_modes: string[] | null;
      }>(
        `SELECT id, name, slug, description, category, required_tools, version, enabled, display_name,
                requires_tools, requires_toolsets, fallback_for_tools, fallback_for_toolsets,
                requires_modes, fallback_for_modes
         FROM skills ${includeDisabled ? "" : "WHERE enabled = true"} ORDER BY name`
      );
      const { isSkillVisible } = await import("../lib/skills/agentskills-v1.js");
      const activeModes = privacy === "required" ? ["private"] : ["cloud"];
      for (const r of result.rows) {
        const v = isSkillVisible(
          {
            name: r.slug,
            requires_tools: r.requires_tools, requires_toolsets: r.requires_toolsets,
            fallback_for_tools: r.fallback_for_tools, fallback_for_toolsets: r.fallback_for_toolsets,
            requires_modes: r.requires_modes, fallback_for_modes: r.fallback_for_modes,
          },
          { availableTools: [], availableToolsets: [], activeModes },
        );
        const projected = {
          id: r.id, name: r.name, slug: r.slug, description: r.description, category: r.category,
          required_tools: r.required_tools, version: r.version, enabled: r.enabled,
          display_name: r.display_name,
        };
        if (v.visible) visible.push(projected);
        else hidden.push({ ...projected, hide_reason: v.reason });
      }
      res.json({ skills: visible, hidden });
      return;
    }
    // Default path - preserves existing list shape.
    const skills = await listSkills({ includeDisabled });
    res.json({ skills });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// GET /v1/skills/search - search skills (defaults to enabled-only)
router.get("/v1/skills/search", async (req, res) => {
  const q = req.query.q as string | undefined;
  if (!q) {
    res.status(400).json({ error: "q query parameter is required" });
    return;
  }
  const limit = Math.min(parseInt(req.query.limit as string || "5", 10), 20);
  const includeDisabled = req.query.include_disabled === "true";
  try {
    const results = await searchSkills(q, limit, { includeDisabled });
    res.json({ results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// GET /v1/skills/:slug - get skill by slug
router.get("/v1/skills/:slug", async (req, res) => {
  try {
    const skill = await getSkill(req.params.slug);
    if (!skill) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json(skill);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// POST /v1/skills - create
router.post("/v1/skills", async (req, res) => {
  try {
    const body = req.body as SkillInput;

    const validationError = validateSkillInput(body, false);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    // Check duplicate slug or name
    const existing = await query<{ slug: string; name: string }>(
      "SELECT slug, name FROM skills WHERE slug = $1 OR name = $2",
      [body.slug, body.name]
    );
    if (existing.rows.length > 0) {
      const conflict = existing.rows[0].slug === body.slug ? "slug" : "name";
      res.status(409).json({ error: `Skill with this ${conflict} already exists` });
      return;
    }

    // Verify required_tools exist
    const requiredTools = body.required_tools ?? [];
    const missingTool = await verifyToolsExist(requiredTools);
    if (missingTool) {
      res.status(400).json({ error: `required tool '${missingTool}' does not exist` });
      return;
    }

    // Generate YAML
    const yamlContent = generateSkillYaml({
      name: body.name!,
      slug: body.slug!,
      description: body.description!,
      category: body.category ?? null,
      model_tier: body.model_tier ?? "any",
      required_tools: requiredTools,
      instructions: body.instructions!,
      examples: body.examples ?? [],
      enabled: body.enabled ?? true,
    });

    // Write file
    const filePath = join(SKILLS_DIR, `${body.slug}.yaml`);
    try {
      await writeFile(filePath, yamlContent, "utf-8");
    } catch (err) {
      res.status(500).json({ error: `Failed to write skill file: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    // Sync DB
    await syncSkill(body.slug!);
    invalidateAll("skill_user_change");

    // Return the new skill
    const created = await getSkill(body.slug!);
    res.status(201).json(created);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/skills/import-url - create a skill from a link. Makes "add a skill"
// as easy as pasting a URL to a SKILL.md / .yaml / raw markdown file: the
// server fetches it, parses out name/description/instructions, and creates the
// skill. SSRF-guarded (http(s) only, private hosts blocked).
router.post("/v1/skills/import-url", async (req, res) => {
  try {
    const { url } = (req.body ?? {}) as { url?: string };
    if (!url || typeof url !== "string") { res.status(400).json({ error: "url is required" }); return; }
    let parsed: URL;
    try { parsed = new URL(url); } catch { res.status(400).json({ error: "invalid URL" }); return; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") { res.status(400).json({ error: "only http(s) URLs are allowed" }); return; }
    if (isBlockedSkillHost(parsed.hostname.toLowerCase())) { res.status(400).json({ error: "that host is not allowed" }); return; }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    let text: string;
    try {
      const r = await fetch(url, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": "SandCastles-SkillImport" } });
      if (!r.ok) { res.status(400).json({ error: `fetch failed (${r.status})` }); return; }
      text = (await r.text()).slice(0, 200_000);
    } catch (err) {
      res.status(400).json({ error: `could not fetch: ${err instanceof Error ? err.message : String(err)}` }); return;
    } finally { clearTimeout(timer); }

    const p = parseSkillFromText(text, parsed);
    if (!p.instructions.trim()) { res.status(422).json({ error: "no skill content found at that link" }); return; }

    // Ensure a unique slug (auto-suffix so an import never fails on a clash).
    let slug = p.slug;
    for (let n = 2; n < 100; n++) {
      const clash = await query("SELECT 1 FROM skills WHERE slug = $1", [slug]);
      if (clash.rows.length === 0) break;
      slug = `${p.slug}-${n}`;
    }

    const yamlContent = generateSkillYaml({
      name: p.name, slug, description: p.description || `Imported from ${parsed.hostname}`,
      category: null, model_tier: "any", required_tools: [], instructions: p.instructions, examples: [], enabled: true,
    });
    await writeFile(join(SKILLS_DIR, `${slug}.yaml`), yamlContent, "utf-8");
    await syncSkill(slug);
    invalidateAll("skill_user_change");
    res.status(201).json(await getSkill(slug));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

function isBlockedSkillHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::1") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (host.startsWith("sandcastles-")) return true; // our own internal services
  return false;
}

function slugifySkill(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "imported-skill";
}

function parseSkillFromText(text: string, url: URL): { name: string; slug: string; description: string; instructions: string } {
  const fileName = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "imported-skill").replace(/\.(md|ya?ml|txt)$/i, "");
  // 1) Markdown/YAML frontmatter (--- ... ---) + body.
  const fm = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(text);
  if (fm) {
    let meta: Record<string, unknown> = {};
    try { meta = (yaml.load(fm[1]) as Record<string, unknown>) ?? {}; } catch { /* ignore */ }
    const name = String(meta.name ?? meta.title ?? fileName);
    const body = fm[2].trim() || String(meta.instructions ?? "");
    return { name: name.slice(0, 60), slug: slugifySkill(String(meta.slug ?? name)), description: String(meta.description ?? "").slice(0, 300), instructions: body };
  }
  // 2) A plain YAML skill file.
  try {
    const y = yaml.load(text) as Record<string, unknown> | null;
    if (y && typeof y === "object" && (y.name || y.instructions)) {
      const name = String(y.name ?? fileName);
      return { name: name.slice(0, 60), slug: slugifySkill(String(y.slug ?? name)), description: String(y.description ?? "").slice(0, 300), instructions: String(y.instructions ?? "") };
    }
  } catch { /* not yaml */ }
  // 3) Raw markdown/text - the whole thing is the instructions; use the first
  //    H1 as the name if present.
  const h1 = /^#\s+(.+)$/m.exec(text);
  const name = (h1 ? h1[1].trim() : fileName).slice(0, 60);
  return { name, slug: slugifySkill(name), description: "", instructions: text.trim() };
}

// PUT /v1/skills/:slug - update
router.put("/v1/skills/:slug", async (req, res) => {
  try {
    const slug = req.params.slug;
    const existing = await getSkill(slug);
    if (!existing) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    // Read-only enforcement: external skills cannot be edited.
    try { await assertSkillWritable(slug, "update"); }
    catch (err) {
      const e = err as { statusCode?: number; message?: string };
      res.status(e.statusCode ?? 423).json({ error: "skill is from an external read-only directory", detail: e.message });
      return;
    }

    // Strip slug from body if present
    const body = req.body as SkillInput;
    delete body.slug;

    const validationError = validateSkillInput(body, true);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    // Check name conflict if updating name
    if (body.name !== undefined && body.name !== existing.name) {
      const nameCheck = await query<{ slug: string }>(
        "SELECT slug FROM skills WHERE name = $1 AND slug != $2",
        [body.name, slug]
      );
      if (nameCheck.rows.length > 0) {
        res.status(409).json({ error: "Skill with this name already exists" });
        return;
      }
    }

    // Verify required_tools if provided
    if (body.required_tools !== undefined) {
      const missingTool = await verifyToolsExist(body.required_tools);
      if (missingTool) {
        res.status(400).json({ error: `required tool '${missingTool}' does not exist` });
        return;
      }
    }

    // Read existing YAML, merge, write back
    const filePath = existing.file_path ?? join(SKILLS_DIR, `${slug}.yaml`);
    let existingYaml: Record<string, unknown> = {};
    try {
      const content = await readFile(filePath, "utf-8");
      existingYaml = (yaml.load(content) as Record<string, unknown>) ?? {};
    } catch {
      // fire-and-forget: File missing - fall back to DB row data
      existingYaml = {
        name: existing.name,
        slug: existing.slug,
        description: existing.description,
        category: existing.category,
        model_tier: existing.model_tier,
        required_tools: existing.required_tools,
        instructions: existing.instructions,
        examples: existing.examples,
      };
    }

    const merged = {
      name: (body.name ?? existingYaml.name) as string,
      slug: existing.slug,
      description: (body.description ?? existingYaml.description) as string,
      category: (body.category !== undefined ? body.category : (existingYaml.category as string | null | undefined)) as string | null | undefined,
      model_tier: (body.model_tier ?? existingYaml.model_tier ?? "any") as string,
      required_tools: (body.required_tools ?? existingYaml.required_tools ?? []) as string[],
      instructions: (body.instructions ?? existingYaml.instructions) as string,
      examples: (body.examples ?? existingYaml.examples ?? []) as Array<{ input: string; output: string }>,
      enabled: body.enabled !== undefined
        ? body.enabled
        : ((existingYaml.enabled as boolean | undefined) ?? true),
    };

    const yamlContent = generateSkillYaml(merged);
    await writeFile(filePath, yamlContent, "utf-8");

    // Sync DB (auto-bumps version)
    await syncSkill(slug);
    invalidateAll("skill_user_change");

    const updated = await getSkill(slug);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Helper for the enable/disable endpoints - read existing YAML, flip the
// enabled field, write back, and resync the DB row.
async function setSkillEnabled(slug: string, enabled: boolean): Promise<void> {
  const existing = await getSkill(slug);
  if (!existing) throw Object.assign(new Error("Skill not found"), { statusCode: 404 });

  const filePath = existing.file_path ?? join(SKILLS_DIR, `${slug}.yaml`);
  let existingYaml: Record<string, unknown> = {};
  try {
    const content = await readFile(filePath, "utf-8");
    existingYaml = (yaml.load(content) as Record<string, unknown>) ?? {};
  } catch {
    // fire-and-forget
    existingYaml = {
      name: existing.name,
      slug: existing.slug,
      description: existing.description,
      category: existing.category,
      model_tier: existing.model_tier,
      required_tools: existing.required_tools,
      instructions: existing.instructions,
      examples: existing.examples,
    };
  }

  const merged = {
    name: (existingYaml.name ?? existing.name) as string,
    slug: existing.slug,
    description: (existingYaml.description ?? existing.description) as string,
    category: (existingYaml.category as string | null | undefined) ?? existing.category,
    model_tier: (existingYaml.model_tier as string | undefined) ?? existing.model_tier ?? "any",
    required_tools: (existingYaml.required_tools as string[] | undefined) ?? existing.required_tools ?? [],
    instructions: (existingYaml.instructions ?? existing.instructions) as string,
    examples: (existingYaml.examples as Array<{ input: string; output: string }> | undefined) ?? existing.examples ?? [],
    enabled,
  };

  const yamlContent = generateSkillYaml(merged);
  await writeFile(filePath, yamlContent, "utf-8");
  await syncSkill(slug);
}

// POST /v1/skills/:slug/enable - re-enable a previously disabled skill
router.post("/v1/skills/:slug/enable", async (req, res) => {
  try {
    try { await assertSkillWritable(req.params.slug, "enable"); }
    catch (err) {
      const e = err as { statusCode?: number; message?: string };
      res.status(e.statusCode ?? 423).json({ error: "skill is from an external read-only directory", detail: e.message });
      return;
    }
    await setSkillEnabled(req.params.slug, true);
    invalidateAll("skill_user_change");
    const updated = await getSkill(req.params.slug);
    res.json(updated);
  } catch (err) {
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode === 404) { res.status(404).json({ error: e.message }); return; }
    res.status(500).json({ error: e.message ?? String(err) });
  }
});

// POST /v1/skills/:slug/disable - hide from default list, keep YAML on disk
router.post("/v1/skills/:slug/disable", async (req, res) => {
  try {
    try { await assertSkillWritable(req.params.slug, "disable"); }
    catch (err) {
      const e = err as { statusCode?: number; message?: string };
      res.status(e.statusCode ?? 423).json({ error: "skill is from an external read-only directory", detail: e.message });
      return;
    }
    await setSkillEnabled(req.params.slug, false);
    invalidateAll("skill_user_change");
    const updated = await getSkill(req.params.slug);
    res.json(updated);
  } catch (err) {
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode === 404) { res.status(404).json({ error: e.message }); return; }
    res.status(500).json({ error: e.message ?? String(err) });
  }
});

// DELETE /v1/skills/:slug - hard delete (file + DB). Refuses external skills.
router.delete("/v1/skills/:slug", async (req, res) => {
  try {
    const slug = req.params.slug;
    try { await assertSkillWritable(slug, "delete"); }
    catch (err) {
      const e = err as { statusCode?: number; message?: string };
      res.status(e.statusCode ?? 423).json({ error: "skill is from an external read-only directory", detail: e.message });
      return;
    }
    try {
      await deleteSkill(slug);
    } catch (err) {
      if (err instanceof Error && err.message === "Skill not found") {
        res.status(404).json({ error: "Skill not found" });
        return;
      }
      throw err;
    }
    invalidateAll("skill_user_change");
    res.json({ deleted: true, slug });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/skills/refresh - re-scan canonical + external dirs and diff
// against the DB. Does NOT invalidate active sessions' cached prompts;
// new sessions naturally pick up the fresh catalog at session start.
router.post("/v1/skills/refresh", async (_req, res) => {
  try {
    const result = await refreshAllSkills();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── GitHub skill discovery: find trending agent skills, approve into the list ─
interface GhRepo { full_name: string; html_url: string; description: string | null; stargazers_count: number; topics?: string[] }

function ghFetch(url: string, accept = "application/vnd.github+json"): Promise<Response> {
  const token = (process.env.GITHUB_TOKEN ?? "").trim();
  return fetch(url, {
    headers: { Accept: accept, "User-Agent": "SandCastles-Skills", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
}

// POST /v1/skills/discover - search GitHub for the top trending agent-skill
// repos, dedupe against existing skills AND existing candidates (source_url is
// UNIQUE), and store new ones as pending for human review.
router.post("/v1/skills/discovery/run", async (_req, res) => {
  try {
    // GitHub search does not handle OR across topic: qualifiers well (returns 0),
    // so run a few proven single-qualifier queries and merge, deduped by URL.
    const queries = ["topic:agent-skills", "topic:claude-skills", '"agent skills" in:name,description'];
    const byUrl = new Map<string, GhRepo>();
    let anyOk = false;
    for (const qq of queries) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(qq)}&sort=stars&order=desc&per_page=25`;
      const r = await ghFetch(url);
      if (!r.ok) continue;
      anyOk = true;
      const data = (await r.json()) as { items?: GhRepo[] };
      for (const it of data.items ?? []) if (it.html_url && !byUrl.has(it.html_url)) byUrl.set(it.html_url, it);
    }
    if (!anyOk) { res.status(502).json({ error: "GitHub search failed (rate limited or unreachable)" }); return; }
    const items = [...byUrl.values()].sort((a, b) => b.stargazers_count - a.stargazers_count).slice(0, 50);

    // Dedupe against skills already in the library (by name or slug).
    const existing = await query<{ name: string; slug: string }>("SELECT name, slug FROM skills");
    const have = new Set<string>();
    for (const s of existing.rows) { have.add(s.name.toLowerCase()); have.add(s.slug.toLowerCase()); }

    let added = 0;
    for (const it of items) {
      const repo = (it.full_name.split("/").pop() ?? it.full_name).slice(0, 60);
      const slug = slugifySkill(repo);
      if (have.has(slug) || have.has(repo.toLowerCase())) continue; // already a skill
      const ins = await query(
        `INSERT INTO skill_discovery_candidates (name, slug, description, source_url, source, stars, category)
         VALUES ($1, $2, $3, $4, 'github', $5, $6)
         ON CONFLICT (source_url) DO NOTHING
         RETURNING id`,
        [repo, slug, (it.description ?? "").slice(0, 300), it.html_url, it.stargazers_count, it.topics?.[0] ?? null],
      );
      if (ins.rows.length > 0) added += 1;
    }
    const pending = await query<{ n: number }>("SELECT count(*)::int AS n FROM skill_discovery_candidates WHERE status = 'pending'");
    res.json({ added, scanned: items.length, pending: pending.rows[0].n });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/skills/candidates?status=pending|approved|rejected|all
router.get("/v1/skills/discovery/candidates", async (req, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : "pending";
    const r = await query(
      `SELECT id, name, slug, description, source_url, source, stars, category, status, created_at,
              scan_risk, scan_findings, scanned_at
       FROM skill_discovery_candidates WHERE ($1 = 'all' OR status = $1)
       ORDER BY stars DESC, created_at DESC LIMIT 100`,
      [status],
    );
    res.json({ candidates: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Resolve the content a candidate would install: drafted instructions, or the
// repo README for GitHub finds (same source the approve path uses).
async function candidateContent(cand: { source_url: string; name: string; description: string; instructions: string | null }): Promise<string> {
  let instructions = (cand.instructions ?? "").trim();
  const m = /github\.com\/([^/]+)\/([^/]+)/.exec(cand.source_url);
  if (!instructions && m) {
    const rr = await ghFetch(`https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, "")}/readme`, "application/vnd.github.raw");
    if (rr.ok) instructions = (await rr.text()).slice(0, 20000);
  }
  return instructions.trim() || `# ${cand.name}\n\n${cand.description}\n\nSource: ${cand.source_url}`;
}

// POST /v1/skills/discovery/candidates/:id/scan - security-scan the content a
// candidate would install (SkillSpector style), store and return the verdict.
router.post("/v1/skills/discovery/candidates/:id/scan", async (req, res) => {
  try {
    const c = await query<{ name: string; description: string; source_url: string; instructions: string | null }>(
      "SELECT name, description, source_url, instructions FROM skill_discovery_candidates WHERE id = $1",
      [req.params.id],
    );
    if (c.rows.length === 0) { res.status(404).json({ error: "candidate not found" }); return; }
    const { scanSkillContent } = await import("../lib/skills/skill-scanner.js");
    const content = await candidateContent(c.rows[0]);
    const scan = await scanSkillContent(c.rows[0].name, content);
    await query(
      "UPDATE skill_discovery_candidates SET scan_risk = $2, scan_findings = $3, scanned_at = NOW(), updated_at = NOW() WHERE id = $1",
      [req.params.id, scan.risk, JSON.stringify(scan.findings)],
    );
    res.json({ id: req.params.id, ...scan });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/skills/candidates/:id/reject
router.post("/v1/skills/discovery/candidates/:id/reject", async (req, res) => {
  try {
    const r = await query("UPDATE skill_discovery_candidates SET status = 'rejected', updated_at = NOW() WHERE id = $1 RETURNING id", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "candidate not found" }); return; }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/skills/candidates/:id/approve - pull the repo's README as the skill
// body, create the skill (unique slug), and mark the candidate approved.
router.post("/v1/skills/discovery/candidates/:id/approve", async (req, res) => {
  try {
    const c = await query<{ name: string; slug: string; description: string; source_url: string; category: string | null; instructions: string | null }>(
      "SELECT name, slug, description, source_url, category, instructions FROM skill_discovery_candidates WHERE id = $1 AND status = 'pending'",
      [req.params.id],
    );
    if (c.rows.length === 0) { res.status(404).json({ error: "candidate not found or not pending" }); return; }
    const cand = c.rows[0];

    // Conversation-drafted candidates carry their instructions; GitHub
    // candidates still pull the repo README at approve time.
    const instructions = await candidateContent(cand);

    // Security gate (SkillSpector style): scan the EXACT content being
    // installed, at the moment of install. A dangerous verdict blocks the
    // approve unless the owner explicitly overrides.
    const { scanSkillContent } = await import("../lib/skills/skill-scanner.js");
    const scan = await scanSkillContent(cand.name, instructions);
    await query(
      "UPDATE skill_discovery_candidates SET scan_risk = $2, scan_findings = $3, scanned_at = NOW(), updated_at = NOW() WHERE id = $1",
      [req.params.id, scan.risk, JSON.stringify(scan.findings)],
    ).catch(() => {});
    const override = Boolean((req.body ?? {}).override);
    if (scan.risk === "dangerous" && !override) {
      res.status(422).json({
        error: "Security scan blocked this skill: it contains content that could make the assistant act against you. Review the findings; pass override:true to install anyway.",
        scan,
      });
      return;
    }

    let slug = cand.slug || slugifySkill(cand.name);
    for (let n = 2; n < 100; n++) {
      const clash = await query("SELECT 1 FROM skills WHERE slug = $1", [slug]);
      if (clash.rows.length === 0) break;
      slug = `${cand.slug}-${n}`;
    }
    const yamlContent = generateSkillYaml({
      name: cand.name, slug, description: cand.description || "Trending agent skill from GitHub",
      category: null, model_tier: "any", required_tools: [], instructions, examples: [], enabled: true,
    });
    await writeFile(join(SKILLS_DIR, `${slug}.yaml`), yamlContent, "utf-8");
    await syncSkill(slug);
    await query("UPDATE skill_discovery_candidates SET status = 'approved', updated_at = NOW() WHERE id = $1", [req.params.id]);
    invalidateAll("skill_user_change");
    res.status(201).json(await getSkill(slug));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── Save-as-skill: draft a reusable skill from a solved conversation ────────
// Hermes-style skill-from-experience, SandCastles version: the draft lands in
// the same review queue as GitHub discovery - nothing goes live unapproved.
const SKILL_FROM_CONVERSATION_PROMPT = `You turn a solved conversation into ONE reusable agent skill.

Extract the generalizable procedure: what kind of request it handles, the steps that worked, pitfalls encountered, and the shape of a good result. Write for a future assistant seeing a SIMILAR request, not this exact one. Strip personal data (names, emails, keys, file paths specific to one machine).

Output ONLY a JSON object (no markdown):
{ "name": "Short Title Case name", "slug": "kebab-case-slug", "description": "one sentence: when to use this skill", "category": "code|research|writing|data|communication|general", "instructions": "markdown playbook: ## When to use, ## Steps, ## Pitfalls, ## Good output looks like" }
If the conversation contains no reusable procedure (small talk, one-off lookup), output {"error": "nothing reusable"}.`;

router.post("/v1/skills/from-conversation", async (req, res) => {
  const conversationId = String((req.body ?? {}).conversation_id ?? "");
  if (!UUID_REGEX.test(conversationId)) { res.status(400).json({ error: "conversation_id required" }); return; }
  try {
    const msgs = await query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
       WHERE conversation_id = $1 AND role IN ('user','assistant')
       ORDER BY created_at ASC LIMIT 60`,
      [conversationId],
    );
    if (msgs.rows.length < 2) { res.status(400).json({ error: "Not enough conversation to learn a skill from yet." }); return; }
    const transcript = msgs.rows
      .map((m) => `${m.role === "user" ? "USER" : "ASSISTANT"}: ${m.content.slice(0, 1800)}`)
      .join("\n\n")
      .slice(0, 24000);

    const { chatCompletion } = await import("../lib/llm.js");
    const resp = await chatCompletion(
      [
        { role: "system", content: SKILL_FROM_CONVERSATION_PROMPT },
        { role: "user", content: `Conversation transcript:\n\n${transcript}` },
      ],
      "claude-sonnet",
      { temperature: 0.2, maxTokens: 1600, costContext: "skill-from-conversation" },
    );
    const raw = (resp.content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    let draft: { name?: string; slug?: string; description?: string; category?: string; instructions?: string; error?: string };
    try { draft = JSON.parse(raw) as typeof draft; } catch {
      res.status(502).json({ error: "The model returned something unexpected. Try again." });
      return;
    }
    if (draft.error) { res.status(422).json({ error: `Nothing reusable found: ${draft.error}` }); return; }
    if (!draft.name || !draft.instructions) { res.status(502).json({ error: "Draft came back incomplete. Try again." }); return; }

    const slug = draft.slug && SLUG_REGEX.test(draft.slug) ? draft.slug : slugifySkill(draft.name);
    const ins = await query<{ id: string }>(
      `INSERT INTO skill_discovery_candidates (name, slug, description, source_url, source, stars, category, instructions, status)
       VALUES ($1, $2, $3, $4, 'conversation', 0, $5, $6, 'pending') RETURNING id`,
      [
        draft.name.slice(0, 120), slug, (draft.description ?? "").slice(0, 500),
        `conversation:${conversationId}`, draft.category?.slice(0, 40) ?? "general",
        draft.instructions.slice(0, 20000),
      ],
    );
    res.status(201).json({ candidate_id: ins.rows[0].id, name: draft.name, slug, description: draft.description ?? "" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
