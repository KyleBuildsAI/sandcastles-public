/**
 * v1.4.0 Phase B - Constraint Validator.
 *
 * Runs after generateInitialPlan, before the agent's main loop. One
 * Haiku call. Diffs the plan against the extracted constraints and
 * flags any item that widens, narrows, or drops a constraint.
 *
 * The validator's role is strict: a violation is binary. If a plan
 * widens "2026" to "2025-2026", it's a violation. If it narrows
 * "available domains under $200" to "under $150", it's a violation.
 * If it drops "single word or short phrase" entirely, it's a
 * violation.
 *
 * Up to 3 retries on plan generation. On the 4th failure, the runner
 * routes to setTaskBlocked with reason="constraint_violation" - the
 * existing Phase A.1 machinery, no parallel escalation path.
 *
 * Stateless. No frozen-snapshot guard.
 */
import { chatCompletion } from "../llm.js";
import type { Constraint } from "./constraint-extractor.js";
import type { AgentPlan } from "./types.js";

export interface Violation {
  /** Which constraint was violated (echo the constraint's verbatim
   *  field for traceability). */
  constraint_verbatim: string;
  /** What the plan said that violated it (verbatim from the plan). */
  plan_excerpt: string;
  /** How the plan diverged from the constraint. */
  diagnosis: "widened" | "narrowed" | "dropped" | "redefined";
  /** One-sentence human explanation. */
  explanation: string;
}

export interface ValidationResult {
  violations: Violation[];
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  /** True when the validator returned malformed JSON twice. The runner
   *  treats this as "validator unavailable" and continues with the
   *  plan - same fail-soft policy as the extractor. */
  fallback: boolean;
}

const VALIDATOR_SYSTEM = `You are a strict plan auditor. The user provided a goal with hard constraints. The planner produced a plan. Your job is to flag any plan item that violates a constraint.

A violation is one of four kinds:
- widened: the plan covers more than the constraint allows ("2025-2026" when the user said only "2026")
- narrowed: the plan covers less than the constraint requires ("under $150" when the user said "under $200")
- dropped: the plan ignores a constraint entirely (no mention of the format, the year, the count cap)
- redefined: the plan substitutes a different value or shape ("AI buzzwords" when the user said "trending AI buzzwords")

Be strict. The planner is allowed to add specificity (sub-tasks, search strategies, methods) - that's not a violation. The planner is NOT allowed to alter, soften, hedge, or skip any user constraint.

For each violation, quote the plan excerpt verbatim from the plan items so the operator can see the exact divergence.

If the plan respects every constraint, return {"violations": []}.

Return ONLY valid JSON in this exact schema, no preamble, no markdown:

{
  "violations": [
    {
      "constraint_verbatim": "<the user phrase the plan violated>",
      "plan_excerpt": "<the exact plan text that violates>",
      "diagnosis": "widened" | "narrowed" | "dropped" | "redefined",
      "explanation": "<one short sentence>"
    }
  ]
}`;

function parseJsonStrict(raw: string): { violations: Violation[] } | null {
  const trimmed = raw.trim();
  try { return JSON.parse(trimmed) as { violations: Violation[] }; } catch { /* fall through */ }
  try {
    const cleaned = trimmed.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
    return JSON.parse(cleaned) as { violations: Violation[] };
  } catch { /* fall through */ }
  const m = trimmed.match(/\{[\s\S]*"violations"[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]) as { violations: Violation[] }; } catch { /* nope */ }
  }
  return null;
}

function renderPlanForValidator(plan: AgentPlan): string {
  const lines: string[] = [];
  lines.push(`Goal: ${plan.goal}`);
  lines.push(`Reasoning: ${plan.reasoning}`);
  lines.push("Plan items:");
  for (const item of plan.items ?? []) {
    lines.push(`  - [${item.key}] ${item.description}`);
  }
  return lines.join("\n");
}

function renderConstraintsForValidator(constraints: readonly Constraint[]): string {
  return constraints
    .map((c, i) => `${i + 1}. [${c.type}] verbatim=${JSON.stringify(c.verbatim)} value=${JSON.stringify(c.value)} - ${c.rationale}`)
    .join("\n");
}

/**
 * Validate a plan against extracted constraints. One Haiku call.
 * Empty `constraints` short-circuits to no violations (no need to
 * burn a call when there's nothing to check).
 */
export async function validatePlanAgainstConstraints(
  plan: AgentPlan,
  constraints: readonly Constraint[],
): Promise<ValidationResult> {
  if (constraints.length === 0) {
    return { violations: [], tokens_in: 0, tokens_out: 0, cost_usd: 0, fallback: false };
  }

  const userMessage =
    `User goal & constraints:\n${renderConstraintsForValidator(constraints)}\n\n` +
    `Plan to audit:\n${renderPlanForValidator(plan)}`;

  let aggregateCost = 0;
  let aggregateTokensIn = 0;
  let aggregateTokensOut = 0;

  for (const attempt of [1, 2] as const) {
    const um = attempt === 1
      ? userMessage
      : `${userMessage}\n\n[The previous response was not valid JSON. Return ONLY the JSON object specified in the system prompt, no preamble, no markdown.]`;

    const response = await chatCompletion(
      [
        { role: "system", content: VALIDATOR_SYSTEM },
        { role: "user", content: um },
      ],
      "claude-haiku-4-5",
      { costContext: "constraint-validator", maxTokens: 1024, temperature: 0.0 },
    );

    aggregateCost += response.cost_usd;
    aggregateTokensIn += response.input_tokens;
    aggregateTokensOut += response.output_tokens;

    const parsed = parseJsonStrict(response.content);
    if (parsed && Array.isArray(parsed.violations)) {
      return {
        violations: parsed.violations,
        tokens_in: aggregateTokensIn,
        tokens_out: aggregateTokensOut,
        cost_usd: aggregateCost,
        fallback: false,
      };
    }
  }

  return {
    violations: [],
    tokens_in: aggregateTokensIn,
    tokens_out: aggregateTokensOut,
    cost_usd: aggregateCost,
    fallback: true,
  };
}

/**
 * Compose the violation feedback that gets fed back into the planner
 * on retry. The planner sees a list of "what you did wrong" alongside
 * the original LOCKED CONSTRAINTS block.
 */
export function renderViolationFeedback(violations: readonly Violation[]): string {
  if (violations.length === 0) return "";
  const lines: string[] = [
    "Your previous plan violated the user's locked constraints:",
    "",
  ];
  for (const v of violations) {
    lines.push(`- ${v.diagnosis.toUpperCase()}: ${v.explanation}`);
    lines.push(`    constraint: ${v.constraint_verbatim}`);
    lines.push(`    plan said:  ${v.plan_excerpt}`);
  }
  lines.push("");
  lines.push("Regenerate the plan honoring every locked constraint exactly.");
  return lines.join("\n");
}
