// M1+M2+M3: Shared validation constants. Replaces 14 inline UUID_REGEX
// definitions and 2 SLUG_REGEX definitions across the codebase.

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUUID(s: string): boolean {
  return UUID_REGEX.test(s);
}

export const SLUG_REGEX = /^[a-z][a-z0-9-]{1,39}$/;

export function isValidSlug(s: string): boolean {
  return SLUG_REGEX.test(s);
}

// M3: Unified model tier constants. Skills use "any" + the 3 base tiers;
// assistants use only the 3 base tiers.
export const MODEL_TIERS = ["fast", "balanced", "frontier"] as const;
export const SKILL_TIERS = ["any", ...MODEL_TIERS] as const;
