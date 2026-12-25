/**
 * FireCrawl client for Headhunter: search + scrape, with key redundancy.
 *
 * FireCrawl (firecrawl.dev) renders and scrapes pages that block plain fetch,
 * so it is how we reach Indeed (search alone returns nothing) and how we pull a
 * posting's FULL description instead of a search snippet. Two keys are supported
 * (FIRECRAWL_API_KEY + FIRECRAWL_API_KEY_BACKUP): on an auth/quota/rate/5xx error
 * or timeout with the first key, the request retries with the next. If no key is
 * configured every function no-ops (returns [] / null) so the pipeline still runs.
 */
const KEYS = [process.env.FIRECRAWL_API_KEY, process.env.FIRECRAWL_API_KEY_BACKUP]
  .map((k) => (k ?? "").trim())
  .filter((k) => k.length > 0);

const API = "https://api.firecrawl.dev";

export function firecrawlEnabled(): boolean {
  return KEYS.length > 0;
}

// POST helper: walks the key list, moving to the next key on a failure that a
// second key might fix (401/402/429/5xx/timeout). Returns parsed JSON or null.
async function post(path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown> | null> {
  for (const key of KEYS) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (res.status === 401 || res.status === 402 || res.status === 429 || res.status >= 500) continue;
      if (!res.ok) return null;
      return (await res.json()) as Record<string, unknown>;
    } catch {
      continue; // timeout or network error: try the next key
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}

export interface FcSearchRow { title: string; url: string; description: string }

/** Web search via FireCrawl (reaches sites plain search misses, e.g. Indeed). */
export async function firecrawlSearch(query: string, limit = 8): Promise<FcSearchRow[]> {
  const d = await post("/v1/search", { query, limit }, 60_000);
  const rows = d && d.success === true && Array.isArray(d.data) ? (d.data as Array<Record<string, unknown>>) : [];
  return rows
    .map((r) => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      description: String(r.description ?? r.markdown ?? ""),
    }))
    .filter((r) => r.url);
}

/** Scrape one URL to clean markdown (the full posting body). Null on failure. */
export async function firecrawlScrape(url: string, maxChars = 8000): Promise<string | null> {
  const d = await post("/v1/scrape", { url, formats: ["markdown"], onlyMainContent: true }, 60_000);
  const data = d && d.success === true ? (d.data as Record<string, unknown> | undefined) : undefined;
  const md = data && typeof data.markdown === "string" ? data.markdown : "";
  return md ? md.slice(0, maxChars) : null;
}

/** Scrape several URLs with bounded concurrency; returns a url -> markdown map
 *  (only successful scrapes are included). Keeps credit use predictable. */
export async function firecrawlScrapeMany(urls: string[], concurrency = 3): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let i = 0;
  async function worker(): Promise<void> {
    while (i < urls.length) {
      const url = urls[i++];
      const md = await firecrawlScrape(url);
      if (md) out.set(url, md);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()));
  return out;
}
