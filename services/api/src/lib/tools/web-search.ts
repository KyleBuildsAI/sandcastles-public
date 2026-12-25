/**
 * v1.4.1 - web_search tool.
 *
 * Two backends with strict-failure fallback:
 *
 *   1. SearXNG (primary) - self-hosted metasearch on the internal
 *      docker network. Aggregates google/bing/duckduckgo/wikipedia/
 *      qwant/mojeek and returns deduplicated results.
 *
 *   2. Brave Search API (fallback) - used ONLY when SearXNG fails
 *      with a network error, 5xx, or timeout. Empty SearXNG results
 *      are NOT a fallback trigger - empty is a real signal sometimes
 *      (the user might be searching for something genuinely unindexed).
 *
 * Both backends normalize to a single shape so the agent never sees
 * the difference. URLs returned carry an implicit "search_result"
 * provenance - the planner prompt explains that web_fetch calls on
 * these URLs should pass `source: "search_result"` (Phase D
 * provenance + Issue 1 schema reach).
 *
 * Stateless. No frozen-snapshot guard.
 */

const DEFAULT_MAX_RESULTS = 10;

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function searxngTimeoutMs(): number {
  return intEnv("WEB_SEARCH_SEARXNG_TIMEOUT_MS", 5000);
}
function braveTimeoutMs(): number {
  return intEnv("WEB_SEARCH_BRAVE_TIMEOUT_MS", 8000);
}
function defaultMaxResults(): number {
  return intEnv("WEB_SEARCH_DEFAULT_MAX_RESULTS", DEFAULT_MAX_RESULTS);
}

const SEARXNG_URL = (process.env.SEARXNG_URL ?? "http://sandcastles-searxng:8080").replace(/\/$/, "");
const BRAVE_API_URL = "https://api.search.brave.com/res/v1/web/search";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source_engine: string;
  /** Always "search_result" - feeds web_fetch's source field. */
  provenance: "search_result";
}

export interface WebSearchInput {
  query: string;
  max_results?: number;
}

export interface WebSearchOutput {
  success: boolean;
  result: string;       // human/LLM-readable summary the runner observes
  error?: string;
  /** Programmatic access for downstream chaining (logs / ad-hoc). */
  results?: SearchResult[];
  backend?: "searxng" | "brave";
}

// ─── SearXNG ──────────────────────────────────────────────────────────

interface SearxngResultRow {
  title?: string;
  url?: string;
  content?: string;
  engine?: string;
}

interface SearxngResponse {
  query?: string;
  number_of_results?: number;
  results?: SearxngResultRow[];
}

/**
 * Errors that signal "fall back to Brave". Empty results are NOT here.
 */
class SearxngFailure extends Error {
  constructor(public reason: "timeout" | "network" | "http_5xx" | "malformed", message: string) {
    super(message);
    this.name = "SearxngFailure";
  }
}

export async function searxngSearch(query: string, maxResults: number): Promise<SearchResult[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), searxngTimeoutMs());
  let response: Response;
  try {
    response = await fetch(
      `${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json`,
      { signal: ctrl.signal, headers: { "Accept": "application/json" } },
    );
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new SearxngFailure("timeout", `SearXNG timed out after ${searxngTimeoutMs()}ms`);
    }
    throw new SearxngFailure("network", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }

  if (response.status >= 500) {
    throw new SearxngFailure("http_5xx", `SearXNG returned HTTP ${response.status}`);
  }
  if (!response.ok) {
    // 4xx is NOT a fallback trigger - it's a malformed query / bad
    // request, not an availability problem. Treat as zero results.
    return [];
  }

  let body: SearxngResponse;
  try {
    body = await response.json() as SearxngResponse;
  } catch (err) {
    throw new SearxngFailure("malformed", `SearXNG returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const rows = (body.results ?? []).slice(0, maxResults);
  return rows
    .filter((r): r is SearxngResultRow & { url: string; title: string } =>
      typeof r.url === "string" && r.url.length > 0 && typeof r.title === "string")
    .map((r) => ({
      title: r.title,
      url: r.url,
      snippet: typeof r.content === "string" ? r.content.slice(0, 400) : "",
      source_engine: r.engine ?? "searxng",
      provenance: "search_result" as const,
    }));
}

// ─── Brave ────────────────────────────────────────────────────────────

interface BraveWebResult {
  title?: string;
  url?: string;
  description?: string;
  meta_url?: { hostname?: string };
}

interface BraveResponse {
  web?: { results?: BraveWebResult[] };
}

class BraveFailure extends Error {
  constructor(public status: number | "timeout" | "network", message: string) {
    super(message);
    this.name = "BraveFailure";
  }
}

export async function braveSearch(query: string, maxResults: number): Promise<SearchResult[]> {
  const apiKey = process.env.BRAVE_API_KEY;
  if (!apiKey || apiKey.length === 0) {
    throw new BraveFailure("network", "BRAVE_API_KEY env var not set; cannot use Brave fallback");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), braveTimeoutMs());
  let response: Response;
  try {
    response = await fetch(
      `${BRAVE_API_URL}?q=${encodeURIComponent(query)}&count=${Math.min(maxResults, 20)}`,
      {
        signal: ctrl.signal,
        headers: {
          "Accept": "application/json",
          "Accept-Encoding": "gzip",
          "X-Subscription-Token": apiKey,
        },
      },
    );
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new BraveFailure("timeout", `Brave timed out after ${braveTimeoutMs()}ms`);
    }
    throw new BraveFailure("network", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    // 401 = bad key, 429 = rate limited. Both are reportable to the
    // operator - Brave is the LAST backend; there's nowhere else to
    // fall back to.
    let detail = `Brave returned HTTP ${response.status}`;
    try {
      const text = await response.text();
      detail = `${detail}: ${text.slice(0, 200)}`;
    } catch { /* ignore */ }
    throw new BraveFailure(response.status, detail);
  }

  let body: BraveResponse;
  try {
    body = await response.json() as BraveResponse;
  } catch (err) {
    throw new BraveFailure("network", `Brave returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const rows = (body.web?.results ?? []).slice(0, maxResults);
  return rows
    .filter((r): r is BraveWebResult & { url: string; title: string } =>
      typeof r.url === "string" && r.url.length > 0 && typeof r.title === "string")
    .map((r) => ({
      title: r.title,
      url: r.url,
      snippet: typeof r.description === "string" ? r.description.slice(0, 400) : "",
      source_engine: r.meta_url?.hostname ?? "brave",
      provenance: "search_result" as const,
    }));
}

// ─── performSearch - strict-failure fallback chain ──────────────────────

/**
 * Try SearXNG first. On SearxngFailure (timeout / network / 5xx /
 * malformed), fall back to Brave. Empty SearXNG results return as
 * empty; we do NOT fall back on empty.
 */
export async function performSearch(
  query: string,
  maxResults: number = defaultMaxResults(),
): Promise<{ results: SearchResult[]; backend: "searxng" | "brave"; fallback_reason?: string }> {
  try {
    const results = await searxngSearch(query, maxResults);
    return { results, backend: "searxng" };
  } catch (err) {
    if (err instanceof SearxngFailure) {
      // Strict fallback: SearXNG is unavailable. Try Brave.
      const fallback_reason = `${err.reason}: ${err.message}`;
      const results = await braveSearch(query, maxResults);
      return { results, backend: "brave", fallback_reason };
    }
    // Unknown error type - surface up.
    throw err;
  }
}

// ─── Tool dispatch shape ────────────────────────────────────────────────

export async function webSearch(input: WebSearchInput): Promise<WebSearchOutput> {
  const { query, max_results } = input;
  if (!query || typeof query !== "string" || query.trim().length === 0) {
    return { success: false, result: "", error: "web_search refused: 'query' must be a non-empty string." };
  }
  const cap = Math.min(Math.max(max_results ?? defaultMaxResults(), 1), 25);

  try {
    const { results, backend, fallback_reason } = await performSearch(query, cap);
    if (results.length === 0) {
      return {
        success: true,
        result: `web_search ${backend} returned 0 results for ${JSON.stringify(query)}.`,
        results: [],
        backend,
      };
    }
    const lines: string[] = [
      `web_search ${backend}${fallback_reason ? ` (fallback: ${fallback_reason})` : ""} returned ${results.length} results:`,
      "",
    ];
    results.forEach((r, i) => {
      lines.push(`${i + 1}. ${r.title}`);
      lines.push(`   ${r.url}`);
      if (r.snippet) lines.push(`   ${r.snippet}`);
      lines.push(`   (engine: ${r.source_engine})`);
    });
    lines.push("");
    lines.push(
      'Note: when calling web_fetch on any URL above, pass source: "search_result".',
    );
    return { success: true, result: lines.join("\n"), results, backend };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: `web_search failed: ${msg}` };
  }
}
