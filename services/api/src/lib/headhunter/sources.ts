/**
 * Job-board source scrapers. Every source here is a public, no-auth JSON API
 * reachable from the API container, so the pipeline needs no API keys and no
 * OAuth. Each scraper is defensive: a failure returns [] and is logged, never
 * throwing, so one dead source can't crash a run.
 */
import { logEvent } from "../observability/logger.js";
import { companySources } from "./companies.js";
import { fetchRss } from "./rss.js";
import { boardSearchSources } from "./board-search.js";
import type { JobSource, RawJob } from "./types.js";

const BOARDS = "Remote job boards";

const UA = "SandCastles-Headhunter/1.0 (+https://sandcastles.local)";
const FETCH_TIMEOUT_MS = 20_000;

async function getJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function stripHtml(s: string): string {
  return String(s || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** True if the job's title/description matches any search query term. Empty
 *  queries match everything. */
function matchesQueries(text: string, queries: string[]): boolean {
  if (queries.length === 0) return true;
  const hay = text.toLowerCase();
  return queries.some((q) => {
    const terms = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    // A query matches if the majority of its significant words appear.
    if (terms.length === 0) return hay.includes(q.toLowerCase());
    const hits = terms.filter((w) => hay.includes(w)).length;
    return hits >= Math.ceil(terms.length / 2);
  });
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : parseInt(String(v ?? "").replace(/[^0-9]/g, ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ─── RemoteOK ────────────────────────────────────────────────────────────────
const remoteok: JobSource = {
  id: "remoteok",
  name: "RemoteOK",
  kind: "json",
  category: BOARDS,
  description: "Remote-first tech job board (remoteok.com public API).",
  async fetch(queries) {
    const data = (await getJson("https://remoteok.com/api")) as Array<Record<string, unknown>>;
    const out: RawJob[] = [];
    for (const j of data) {
      if (!j || !j.id || !j.position) continue; // first element is a legal notice
      const title = String(j.position);
      const description = stripHtml(String(j.description || ""));
      if (!matchesQueries(`${title} ${description}`, queries)) continue;
      out.push({
        source: "remoteok",
        external_id: String(j.id),
        url: String(j.url || `https://remoteok.com/l/${j.id}`),
        title,
        company: String(j.company || ""),
        location: String(j.location || "Remote"),
        remote: true,
        salary: j.salary_min ? `$${num(j.salary_min)} - $${num(j.salary_max)}` : null,
        salary_min: num(j.salary_min),
        salary_max: num(j.salary_max),
        description,
        posted_at: j.date ? String(j.date) : null,
      });
    }
    return out;
  },
};

// ─── Remotive ────────────────────────────────────────────────────────────────
const remotive: JobSource = {
  id: "remotive",
  name: "Remotive",
  kind: "json",
  category: BOARDS,
  description: "Curated remote jobs (remotive.com API), searched per query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    const searches = queries.length ? queries : [""];
    for (const q of searches.slice(0, 6)) {
      try {
        const data = (await getJson(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(q)}&limit=50`)) as {
          jobs?: Array<Record<string, unknown>>;
        };
        for (const j of data.jobs || []) {
          out.push({
            source: "remotive",
            external_id: String(j.id ?? ""),
            url: String(j.url || ""),
            title: String(j.title || ""),
            company: String(j.company_name || ""),
            location: String(j.candidate_required_location || "Remote"),
            remote: true,
            salary: j.salary ? String(j.salary) : null,
            salary_min: null,
            salary_max: null,
            description: stripHtml(String(j.description || "")),
            posted_at: j.publication_date ? String(j.publication_date) : null,
          });
        }
      } catch (e) {
        logEvent("warn", "headhunter", `remotive query "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  },
};

// ─── Arbeitnow ───────────────────────────────────────────────────────────────
const arbeitnow: JobSource = {
  id: "arbeitnow",
  name: "Arbeitnow",
  kind: "json",
  category: BOARDS,
  description: "Global job board (arbeitnow.com API); recent postings filtered by query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    for (let page = 1; page <= 3; page++) {
      try {
        const data = (await getJson(`https://www.arbeitnow.com/api/job-board-api?page=${page}`)) as {
          data?: Array<Record<string, unknown>>;
        };
        for (const j of data.data || []) {
          const title = String(j.title || "");
          const description = stripHtml(String(j.description || ""));
          if (!matchesQueries(`${title} ${description}`, queries)) continue;
          out.push({
            source: "arbeitnow",
            external_id: String(j.slug || ""),
            url: String(j.url || ""),
            title,
            company: String(j.company_name || ""),
            location: String(j.location || ""),
            remote: j.remote === true,
            salary: null,
            salary_min: null,
            salary_max: null,
            description,
            posted_at: j.created_at ? new Date(Number(j.created_at) * 1000).toISOString() : null,
          });
        }
      } catch (e) {
        logEvent("warn", "headhunter", `arbeitnow page ${page} failed: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
    return out;
  },
};

// ─── Jobicy ──────────────────────────────────────────────────────────────────
const jobicy: JobSource = {
  id: "jobicy",
  name: "Jobicy",
  kind: "json",
  category: BOARDS,
  description: "Remote jobs (jobicy.com API v2), searched per query tag.",
  async fetch(queries) {
    const out: RawJob[] = [];
    const searches = queries.length ? queries : [""];
    for (const q of searches.slice(0, 6)) {
      try {
        const data = (await getJson(`https://jobicy.com/api/v2/remote-jobs?count=40&tag=${encodeURIComponent(q)}`)) as {
          jobs?: Array<Record<string, unknown>>;
        };
        for (const j of data.jobs || []) {
          out.push({
            source: "jobicy",
            external_id: String(j.id ?? ""),
            url: String(j.url || ""),
            title: String(j.jobTitle || ""),
            company: String(j.companyName || ""),
            location: String(j.jobGeo || "Remote"),
            remote: true,
            salary: j.annualSalaryMin ? `$${num(j.annualSalaryMin)} - $${num(j.annualSalaryMax)}` : null,
            salary_min: num(j.annualSalaryMin),
            salary_max: num(j.annualSalaryMax),
            description: stripHtml(String(j.jobDescription || j.jobExcerpt || "")),
            posted_at: j.pubDate ? String(j.pubDate) : null,
          });
        }
      } catch (e) {
        logEvent("warn", "headhunter", `jobicy query "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  },
};

// ─── The Muse ────────────────────────────────────────────────────────────────
const themuse: JobSource = {
  id: "themuse",
  name: "The Muse",
  kind: "json",
  category: BOARDS,
  description: "The Muse public jobs API; recent tech postings filtered by query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    for (let page = 1; page <= 3; page++) {
      try {
        const data = (await getJson(
          `https://www.themuse.com/api/public/jobs?category=Data%20Science&category=Software%20Engineering&category=Engineering&page=${page}`,
        )) as { results?: Array<Record<string, unknown>> };
        for (const j of data.results || []) {
          const title = String(j.name || "");
          const description = stripHtml(String(j.contents || ""));
          if (!matchesQueries(`${title} ${description}`, queries)) continue;
          const company = (j.company as { name?: string })?.name || "";
          const locs = (j.locations as Array<{ name?: string }>) || [];
          const location = locs.map((l) => l.name).filter(Boolean).join(", ") || "Flexible";
          out.push({
            source: "themuse",
            external_id: String(j.id ?? ""),
            url: String((j.refs as { landing_page?: string })?.landing_page || ""),
            title,
            company,
            location,
            remote: /remote/i.test(location),
            salary: null,
            salary_min: null,
            salary_max: null,
            description,
            posted_at: j.publication_date ? String(j.publication_date) : null,
          });
        }
      } catch (e) {
        logEvent("warn", "headhunter", `themuse page ${page} failed: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
    return out;
  },
};

// ─── Hacker News "Who is hiring?" ────────────────────────────────────────────
const hnhiring: JobSource = {
  id: "hnhiring",
  name: "HN Who's Hiring",
  kind: "json",
  category: BOARDS,
  description: "Latest 'Ask HN: Who is hiring?' thread (Algolia API); top-level comments as postings.",
  async fetch(queries) {
    const out: RawJob[] = [];
    try {
      const search = (await getJson(
        "https://hn.algolia.com/api/v1/search_by_date?query=Ask%20HN%20Who%20is%20hiring&tags=story&hitsPerPage=3",
      )) as { hits?: Array<{ objectID?: string; title?: string }> };
      const story = (search.hits || []).find((h) => /who is hiring/i.test(h.title || ""));
      if (!story?.objectID) return out;
      const item = (await getJson(`https://hn.algolia.com/api/v1/items/${story.objectID}`)) as {
        children?: Array<{ id?: number; text?: string; author?: string }>;
      };
      for (const c of item.children || []) {
        if (!c.text) continue;
        const text = stripHtml(c.text);
        if (text.length < 40) continue;
        if (!matchesQueries(text, queries)) continue;
        // First line is usually "Company | Role | Location | Remote | ...".
        const firstLine = text.split(/[.|\n]/)[0].trim();
        const parts = firstLine.split("|").map((p) => p.trim());
        const urlMatch = c.text.match(/href="([^"]+)"/);
        out.push({
          source: "hnhiring",
          external_id: String(c.id ?? ""),
          url: urlMatch ? urlMatch[1] : `https://news.ycombinator.com/item?id=${c.id}`,
          title: parts[1] || parts[0] || "See posting",
          company: parts[0] || "HN poster",
          location: parts.find((p) => /remote|onsite|hybrid|,|\bUS\b|USA/i.test(p)) || "See posting",
          remote: /remote/i.test(text),
          salary: (text.match(/\$[0-9]{2,3}[kK][^.]{0,12}/) || [])[0] || null,
          salary_min: null,
          salary_max: null,
          description: text.slice(0, 4000),
          posted_at: null,
        });
      }
    } catch (e) {
      logEvent("warn", "headhunter", `hnhiring failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return out;
  },
};

// ─── We Work Remotely (RSS) ──────────────────────────────────────────────────
const weworkremotely: JobSource = {
  id: "weworkremotely",
  name: "We Work Remotely",
  kind: "rss",
  category: BOARDS,
  description: "We Work Remotely - one of the largest remote-work communities (weworkremotely.com RSS feed), filtered by query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    try {
      const items = await fetchRss("https://weworkremotely.com/remote-jobs.rss");
      for (const it of items) {
        // WWR titles are "Company: Role"; split on the first colon.
        const idx = it.title.indexOf(":");
        const company = idx > 0 ? it.title.slice(0, idx).trim() : "";
        const title = (idx > 0 ? it.title.slice(idx + 1) : it.title).trim();
        const description = stripHtml(it.description);
        if (!matchesQueries(`${it.title} ${description}`, queries)) continue;
        const d = it.pubDate ? new Date(it.pubDate) : null;
        out.push({
          source: "weworkremotely",
          external_id: it.guid,
          url: it.link,
          title: title || it.title,
          company,
          location: it.region || "Remote",
          remote: true,
          salary: null,
          salary_min: null,
          salary_max: null,
          description,
          posted_at: d && !Number.isNaN(d.getTime()) ? d.toISOString() : null,
        });
      }
    } catch (e) {
      logEvent("warn", "headhunter", `weworkremotely failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return out;
  },
};

// ─── Himalayas ───────────────────────────────────────────────────────────────
const himalayas: JobSource = {
  id: "himalayas",
  name: "Himalayas",
  kind: "json",
  category: BOARDS,
  description: "Remote-first job board (himalayas.app public API); recent postings filtered by query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    for (let offset = 0; offset < 150; offset += 50) {
      try {
        const data = (await getJson(`https://himalayas.app/jobs/api?limit=50&offset=${offset}`)) as {
          jobs?: Array<Record<string, unknown>>;
        };
        const jobs = data.jobs || [];
        if (!jobs.length) break;
        for (const j of jobs) {
          const title = String(j.title || "");
          const description = stripHtml(String(j.description || j.excerpt || ""));
          if (!matchesQueries(`${title} ${description}`, queries)) continue;
          const locs = (j.locationRestrictions as string[]) || [];
          out.push({
            source: "himalayas",
            external_id: String(j.guid || j.applicationLink || ""),
            url: String(j.applicationLink || j.guid || ""),
            title,
            company: String(j.companyName || ""),
            location: locs.length ? locs.join(", ") : "Remote",
            remote: true,
            salary: j.minSalary ? `$${num(j.minSalary)} - $${num(j.maxSalary)}` : null,
            salary_min: num(j.minSalary),
            salary_max: num(j.maxSalary),
            description,
            posted_at: j.pubDate ? new Date(Number(j.pubDate) * 1000).toISOString() : null,
          });
        }
        if (jobs.length < 50) break;
      } catch (e) {
        logEvent("warn", "headhunter", `himalayas offset ${offset} failed: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
    }
    return out;
  },
};

// ─── Working Nomads ──────────────────────────────────────────────────────────
const workingnomads: JobSource = {
  id: "workingnomads",
  name: "Working Nomads",
  kind: "json",
  category: BOARDS,
  description: "Curated remote jobs (workingnomads.com API), filtered by query.",
  async fetch(queries) {
    const out: RawJob[] = [];
    try {
      const data = (await getJson("https://www.workingnomads.com/api/exposed_jobs/")) as Array<Record<string, unknown>>;
      for (const j of Array.isArray(data) ? data : []) {
        const title = String(j.title || "");
        const tags = String(j.tags || "");
        const description = stripHtml(String(j.description || ""));
        if (!matchesQueries(`${title} ${tags} ${description}`, queries)) continue;
        out.push({
          source: "workingnomads",
          external_id: String(j.url || ""),
          url: String(j.url || ""),
          title,
          company: String(j.company_name || ""),
          location: String(j.location || "Remote"),
          remote: true,
          salary: null,
          salary_min: null,
          salary_max: null,
          description,
          posted_at: j.pub_date ? String(j.pub_date) : null,
        });
      }
    } catch (e) {
      logEvent("warn", "headhunter", `workingnomads failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return out;
  },
};

// ─── USAJobs (official U.S. federal government jobs) ─────────────────────────
// The one keyed source: data.usajobs.gov requires a free API key + a registered
// email (sent as the User-Agent). Set USAJOBS_API_KEY and USAJOBS_EMAIL to
// activate it; without them the source is listed but skips gracefully.
const USAJOBS_KEY = (process.env.USAJOBS_API_KEY || "").trim();
const USAJOBS_EMAIL = (process.env.USAJOBS_EMAIL || "").trim();
const usajobsActive = Boolean(USAJOBS_KEY && USAJOBS_EMAIL);
const usajobs: JobSource = {
  id: "usajobs",
  name: "USAJobs (federal)",
  kind: "gov",
  category: "Government",
  requiresKey: true,
  active: usajobsActive,
  description:
    "Official U.S. federal government jobs (data.usajobs.gov). Requires a free API key - set USAJOBS_API_KEY and USAJOBS_EMAIL to enable.",
  async fetch(queries) {
    if (!usajobsActive) {
      logEvent("info", "headhunter", "usajobs skipped (USAJOBS_API_KEY/USAJOBS_EMAIL not set)");
      return [];
    }
    const out: RawJob[] = [];
    const searches = queries.length ? queries : ["software engineer"];
    for (const q of searches.slice(0, 6)) {
      try {
        const data = (await getJson(
          `https://data.usajobs.gov/api/search?Keyword=${encodeURIComponent(q)}&ResultsPerPage=25`,
          { "User-Agent": USAJOBS_EMAIL, "Authorization-Key": USAJOBS_KEY },
        )) as { SearchResult?: { SearchResultItems?: Array<{ MatchedObjectDescriptor?: Record<string, unknown> }> } };
        for (const item of data.SearchResult?.SearchResultItems || []) {
          const d = item.MatchedObjectDescriptor || {};
          const rem = ((d.PositionRemuneration as Array<Record<string, unknown>>) || [])[0] || {};
          const details = (d.UserArea as { Details?: { JobSummary?: string } })?.Details || {};
          const loc = String(d.PositionLocationDisplay || "");
          out.push({
            source: "usajobs",
            external_id: String(d.PositionID || ""),
            url: String(d.PositionURI || (d.ApplyURI as string[])?.[0] || ""),
            title: String(d.PositionTitle || ""),
            company: String(d.OrganizationName || d.DepartmentName || "U.S. Government"),
            location: loc,
            remote: /remote|telework/i.test(`${loc} ${d.PositionTitle || ""}`),
            salary: rem.MinimumRange ? `$${num(rem.MinimumRange)} - $${num(rem.MaximumRange)}` : null,
            salary_min: num(rem.MinimumRange),
            salary_max: num(rem.MaximumRange),
            description: stripHtml(String(details.JobSummary || d.QualificationSummary || "")),
            posted_at: d.PublicationStartDate ? String(d.PublicationStartDate) : null,
          });
        }
      } catch (e) {
        logEvent("warn", "headhunter", `usajobs "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  },
};

/** Aggregate job boards + government, then one source per company career page. */
export const ALL_SOURCES: JobSource[] = [
  remoteok,
  remotive,
  arbeitnow,
  jobicy,
  themuse,
  hnhiring,
  weworkremotely,
  himalayas,
  workingnomads,
  usajobs,
  ...boardSearchSources,
  ...companySources,
];

export function sourcesById(ids: string[]): JobSource[] {
  const set = new Set(ids);
  return ALL_SOURCES.filter((s) => set.has(s.id));
}

/** Every no-auth source id (i.e. everything except key-gated sources). Used to
 *  enable the full set by default. */
export const DEFAULT_SOURCE_IDS = ALL_SOURCES.filter((s) => !s.requiresKey).map((s) => s.id);

/** Public source catalog for the UI. Exposes the scraping-tool `kind`, the
 *  grouping `category`, and (for key-gated sources) whether they're currently
 *  active - so the UI can show exactly what is (and isn't) being scraped. */
export const SOURCE_CATALOG = ALL_SOURCES.map((s) => ({
  id: s.id,
  name: s.name,
  description: s.description,
  kind: s.kind,
  category: s.category,
  requiresKey: Boolean(s.requiresKey),
  active: s.requiresKey ? Boolean(s.active) : true,
}));
