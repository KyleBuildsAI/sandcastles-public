/**
 * ATS (applicant tracking system) fetchers. AI companies host their career
 * pages on Greenhouse / Lever / Ashby, each of which exposes a public JSON
 * board API (no auth). These normalize a single company's board to RawJob[].
 * Each is defensive: a failure throws to the caller, which logs and returns [].
 */
import type { RawJob } from "./types.js";

const UA = "SandCastles-Headhunter/1.0 (+https://sandcastles.local)";
const TIMEOUT_MS = 15_000;

async function getJson(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

function strip(s: unknown): string {
  return String(s ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, " ").trim();
}

// ─── Greenhouse ─────────────────────────────────────────────────────────────
export async function fetchGreenhouse(company: string, slug: string, sourceId = "aicompanies"): Promise<RawJob[]> {
  const data = (await getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`)) as {
    jobs?: Array<Record<string, unknown>>;
  };
  const out: RawJob[] = [];
  for (const j of data.jobs ?? []) {
    if (!j || !j.id) continue;
    const loc = (j.location as { name?: string })?.name || (j.offices as Array<{ name?: string }>)?.[0]?.name || "";
    const desc = strip(j.content);
    out.push({
      source: sourceId, external_id: `gh:${slug}:${j.id}`,
      url: String(j.absolute_url || ""), title: String(j.title || "").trim(), company,
      location: loc, remote: /remote/i.test(`${loc} ${desc.slice(0, 300)}`),
      salary: null, salary_min: null, salary_max: null, description: desc,
      posted_at: (j.updated_at as string) || (j.first_published as string) || null,
    });
  }
  return out;
}

// ─── Lever ──────────────────────────────────────────────────────────────────
export async function fetchLever(company: string, slug: string, sourceId = "aicompanies"): Promise<RawJob[]> {
  const data = (await getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`)) as Array<Record<string, unknown>>;
  const out: RawJob[] = [];
  for (const j of Array.isArray(data) ? data : []) {
    const cats = (j.categories as { location?: string; allLocations?: string[] }) || {};
    const loc = cats.location || cats.allLocations?.[0] || "";
    out.push({
      source: sourceId, external_id: `lv:${slug}:${j.id}`,
      url: String(j.hostedUrl || j.applyUrl || ""), title: String(j.text || "").trim(), company,
      location: loc, remote: /remote/i.test(`${j.workplaceType || ""} ${loc}`),
      salary: null, salary_min: null, salary_max: null,
      description: strip(j.descriptionPlain || j.description),
      posted_at: j.createdAt ? new Date(Number(j.createdAt)).toISOString() : null,
    });
  }
  return out;
}

// ─── Ashby ──────────────────────────────────────────────────────────────────
export async function fetchAshby(company: string, slug: string, sourceId = "aicompanies"): Promise<RawJob[]> {
  const data = (await getJson(`https://api.ashbyhq.com/posting-api/job-board/${slug}`)) as {
    jobs?: Array<Record<string, unknown>>;
  };
  const out: RawJob[] = [];
  for (const j of data.jobs ?? []) {
    if (j.isListed === false) continue;
    const loc = String(j.location || (j.secondaryLocations as Array<{ location?: string }>)?.[0]?.location || "");
    out.push({
      source: sourceId, external_id: `ash:${slug}:${j.id}`,
      url: String(j.jobUrl || j.applyUrl || ""), title: String(j.title || "").trim(), company,
      location: loc, remote: j.isRemote === true || /remote/i.test(`${j.workplaceType || ""} ${loc}`),
      salary: null, salary_min: null, salary_max: null,
      description: strip(j.descriptionPlain || j.descriptionHtml),
      posted_at: (j.publishedAt as string) || null,
    });
  }
  return out;
}
