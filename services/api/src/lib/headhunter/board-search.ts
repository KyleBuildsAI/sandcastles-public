/**
 * Major job boards (Dice, LinkedIn, Indeed, Monster, ZipRecruiter) plus a broad
 * "Google-style" web job search. Two-stage, with redundancy:
 *
 *   1. FIND postings. Dice/LinkedIn/Monster/ZipRecruiter/Google go through the
 *      internal SearXNG meta-search (the sandcastles-searxng container), which
 *      aggregates Google/Bing/DuckDuckGo, scoped to each board's individual-
 *      posting URL path so we get real postings, not the boards' SEO "N jobs in
 *      X" pages (those are also title-filtered out). Indeed is invisible to
 *      SearXNG, so it uses FireCrawl search instead.
 *   2. ENRICH. When a FIRECRAWL_API_KEY is set, the top few postings per source
 *      are scraped by FireCrawl for their FULL description (much sharper scoring
 *      and tailoring than a search snippet). Bounded per source to keep credit
 *      use predictable. FireCrawl also carries its own main/backup key failover.
 *
 * Every source is defensive: any failure returns [] and is logged, never thrown.
 */
import { logEvent } from "../observability/logger.js";
import { firecrawlEnabled, firecrawlScrapeMany, firecrawlSearch } from "./firecrawl.js";
import type { JobSource, RawJob } from "./types.js";

const SEARXNG_URL = (process.env.SEARXNG_URL ?? "http://sandcastles-searxng:8080").replace(/\/$/, "");
const SEARCH_TIMEOUT_MS = 15_000;
const CATEGORY = "Major boards (search + FireCrawl)";
const MAX_PER_SOURCE = 40;
const ENRICH_PER_SOURCE = 6; // FireCrawl full-body scrapes per source per run

interface SearxResult { title?: string; url?: string; content?: string; engine?: string }

async function searxng(query: string): Promise<SearxResult[]> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SEARCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json`, {
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { results?: SearxResult[] };
    return Array.isArray(data.results) ? data.results : [];
  } finally {
    clearTimeout(t);
  }
}

const BOARD_SUFFIX = /\s*[|]\s*(dice|linkedin|indeed|monster|ziprecruiter|glassdoor|simplyhired)\b.*$/i;

// A board's SEO aggregation page, not a real posting: "256 AI engineer jobs in
// San Francisco", "LLM jobs", Glassdoor SRCH pages, etc. Dropped.
function isCollectionListing(title: string, url: string): boolean {
  const t = title.trim();
  if (/^[\d,]+\+?\s/.test(t)) return true;
  if (/\bjobs?\s+in\b/i.test(t)) return true;
  if (/\bjobs\b\s*$/i.test(t)) return true;
  if (/glassdoor\.com|builtin\w*\.com\/jobs|\/q-[^/]*-jobs/i.test(url)) return true;
  return false;
}

function parseCompany(title: string): string {
  const s = title.replace(BOARD_SUFFIX, "").trim();
  let m = s.match(/^(.+?)\s+hiring\b/i);
  if (m) return m[1].trim();
  m = s.match(/\s-\s([^-]{2,40}?)(?:\s-\s|$)/);
  if (m) return m[1].trim();
  m = s.match(/\bat\s+([^-|]{2,40})$/i);
  if (m) return m[1].trim();
  return "";
}

function cleanTitle(title: string): string {
  let t = title.replace(BOARD_SUFFIX, "").trim();
  const m = t.match(/\bhiring\s+(.+)$/i);
  if (m) t = m[1].trim();
  return t || "Job listing";
}

// Replace the search snippet with the full FireCrawl-scraped body for the top
// few jobs (bounded). No-op when FireCrawl is not configured.
async function enrich(jobs: RawJob[], sourceId: string): Promise<void> {
  if (!firecrawlEnabled() || jobs.length === 0) return;
  const targets = jobs.slice(0, ENRICH_PER_SOURCE);
  try {
    const bodies = await firecrawlScrapeMany(targets.map((j) => j.url), 3);
    for (const j of targets) {
      const md = bodies.get(j.url);
      if (md && md.length > (j.description?.length ?? 0)) j.description = md;
    }
  } catch (e) {
    logEvent("warn", "headhunter", `${sourceId} FireCrawl enrich failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

interface BoardOpts { id: string; name: string; queryScope: string; urlMatch: RegExp; description: string }

// SearXNG-based board (Dice/LinkedIn/Monster/ZipRecruiter/Google).
function boardSource(opts: BoardOpts): JobSource {
  return {
    id: opts.id,
    name: opts.name,
    description: opts.description,
    kind: "json",
    category: CATEGORY,
    async fetch(queries) {
      const qs = queries.length ? queries : ["software engineer"];
      const seen = new Set<string>();
      const out: RawJob[] = [];
      for (const q of qs) {
        if (out.length >= MAX_PER_SOURCE) break;
        let results: SearxResult[] = [];
        try {
          const scoped = opts.queryScope ? `${q} site:${opts.queryScope}` : `${q} jobs hiring`;
          results = await searxng(scoped);
          if (results.length < 4) results = results.concat(await searxng(`${q} ${opts.name} job`));
        } catch (e) {
          logEvent("warn", "headhunter", `${opts.id} search "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        for (const r of results) {
          if (out.length >= MAX_PER_SOURCE) break;
          const url = String(r.url || "");
          const rawTitle = String(r.title || "");
          if (!url || !opts.urlMatch.test(url) || seen.has(url)) continue;
          if (isCollectionListing(rawTitle, url)) continue;
          seen.add(url);
          out.push({
            source: opts.id, external_id: url, url,
            title: cleanTitle(rawTitle), company: parseCompany(rawTitle),
            location: "See listing", remote: /\bremote\b/i.test(`${rawTitle} ${String(r.content || "")}`),
            salary: null, salary_min: null, salary_max: null,
            description: String(r.content || ""), posted_at: null,
          });
        }
      }
      await enrich(out, opts.id);
      return out;
    },
  };
}

// Indeed via FireCrawl search (SearXNG cannot reach Indeed's posting pages).
const indeed: JobSource = {
  id: "indeed",
  name: "Indeed",
  description: "Indeed individual job postings, found and scraped via FireCrawl.",
  kind: "json",
  category: CATEGORY,
  async fetch(queries) {
    if (!firecrawlEnabled()) return []; // Indeed is unreachable without FireCrawl
    const qs = queries.length ? queries : ["software engineer"];
    const seen = new Set<string>();
    const out: RawJob[] = [];
    for (const q of qs) {
      if (out.length >= MAX_PER_SOURCE) break;
      let rows;
      try {
        rows = await firecrawlSearch(`${q} jobs site:indeed.com/viewjob`, 8);
      } catch (e) {
        logEvent("warn", "headhunter", `indeed FireCrawl search "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      for (const r of rows) {
        if (out.length >= MAX_PER_SOURCE) break;
        if (!/indeed\.com\/viewjob/i.test(r.url) || seen.has(r.url)) continue;
        if (isCollectionListing(r.title, r.url)) continue;
        seen.add(r.url);
        out.push({
          source: "indeed", external_id: r.url, url: r.url,
          title: cleanTitle(r.title), company: parseCompany(r.title),
          location: "See listing", remote: /\bremote\b/i.test(`${r.title} ${r.description}`),
          salary: null, salary_min: null, salary_max: null,
          description: r.description, posted_at: null,
        });
      }
    }
    await enrich(out, "indeed");
    return out;
  },
};

export const boardSearchSources: JobSource[] = [
  boardSource({ id: "dice", name: "Dice", queryScope: "dice.com/job-detail", urlMatch: /dice\.com\/(job-detail|direct-apply)\//i, description: "Dice individual job postings (SearXNG find + FireCrawl full text)." }),
  boardSource({ id: "linkedin", name: "LinkedIn", queryScope: "linkedin.com/jobs/view", urlMatch: /linkedin\.com\/jobs\/view\//i, description: "LinkedIn individual job postings (SearXNG find + FireCrawl full text)." }),
  indeed,
  boardSource({ id: "monster", name: "Monster", queryScope: "monster.com/job-openings", urlMatch: /monster\.com\/job-openings\//i, description: "Monster individual job postings (SearXNG find + FireCrawl full text)." }),
  boardSource({ id: "ziprecruiter", name: "ZipRecruiter", queryScope: "ziprecruiter.com/c", urlMatch: /ziprecruiter\.com\/c\/[^/]+\/Job\//i, description: "ZipRecruiter individual job postings (SearXNG find + FireCrawl full text)." }),
  boardSource({ id: "googlejobs", name: "Google Jobs", queryScope: "", urlMatch: /(greenhouse\.io\/|lever\.co\/|ashbyhq\.com\/|myworkdayjobs\.com\/|linkedin\.com\/jobs\/view\/|dice\.com\/job-detail\/|ziprecruiter\.com\/c\/[^/]+\/Job\/|monster\.com\/job-openings\/)/i, description: "Broad Google-style search for real postings across boards and ATSs (SearXNG + FireCrawl)." }),
];
