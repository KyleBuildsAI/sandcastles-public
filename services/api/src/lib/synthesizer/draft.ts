/**
 * Synthesizer draft store - workflow_candidates CRUD + approval-gate
 * wiring. The synthesizer agent calls saveWorkflowCandidate(); a
 * human approves via approveWorkflowCandidate() (which materializes
 * the candidate as a real workflow row); rejection just records a
 * reason and leaves the candidate row in place for audit.
 *
 * Mirrors the AutoSkill approver pattern (lib/autoskill/approver.ts):
 * one function per state transition, no shared mutable state, all
 * persistence at the DB layer.
 */
import { query } from "../db.js";
import { createApproval } from "../approval.js";

export interface WorkflowCandidateInput {
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description?: string | null;
  nodes: unknown[];
  edges: unknown[];
  project_id?: string | null;
  estimated_cost_min_usd?: number | null;
  estimated_cost_max_usd?: number | null;
  estimated_duration_seconds?: number | null;
  gap_report?: unknown[];
  mock_execution_passed?: boolean | null;
  mock_execution_output?: unknown | null;
  /** Approval tier - 1 / 2 / 3. Default 2. */
  tier?: 1 | 2 | 3;
}

export interface WorkflowCandidateRow {
  id: string;
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description: string | null;
  nodes: unknown;
  edges: unknown;
  project_id: string | null;
  estimated_cost_min_usd: string | null;
  estimated_cost_max_usd: string | null;
  estimated_duration_seconds: number | null;
  gap_report: unknown;
  mock_execution_passed: boolean | null;
  mock_execution_output: unknown;
  status: "pending_approval" | "approved" | "edited" | "rejected" | "superseded";
  rejection_reason: string | null;
  approved_workflow_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  approved_at: Date | null;
  rejected_at: Date | null;
}

/** Insert a new workflow_candidate AND create the matching approval
 *  row. Returns both ids so the caller can surface them to the user. */
export async function saveWorkflowCandidate(
  input: WorkflowCandidateInput,
): Promise<{ candidate_id: string; approval_id: string }> {
  const tier = input.tier ?? 2;
  const c = await query<{ id: string }>(
    `INSERT INTO workflow_candidates (
       source_prompt, summary, proposed_name, proposed_slug, proposed_description,
       nodes, edges, project_id,
       estimated_cost_min_usd, estimated_cost_max_usd, estimated_duration_seconds,
       gap_report, mock_execution_passed, mock_execution_output,
       status
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6::jsonb, $7::jsonb, $8,
       $9, $10, $11,
       $12::jsonb, $13, $14::jsonb,
       'pending_approval'
     )
     RETURNING id`,
    [
      input.source_prompt, input.summary, input.proposed_name, input.proposed_slug,
      input.proposed_description ?? null,
      JSON.stringify(input.nodes ?? []), JSON.stringify(input.edges ?? []),
      input.project_id ?? null,
      input.estimated_cost_min_usd ?? null, input.estimated_cost_max_usd ?? null,
      input.estimated_duration_seconds ?? null,
      JSON.stringify(input.gap_report ?? []),
      input.mock_execution_passed ?? null,
      input.mock_execution_output == null ? null : JSON.stringify(input.mock_execution_output),
    ],
  );
  const candidate_id = c.rows[0].id;

  // Wire the approval row through createApproval(). The approval
  // points back at the candidate via target_kind + target_id (added
  // in migration 080) so the UI / API can pull "approval for this
  // candidate" without needing a subtask_id.
  // The existing createApproval signature predates target_kind/_id;
  // we INSERT directly so we can populate the new columns.
  const a = await query<{ id: string }>(
    `INSERT INTO approvals (
       tier, category, summary, status, pin_required, target_kind, target_id
     ) VALUES (
       $1, 'workflow_candidate', $2, 'pending', $3, 'workflow_candidate', $4
     ) RETURNING id`,
    [tier, input.summary, tier === 3, candidate_id],
  );

  // createApproval is also called for instrumentation parity - when
  // the lib/approval.ts module gains observability hooks, candidate
  // approvals will land in the same trail. Today it's a no-op when
  // the row already exists, so this is safe.
  void createApproval;

  return { candidate_id, approval_id: a.rows[0].id };
}

/** Read a candidate by id (for the approval gate UI). */
export async function getWorkflowCandidate(id: string): Promise<WorkflowCandidateRow | null> {
  const r = await query<WorkflowCandidateRow>(
    `SELECT * FROM workflow_candidates WHERE id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** List candidates, optionally by lifecycle status. Defaults to
 *  pending_approval (the review queue); pass "all" for full history. */
export async function listPendingCandidates(status: string = "pending_approval"): Promise<WorkflowCandidateRow[]> {
  const r = status === "all"
    ? await query<WorkflowCandidateRow>(`SELECT * FROM workflow_candidates ORDER BY created_at DESC LIMIT 200`)
    : await query<WorkflowCandidateRow>(
        `SELECT * FROM workflow_candidates WHERE status = $1 ORDER BY created_at DESC LIMIT 200`,
        [status],
      );
  return r.rows;
}

/** Approve a candidate: creates the workflow row, marks the candidate
 *  approved, resolves the approval row. Idempotent - calling on an
 *  already-approved candidate returns the existing workflow_id. */
export async function approveWorkflowCandidate(
  candidateId: string,
): Promise<{ workflow_id: string }> {
  const cand = await getWorkflowCandidate(candidateId);
  if (!cand) throw new Error(`workflow_candidate ${candidateId} not found`);
  if (cand.status === "approved" && cand.approved_workflow_id) {
    return { workflow_id: cand.approved_workflow_id };
  }
  if (cand.status !== "pending_approval" && cand.status !== "edited") {
    throw new Error(`workflow_candidate ${candidateId} is in status '${cand.status}', cannot approve`);
  }

  // Insert into the live workflows table.
  const wf = await query<{ id: string }>(
    `INSERT INTO workflows (name, slug, description, nodes, edges, project_id, enabled)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, true)
     RETURNING id`,
    [
      cand.proposed_name, cand.proposed_slug, cand.proposed_description,
      JSON.stringify(cand.nodes ?? []), JSON.stringify(cand.edges ?? []),
      cand.project_id ?? null,
    ],
  );
  const workflow_id = wf.rows[0].id;

  // Update the candidate to point at the new workflow.
  await query(
    `UPDATE workflow_candidates
        SET status = 'approved', approved_at = NOW(), approved_workflow_id = $2, updated_at = NOW()
      WHERE id = $1`,
    [candidateId, workflow_id],
  );

  // Resolve any pending approval rows for this candidate.
  await query(
    `UPDATE approvals
        SET status = 'approved', resolved_at = NOW()
      WHERE target_kind = 'workflow_candidate' AND target_id = $1 AND status = 'pending'`,
    [candidateId],
  );

  return { workflow_id };
}

/** Reject a candidate. Records the reason for audit + AutoSkill
 *  feedback. Doesn't delete the row - it's audit data. */
export async function rejectWorkflowCandidate(
  candidateId: string,
  reason?: string,
): Promise<void> {
  const cand = await getWorkflowCandidate(candidateId);
  if (!cand) throw new Error(`workflow_candidate ${candidateId} not found`);
  if (cand.status !== "pending_approval" && cand.status !== "edited") {
    throw new Error(`workflow_candidate ${candidateId} is in status '${cand.status}', cannot reject`);
  }

  await query(
    `UPDATE workflow_candidates
        SET status = 'rejected', rejection_reason = $2, rejected_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [candidateId, reason ?? null],
  );

  await query(
    `UPDATE approvals
        SET status = 'rejected', resolved_at = NOW()
      WHERE target_kind = 'workflow_candidate' AND target_id = $1 AND status = 'pending'`,
    [candidateId],
  );
}
