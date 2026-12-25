/** Postgres persistence for the Headhunter pipeline. */
import { createHash } from "crypto";
import { query } from "../db.js";
import type { HeadhunterConfig, RawJob, ScoreResult } from "./types.js";

export function urlHash(url: string): string {
  return createHash("sha256").update(url.trim().toLowerCase()).digest("hex").slice(0, 32);
}

// ─── Config (single row) ─────────────────────────────────────────────────────
export async function getConfig(): Promise<HeadhunterConfig> {
  const r = await query<{
    resume_text: string; resume_name: string; target_role: string; search_queries: string[]; locations: string[];
    sources: string[]; min_score: number; us_only: boolean; remote_only: boolean; min_salary: number | null;
    notify_enabled: boolean; notify_min_score: number; auto_prepare_enabled: boolean;
    auto_prepare_min_score: number; auto_prepare_daily_cap: number; schedule_cron: string;
    schedule_enabled: boolean; last_run_at: Date | null;
    has_resume_file: boolean; resume_mime: string | null; resume_uploaded_at: Date | null;
    score_model: string | null; tailor_model: string | null;
  }>(`SELECT resume_text, resume_name, target_role, search_queries, locations, sources, min_score,
             us_only, remote_only, min_salary, notify_enabled, notify_min_score,
             auto_prepare_enabled, auto_prepare_min_score, auto_prepare_daily_cap,
             schedule_cron, schedule_enabled, last_run_at, score_model, tailor_model,
             (resume_file IS NOT NULL) AS has_resume_file, resume_mime, resume_uploaded_at
      FROM headhunter_config WHERE id = 1`);
  const c = r.rows[0];
  return {
    resume_text: c.resume_text, resume_name: c.resume_name, target_role: c.target_role,
    search_queries: c.search_queries, locations: c.locations, sources: c.sources,
    min_score: c.min_score, us_only: c.us_only, remote_only: c.remote_only, min_salary: c.min_salary,
    notify_enabled: c.notify_enabled, notify_min_score: c.notify_min_score,
    auto_prepare_enabled: c.auto_prepare_enabled, auto_prepare_min_score: c.auto_prepare_min_score,
    auto_prepare_daily_cap: c.auto_prepare_daily_cap,
    schedule_cron: c.schedule_cron, schedule_enabled: c.schedule_enabled,
    last_run_at: c.last_run_at ? c.last_run_at.toISOString() : null,
    has_resume_file: c.has_resume_file, resume_mime: c.resume_mime,
    resume_uploaded_at: c.resume_uploaded_at ? c.resume_uploaded_at.toISOString() : null,
    score_model: c.score_model, tailor_model: c.tailor_model,
  };
}

/** The original uploaded resume bytes + mime, or null if only text was pasted. */
export async function getResumeFile(): Promise<{ file: Buffer; mime: string; name: string } | null> {
  const r = await query<{ resume_file: Buffer | null; resume_mime: string | null; resume_name: string }>(
    `SELECT resume_file, resume_mime, resume_name FROM headhunter_config WHERE id = 1`);
  const c = r.rows[0];
  if (!c?.resume_file) return null;
  return { file: c.resume_file, mime: c.resume_mime ?? "application/octet-stream", name: c.resume_name };
}

/** Store the original uploaded resume bytes alongside its extracted text. */
export async function saveResumeFile(file: Buffer, mime: string, name: string, text: string): Promise<void> {
  await query(
    `UPDATE headhunter_config
     SET resume_file = $1, resume_mime = $2, resume_name = $3, resume_text = $4,
         resume_uploaded_at = now(), updated_at = now()
     WHERE id = 1`,
    [file, mime, name, text]);
}

const CONFIG_FIELDS = new Set([
  "resume_text", "resume_name", "target_role", "search_queries", "locations", "sources",
  "min_score", "us_only", "remote_only", "min_salary", "notify_enabled", "notify_min_score",
  "auto_prepare_enabled", "auto_prepare_min_score", "auto_prepare_daily_cap",
  "schedule_cron", "schedule_enabled", "score_model", "tailor_model",
]);

export async function updateConfig(patch: Record<string, unknown>): Promise<HeadhunterConfig> {
  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  for (const [k, v] of Object.entries(patch)) {
    if (!CONFIG_FIELDS.has(k)) continue;
    const val = ["search_queries", "locations", "sources"].includes(k) ? JSON.stringify(v) : v;
    sets.push(`${k} = $${p++}`);
    params.push(val);
  }
  if (sets.length > 0) {
    sets.push("updated_at = now()");
    await query(`UPDATE headhunter_config SET ${sets.join(", ")} WHERE id = 1`, params);
  }
  return getConfig();
}

export async function markRunTime(): Promise<void> {
  await query(`UPDATE headhunter_config SET last_run_at = now() WHERE id = 1`, []);
}

// ─── Jobs ────────────────────────────────────────────────────────────────────
/** Insert new jobs, deduping by exact URL AND by (title, company) so the same
 *  role listed on two boards is only scored once (fixes OpenClaw's cross-source
 *  double-scoring). Returns the count of newly-inserted rows. */
export async function upsertJobs(jobs: RawJob[]): Promise<number> {
  let inserted = 0;
  for (const j of jobs) {
    if (!j.url || !j.title) continue;
    const res = await query<{ id: string }>(
      `INSERT INTO headhunter_jobs
         (source, external_id, url, url_hash, title, company, location, remote,
          salary, salary_min, salary_max, description, posted_at)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13
       WHERE NOT EXISTS (
         SELECT 1 FROM headhunter_jobs
         WHERE lower(title) = lower($5) AND lower(company) = lower($6) AND company <> ''
       )
       ON CONFLICT (url_hash) DO NOTHING
       RETURNING id`,
      [j.source, j.external_id, j.url, urlHash(j.url), j.title, j.company, j.location,
       j.remote, j.salary, j.salary_min, j.salary_max, j.description, j.posted_at],
    );
    if (res.rows.length > 0) inserted++;
  }
  return inserted;
}

export interface StoredJob {
  id: string; source: string; url: string; title: string; company: string;
  location: string; remote: boolean; salary: string | null; salary_min: number | null;
  salary_max: number | null; description: string;
  posted_at: string | null; score: number | null; explanation: string | null;
  extracted_requirements: string[]; matching_skills: string[]; missing_skills: string[];
  status: string; filtered: boolean; filtered_reason: string | null;
  cover_letter: string | null; tailored_resume: string | null; tailored_full_resume: string | null;
  has_tailored: boolean; created_at: string;
  favorite: boolean; notes: string;
}

/** Jobs that still need scoring (unfiltered, no score yet). */
export async function unscoredJobs(limit: number): Promise<StoredJob[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT * FROM headhunter_jobs WHERE score IS NULL AND filtered = false
     ORDER BY created_at DESC LIMIT $1`, [limit]);
  return r.rows.map(rowToJob);
}

export async function setFiltered(id: string, reason: string): Promise<void> {
  await query(`UPDATE headhunter_jobs SET filtered = true, filtered_reason = $2, updated_at = now() WHERE id = $1`,
    [id, reason]);
}

export async function applyScore(id: string, s: ScoreResult): Promise<void> {
  await query(
    `UPDATE headhunter_jobs SET score = $2, explanation = $3, extracted_requirements = $4,
       matching_skills = $5, missing_skills = $6, updated_at = now() WHERE id = $1`,
    [id, s.score, s.explanation, JSON.stringify(s.extracted_requirements),
     JSON.stringify(s.matching_skills), JSON.stringify(s.missing_skills)],
  );
}

export async function updateStatus(id: string, status: string): Promise<void> {
  await query(`UPDATE headhunter_jobs SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
}

/** Tracker metadata: favorite flag and free-form notes (either may be set). */
export async function updateJobMeta(id: string, meta: { favorite?: boolean; notes?: string }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  let p = 2;
  if (meta.favorite !== undefined) { sets.push(`favorite = $${p++}`); params.push(meta.favorite); }
  if (meta.notes !== undefined) { sets.push(`notes = $${p++}`); params.push(meta.notes.slice(0, 20_000)); }
  if (sets.length === 0) return;
  sets.push("updated_at = now()");
  await query(`UPDATE headhunter_jobs SET ${sets.join(", ")} WHERE id = $1`, params);
}

export interface JobFilter { minScore?: number; status?: string; source?: string; limit?: number; includeFiltered?: boolean; }

export async function listJobs(f: JobFilter = {}): Promise<StoredJob[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  let p = 1;
  if (!f.includeFiltered) conds.push("filtered = false");
  if (typeof f.minScore === "number" && f.minScore > 0) {
    // A real threshold means "only jobs that clear it" - exclude unscored.
    conds.push(`score >= $${p++}`); params.push(f.minScore);
  }
  if (f.status) { conds.push(`status = $${p++}`); params.push(f.status); }
  if (f.source) { conds.push(`source = $${p++}`); params.push(f.source); }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  params.push(Math.min(f.limit ?? 200, 500));
  // Explicit columns only - the list never shows the (up to 8 KB) description
  // or extracted_requirements, so shipping them for hundreds of rows was the
  // bulk of the payload. Omit them here; they stay available per-job elsewhere.
  const r = await query<Record<string, unknown>>(
    `SELECT id, source, url, title, company, location, remote, salary, salary_min, salary_max, posted_at,
            score, explanation, matching_skills, missing_skills, status, filtered,
            filtered_reason, (cover_letter IS NOT NULL OR tailored_resume IS NOT NULL) AS has_tailored, created_at,
            favorite, notes
     FROM headhunter_jobs ${where}
     ORDER BY score DESC NULLS LAST, created_at DESC LIMIT $${p}`, params);
  return r.rows.map(rowToJob);
}

function rowToJob(row: Record<string, unknown>): StoredJob {
  return {
    id: String(row.id), source: String(row.source), url: String(row.url),
    title: String(row.title), company: String(row.company), location: String(row.location),
    remote: Boolean(row.remote), salary: (row.salary as string) ?? null,
    salary_min: row.salary_min == null ? null : Number(row.salary_min),
    salary_max: row.salary_max == null ? null : Number(row.salary_max),
    description: row.description != null ? String(row.description) : "",
    posted_at: row.posted_at ? (row.posted_at as Date).toISOString() : null,
    score: row.score == null ? null : Number(row.score),
    explanation: (row.explanation as string) ?? null,
    extracted_requirements: (row.extracted_requirements as string[]) ?? [],
    matching_skills: (row.matching_skills as string[]) ?? [],
    missing_skills: (row.missing_skills as string[]) ?? [],
    status: String(row.status), filtered: Boolean(row.filtered),
    filtered_reason: (row.filtered_reason as string) ?? null,
    cover_letter: (row.cover_letter as string) ?? null,
    tailored_resume: (row.tailored_resume as string) ?? null,
    tailored_full_resume: (row.tailored_full_resume as string) ?? null,
    has_tailored: Boolean(row.has_tailored ?? row.cover_letter != null),
    created_at: (row.created_at as Date).toISOString(),
    favorite: Boolean(row.favorite ?? false),
    notes: row.notes != null ? String(row.notes) : "",
  };
}

/** Full single job (incl. description + any tailored docs) for the tailor route. */
export async function getJob(id: string): Promise<StoredJob | null> {
  const r = await query<Record<string, unknown>>(`SELECT * FROM headhunter_jobs WHERE id = $1`, [id]);
  return r.rows[0] ? rowToJob(r.rows[0]) : null;
}

export async function saveTailored(id: string, coverLetter: string, tailoredResume: string): Promise<void> {
  await query(
    `UPDATE headhunter_jobs SET cover_letter = $2, tailored_resume = $3, tailored_at = now(), updated_at = now() WHERE id = $1`,
    [id, coverLetter, tailoredResume]);
}

/** Save only the tailored resume highlights (leaves any cover letter as-is). */
export async function saveTailoredResume(id: string, tailoredResume: string): Promise<void> {
  await query(
    `UPDATE headhunter_jobs SET tailored_resume = $2, tailored_at = now(), updated_at = now() WHERE id = $1`,
    [id, tailoredResume]);
}

/** Save only the cover letter - generated only on explicit request. */
export async function saveCoverLetter(id: string, coverLetter: string): Promise<void> {
  await query(
    `UPDATE headhunter_jobs SET cover_letter = $2, tailored_at = now(), updated_at = now() WHERE id = $1`,
    [id, coverLetter]);
}

/** Save the full tailored resume (generated, or hand-edited by the user). */
export async function saveFullResume(id: string, fullResume: string): Promise<void> {
  await query(
    `UPDATE headhunter_jobs SET tailored_full_resume = $2, tailored_full_at = now(), updated_at = now() WHERE id = $1`,
    [id, fullResume]);
}

// ─── Runs ────────────────────────────────────────────────────────────────────
export async function startRun(trigger: string): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO headhunter_runs (trigger) VALUES ($1) RETURNING id`, [trigger]);
  return r.rows[0].id;
}

export async function finishRun(id: string, patch: {
  status: string; scraped: number; new_jobs: number; scored: number; filtered: number;
  error?: string | null; per_source?: Record<string, number>;
}): Promise<void> {
  await query(
    `UPDATE headhunter_runs SET finished_at = now(), status = $2, scraped = $3, new_jobs = $4,
       scored = $5, filtered = $6, error = $7, per_source = $8 WHERE id = $1`,
    [id, patch.status, patch.scraped, patch.new_jobs, patch.scored, patch.filtered,
     patch.error ?? null, JSON.stringify(patch.per_source ?? {})],
  );
}

/** Cross-process guard: is a run active (started < 15 min ago, not finished)? */
export async function hasRunningRun(): Promise<boolean> {
  const r = await query<{ c: string }>(
    `SELECT count(*) AS c FROM headhunter_runs
     WHERE status = 'running' AND started_at > now() - interval '15 minutes'`);
  return +r.rows[0].c > 0;
}

export async function listRuns(limit = 20): Promise<Array<Record<string, unknown>>> {
  const r = await query<Record<string, unknown>>(
    `SELECT id, started_at, finished_at, status, trigger, scraped, new_jobs, scored, filtered, error, per_source
     FROM headhunter_runs ORDER BY started_at DESC LIMIT $1`, [limit]);
  return r.rows;
}

/** New matches at/above the notify threshold that haven't been alerted yet. */
export async function getUnnotifiedMatches(minScore: number): Promise<StoredJob[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT id, source, url, title, company, location, remote, salary, salary_min, salary_max, posted_at,
            score, explanation, matching_skills, missing_skills, status, filtered, filtered_reason,
            (cover_letter IS NOT NULL OR tailored_resume IS NOT NULL) AS has_tailored, created_at
     FROM headhunter_jobs
     WHERE score >= $1 AND notified = false AND filtered = false
     ORDER BY score DESC LIMIT 20`, [minScore]);
  return r.rows.map(rowToJob);
}

export async function markNotified(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await query(`UPDATE headhunter_jobs SET notified = true WHERE id = ANY($1::uuid[])`, [ids]);
}

/** High-scoring jobs not yet prepared (no cover letter). Includes description
 *  for the tailor call. */
export async function eligibleForPrep(minScore: number, limit: number): Promise<StoredJob[]> {
  if (limit <= 0) return [];
  const r = await query<Record<string, unknown>>(
    `SELECT * FROM headhunter_jobs
     WHERE score >= $1 AND tailored_resume IS NULL AND filtered = false
     ORDER BY score DESC LIMIT $2`, [minScore, limit]);
  return r.rows.map(rowToJob);
}

export async function countPreparedToday(): Promise<number> {
  const r = await query<{ c: string }>(
    `SELECT count(*) AS c FROM headhunter_jobs WHERE tailored_at >= date_trunc('day', now())`);
  return +r.rows[0].c;
}

/** Missing-skill lists from scored jobs, highest-scoring first. Feeds the
 *  auto-discovered experience questions ("we saw X in N listings - do you have
 *  it?"). */
export async function scoredJobSkills(limit: number): Promise<Array<{ title: string; company: string; missing_skills: string[] }>> {
  const r = await query<{ title: string; company: string; missing_skills: string[] }>(
    `SELECT title, company, missing_skills FROM headhunter_jobs
       WHERE score IS NOT NULL AND filtered = false
       ORDER BY score DESC NULLS LAST LIMIT $1`,
    [limit],
  );
  return r.rows.map((row) => ({
    title: row.title,
    company: row.company,
    missing_skills: (row.missing_skills as string[]) ?? [],
  }));
}

export interface JobStats {
  total: number; scored: number; new_count: number; applied: number;
  interview: number; offer: number; rejected: number; skipped: number;
  favorites: number; applied_7d: number;
}

export async function stats(): Promise<JobStats> {
  const r = await query<Record<string, string>>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE score IS NOT NULL) AS scored,
            count(*) FILTER (WHERE status = 'new' AND filtered = false) AS new_count,
            count(*) FILTER (WHERE status = 'applied') AS applied,
            count(*) FILTER (WHERE status = 'interview') AS interview,
            count(*) FILTER (WHERE status = 'offer') AS offer,
            count(*) FILTER (WHERE status = 'rejected') AS rejected,
            count(*) FILTER (WHERE status = 'skipped') AS skipped,
            count(*) FILTER (WHERE favorite) AS favorites,
            count(*) FILTER (WHERE status IN ('applied','interview','offer')
                             AND updated_at >= now() - interval '7 days') AS applied_7d
     FROM headhunter_jobs`);
  const s = r.rows[0];
  return {
    total: +s.total, scored: +s.scored, new_count: +s.new_count, applied: +s.applied,
    interview: +s.interview, offer: +s.offer, rejected: +s.rejected, skipped: +s.skipped,
    favorites: +s.favorites, applied_7d: +s.applied_7d,
  };
}
