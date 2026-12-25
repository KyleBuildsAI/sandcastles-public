/**
 * Synthesizer gap pipeline - when the synthesizer wants to compose a
 * step that has no matching palette item (no skill, no tool, no MCP,
 * etc.), it submits a GAP. Skill-shaped gaps land in skill_candidates
 * (the AutoSkill queue); other gaps are recorded for the user to
 * resolve.
 *
 * v1 routes everything to skill_candidates with status='pattern_seen'
 * - Phase 0 found that AutoSkill's existing detector is task-history
 * based, so this is the first endpoint that lets ad-hoc gap reports
 * enter the queue. AutoSkill's generator/tester/approver pipeline
 * picks them up from there unchanged.
 */
import { query } from "../db.js";

export interface SynthesizerGap {
  /** What the gap is - what the synthesizer wanted to do but couldn't.
   *  Free-form, user-facing (e.g. "fetch weather for a city"). */
  description: string;
  /** Which kind of palette item would have closed the gap.
   *  Today only "skill" routes to AutoSkill; "tool" / "mcp" are
   *  recorded for human review. */
  desired_kind: "skill" | "tool" | "mcp" | "agent" | "model";
  /** Optional: source workflow_candidate id this gap came from.
   *  Helps rank gaps by "how often a draft asked for this". */
  source_candidate_id?: string;
}

export interface GapSubmissionResult {
  routed_to: "skill_candidates" | "logged_only";
  candidate_id?: string;
  message: string;
}

/** Submit a gap. Skill gaps go to skill_candidates so the AutoSkill
 *  pipeline can pick them up. Other kinds are logged in the candidate's
 *  gap_report and surface in the approval gate. */
export async function submitGap(gap: SynthesizerGap): Promise<GapSubmissionResult> {
  if (gap.desired_kind !== "skill") {
    // Non-skill gaps stay attached to the source candidate's gap_report
    // (the synthesizer agent already populated it). Nothing extra to do
    // server-side beyond acknowledging.
    return {
      routed_to: "logged_only",
      message: `${gap.desired_kind} gap recorded on candidate ${gap.source_candidate_id ?? "(none)"}. ` +
               `${gap.desired_kind} additions require human review - no auto-generation pipeline.`,
    };
  }

  // Skill gap → autoskill queue. AutoSkill's pipeline ties candidates
  // to a prompt_patterns row (its detector clusters task history into
  // patterns then proposes skills for the cluster). Synthesizer gaps
  // don't come from a task cluster - they're forward-looking requests.
  // We insert a synthetic prompt_patterns row marked status='synthesizer_gap'
  // so AutoSkill's downstream stages can either treat it as a real
  // pattern or filter it out. Either way, the audit trail is intact.
  let patternId: string;
  try {
    // prompt_patterns.status check accepts only AutoSkill's lifecycle
    // values ('detected' is the entry state). 'detected' it is.
    const p = await query<{ id: string }>(
      `INSERT INTO prompt_patterns (task_ids, pattern_description, task_count, status)
         VALUES (ARRAY[]::uuid[], $1, 0, 'detected')
       RETURNING id`,
      [`[synthesizer-gap] ${gap.description.slice(0, 480)}`],
    );
    patternId = p.rows[0].id;
  } catch {
    // If the prompt_patterns shape rejects synthetic rows, fall back
    // to logged-only - the gap stays on the source candidate's
    // gap_report so it isn't lost.
    return {
      routed_to: "logged_only",
      message: `Skill gap recorded on candidate ${gap.source_candidate_id ?? "(none)"}. ` +
               `(prompt_patterns synthetic row was rejected; gap stays in the candidate's gap_report.)`,
    };
  }

  const slug = `gap-${Date.now().toString(36)}-${gap.description.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)}`;
  const r = await query<{ id: string }>(
    `INSERT INTO skill_candidates (
       pattern_id, name, slug, description, category, instructions,
       required_tools, model_tier, examples, yaml_content, status
     ) VALUES (
       $1, $2, $3, $4, 'synthesizer-gap', $5,
       ARRAY[]::text[], 'standard', '[]'::jsonb, '', 'pending_review'
     ) RETURNING id`,
    [
      patternId,
      `Synthesizer gap: ${gap.description.slice(0, 80)}`,
      slug,
      gap.description,
      `[Auto-submitted by synthesizer]\n\nGap description:\n${gap.description}\n\n` +
        (gap.source_candidate_id ? `Source: workflow_candidate ${gap.source_candidate_id}` : ""),
    ],
  );

  return {
    routed_to: "skill_candidates",
    candidate_id: r.rows[0].id,
    message: `Skill gap routed to AutoSkill as candidate ${r.rows[0].id} (status: detected). Synthetic prompt_pattern: ${patternId}.`,
  };
}
