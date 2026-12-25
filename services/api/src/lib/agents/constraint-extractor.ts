/**
 * v1.4.0 Phase B - Constraint Extractor.
 *
 * One Haiku call before agent planning. Extracts hard constraints from
 * the user's goal verbatim, classified into four kinds (exact_value,
 * format, exclusion, threshold). Output flows into:
 *   - agent_runs.context.constraints (persisted as the source of truth)
 *   - the LOCKED CONSTRAINTS block in every downstream prompt
 *   - the validator's diff after plan generation
 *
 * Diagnosis source: the buzzword research runs (3a2cce0d, 38998384) on
 * 2026-04-30 silently widened "2026" → "2025-2026" in plan items. The
 * extractor turns that user phrase into:
 *   { type: "exact_value", verbatim: "2026", value: 2026 }
 *   { type: "exclusion",   verbatim: "2026", value: [2025] }
 * so the validator can reject any plan that mentions 2025.
 *
 * Stateless - does not earn a frozen-snapshot guard. The extractor is
 * a one-shot read-then-cache operation; results are persisted on the
 * agent_runs row and never re-derived for the same run.
 */
import { chatCompletion } from "../llm.js";

export type ConstraintKind = "exact_value" | "format" | "exclusion" | "threshold";

export interface Constraint {
  /** Classification of the constraint shape. */
  type: ConstraintKind;
  /** The user's actual words verbatim - quoted substring of the goal. */
  verbatim: string;
  /** Structured form. Type depends on `type`:
   *  - exact_value: scalar (number, string, boolean)
   *  - format: a description string ("single word or short phrase")
   *  - exclusion: array of values that must NOT appear
   *  - threshold: { op: "<="|"<"|">="|">"|"=="|"!=", value: number }
   */
  value: unknown;
  /** One sentence explaining why this is a hard constraint, in the
   *  extractor's own words. Used by the validator and surfaces. */
  rationale: string;
}

export interface ExtractedConstraints {
  constraints: Constraint[];
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  /** True when the extractor returned malformed JSON twice. The runner
   *  treats this as "no constraints extracted" and continues - better
   *  to lose the protection than block on a flaky Haiku call. */
  fallback: boolean;
}

const EXTRACTOR_SYSTEM = `You extract hard constraints from a user's research, planning, or coding goal.

A constraint is something the user explicitly stated that must not be relaxed, widened, narrowed, or reinterpreted by a downstream planner. Examples of hard constraints:
- a specific year ("for 2026" → exact_value=2026, plus exclusion of 2025/2027 if context implies "only 2026")
- a price/budget cap ("under $200" → threshold {op: "<", value: 200})
- a name shape ("single word or short phrase" → format)
- an exclusion ("don't include any X" → exclusion)
- a count cap ("at most 5", "no more than 10" → threshold)
- a format requirement ("as a JSON list", "as Markdown table" → format)
- a domain / scope restriction ("only .ai domains", "only US companies" → format or exclusion)

Examples that are NOT constraints:
- soft preferences ("I'd like", "ideally")
- the goal itself ("research X", "build Y") - that's the task, not a constraint
- the agent's interpretation of the goal - only the user's words

Be strict: only extract things that, if violated, would make the plan wrong. When in doubt, leave it out.

Always preserve verbatim user words in the "verbatim" field so the surface can show the user exactly what is being treated as locked.

If a year is mentioned exclusively (e.g. "for 2026", "trends in 2026"), emit BOTH:
  - an exact_value constraint with value=2026
  - an exclusion constraint with verbatim=<same year phrase>, value=[2025, 2027] (or whatever years would obviously be wrong)

Return ONLY valid JSON in this exact schema, no preamble, no markdown:

{
  "constraints": [
    {
      "type": "exact_value" | "format" | "exclusion" | "threshold",
      "verbatim": "<user's actual words from the goal>",
      "value": <scalar | string | array | {op, value} object>,
      "rationale": "<one short sentence on why this is hard-locked>"
    }
  ]
}

If no hard constraints exist in the goal, return: {"constraints": []}`;

function parseJsonStrict(raw: string): { constraints: Constraint[] } | null {
  const trimmed = raw.trim();
  // Direct
  try { return JSON.parse(trimmed) as { constraints: Constraint[] }; } catch { /* fall through */ }
  // Strip code fences
  try {
    const cleaned = trimmed.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
    return JSON.parse(cleaned) as { constraints: Constraint[] };
  } catch { /* fall through */ }
  // Extract first {...} block
  const m = trimmed.match(/\{[\s\S]*"constraints"[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]) as { constraints: Constraint[] }; } catch { /* nope */ }
  }
  return null;
}

/**
 * Run extractor against the user goal. One Haiku call through the
 * existing chatCompletion → LiteLLM path. On malformed JSON, retry
 * once; if still malformed, return empty constraints with fallback=true.
 */
export async function extractConstraints(userGoal: string): Promise<ExtractedConstraints> {
  const tokensIn0 = 0;
  let aggregateCost = 0;
  let aggregateTokensIn = 0;
  let aggregateTokensOut = 0;

  for (const attempt of [1, 2] as const) {
    const userMessage = attempt === 1
      ? userGoal
      : `${userGoal}\n\n[The previous response was not valid JSON. Return ONLY the JSON object specified in the system prompt, no preamble, no markdown.]`;

    const response = await chatCompletion(
      [
        { role: "system", content: EXTRACTOR_SYSTEM },
        { role: "user", content: userMessage },
      ],
      "claude-haiku-4-5",
      { costContext: "constraint-extractor", maxTokens: 1024, temperature: 0.1 },
    );

    aggregateCost += response.cost_usd;
    aggregateTokensIn += response.input_tokens;
    aggregateTokensOut += response.output_tokens;

    const parsed = parseJsonStrict(response.content);
    if (parsed && Array.isArray(parsed.constraints)) {
      return {
        constraints: parsed.constraints,
        tokens_in: aggregateTokensIn,
        tokens_out: aggregateTokensOut,
        cost_usd: aggregateCost,
        fallback: false,
      };
    }
    // Retry on attempt 1; on attempt 2 fall through to fallback.
  }

  return {
    constraints: [],
    tokens_in: aggregateTokensIn || tokensIn0,
    tokens_out: aggregateTokensOut,
    cost_usd: aggregateCost,
    fallback: true,
  };
}

/**
 * Render constraints as the LOCKED CONSTRAINTS block injected into
 * every downstream prompt. Format is deliberately unambiguous so the
 * model can't misread it.
 */
export function renderLockedConstraintsBlock(constraints: readonly Constraint[]): string {
  if (constraints.length === 0) return "";
  const lines: string[] = [
    "═══════════ LOCKED CONSTRAINTS ═══════════",
    "These constraints come directly from the user's request.",
    "You may not relax, widen, narrow, or reinterpret them.",
    "If a tool result conflicts with a constraint, the tool result loses.",
    "",
  ];
  for (const c of constraints) {
    const verbatim = JSON.stringify(c.verbatim);
    const value = JSON.stringify(c.value);
    lines.push(`- [${c.type}] verbatim=${verbatim} value=${value}`);
    lines.push(`    why: ${c.rationale}`);
  }
  lines.push("══════════════════════════════════════════");
  return lines.join("\n");
}
