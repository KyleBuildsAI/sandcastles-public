/**
 * Session-scoped auto-allow for repeated clarification questions.
 *
 * When the same recovery question appears multiple times during a
 * run (e.g. "code_execute failed - retry / skip / custom?"), the
 * user can click "Always allow for this agent session" to record
 * their choice. The next time the same question fingerprint comes
 * up in this run, the runner applies the saved choice directly
 * instead of pausing for input.
 *
 * Design rules:
 *   - Scoped to ONE run. Stored on agent_runs.context.session_auto_allows.
 *     Vanishes when the run ends. Never crosses runs, devices, or users.
 *   - Stable fingerprint over question_type / tool / error_class /
 *     plan_phase / action_category. Different fingerprints still pause.
 *   - Safety: high-risk action categories are NEVER auto-allowed,
 *     regardless of the user's choice. The runner pauses anyway.
 *   - Custom text answers are reused verbatim for the same
 *     fingerprint. Blank custom_text is rejected (mirrors the
 *     non-empty rule everywhere else).
 */

export type ActionCategory =
  // Safe - eligible for auto-allow
  | "retry"
  | "narrow"
  | "skip"
  | "continue"
  | "custom"
  | "recommended_default"
  // Unsafe - NEVER auto-allowed (forward-defensive - today's
  // clarification triggers don't produce these, but future triggers
  // for shell tools / file ops / external sends will, and the
  // runner must not auto-approve them.)
  | "delete_file"
  | "modify_system"
  | "shell_destructive"
  | "spend_over_budget"
  | "access_credentials"
  | "send_external_message"
  | "fetch_unverified_url"
  | "high_risk";

/** The categories the runner is allowed to auto-apply on a fingerprint
 *  match. Anything outside this set always re-pauses, even if the
 *  user explicitly clicked "Always allow." */
export const SAFE_AUTO_ALLOW_CATEGORIES: ReadonlySet<ActionCategory> = new Set<ActionCategory>([
  "retry", "narrow", "skip", "continue", "custom", "recommended_default",
]);

export interface AutoAllowFingerprintInput {
  question_type: string;            // "tool_recovery", "ambiguous_direction", "missing_query", etc.
  tool_name?: string | null;        // "code_execute", "web_search", null for non-tool questions
  error_class?: string | null;      // collapsed first 40 chars of the observed error
  plan_phase?: string | null;       // plan_item key OR coarse phase ("research", "execute")
  action_category: ActionCategory;  // what the user picked
}

export interface SessionAutoAllow {
  /** Stable derived id; not random - same input → same id. */
  fingerprint: string;
  question_type: string;
  tool_name: string | null;
  error_class: string | null;
  plan_phase: string | null;
  action_category: ActionCategory;
  selected_option_id: string;
  selected_option_label: string;
  custom_text?: string;       // present only when action_category === "custom"
  scope: "current_agent_session";
  created_at: string;
}

/**
 * Build the stable fingerprint string. Pure function. Same inputs
 * always produce the same string; different inputs produce a
 * different string.
 *
 * Format: `qt=<question_type>|tool=<tool>|err=<error_class>|phase=<plan>|act=<category>`
 *
 * Each field is normalized (lowercased, trimmed, missing → "_").
 * Order is stable so set membership / lookup just compares strings.
 */
export function buildFingerprint(input: AutoAllowFingerprintInput): string {
  const norm = (v: string | null | undefined): string =>
    v == null || v === "" ? "_" : v.toString().trim().toLowerCase().slice(0, 60);
  return [
    `qt=${norm(input.question_type)}`,
    `tool=${norm(input.tool_name)}`,
    `err=${norm(input.error_class)}`,
    `phase=${norm(input.plan_phase)}`,
    `act=${norm(input.action_category)}`,
  ].join("|");
}

/** True iff this category is allowed to auto-apply. The runner uses
 *  this to gate every fingerprint lookup so a malicious / corrupted
 *  context.session_auto_allows[] entry can't bypass safety. */
export function isAutoAllowSafe(category: ActionCategory | string): boolean {
  return SAFE_AUTO_ALLOW_CATEGORIES.has(category as ActionCategory);
}

/**
 * Find a matching session auto-allow rule for the given fingerprint.
 * Returns the matching rule or null. Filters by both fingerprint
 * equality AND safety category (defense in depth - the storage
 * shape couldn't have an unsafe row in normal flow, but the
 * lookup re-checks anyway).
 */
export function findAutoAllow(
  rules: SessionAutoAllow[] | null | undefined,
  fingerprint: string,
): SessionAutoAllow | null {
  if (!Array.isArray(rules) || rules.length === 0) return null;
  for (const r of rules) {
    if (r.fingerprint !== fingerprint) continue;
    if (!isAutoAllowSafe(r.action_category)) continue;
    if (r.action_category === "custom" && (!r.custom_text || r.custom_text.trim().length === 0)) continue;
    return r;
  }
  return null;
}

/**
 * Append a new rule. Returns the next rules array; idempotent on
 * fingerprint (same fingerprint replaces the prior rule rather
 * than stacking duplicates). Refuses unsafe categories - the
 * caller's safety check is the load-bearing one but this is a
 * second guard.
 */
export function appendAutoAllow(
  rules: SessionAutoAllow[] | null | undefined,
  rule: Omit<SessionAutoAllow, "fingerprint" | "scope" | "created_at">,
): SessionAutoAllow[] {
  if (!isAutoAllowSafe(rule.action_category)) {
    // Refuse silently - caller should have rejected before calling.
    return Array.isArray(rules) ? rules : [];
  }
  if (rule.action_category === "custom" && (!rule.custom_text || rule.custom_text.trim().length === 0)) {
    return Array.isArray(rules) ? rules : [];
  }
  const fingerprint = buildFingerprint({
    question_type: rule.question_type,
    tool_name: rule.tool_name,
    error_class: rule.error_class,
    plan_phase: rule.plan_phase,
    action_category: rule.action_category,
  });
  const next: SessionAutoAllow = {
    fingerprint,
    question_type: rule.question_type,
    tool_name: rule.tool_name,
    error_class: rule.error_class,
    plan_phase: rule.plan_phase,
    action_category: rule.action_category,
    selected_option_id: rule.selected_option_id,
    selected_option_label: rule.selected_option_label,
    ...(rule.custom_text ? { custom_text: rule.custom_text.trim() } : {}),
    scope: "current_agent_session",
    created_at: new Date().toISOString(),
  };
  const existing = Array.isArray(rules) ? rules : [];
  const filtered = existing.filter((r) => r.fingerprint !== fingerprint);
  return [...filtered, next];
}

/** Remove a rule by fingerprint, or all rules if fingerprint is null. */
export function removeAutoAllow(
  rules: SessionAutoAllow[] | null | undefined,
  fingerprint: string | null,
): SessionAutoAllow[] {
  if (!Array.isArray(rules)) return [];
  if (!fingerprint) return [];
  return rules.filter((r) => r.fingerprint !== fingerprint);
}

/**
 * Map a clarification trigger to its action_category. Used by the
 * client when constructing the "Always allow" payload AND by the
 * runner when computing the fingerprint of an incoming pause.
 *
 * The mapping is intentionally small - only covers categories
 * we currently produce. Unknown triggers default to "high_risk"
 * which means the runner will refuse to auto-apply them (safe).
 */
export function categoryForOptionId(
  triggerKind: string,
  optionId: string,
): ActionCategory {
  // Custom-text option (id "X") is always "custom" regardless of trigger.
  if (optionId === "X") return "custom";
  // Per-trigger option mapping. Mirrors buildAssumptionQuestion's
  // canonical 4-option layouts (A/B/C + X).
  const map: Record<string, Record<string, ActionCategory>> = {
    missing_query:        { A: "continue", B: "narrow", C: "skip" },
    missing_url:          { A: "continue", B: "narrow", C: "skip" },
    missing_source:       { A: "continue", B: "narrow", C: "skip" },
    invalid_source:       { A: "continue", B: "narrow", C: "skip" },
    failed_lookup:        { A: "retry",    B: "narrow", C: "skip" },
    ambiguous_direction:  { A: "continue", B: "narrow", C: "skip" },
  };
  return map[triggerKind]?.[optionId] ?? "high_risk";
}
