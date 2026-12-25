/**
 * The Headhunter pipeline: SCRAPE -> DEDUP -> FILTER -> SCORE -> STORE.
 * Mirrors the OpenClaw job-radar flow, minus the Google/Telegram/auto-apply
 * stages (results live in Postgres and export to in-app CSV instead).
 */
import { logEvent } from "../observability/logger.js";
import { sourcesById } from "./sources.js";
import { hardFilter } from "./filters.js";
import { scoreJob } from "./scorer.js";
import { tailorResume } from "./tailor.js";
import { notifyNewMatches } from "./notify.js";
import * as store from "./store.js";
import type { RawJob } from "./types.js";

const MAX_SCORE_PER_RUN = 150; // cap LLM calls per run so a run can't run away (raised for the added board sources, which bring ~180 jobs/run; haiku scoring is cheap)

export interface RunSummary {
  runId: string;
  scraped: number;
  new_jobs: number;
  scored: number;
  filtered: number;
  per_source: Record<string, number>;
  error?: string;
}

let running = false;

export function isRunning(): boolean {
  return running;
}

export async function runPipeline(trigger: "manual" | "schedule" = "manual"): Promise<RunSummary> {
  if (running || (await store.hasRunningRun())) throw new Error("A Headhunter run is already in progress");
  running = true;
  const runId = await store.startRun(trigger);
  const perSource: Record<string, number> = {};
  let scraped = 0;
  let newJobs = 0;
  let scored = 0;
  let filtered = 0;

  try {
    const config = await store.getConfig();
    if (!config.resume_text.trim()) {
      throw new Error("No resume set. Paste your resume in the Headhunter config first.");
    }

    // 1-2. SCRAPE + DEDUP. Fetch sources in concurrent batches (there can be
    //      70+ enabled), then upsert each batch's results sequentially to avoid
    //      DB contention. A per-source failure is recorded as -1, never fatal.
    const sources = sourcesById(config.sources);
    const SCRAPE_BATCH = 8;
    for (let i = 0; i < sources.length; i += SCRAPE_BATCH) {
      const batch = sources.slice(i, i + SCRAPE_BATCH);
      const results = await Promise.all(
        batch.map(async (src) => {
          try {
            return { id: src.id, jobs: await src.fetch(config.search_queries) };
          } catch (e) {
            logEvent("warn", "headhunter", `source ${src.id} failed: ${e instanceof Error ? e.message : String(e)}`);
            return { id: src.id, jobs: null as RawJob[] | null };
          }
        }),
      );
      for (const r of results) {
        if (r.jobs === null) {
          perSource[r.id] = -1;
          continue;
        }
        perSource[r.id] = r.jobs.length;
        scraped += r.jobs.length;
        newJobs += await store.upsertJobs(r.jobs);
      }
    }

    // 3-4. FILTER + SCORE (only unscored jobs, capped).
    const pending = await store.unscoredJobs(MAX_SCORE_PER_RUN * 3);
    let budget = MAX_SCORE_PER_RUN;
    for (const job of pending) {
      const verdict = hardFilter(
        { ...job, external_id: null } as RawJob,
        { usOnly: config.us_only, remoteOnly: config.remote_only, minSalary: config.min_salary },
      );
      if (verdict.filtered) {
        await store.setFiltered(job.id, verdict.reason || "filtered");
        filtered++;
        continue;
      }
      if (budget <= 0) continue;
      try {
        const result = await scoreJob({ ...job, external_id: null } as RawJob, config.resume_text, config.score_model ?? undefined);
        await store.applyScore(job.id, result);
        scored++;
        budget--;
      } catch (e) {
        logEvent("warn", "headhunter", `scoring failed for ${job.title}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    // 5. NOTIFY - email new high-scoring matches.
    try {
      const n = await notifyNewMatches(config);
      if (n > 0) perSource["_notified"] = n;
    } catch (e) {
      logEvent("warn", "headhunter", `notify step failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    // 6. AUTO-PREPARE - reframe the resume for the top new matches, capped per
    //    day. Cover letters are deliberately NOT auto-generated: they are the
    //    most token-expensive step and are only worth writing for a job you
    //    actually decide to apply to, so they run only on explicit request
    //    (POST /jobs/:id/cover-letter). This step only writes resume
    //    highlights, never submits anything.
    if (config.auto_prepare_enabled && config.resume_text.trim()) {
      const doneToday = await store.countPreparedToday();
      const budget = Math.max(0, config.auto_prepare_daily_cap - doneToday);
      const toPrep = await store.eligibleForPrep(config.auto_prepare_min_score, budget);
      let prepared = 0;
      for (const job of toPrep) {
        try {
          const resume = await tailorResume(job, config.resume_text, config.target_role, config.tailor_model ?? undefined);
          await store.saveTailoredResume(job.id, resume);
          prepared++;
        } catch (e) {
          logEvent("warn", "headhunter", `auto-prepare failed for ${job.title}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (prepared > 0) {
        perSource["_prepared"] = prepared;
        logEvent("info", "headhunter", `auto-prepared ${prepared} tailored resume(s)`);
      }
    }

    await store.markRunTime();
    await store.finishRun(runId, { status: "done", scraped, new_jobs: newJobs, scored, filtered, per_source: perSource });
    logEvent("info", "headhunter", `run ${trigger} done`, {
      metadata: { scraped, new_jobs: newJobs, scored, filtered },
    });
    return { runId, scraped, new_jobs: newJobs, scored, filtered, per_source: perSource };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await store.finishRun(runId, { status: "error", scraped, new_jobs: newJobs, scored, filtered, error: msg, per_source: perSource });
    logEvent("error", "headhunter", `run failed: ${msg}`);
    return { runId, scraped, new_jobs: newJobs, scored, filtered, per_source: perSource, error: msg };
  } finally {
    running = false;
  }
}
