/**
 * Mandatory human-in-the-loop clarification gate.
 *
 * After the initial plan is generated and BEFORE any tool call runs,
 * the runner pauses and asks the user 1-3 multiple-choice questions
 * about direction, detail level, and what to optimize for. The user
 * can submit answers or click "Use recommended defaults" to take the
 * highlighted option for each question.
 *
 * Default questions are static + deterministic (no extra LLM call):
 *   - cheap (zero token spend on the gate itself)
 *   - reproducible (same questions across runs of the same agent)
 *   - agent-agnostic (work for research, code, planning, etc.)
 *
 * The agent can override defaults later by writing a custom set into
 * agent_runs.context.clarification_questions before the runner picks
 * up the run, but defaults cover the common case.
 */

export interface ClarificationOption {
  /** Stable letter id ("A", "B", "C", "D"). */
  id: string;
  /** Short label rendered in the dropdown / button. */
  label: string;
  /** Optional one-line elaboration shown beneath the label. */
  detail?: string;
  /** When true, picking this option reveals a textarea for the user
   *  to type their own answer. The Card disables Submit until the
   *  textarea has non-empty text; the resolver carries the typed
   *  text through as `custom_text` on the stored answer. The agent
   *  then treats `custom_text` as the binding instruction (overrides
   *  the option label). */
  requires_custom_text?: boolean;
  /** Placeholder shown inside the textarea when this option is
   *  selected. Question-specific copy reads more naturally than a
   *  generic placeholder; falls back to a sensible default when
   *  omitted. */
  placeholder?: string;
}

export interface ClarificationQuestion {
  /** Stable key for storing the answer (e.g. "direction"). */
  key: string;
  /** Question text shown to the user. */
  prompt: string;
  options: ClarificationOption[];
  /** id of the option marked "recommended" - drives the highlighted
   *  default and is what "Use recommended defaults" picks. */
  recommended: string;
}

export interface ClarificationAnswer {
  question_key: string;
  option_id: string;
  /** Captured label at the time of answering - keeps history readable
   *  even if the question's option set changes later. */
  selected_option_label?: string;
  /** Free-form text supplied by the user when they picked an option
   *  with `requires_custom_text=true`. The agent uses this as the
   *  binding instruction in place of the option label. */
  custom_text?: string;
  /** ISO timestamp recorded by the resolver. */
  answered_at?: string;
}

/**
 * The "I'll specify" option appended to every clarification question
 * set so the user always has a custom-text escape hatch. Stable id
 * "X" so historical answers can be matched back to the same option.
 */
function customTextOption(placeholder: string): ClarificationOption {
  return {
    id: "X",
    label: "Let me type my own answer",
    detail: "Open a text box and write the exact instruction you want me to follow.",
    requires_custom_text: true,
    placeholder,
  };
}

/** Append the custom-text option to a list of canonical options. The
 *  recommended id is preserved by the caller - custom is never the
 *  recommended default. */
function withCustomOption(opts: ClarificationOption[], placeholder: string): ClarificationOption[] {
  if (opts.some((o) => o.requires_custom_text)) return opts;
  return [...opts, customTextOption(placeholder)];
}

/**
 * Default 3-question set. Mirrors the spec exactly so the user sees
 * the questions they expect on the first run. Ordering is intentional:
 * direction first (sets overall posture), then detail (output shape),
 * then optimization axis (informs tool/model picks).
 */
export const DEFAULT_CLARIFICATION_QUESTIONS: ClarificationQuestion[] = [
  {
    key: "direction",
    prompt: "What direction should I prioritize?",
    recommended: "B",
    options: withCustomOption([
      { id: "A", label: "Fastest practical answer",            detail: "Skim a few sources, deliver quickly." },
      { id: "B", label: "Most accurate research-backed answer", detail: "Cross-check multiple sources before committing." },
      { id: "C", label: "Most creative or ambitious answer",    detail: "Explore unusual angles and stretch ideas." },
      { id: "D", label: "Cheapest or simplest implementation",  detail: "Minimize complexity, scope, and cost." },
    ], "Type the direction you want me to follow…"),
  },
  {
    key: "detail",
    prompt: "How much detail should I include?",
    recommended: "B",
    options: withCustomOption([
      { id: "A", label: "Short summary",            detail: "Bullet points, headlines only." },
      { id: "B", label: "Practical step-by-step",   detail: "Enough to act on without further reading." },
      { id: "C", label: "Deep technical breakdown", detail: "Architecture, edge cases, tradeoffs in depth." },
    ], "Describe the level of detail you want…"),
  },
  {
    key: "optimize",
    prompt: "What should I optimize for?",
    recommended: "B",
    options: withCustomOption([
      { id: "A", label: "Speed",          detail: "Lowest latency, fastest path." },
      { id: "B", label: "Reliability",    detail: "Resilient, predictable, well-tested." },
      { id: "C", label: "Visual polish",  detail: "Premium UX, careful presentation." },
      { id: "D", label: "Scalability",    detail: "Handles growth and concurrency." },
    ], "Tell me what to optimize for…"),
  },
];

/**
 * Resolve answers from the user. Validates that every answered
 * question maps to a real option; missing answers fall through to
 * the recommended default. Custom-text options validate that the
 * supplied `custom_text` is non-empty after trim - when invalid we
 * silently downgrade to the recommended option (the UI has its
 * own non-empty guard, but server-side validation is the
 * load-bearing one).
 */
export function resolveAnswers(
  questions: ClarificationQuestion[],
  raw: ClarificationAnswer[] | null | undefined,
): ClarificationAnswer[] {
  const byKey = new Map<string, ClarificationAnswer>();
  if (Array.isArray(raw)) {
    for (const a of raw) {
      if (!a || typeof a.question_key !== "string" || typeof a.option_id !== "string") continue;
      const q = questions.find((qq) => qq.key === a.question_key);
      if (!q) continue;
      const opt = q.options.find((o) => o.id === a.option_id);
      if (!opt) continue;
      // Custom-text option requires non-empty trimmed text.
      // Falling back to the recommended option silently rather than
      // throwing keeps the run unblocked even with malformed payloads.
      if (opt.requires_custom_text && (!a.custom_text || a.custom_text.trim().length === 0)) continue;
      byKey.set(a.question_key, {
        question_key: q.key,
        option_id: opt.id,
        selected_option_label: opt.label,
        ...(opt.requires_custom_text && a.custom_text ? { custom_text: a.custom_text.trim() } : {}),
        answered_at: new Date().toISOString(),
      });
    }
  }
  const now = new Date().toISOString();
  return questions.map((q) => {
    const stored = byKey.get(q.key);
    if (stored) return stored;
    const recOpt = q.options.find((o) => o.id === q.recommended);
    return {
      question_key: q.key,
      option_id: q.recommended,
      selected_option_label: recOpt?.label,
      answered_at: now,
    };
  });
}

/**
 * "Use recommended defaults" - pick the recommended option for
 * every question. Custom-text options are NEVER the recommended
 * default, so this never produces an answer that needs custom_text.
 */
export function useRecommendedDefaults(questions: ClarificationQuestion[]): ClarificationAnswer[] {
  const now = new Date().toISOString();
  return questions.map((q) => {
    const opt = q.options.find((o) => o.id === q.recommended);
    return {
      question_key: q.key,
      option_id: q.recommended,
      selected_option_label: opt?.label,
      answered_at: now,
    };
  });
}

/**
 * Render the answers as a guidance string the planner can append to
 * the plan's `reasoning` field. The runner doesn't re-plan from
 * scratch on resume - it just notes the user's answers so the
 * next-action generator (and any downstream replan) sees them as
 * binding context.
 */
export function renderAnswersAsGuidance(
  questions: ClarificationQuestion[],
  answers: ClarificationAnswer[],
): string {
  const lines: string[] = ["", "User clarifications (binding):"];
  for (const a of answers) {
    const q = questions.find((qq) => qq.key === a.question_key);
    if (!q) continue;
    const opt = q.options.find((o) => o.id === a.option_id);
    if (!opt) continue;
    // Custom text overrides the option label as the binding
    // instruction the agent must follow.
    const value = a.custom_text && a.custom_text.trim().length > 0
      ? `"${a.custom_text.trim()}" (user-provided)`
      : opt.label;
    lines.push(`- ${q.prompt} → ${value}`);
  }
  return lines.join("\n");
}

/**
 * In-run assumption pause (v1.5 follow-up).
 *
 * Distinct from the pre-research clarification gate: this fires
 * any time during execution when the agent would have to GUESS at
 * something material. The runner converts a tool-preflight failure
 * (or any other "uncertain assumption" trigger) into a single MC
 * question with a stable, builder-friendly default option set.
 *
 * The question shape matches ClarificationQuestion exactly so the
 * dashboard's AgentClarificationCard renders without modification.
 */
export type AssumptionTrigger =
  | { kind: "missing_query"; toolName: string; planItemDescription?: string | null; goal: string }
  | { kind: "missing_url"; toolName: string }
  | { kind: "missing_source"; toolName: string; url: string }
  | { kind: "invalid_source"; toolName: string; url: string; got: string }
  | { kind: "ambiguous_direction"; reason: string }
  | { kind: "failed_lookup"; toolName: string; lastError: string }
  | { kind: "custom"; key: string; prompt: string; reason: string; options: ClarificationOption[]; recommended: string };

/**
 * Convert an in-run trigger into the standard ClarificationQuestion
 * shape. Always offers four canonical paths - Continue with the
 * recommended interpretation / Narrow / Skip / Custom - except the
 * `custom` trigger which lets callers supply a bespoke question.
 *
 * The runner pauses with `awaiting_clarification` and persists the
 * question on context.clarification_questions; the same UI card
 * renders without changes.
 */
export function buildAssumptionQuestion(trigger: AssumptionTrigger): {
  question: ClarificationQuestion;
  /** Why the choice matters - surfaced beneath the prompt. */
  reason: string;
} {
  if (trigger.kind === "custom") {
    return {
      question: {
        key: trigger.key,
        prompt: trigger.prompt,
        recommended: trigger.recommended,
        // Custom callers may have already supplied a textarea
        // option; if not, append the canonical one.
        options: withCustomOption(trigger.options, "Type your instruction…"),
      },
      reason: trigger.reason,
    };
  }

  if (trigger.kind === "missing_query") {
    const guess = (trigger.planItemDescription || trigger.goal || "").trim().slice(0, 80);
    return {
      question: {
        key: `assumption_${Date.now()}`,
        prompt: `${trigger.toolName} needs a search query before it can run. Which direction should I take?`,
        recommended: "A",
        options: withCustomOption([
          { id: "A", label: `Continue with the most likely interpretation`, detail: guess ? `I'd search: "${guess}"` : "Use the plan item / goal as-is" },
          { id: "B", label: `Narrow the search`,                            detail: "Wait for you to refine the topic before I search." },
          { id: "C", label: `Skip this lookup`,                             detail: "Skip this plan item and continue with what I already have." },
        ], "Type the exact search query you want me to run…"),
      },
      reason: "Without a clear query, the search results would be noisy and the run would likely loop on the same error.",
    };
  }

  if (trigger.kind === "missing_url" || trigger.kind === "missing_source" || trigger.kind === "invalid_source") {
    const url = "url" in trigger ? trigger.url : "";
    const detail = trigger.kind === "missing_url"
      ? "No URL was provided to open."
      : trigger.kind === "invalid_source"
        ? `The source field was '${trigger.got}' which I can't verify.`
        : `I have a URL (${url.slice(0, 60)}…) but no verified provenance.`;
    return {
      question: {
        key: `assumption_${Date.now()}`,
        prompt: `${trigger.toolName} can't safely fetch this URL. Which direction should I take?`,
        recommended: "C",
        options: withCustomOption([
          { id: "A", label: "Continue and fetch it anyway",       detail: "Treat the URL as user-provided and open it. Only choose if you trust the URL." },
          { id: "B", label: "Narrow with a search first",         detail: "Run a web_search to verify the URL before fetching." },
          { id: "C", label: "Skip this fetch",                    detail: "Skip the page and continue with what I already have." },
        ], "Type a different URL or explicit instructions…"),
      },
      reason: detail + " Fetching unverified URLs is the most common source of bad data in agent runs.",
    };
  }

  if (trigger.kind === "failed_lookup") {
    return {
      question: {
        key: `assumption_${Date.now()}`,
        prompt: `The previous ${trigger.toolName} call failed. How should I recover?`,
        recommended: "A",
        options: withCustomOption([
          { id: "A", label: "Retry with a corrected query", detail: "Try again with a slightly different shape." },
          { id: "B", label: "Narrow the search",            detail: "Wait for you to refine the topic." },
          { id: "C", label: "Skip this lookup",             detail: "Move past it and use what I have." },
        ], "Type the recovery instruction you want me to follow…"),
      },
      reason: `Last error: ${trigger.lastError.slice(0, 120)}. Auto-retry would likely repeat the same failure.`,
    };
  }

  // ambiguous_direction
  return {
    question: {
      key: `assumption_${Date.now()}`,
      prompt: "I have multiple valid interpretations. Which direction should I take?",
      recommended: "A",
      options: withCustomOption([
        { id: "A", label: "Continue with the most likely interpretation", detail: "Take my best read and proceed." },
        { id: "B", label: "Narrow the scope",                              detail: "Wait for you to focus the question." },
        { id: "C", label: "Skip this part",                                detail: "Move on to the next plan item." },
      ], "Tell me which direction to take…"),
    },
    reason: trigger.reason,
  };
}
