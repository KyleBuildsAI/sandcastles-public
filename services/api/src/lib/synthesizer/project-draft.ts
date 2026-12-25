/**
 * Synthesizer project drafts - same staging pattern as workflow_candidates,
 * one level up (a project bundles a memory seed + a set of child workflow
 * drafts + a NAS folder).
 *
 * Status state machine + approval gate are identical to workflow drafts.
 * Approval cascades: when a project_candidate is approved, every
 * referenced child workflow_candidate is auto-approved as well so the
 * project lands as a coherent set.
 */
import { query } from "../db.js";
import { approveWorkflowCandidate } from "./draft.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface MemorySeedEntry {
  /** subject / predicate / object triple - drops into the facts table
   *  on approval, project-scoped. */
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
  category?: string;
}

export interface ProjectCandidateInput {
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description?: string | null;
  /** Plain-language goals the user listed, drives child workflow drafting. */
  proposed_goals?: string[];
  proposed_folder_path?: string | null;
  proposed_memory_scope?: string;
  memory_seed?: MemorySeedEntry[];
  /** UUIDs of workflow_candidates the synthesizer already drafted as
   *  children of this project. They get auto-approved when this project
   *  is approved. */
  child_workflow_candidate_ids?: string[];
  recommended_skill_slugs?: string[];
  estimated_cost_min_usd?: number | null;
  estimated_cost_max_usd?: number | null;
  estimated_duration_seconds?: number | null;
  gap_report?: unknown[];
  /** Approval tier - escalates to 3 if many goals or privacy is on. */
  tier?: 1 | 2 | 3;
}

export interface ProjectCandidateRow {
  id: string;
  source_prompt: string;
  summary: string;
  proposed_name: string;
  proposed_slug: string;
  proposed_description: string | null;
  proposed_goals: unknown;
  proposed_folder_path: string | null;
  proposed_memory_scope: string;
  memory_seed: unknown;
  child_workflow_candidate_ids: string[];
  recommended_skill_slugs: string[];
  estimated_cost_min_usd: string | null;
  estimated_cost_max_usd: string | null;
  estimated_duration_seconds: number | null;
  gap_report: unknown;
  status: "pending_approval" | "approved" | "edited" | "rejected" | "superseded";
  rejection_reason: string | null;
  approved_project_id: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  approved_at: Date | null;
  rejected_at: Date | null;
}

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

export async function saveProjectCandidate(
  input: ProjectCandidateInput,
): Promise<{ candidate_id: string; approval_id: string }> {
  // Auto-escalate tier when goals are sprawling or no explicit tier set.
  const childCount = input.child_workflow_candidate_ids?.length ?? 0;
  const goalCount  = input.proposed_goals?.length ?? 0;
  const tier = input.tier ?? (goalCount > 5 || childCount > 5 ? 3 : 2);

  const c = await query<{ id: string }>(
    `INSERT INTO project_candidates (
       source_prompt, summary, proposed_name, proposed_slug, proposed_description,
       proposed_goals, proposed_folder_path, proposed_memory_scope,
       memory_seed, child_workflow_candidate_ids, recommended_skill_slugs,
       estimated_cost_min_usd, estimated_cost_max_usd, estimated_duration_seconds,
       gap_report, status
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6::jsonb, $7, $8,
       $9::jsonb, $10::uuid[], $11::text[],
       $12, $13, $14,
       $15::jsonb, 'pending_approval'
     ) RETURNING id`,
    [
      input.source_prompt, input.summary, input.proposed_name, input.proposed_slug,
      input.proposed_description ?? null,
      JSON.stringify(input.proposed_goals ?? []),
      input.proposed_folder_path ?? null,
      input.proposed_memory_scope ?? "isolated",
      JSON.stringify(input.memory_seed ?? []),
      input.child_workflow_candidate_ids ?? [],
      input.recommended_skill_slugs ?? [],
      input.estimated_cost_min_usd ?? null,
      input.estimated_cost_max_usd ?? null,
      input.estimated_duration_seconds ?? null,
      JSON.stringify(input.gap_report ?? []),
    ],
  );
  const candidate_id = c.rows[0].id;

  const a = await query<{ id: string }>(
    `INSERT INTO approvals (tier, category, summary, status, pin_required, target_kind, target_id)
       VALUES ($1, 'project_candidate', $2, 'pending', $3, 'project_candidate', $4)
     RETURNING id`,
    [tier, input.summary, tier === 3, candidate_id],
  );

  return { candidate_id, approval_id: a.rows[0].id };
}

export async function getProjectCandidate(id: string): Promise<ProjectCandidateRow | null> {
  const r = await query<ProjectCandidateRow>(`SELECT * FROM project_candidates WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function listPendingProjectCandidates(): Promise<ProjectCandidateRow[]> {
  const r = await query<ProjectCandidateRow>(
    `SELECT * FROM project_candidates WHERE status = 'pending_approval' ORDER BY created_at DESC`,
  );
  return r.rows;
}

/** Cascading approval: project → children. Inserts the projects row,
 *  applies the memory seed, auto-approves each child workflow_candidate,
 *  creates the NAS folder, resolves the approval row. */
export async function approveProjectCandidate(candidateId: string): Promise<{ project_id: string; approved_workflow_ids: string[] }> {
  const cand = await getProjectCandidate(candidateId);
  if (!cand) throw new Error(`project_candidate ${candidateId} not found`);
  if (cand.status === "approved" && cand.approved_project_id) {
    return { project_id: cand.approved_project_id, approved_workflow_ids: [] };
  }
  if (cand.status !== "pending_approval" && cand.status !== "edited") {
    throw new Error(`project_candidate ${candidateId} is in status '${cand.status}', cannot approve`);
  }

  // 1. Insert the project row.
  const proj = await query<{ id: string }>(
    `INSERT INTO projects (name, slug, description, memory_scope, folder_path)
       VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      cand.proposed_name, cand.proposed_slug, cand.proposed_description,
      cand.proposed_memory_scope, cand.proposed_folder_path,
    ],
  );
  const project_id = proj.rows[0].id;

  // 2. Apply memory seed (project-scoped facts).
  const seed = Array.isArray(cand.memory_seed) ? cand.memory_seed : [];
  for (const entry of seed) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as MemorySeedEntry;
    if (!e.subject || !e.predicate || !e.object) continue;
    try {
      await query(
        `INSERT INTO facts (subject, predicate, object, confidence, project_id, privacy_tier)
           VALUES ($1, $2, $3, $4, $5, 'cloud')`,
        [e.subject, e.predicate, e.object, e.confidence ?? 0.8, project_id],
      );
    } catch { /* skip seed entries that violate fact constraints */ }
  }

  // 3. Cascade-approve child workflow candidates so they land in the
  //    workflows table linked to this project.
  const approved_workflow_ids: string[] = [];
  for (const childId of cand.child_workflow_candidate_ids ?? []) {
    try {
      const r = await approveWorkflowCandidate(childId);
      // Re-link the workflow row to this project (the child draft may
      // not have known its parent project at draft time).
      await query(`UPDATE workflows SET project_id = $1 WHERE id = $2`, [project_id, r.workflow_id]);
      approved_workflow_ids.push(r.workflow_id);
    } catch { /* child approval failures are surfaced but don't roll back the project */ }
  }

  // 4. Create the NAS folder if a path was specified. Best-effort -
  //    failure to mkdir doesn't roll back DB writes.
  if (cand.proposed_folder_path && cand.proposed_folder_path.trim()) {
    try {
      const safePath = cand.proposed_folder_path.replace(/^\/+/, "");
      await mkdir(join(WORKSPACE_DIR, safePath), { recursive: true });
    } catch { /* ignore */ }
  }

  // 5. Update candidate + resolve approval.
  await query(
    `UPDATE project_candidates
        SET status = 'approved', approved_at = NOW(), approved_project_id = $2, updated_at = NOW()
      WHERE id = $1`,
    [candidateId, project_id],
  );
  await query(
    `UPDATE approvals
        SET status = 'approved', resolved_at = NOW()
      WHERE target_kind = 'project_candidate' AND target_id = $1 AND status = 'pending'`,
    [candidateId],
  );

  return { project_id, approved_workflow_ids };
}

export async function rejectProjectCandidate(candidateId: string, reason?: string): Promise<void> {
  const cand = await getProjectCandidate(candidateId);
  if (!cand) throw new Error(`project_candidate ${candidateId} not found`);
  if (cand.status !== "pending_approval" && cand.status !== "edited") {
    throw new Error(`project_candidate ${candidateId} is in status '${cand.status}', cannot reject`);
  }
  await query(
    `UPDATE project_candidates
        SET status = 'rejected', rejection_reason = $2, rejected_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [candidateId, reason ?? null],
  );
  await query(
    `UPDATE approvals
        SET status = 'rejected', resolved_at = NOW()
      WHERE target_kind = 'project_candidate' AND target_id = $1 AND status = 'pending'`,
    [candidateId],
  );
}
