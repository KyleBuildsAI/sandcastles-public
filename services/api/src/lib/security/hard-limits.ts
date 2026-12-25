/**
 * Chapter 30 - single source of truth for the six §A.3 Tier-3
 * hard-limit categories.
 *
 * BEFORE: plan-card.ts and trust-rules.ts each carried an identical
 * copy of these patterns. A single change had to be applied in
 * lockstep to two files. This module collapses both to one source.
 *
 * The matchers are intentionally CONSERVATIVE - anything that COULD
 * be a hard limit gets flagged, and the user resolves false positives
 * at approve-time. Under-flagging is unsafe; over-flagging is annoying.
 *
 * Categories (per §A.3):
 *   1. money         - purchases, payments, subscriptions
 *   2. deletion      - file/data destruction
 *   3. messaging     - sending email/SMS/DM/tweet on user's behalf
 *   4. publishing    - public-facing content, deploys to main
 *   5. production    - touching the live/prod system
 *   6. system_config - /etc/, systemctl, chmod, kernel, iptables, etc.
 */

export interface HardLimitPattern {
  category: string
  rx: RegExp
}

export const HARD_LIMIT_PATTERNS: ReadonlyArray<HardLimitPattern> = [
  { category: "money",       rx: /\b(purchase|buy|pay|charge|stripe|checkout|payment|subscribe|order)\b/i },
  { category: "deletion",    rx: /\b(delete|remove|drop\s+(?:table|database|index)|truncate|rm\s+-rf|unlink|wipe)\b/i },
  // The `send <article>? <kind>` form catches "send an email", "send a
  // tweet" - the optional article between `send` and the message kind
  // is the common phrasing in planner output.
  { category: "messaging",   rx: /\b(send(?:\s+(?:a|an|the))?\s+(?:email|message|sms|dm|tweet|post|reply|notification)|gmail\(send\)|reply\s+to\s+(?:the\s+)?(?:customer|user)|broadcast|tweet)\b/i },
  { category: "publishing",  rx: /\b(publish|deploy|push\s+to\s+(?:main|master|production|prod)|merge\s+(?:to\s+)?main|release)\b/i },
  { category: "production",  rx: /\b(prod(?:uction)?|live|deploy)\b/i },
  // The `/etc/...` matcher is a separate alternation because `\b`
  // doesn't apply at a `/` boundary - slash isn't a word character,
  // so wrapping the path in word boundaries silently never matches.
  { category: "system_config", rx: /(?:\b(?:systemctl|chmod\s+[0-7]{3,4}|chown|kernel|ufw|iptables|crontab)\b|\/etc\/[a-z])/i },
]

/**
 * Phase 2b - explicit tool-identity hard-limit map. The HARD_LIMIT_PATTERNS
 * content scan misses the real tool surface (snake_case tool names have no word
 * boundaries, and structured JSON args rarely contain the planner-prose
 * triggers), so tools whose IDENTITY is dangerous are mapped here and matched
 * deterministically by name, independent of arguments.
 *
 * code_execute and postgres_query are intentionally NOT mapped: their danger is
 * in the argument CONTENT (arbitrary code / SQL), so they stay covered only by
 * the HARD_LIMIT_PATTERNS content scan (postgres_query also tool-rejects
 * mutations). All other tools are intentionally unclassified.
 */
export const TOOL_HARD_LIMITS: Record<
  string,
  "money" | "deletion" | "production" | "system_config" | "messaging" | "publishing"
> = {
  calendar_delete_event: "deletion",
  email_send: "messaging",
  email_reply: "messaging",
  telegram_send_message: "messaging",
}

/**
 * Match `text` against every hard-limit category. Returns every hit
 * (deduped by category) so callers can surface the full set rather
 * than just the first match.
 */
export function detectHardLimitsInText(text: string): Array<{ tier: 3; category: string }> {
  const hits: Array<{ tier: 3; category: string }> = []
  const seen = new Set<string>()
  for (const { category, rx } of HARD_LIMIT_PATTERNS) {
    if (rx.test(text) && !seen.has(category)) {
      seen.add(category)
      hits.push({ tier: 3, category })
    }
  }
  return hits
}
