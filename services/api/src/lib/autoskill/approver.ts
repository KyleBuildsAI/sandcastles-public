/**
 * AutoSkill approver - autonomous skill writer.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. AutoSkill is
 *   autonomous infrastructure and an autonomous skill landing in the
 *   registry must not invalidate any user's cached prompt. Only the
 *   user's explicit skill add/remove (via /v1/skills routes) is allowed
 *   to invalidate. See lib/prompt/system-prompt-cache.ts.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "../db.js";
import { syncSkills } from "../skills.js";
import { logEvent } from "../observability/logger.js";
import { scanAutoSkillContent, buildScannableSkillContent } from "../security/memory-scanner.js";

const SKILLS_DIR = "/app/skills";

export async function approveCandidate(candidateId: string): Promise<void> {
  // 1. Load candidate - pull the scannable fields too so the security scan
  // runs against the same multi-field composition P6-2 uses at load-time.
  const result = await query<{
    id: string; name: string; slug: string; yaml_content: string;
    description: string; instructions: string; examples: unknown;
    status: string; pattern_id: string;
  }>(
    "SELECT id, name, slug, yaml_content, description, instructions, examples, status, pattern_id FROM skill_candidates WHERE id = $1",
    [candidateId]
  );
  if (result.rows.length === 0) throw new Error("Candidate not found");
  const candidate = result.rows[0];

  // 2. Verify status
  if (candidate.status !== "pending_review") {
    throw new Error(`Cannot approve candidate with status '${candidate.status}' (expected 'pending_review')`);
  }

  // 2.5. D1: write-time security scan. Runs BEFORE any persistence (writeFile,
  // candidate status update, syncSkills cascade). Block-tier verdicts in
  // enforce mode throw, leaving the candidate at 'pending_review'. Operator
  // can edit the content via SQL + retry, or transition to 'rejected'
  // manually. The candidate state machine intentionally doesn't get a new
  // 'scan_blocked' status - would require migrating the CHECK constraint and
  // adds state-machine complexity for marginal benefit. Stay-at-pending_review
  // is the right failure semantics: neither auto-reject (loses recoverable
  // cases) nor auto-retry (burns tokens on bad generations).
  const scanResult = await scanAutoSkillContent(
    buildScannableSkillContent({
      description: candidate.description,
      instructions: candidate.instructions,
      examples: candidate.examples,
    }),
    { skillSlug: candidate.slug, candidateId, patternId: candidate.pattern_id },
  );
  if (!scanResult.ok) {
    const rules = scanResult.findings.map((f) => f.rule_id).join(", ");
    throw new Error(
      `AutoSkill candidate '${candidate.slug}' blocked by security scanner: ${rules}. Candidate stays at pending_review; inspect log_entries (component=security-memory-scan, event_type=autoskill_scan_blocked) for findings.`,
    );
  }

  // 3. Write YAML to skills directory
  const filePath = join(SKILLS_DIR, `${candidate.slug}.yaml`);
  await writeFile(filePath, candidate.yaml_content, "utf-8");

  // 4. Update candidate status
  await query(
    "UPDATE skill_candidates SET status = 'approved', updated_at = NOW() WHERE id = $1",
    [candidateId]
  );

  // 5. Update pattern status
  await query(
    "UPDATE prompt_patterns SET status = 'approved', updated_at = NOW() WHERE id = $1",
    [candidate.pattern_id]
  );

  // 6. Sync skills library
  await syncSkills();

  logEvent("info", "worker", `AutoSkill approved: ${candidate.name} (${candidate.slug})`, {
    metadata: { candidate_id: candidateId, slug: candidate.slug },
  });
}

export async function rejectCandidate(candidateId: string, reason?: string): Promise<void> {
  const result = await query<{ id: string; name: string; pattern_id: string; status: string }>(
    "SELECT id, name, pattern_id, status FROM skill_candidates WHERE id = $1",
    [candidateId]
  );
  if (result.rows.length === 0) throw new Error("Candidate not found");
  const candidate = result.rows[0];

  await query(
    "UPDATE skill_candidates SET status = 'rejected', rejection_reason = $1, updated_at = NOW() WHERE id = $2",
    [reason ?? null, candidateId]
  );

  await query(
    "UPDATE prompt_patterns SET status = 'rejected', updated_at = NOW() WHERE id = $1",
    [candidate.pattern_id]
  );

  logEvent("info", "worker", `AutoSkill rejected: ${candidate.name}${reason ? ` (${reason})` : ""}`, {
    metadata: { candidate_id: candidateId },
  });
}
