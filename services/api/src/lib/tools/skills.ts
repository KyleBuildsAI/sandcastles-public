/**
 * skill_load + skill_resource - Level 1 and Level 2 of the progressive
 * disclosure pattern (Hermes Chapter 26.5, Prompt 4 of 7).
 *
 * IMPORTANT - frozen-snapshot rule:
 *   Both tools are agent-initiated READ-ONLY tools, not user actions.
 *   They MUST NOT call invalidateSessionPrompt. Loaded skill content
 *   lives in the conversation history, not in the cached system prompt.
 *   See lib/prompt/system-prompt-cache.ts for the full pattern.
 */

import { readFile, stat, readdir } from "node:fs/promises";
import { join, normalize, resolve, sep, isAbsolute, extname } from "node:path";
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { isSkillVisible, type SessionActivationContext } from "../skills/agentskills-v1.js";
import { recordSkillLoad, estimateTokens, BODY_TOKEN_WARNING, RESOURCE_TOKEN_CEILING } from "../skills/catalog.js";
import { scanSkillBody, buildScannableSkillContent } from "../security/memory-scanner.js";

const SKILLS_DIR = process.env.SKILLS_DIR ?? "/app/skills";

// Mime allowlist for skill_resource. Anything outside is rejected.
const ALLOWED_TEXT_EXTS = new Set([
  ".md", ".markdown", ".txt", ".rst", ".log",
  ".json", ".yaml", ".yml", ".toml", ".ini",
  ".py", ".ts", ".js", ".mjs", ".cjs", ".sh", ".bash", ".rb", ".go", ".rs", ".java", ".kt",
  ".html", ".css", ".sql",
]);

interface SkillRow {
  slug: string;
  display_name: string | null;
  description: string;
  category: string | null;
  instructions: string;
  enabled: boolean;
  requires_tools: string[] | null;
  requires_toolsets: string[] | null;
  fallback_for_tools: string[] | null;
  fallback_for_toolsets: string[] | null;
  requires_modes: string[] | null;
  fallback_for_modes: string[] | null;
  examples: unknown;
  file_path: string | null;
}

async function loadSkillRow(slug: string): Promise<SkillRow | null> {
  const r = await query<SkillRow>(
    `SELECT slug, display_name, description, category, instructions, enabled,
            requires_tools, requires_toolsets, fallback_for_tools, fallback_for_toolsets,
            requires_modes, fallback_for_modes, examples, file_path
     FROM skills WHERE slug = $1`,
    [slug]
  );
  return r.rows[0] ?? null;
}

function visibilityFor(skill: SkillRow): { fields: Parameters<typeof isSkillVisible>[0] } {
  return {
    fields: {
      name: skill.slug,
      requires_tools: skill.requires_tools, requires_toolsets: skill.requires_toolsets,
      fallback_for_tools: skill.fallback_for_tools, fallback_for_toolsets: skill.fallback_for_toolsets,
      requires_modes: skill.requires_modes, fallback_for_modes: skill.fallback_for_modes,
    },
  };
}

interface SkillLoadResult {
  success: boolean;
  name?: string;
  display_name?: string;
  category?: string | null;
  body?: string;
  resources?: Array<{ path: string; size_bytes: number }>;
  warning?: string;
  body_tokens?: number;
  error?: string;
  reason?: string;
}

/**
 * Walk a skill's per-directory layout (if any) and list resource files
 * under references/, assets/, scripts/. Returns an empty array for
 * flat-YAML skills, which is every skill in SandCastles today (Prompt 3
 * decision A1).
 */
async function listResources(slug: string): Promise<Array<{ path: string; size_bytes: number }>> {
  const root = join(SKILLS_DIR, slug);
  let isDir = false;
  try { isDir = (await stat(root)).isDirectory(); } catch { /* flat-YAML */ }
  if (!isDir) return [];
  const out: Array<{ path: string; size_bytes: number }> = [];
  for (const sub of ["references", "assets", "scripts"]) {
    const dir = join(root, sub);
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        const full = join(dir, e.name);
        const s = await stat(full);
        out.push({ path: `${sub}/${e.name}`, size_bytes: s.size });
      }
    } catch { /* missing subdir is fine */ }
  }
  return out;
}

export interface SkillToolContext {
  conversationId?: string;
  activation: SessionActivationContext;
}

export async function skillLoad(
  input: { name?: unknown },
  ctx: SkillToolContext,
): Promise<SkillLoadResult> {
  const name = typeof input.name === "string" ? input.name : "";
  if (!name) return { success: false, error: "name is required" };

  const skill = await loadSkillRow(name);
  if (!skill || !skill.enabled) {
    logEvent("warn", "skill-tool", "skill_load: unknown or disabled skill", { metadata: { skill: name } });
    return { success: false, error: "skill not found", reason: `no enabled skill named '${name}'` };
  }

  const v = isSkillVisible(visibilityFor(skill).fields, ctx.activation);
  if (!v.visible) {
    logEvent("info", "skill-tool", "skill_load: visibility filter denied", { metadata: { skill: name, reason: v.reason } });
    return { success: false, error: "skill not available in this session", reason: v.reason };
  }

  // P6-2: scan skill body for security findings. block-severity verdicts in
  // enforce mode return a tool error; log_only mode passes through with a
  // structured log entry. Hooked AFTER visibility check so filtered skills
  // don't incur unnecessary scan cost.
  const scanResult = await scanSkillBody(
    buildScannableSkillContent(skill),
    {
      skillSlug: skill.slug,
      source: skill.file_path ? "imported" : "user_authored_or_autoskill",
    },
  );
  if (!scanResult.ok) {
    return {
      success: false,
      error: "skill blocked by security scanner",
      reason: `findings: ${scanResult.findings.map((f) => f.rule_id).join(", ")}`,
    };
  }

  const body = skill.instructions ?? "";
  const tokens = estimateTokens(body);
  const resources = await listResources(skill.slug);

  if (ctx.conversationId) recordSkillLoad(ctx.conversationId, skill.slug);
  logEvent("info", "skill-tool", "skill_load", {
    metadata: {
      event: "skill_load",
      conversation_id: ctx.conversationId ?? null,
      skill_name: skill.slug,
      body_tokens: tokens,
      had_warning: tokens > BODY_TOKEN_WARNING,
      resources: resources.length,
    },
  });

  return {
    success: true,
    name: skill.slug,
    display_name: skill.display_name ?? skill.slug,
    category: skill.category,
    body,
    resources,
    body_tokens: tokens,
    warning: tokens > BODY_TOKEN_WARNING
      ? `Body exceeds ${BODY_TOKEN_WARNING} tokens (~${tokens}); consider using skill_resource for specific sections.`
      : undefined,
  };
}

interface SkillResourceResult {
  success: boolean;
  name?: string;
  path?: string;
  content?: string;
  size_bytes?: number;
  error?: string;
  reason?: string;
  note?: string;
}

export async function skillResource(
  input: { name?: unknown; path?: unknown },
  ctx: SkillToolContext,
): Promise<SkillResourceResult> {
  const name = typeof input.name === "string" ? input.name : "";
  const reqPath = typeof input.path === "string" ? input.path : "";
  if (!name) return { success: false, error: "name is required" };
  if (!reqPath) return { success: false, error: "path is required" };

  // Path-safety: reject absolute paths, tildes, and traversal.
  if (isAbsolute(reqPath) || reqPath.startsWith("/") || reqPath.startsWith("~") || reqPath.includes("..") || reqPath.includes("\0")) {
    logEvent("warn", "skill-tool", "skill_resource: rejected unsafe path", { metadata: { skill: name, path: reqPath } });
    return { success: false, error: "invalid resource path" };
  }

  const skill = await loadSkillRow(name);
  if (!skill || !skill.enabled) return { success: false, error: "skill not found" };

  const v = isSkillVisible(visibilityFor(skill).fields, ctx.activation);
  if (!v.visible) {
    return { success: false, error: "skill not available in this session", reason: v.reason };
  }

  // Flat-YAML skills (every skill in SandCastles today, per Prompt 3) have
  // no per-skill directory; the resource tool returns the documented note.
  const root = join(SKILLS_DIR, skill.slug);
  let isDir = false;
  try { isDir = (await stat(root)).isDirectory(); } catch { /* flat-YAML */ }
  if (!isDir) {
    return { success: false, error: "skill has no resources", note: "this skill is in flat-YAML format" };
  }

  // Resolve and re-verify containment under the skill root.
  const requested = resolve(root, normalize(reqPath));
  const rootResolved = resolve(root) + sep;
  if (!(requested === resolve(root) || requested.startsWith(rootResolved))) {
    logEvent("warn", "skill-tool", "skill_resource: path escapes skill root", { metadata: { skill: name, path: reqPath } });
    return { success: false, error: "invalid resource path" };
  }

  const ext = extname(requested).toLowerCase();
  if (!ALLOWED_TEXT_EXTS.has(ext)) {
    return { success: false, error: "binary resource not supported by this tool" };
  }

  let s;
  try { s = await stat(requested); } catch { return { success: false, error: "resource not found" }; }
  if (!s.isFile()) return { success: false, error: "resource is not a file" };
  if (estimateTokens(`${"x".repeat(s.size)}`) > RESOURCE_TOKEN_CEILING) {
    return { success: false, error: "resource exceeds size limit", size_bytes: s.size };
  }

  const content = await readFile(requested, "utf-8");
  // TODO: paginated reads for files larger than RESOURCE_TOKEN_CEILING.

  logEvent("info", "skill-tool", "skill_resource", {
    metadata: { event: "skill_resource", skill_name: skill.slug, path: reqPath, size_bytes: s.size },
  });

  return { success: true, name: skill.slug, path: reqPath, content, size_bytes: s.size };
}
