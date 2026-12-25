/**
 * Tool preflight validation + safe repair.
 *
 * Sits between the planner's chosen action and the tool dispatch.
 * Every tool the agent can call has a validator that checks args
 * BEFORE the tool wrapper runs. The validator is intentionally
 * STRICTER than the wrapper's own validation:
 *
 *   - The wrapper rejects bad args with an "Error: …" observation
 *     that the agent then has to interpret and recover from. The
 *     loop detector catches the second identical retry, but only
 *     after wasting two tool steps + two reasoning rounds.
 *
 *   - Preflight catches the same problem BEFORE the tool runs and
 *     either repairs it deterministically (extract a query from
 *     the plan item description) or pauses the run so the user
 *     can supply the missing detail. No wasted tool calls. No
 *     duplicate observations for the loop detector to chase.
 *
 * Design rules:
 *   - Pure function. No side effects, no DB, no LLM calls.
 *   - Validators return {ok: true} or {ok: false, code, message,
 *     userMessage}. The runner uses `code` for the BlockedReport
 *     and `userMessage` for the awaiting_input panel.
 *   - tryRepair is a one-shot. Either we can deterministically
 *     fix the args from current context, or we punt to the user.
 *     We DO NOT call the LLM to "guess" a repair - that's exactly
 *     the kind of unbounded retry this layer exists to prevent.
 */

export interface PreflightOk { ok: true; args: Record<string, unknown> }
export interface PreflightFail {
  ok: false;
  /** Stable code for the BlockedReport. */
  code: "missing_query" | "missing_url" | "missing_source" | "invalid_source" | "unknown_tool";
  /** Developer-facing description (logs, debug trace). */
  message: string;
  /** User-facing copy for the awaiting_input pause UI. */
  userMessage: string;
}
export type PreflightResult = PreflightOk | PreflightFail;

export interface PreflightContext {
  /** The run's overall goal - used as a last-resort fallback for query repair. */
  goal: string;
  /** The current plan item description (if any) - preferred source for query repair. */
  planItemDescription?: string | null;
  /** URLs the agent has SEEN come back from web_search this run. Lets us
   *  promote a bare-URL web_fetch to source="search_result" without
   *  asking the model to remember provenance. */
  searchResultUrls: ReadonlySet<string>;
  /** URLs that came verbatim from the user's goal - eligible for
   *  source="user_provided". */
  userProvidedUrls: ReadonlySet<string>;
}

const VALID_FETCH_SOURCES = new Set([
  "search_result",
  "user_provided",
  "allowlist",
  "sitemap_discovered",
]);

// Domains the operator has marked as always-fetchable. Mirrored from
// web_fetch's own ALLOWLIST conventions - kept intentionally tiny so
// the preflight doesn't drift from the wrapper. If the wrapper's
// allowlist grows, expand this set in the same commit.
const ALLOWLIST_DOMAINS: ReadonlySet<string> = new Set<string>([]);

// ── Per-tool validators ──────────────────────────────────────────────────

function validateWebSearch(rawArgs: unknown, ctx: PreflightContext): PreflightResult {
  const args = (rawArgs && typeof rawArgs === "object") ? (rawArgs as Record<string, unknown>) : {};
  const q = args.query;
  const queryOk = typeof q === "string" && q.trim().length > 0;

  if (queryOk) return { ok: true, args };

  // Try one safe repair: extract a query string from the plan item
  // description (preferred) or the goal (fallback). Only repair when
  // the source text is short enough to plausibly BE a search query
  // - long paragraphs would just substitute a worse problem.
  const candidate = (ctx.planItemDescription && ctx.planItemDescription.trim().length > 0
    ? ctx.planItemDescription
    : ctx.goal
  ).trim();

  if (candidate.length > 0 && candidate.length <= 200) {
    return { ok: true, args: { ...args, query: candidate } };
  }

  return {
    ok: false,
    code: "missing_query",
    message: `web_search preflight: 'query' missing or empty (got ${JSON.stringify(q)}); could not safely repair from goal/plan item.`,
    userMessage: "The agent needs a clearer search query before continuing.",
  };
}

function validateWebFetch(rawArgs: unknown, ctx: PreflightContext): PreflightResult {
  const args = (rawArgs && typeof rawArgs === "object") ? (rawArgs as Record<string, unknown>) : {};
  const url = args.url;
  const source = args.source;

  if (typeof url !== "string" || url.trim().length === 0) {
    return {
      ok: false,
      code: "missing_url",
      message: `web_fetch preflight: 'url' missing or empty (got ${JSON.stringify(url)}).`,
      userMessage: "The agent tried to open a page, but no URL was provided. Please clarify what you want it to fetch.",
    };
  }
  const trimmedUrl = url.trim();

  // Source already provided AND valid - pass through.
  if (typeof source === "string" && VALID_FETCH_SOURCES.has(source)) {
    return { ok: true, args: { ...args, url: trimmedUrl, source } };
  }

  // Source missing or invalid. Try to derive it deterministically from
  // context. If we can prove provenance, repair the source field.
  if (ctx.searchResultUrls.has(trimmedUrl)) {
    return { ok: true, args: { ...args, url: trimmedUrl, source: "search_result" } };
  }
  if (ctx.userProvidedUrls.has(trimmedUrl)) {
    return { ok: true, args: { ...args, url: trimmedUrl, source: "user_provided" } };
  }
  // Allowlisted domains - string-prefix or hostname suffix.
  try {
    const u = new URL(trimmedUrl);
    for (const dom of ALLOWLIST_DOMAINS) {
      if (u.hostname === dom || u.hostname.endsWith(`.${dom}`)) {
        return { ok: true, args: { ...args, url: trimmedUrl, source: "allowlist" } };
      }
    }
  } catch { /* malformed URL - fall through to user pause */ }

  if (source !== undefined && (typeof source !== "string" || !VALID_FETCH_SOURCES.has(source))) {
    return {
      ok: false,
      code: "invalid_source",
      message: `web_fetch preflight: 'source' must be one of ${Array.from(VALID_FETCH_SOURCES).join(", ")}; got ${JSON.stringify(source)}.`,
      userMessage: "I found a URL, but I could not verify where it came from. Please confirm whether I should open it.",
    };
  }
  return {
    ok: false,
    code: "missing_source",
    message: `web_fetch preflight: cannot determine 'source' for URL ${trimmedUrl} from current context.`,
    userMessage: "I found a URL, but I could not verify where it came from. Please confirm whether I should open it.",
  };
}

// ── Public dispatcher ────────────────────────────────────────────────────

/**
 * Validate a tool call's arguments. Returns {ok, args} when the call
 * is safe to make (possibly with repaired args), or {ok:false, ...}
 * with a stable error code + user-facing message when the runner
 * should pause for input.
 *
 * Unknown tools pass through (return ok with original args) - this
 * preflight only opinions on tools it knows. The tool registry's own
 * validation is still the wrapper-level safety net.
 */
export function preflightToolCall(
  toolName: string,
  rawArgs: unknown,
  ctx: PreflightContext,
): PreflightResult {
  switch (toolName) {
    case "web_search": return validateWebSearch(rawArgs, ctx);
    case "web_fetch":  return validateWebFetch(rawArgs, ctx);
    default:
      // Unknown to preflight - pass through unchanged. The tool wrapper's
      // own validation still applies.
      const passthroughArgs = (rawArgs && typeof rawArgs === "object")
        ? (rawArgs as Record<string, unknown>)
        : {};
      return { ok: true, args: passthroughArgs };
  }
}

/**
 * Build a PreflightContext from a run's prior steps + goal.
 *
 * Walks the agent's act/observe history to collect:
 *   - URLs returned by past web_search calls (search_result provenance)
 *   - URLs that appear verbatim in the user's goal text (user_provided)
 *
 * The runner calls this once per tool_call dispatch - cheap, O(steps).
 */
export function buildPreflightContext(opts: {
  goal: string;
  planItemDescription?: string | null;
  steps: Array<{ phase: string; observation?: string | null; action?: unknown }>;
}): PreflightContext {
  const searchResultUrls = new Set<string>();
  for (const s of opts.steps) {
    if (s.phase !== "observe") continue;
    if (typeof s.observation !== "string") continue;
    // web_search results render one URL per line as "   https://…".
    // Match http(s) URLs anywhere in the observation; deduplicates
    // automatically via the Set.
    const matches = s.observation.match(/https?:\/\/[^\s)\]]+/g);
    if (matches) for (const m of matches) searchResultUrls.add(m.replace(/[.,;)\]]+$/, ""));
  }

  const userProvidedUrls = new Set<string>();
  const goalMatches = opts.goal.match(/https?:\/\/[^\s)\]]+/g);
  if (goalMatches) for (const m of goalMatches) userProvidedUrls.add(m.replace(/[.,;)\]]+$/, ""));

  return {
    goal: opts.goal,
    planItemDescription: opts.planItemDescription ?? null,
    searchResultUrls,
    userProvidedUrls,
  };
}
