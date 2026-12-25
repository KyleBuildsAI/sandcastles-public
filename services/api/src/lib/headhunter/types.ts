/** A raw job posting as scraped from a source, before scoring. */
export interface RawJob {
  source: string;
  external_id: string | null;
  url: string;
  title: string;
  company: string;
  location: string;
  remote: boolean;
  salary: string | null;
  salary_min: number | null;
  salary_max: number | null;
  description: string;
  posted_at: string | null; // ISO
}

/** LLM scoring result (mirrors the OpenClaw matcher.py contract). */
export interface ScoreResult {
  score: number; // 0-100
  explanation: string;
  extracted_requirements: string[];
  matching_skills: string[];
  missing_skills: string[];
}

export interface HeadhunterConfig {
  resume_text: string;
  resume_name: string;
  target_role: string;
  search_queries: string[];
  locations: string[];
  sources: string[];
  min_score: number;
  us_only: boolean;
  remote_only: boolean;
  min_salary: number | null;
  notify_enabled: boolean;
  notify_min_score: number;
  auto_prepare_enabled: boolean;
  auto_prepare_min_score: number;
  auto_prepare_daily_cap: number;
  schedule_cron: string;
  schedule_enabled: boolean;
  last_run_at: string | null;
  // Original uploaded resume file (for the inline document viewer). The bytes
  // themselves are fetched separately via getResumeFile(); these are just flags.
  has_resume_file: boolean;
  resume_mime: string | null;
  resume_uploaded_at: string | null;
  /** User-chosen models; null = built-in default (haiku scoring / sonnet tailoring). */
  score_model: string | null;
  tailor_model: string | null;
}

/** The scraping tool/method a source uses. Surfaced in the UI so it's visible
 *  how each source is fetched:
 *   - json: a public no-auth JSON board API
 *   - rss:  an RSS/XML feed parsed by the built-in reader (lib/headhunter/rss.ts)
 *   - ats:  direct company career-page boards (Greenhouse/Lever/Ashby)
 *   - gov:  an official government jobs API (may require a free key) */
export type SourceKind = "json" | "rss" | "ats" | "gov";

/** A source scraper: fetches raw jobs matching the given queries. */
export interface JobSource {
  id: string;
  name: string;
  /** One-line description shown in the UI so the process is transparent. */
  description: string;
  /** Which built-in scraping tool this source uses. */
  kind: SourceKind;
  /** UI grouping label (e.g. "Remote job boards", "AI & ML companies"). */
  category: string;
  /** True if the source only runs when an API key/env var is configured. */
  requiresKey?: boolean;
  /** For key-gated sources: whether the key is present so the source will
   *  actually run this session. Undefined (non-keyed sources) means always on. */
  active?: boolean;
  fetch: (queries: string[]) => Promise<RawJob[]>;
}
