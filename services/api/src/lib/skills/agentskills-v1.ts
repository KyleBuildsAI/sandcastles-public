/**
 * agentskills.io v1 schema validator + conditional-activation engine.
 *
 * SandCastles deviation from the spec: skills live as flat YAML files at
 * skills/<slug>.yaml rather than skills/<slug>/SKILL.md. The schema
 * contract is enforced at the field level. The "name must match parent
 * directory" rule is replaced by "name must equal the file basename" -
 * see docs/skills/SKILL_FORMAT.md.
 *
 * Identifier mapping (per decision B1):
 *   - YAML field `name` (kebab-case, v1-compliant) → DB column `slug`.
 *   - YAML field `metadata.sandcastles.display_name` (Title-Case, optional)
 *     → DB column `display_name`. Default if absent: slug → "Title Cased Words".
 *
 * Mode set (per decision D1, with `offline` reserved per the owner's note):
 *   - "cloud", "private" - derived from privacyMode at request time.
 *   - "offline" - accepted by the validator, never evaluates true under
 *     current SandCastles infrastructure. Reserved for forward compat.
 */

const SLUG_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;
const COMPATIBILITY_MAX = 500;

/**
 * Allowed category values. Union of the agentskills.io v1 vocabulary
 * (data, web, code, comms, research, files, system, finance, social,
 * devops, personal) AND the SandCastles-historical values that exist in
 * the live tree. Spec compliance is preserved (we accept the spec values);
 * we are more permissive than the spec, which is allowed.
 */
export const ALLOWED_CATEGORIES = [
  // agentskills.io v1
  "data", "web", "code", "comms", "research",
  "files", "system", "finance", "social", "devops", "personal",
  // SandCastles-historical
  "communication", "design", "orchestration", "productivity", "writing",
] as const;
export type Category = typeof ALLOWED_CATEGORIES[number];

/**
 * Allowed model_tier values. Union of the agentskills.io v1 vocabulary
 * (haiku, sonnet, opus, local) AND the SandCastles routing-tier vocabulary
 * already used by the router (fast, balanced, frontier, any). The router's
 * vocabulary predates the v1 spec and is the canonical source for tier
 * resolution inside SandCastles.
 */
export const ALLOWED_MODEL_TIERS = [
  "haiku", "sonnet", "opus", "local",
  "fast", "balanced", "frontier", "any",
] as const;
export type ModelTier = typeof ALLOWED_MODEL_TIERS[number];

export const ALLOWED_MODES = ["cloud", "private", "offline"] as const;
export type Mode = typeof ALLOWED_MODES[number];

export interface SandcastlesMeta {
  display_name?: string;
  tags?: string[];
  category?: Category;
  model_tier?: ModelTier;
  personal?: boolean;
  requires_tools?: string[];
  requires_toolsets?: string[];
  fallback_for_tools?: string[];
  fallback_for_toolsets?: string[];
  requires_modes?: Mode[];
  fallback_for_modes?: Mode[];
  version?: string;
  created_by?: string;
  /** SandCastles legacy fields preserved for back-compat. */
  examples?: Array<{ input: string; output: string }>;
  required_tools?: string[]; // legacy alias for requires_tools
  enabled?: boolean;
}

export interface SkillV1 {
  /** v1 spec name, kebab-case. Maps to DB column `slug`. */
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: { sandcastles?: SandcastlesMeta } & Record<string, unknown>;
  allowed_tools?: string;
  /** Markdown body. SandCastles legacy shape: YAML root `instructions`. */
  body: string;
}

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationOk {
  ok: true;
  skill: SkillV1;
  warnings: string[];
}
export interface ValidationFail {
  ok: false;
  errors: ValidationError[];
  warnings: string[];
}
export type ValidationResult = ValidationOk | ValidationFail;

interface RawDoc { [k: string]: unknown }

function isStr(v: unknown): v is string { return typeof v === "string"; }
function isStrArr(v: unknown): v is string[] { return Array.isArray(v) && v.every(isStr); }

function checkArrayField(
  errors: ValidationError[],
  path: string,
  v: unknown,
): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) {
    errors.push({ path, message: "must be an array of strings" });
    return undefined;
  }
  if (!v.every(isStr)) {
    errors.push({ path, message: "every entry must be a string" });
    return undefined;
  }
  if (v.some((s) => s.length === 0)) {
    errors.push({ path, message: "entries must not be empty strings" });
  }
  if (new Set(v).size !== v.length) {
    errors.push({ path, message: "entries must not contain duplicates" });
  }
  return v;
}

function defaultDisplayName(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Validate a parsed YAML/JSON document against the agentskills.io v1 schema
 * + the SandCastles `metadata.sandcastles` namespace.
 *
 * `expectedBasename`, when provided, enforces the SandCastles flat-file
 * invariant "the YAML's name field equals the source file's basename
 * (without extension)" in lieu of the spec's directory-name rule.
 */
export function validateSkill(
  raw: unknown,
  opts?: { expectedBasename?: string; bodyLineWarn?: number }
): ValidationResult {
  const errors: ValidationError[] = [];
  const warnings: string[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [{ path: "$", message: "skill document must be an object" }], warnings };
  }
  const doc = raw as RawDoc;

  // SandCastles legacy shape uses `slug` for the v1 `name`. Accept both -
  // the migration script promotes legacy `slug` → canonical `name` in the
  // YAML; the loader accepts either at runtime so a partially-migrated
  // tree still loads.
  const candidateName = (isStr(doc.name) ? doc.name : (isStr(doc.slug) ? doc.slug : undefined));
  if (!candidateName) {
    errors.push({ path: "name", message: "required (kebab-case identifier)" });
  } else {
    if (candidateName.length === 0 || candidateName.length > NAME_MAX) {
      errors.push({ path: "name", message: `must be 1..${NAME_MAX} characters` });
    }
    if (!SLUG_REGEX.test(candidateName)) {
      errors.push({ path: "name", message: "must match ^[a-z0-9]+(-[a-z0-9]+)*$ (lowercase, hyphens, no leading/trailing/consecutive hyphens)" });
    }
    if (opts?.expectedBasename && candidateName !== opts.expectedBasename) {
      errors.push({ path: "name", message: `must equal the file basename (got '${candidateName}', expected '${opts.expectedBasename}')` });
    }
  }

  if (!isStr(doc.description) || doc.description.length === 0) {
    errors.push({ path: "description", message: "required (1..1024 chars)" });
  } else if (doc.description.length > DESCRIPTION_MAX) {
    errors.push({ path: "description", message: `must be ${DESCRIPTION_MAX} chars or fewer` });
  }

  if (doc.license !== undefined && !isStr(doc.license)) {
    errors.push({ path: "license", message: "must be a string" });
  }

  if (doc.compatibility !== undefined) {
    if (!isStr(doc.compatibility)) {
      errors.push({ path: "compatibility", message: "must be a string" });
    } else if (doc.compatibility.length > COMPATIBILITY_MAX) {
      errors.push({ path: "compatibility", message: `must be ${COMPATIBILITY_MAX} chars or fewer` });
    }
  }

  if (doc["allowed-tools"] !== undefined && !isStr(doc["allowed-tools"])) {
    errors.push({ path: "allowed-tools", message: "must be a space-separated string" });
  }

  // Body: SandCastles uses YAML root `instructions` as the body equivalent.
  // No format restriction; warn if exceeds the soft 500-line cap.
  const body = isStr(doc.instructions) ? doc.instructions : "";
  if (body) {
    const lineCount = body.split(/\r?\n/).length;
    const cap = opts?.bodyLineWarn ?? 500;
    if (lineCount > cap) warnings.push(`body exceeds ${cap} lines (${lineCount}); consider progressive disclosure`);
  }

  // metadata
  let meta: { sandcastles?: SandcastlesMeta } & Record<string, unknown> | undefined;
  if (doc.metadata !== undefined) {
    if (!doc.metadata || typeof doc.metadata !== "object" || Array.isArray(doc.metadata)) {
      errors.push({ path: "metadata", message: "must be a map of string keys" });
    } else {
      const md = doc.metadata as Record<string, unknown>;
      meta = {};
      for (const [k, v] of Object.entries(md)) {
        if (k === "sandcastles") continue;
        if (!isStr(v)) errors.push({ path: `metadata.${k}`, message: "values under metadata.* must be strings (sandcastles namespace excepted)" });
        else (meta as Record<string, unknown>)[k] = v;
      }
      const sc = (md.sandcastles && typeof md.sandcastles === "object" && !Array.isArray(md.sandcastles)) ? md.sandcastles as Record<string, unknown> : undefined;
      if (sc) {
        const out: SandcastlesMeta = {};
        if (sc.display_name !== undefined) {
          if (!isStr(sc.display_name) || sc.display_name.length === 0 || sc.display_name.length > 128) {
            errors.push({ path: "metadata.sandcastles.display_name", message: "must be 1..128 chars" });
          } else { out.display_name = sc.display_name; }
        }
        if (sc.tags !== undefined) out.tags = checkArrayField(errors, "metadata.sandcastles.tags", sc.tags);
        if (sc.category !== undefined) {
          if (!isStr(sc.category) || !(ALLOWED_CATEGORIES as readonly string[]).includes(sc.category)) {
            errors.push({ path: "metadata.sandcastles.category", message: `must be one of: ${ALLOWED_CATEGORIES.join(", ")}` });
          } else out.category = sc.category as Category;
        }
        if (sc.model_tier !== undefined) {
          if (!isStr(sc.model_tier) || !(ALLOWED_MODEL_TIERS as readonly string[]).includes(sc.model_tier)) {
            errors.push({ path: "metadata.sandcastles.model_tier", message: `must be one of: ${ALLOWED_MODEL_TIERS.join(", ")}` });
          } else out.model_tier = sc.model_tier as ModelTier;
        }
        if (sc.personal !== undefined) {
          if (typeof sc.personal !== "boolean") errors.push({ path: "metadata.sandcastles.personal", message: "must be a boolean" });
          else out.personal = sc.personal;
        }
        if (sc.requires_tools !== undefined) out.requires_tools = checkArrayField(errors, "metadata.sandcastles.requires_tools", sc.requires_tools);
        if (sc.requires_toolsets !== undefined) out.requires_toolsets = checkArrayField(errors, "metadata.sandcastles.requires_toolsets", sc.requires_toolsets);
        if (sc.fallback_for_tools !== undefined) out.fallback_for_tools = checkArrayField(errors, "metadata.sandcastles.fallback_for_tools", sc.fallback_for_tools);
        if (sc.fallback_for_toolsets !== undefined) out.fallback_for_toolsets = checkArrayField(errors, "metadata.sandcastles.fallback_for_toolsets", sc.fallback_for_toolsets);
        const checkModes = (path: string, v: unknown): Mode[] | undefined => {
          const arr = checkArrayField(errors, path, v);
          if (!arr) return undefined;
          for (const m of arr) {
            if (!(ALLOWED_MODES as readonly string[]).includes(m)) {
              errors.push({ path, message: `'${m}' is not a valid mode (allowed: ${ALLOWED_MODES.join(", ")})` });
            }
          }
          return arr as Mode[];
        };
        if (sc.requires_modes !== undefined) out.requires_modes = checkModes("metadata.sandcastles.requires_modes", sc.requires_modes);
        if (sc.fallback_for_modes !== undefined) out.fallback_for_modes = checkModes("metadata.sandcastles.fallback_for_modes", sc.fallback_for_modes);
        if (sc.version !== undefined) {
          if (!isStr(sc.version)) errors.push({ path: "metadata.sandcastles.version", message: "must be a semver string" });
          else out.version = sc.version;
        }
        if (sc.created_by !== undefined) {
          if (!isStr(sc.created_by)) errors.push({ path: "metadata.sandcastles.created_by", message: "must be a string" });
          else out.created_by = sc.created_by;
        }
        if (sc.required_tools !== undefined) out.required_tools = checkArrayField(errors, "metadata.sandcastles.required_tools", sc.required_tools);
        if (sc.enabled !== undefined) {
          if (typeof sc.enabled !== "boolean") errors.push({ path: "metadata.sandcastles.enabled", message: "must be a boolean" });
          else out.enabled = sc.enabled;
        }
        if (sc.examples !== undefined) {
          if (!Array.isArray(sc.examples)) errors.push({ path: "metadata.sandcastles.examples", message: "must be an array" });
          else out.examples = sc.examples as Array<{ input: string; output: string }>;
        }
        meta.sandcastles = out;
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings };

  return {
    ok: true,
    warnings,
    skill: {
      name: candidateName as string,
      description: doc.description as string,
      license: isStr(doc.license) ? doc.license : undefined,
      compatibility: isStr(doc.compatibility) ? doc.compatibility : undefined,
      allowed_tools: isStr(doc["allowed-tools"]) ? (doc["allowed-tools"] as string) : undefined,
      metadata: meta,
      body,
    },
  };
}

/** Resolve display_name with the documented default fallback. */
export function resolveDisplayName(skill: SkillV1): string {
  const dn = skill.metadata?.sandcastles?.display_name;
  return dn && dn.length > 0 ? dn : defaultDisplayName(skill.name);
}

// ─── Conditional activation engine ───────────────────────────────────────────

export interface SkillActivationFields {
  name: string;
  requires_tools?: string[] | null;
  requires_toolsets?: string[] | null;
  fallback_for_tools?: string[] | null;
  fallback_for_toolsets?: string[] | null;
  requires_modes?: string[] | null;
  fallback_for_modes?: string[] | null;
}

export interface SessionActivationContext {
  availableTools: string[];
  availableToolsets: string[];
  /** Active modes for this session. Per D1: derived from privacyMode in
   *  chat.ts. `private` when `privacy === "required"`; otherwise `cloud`.
   *  `offline` is reserved and currently never evaluates true. */
  activeModes: string[];
}

export interface VisibilityResult {
  visible: boolean;
  /** When `visible=false`, a short human-readable reason. */
  reason?: string;
}

function asArr(v: string[] | null | undefined): string[] {
  return Array.isArray(v) ? v : [];
}

export function isSkillVisible(
  skill: SkillActivationFields,
  ctx: SessionActivationContext,
): VisibilityResult {
  const tools = new Set(ctx.availableTools);
  const toolsets = new Set(ctx.availableToolsets);
  const modes = new Set(ctx.activeModes);

  for (const t of asArr(skill.requires_tools)) {
    if (!tools.has(t)) return { visible: false, reason: `requires tool '${t}' which is not available` };
  }
  for (const t of asArr(skill.requires_toolsets)) {
    if (!toolsets.has(t)) return { visible: false, reason: `requires toolset '${t}' which is not available` };
  }
  for (const m of asArr(skill.requires_modes)) {
    if (!modes.has(m)) return { visible: false, reason: `requires mode '${m}' which is not active` };
  }
  for (const t of asArr(skill.fallback_for_tools)) {
    if (tools.has(t)) return { visible: false, reason: `fallback only when '${t}' is unavailable (it is available now)` };
  }
  for (const t of asArr(skill.fallback_for_toolsets)) {
    if (toolsets.has(t)) return { visible: false, reason: `fallback only when toolset '${t}' is unavailable (it is available now)` };
  }
  for (const m of asArr(skill.fallback_for_modes)) {
    if (modes.has(m)) return { visible: false, reason: `fallback only when mode '${m}' is inactive (it is active now)` };
  }
  return { visible: true };
}
