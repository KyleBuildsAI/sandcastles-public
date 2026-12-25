import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";

const MAX_BYTES = 100 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

// C8: SSRF protection - block internal addresses and container names.
const BLOCKED_RANGES = [
  /^127\./, /^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./,
  /^169\.254\./, /^0\./, /^::1$/, /^fc/, /^fd/, /^fe80/,
];
const BLOCKED_HOSTS = new Set([
  "localhost", "sandcastles-api", "sandcastles-postgres",
  "sandcastles-redis", "sandcastles-litellm", "sandcastles-caddy",
]);

// v1.4.0 Phase D.2 - Input provenance. Every URL fed to web_fetch
// must carry a `source` indicating where it came from. URLs the model
// constructed from memory have no valid source; those calls are
// rejected at this wrapper before the HTTP call. The model's tool
// description states this explicitly; this enforces it regardless of
// what the model does.
//
// Today only `user_provided`, `allowlist`, and `sitemap_discovered`
// can fire in practice. `search_result` is reserved for when
// web_search ships.
const VALID_SOURCES = new Set<string>([
  "search_result",
  "user_provided",
  "allowlist",
  "sitemap_discovered",
]);

interface WebFetchInput {
  url: string;
  /** v1.4.0 D.2 - required. Where the URL came from. */
  source?: string;
  maxBytes?: number;
  format?: "text" | "html" | "json";
}

export async function webFetch(input: WebFetchInput): Promise<{ success: boolean; result: string; error?: string }> {
  const { url, source, format } = input;
  const maxBytes = input.maxBytes ?? MAX_BYTES;

  // Provenance check - first thing, before any URL parsing or DNS work.
  // A missing-or-invalid source is treated as a model misuse error,
  // not a transient failure. The error message tells the model what to
  // do next so the next reasoning block can correct.
  if (!source || !VALID_SOURCES.has(source)) {
    return {
      success: false,
      result: "",
      error:
        `web_fetch refused: a valid 'source' field is required. ` +
        `Got ${JSON.stringify(source)}. ` +
        `Valid values: search_result, user_provided, allowlist, sitemap_discovered. ` +
        `If you don't have a verifiable source for this URL, do not fetch it.`,
    };
  }

  let initialUrl: URL;
  try {
    initialUrl = await validateFetchUrl(url);
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetchWithValidatedRedirects(initialUrl, controller.signal);

      if (!response.ok) {
        return { success: false, result: "", error: `HTTP ${response.status}: ${response.statusText}` };
      }

      const contentType = response.headers.get("content-type") ?? "";
      const rawText = await response.text();

      let result: string;
      const effectiveFormat = format ?? detectFormat(contentType);

      if (effectiveFormat === "json") {
        try {
          const parsed = JSON.parse(rawText);
          result = JSON.stringify(parsed, null, 2);
        } catch {
          // fire-and-forget
          result = rawText;
        }
      } else if (effectiveFormat === "html") {
        result = stripHtml(rawText);
      } else {
        result = rawText;
      }

      if (result.length > maxBytes) {
        result = result.substring(0, maxBytes) + "\n...[truncated]";
      }

      return { success: true, result };
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { success: false, result: "", error: "Request timed out after 30 seconds" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: msg };
  }
}

async function validateFetchUrl(rawUrl: string): Promise<URL> {
  let urlObj: URL;
  try {
    urlObj = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }

  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
    throw new Error("URL must start with http:// or https://");
  }

  const hostname = urlObj.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(hostname)) {
    throw new Error("URL targets internal service");
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname, { all: true });
  } catch (err) {
    throw new Error(`DNS resolution failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (addresses.some(({ address }) => BLOCKED_RANGES.some((re) => re.test(address)))) {
    throw new Error("URL resolves to internal address");
  }

  return urlObj;
}

async function fetchWithValidatedRedirects(initialUrl: URL, signal: AbortSignal): Promise<Response> {
  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await fetch(currentUrl, {
      signal,
      redirect: "manual",
      headers: { "User-Agent": "SandCastles/0.4.0" },
    });

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) {
      return response;
    }
    if (redirects === MAX_REDIRECTS) {
      throw new Error("Too many redirects");
    }

    currentUrl = await validateFetchUrl(new URL(location, currentUrl).toString());
  }

  throw new Error("Too many redirects");
}

function detectFormat(contentType: string): "text" | "html" | "json" {
  if (contentType.includes("application/json")) return "json";
  if (contentType.includes("text/html")) return "html";
  return "text";
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s{2,}/g, " ")
    .replace(/\n\s*\n/g, "\n")
    .trim();
}
