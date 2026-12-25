/**
 * image_search - find REAL photographs on the web via SearXNG's
 * `categories=images` endpoint. Companion to web_search (text only)
 * and image_generate (synthesizes a new image). This is the "find me
 * a photo of X" path.
 *
 * Sandy-voice usage (smart model, Phase 1+):
 *   1. Model calls image_search({query, count?, safesearch?}).
 *   2. We hit SearXNG (same endpoint as web_search) with category=images.
 *   3. Filter to https-only image_urls (sandboxed iframe blocks
 *      mixed-content http:// refs).
 *   4. Dedupe by image_url.
 *   5. Return up to `count` results so the model can pick one OR
 *      assemble a small gallery via emit_visual({format:"html"}).
 *
 * Stateless. No frozen-snapshot guard, no Brave fallback (web_search's
 * Brave fallback is text-only; Brave's image API requires a separate
 * subscription tier we don't have). On SearXNG failure, the tool
 * returns success:false with a specific error so the model can fall
 * back to image_generate.
 */

export interface ImageSearchInput {
  query: string
  count?: number
  safesearch?: number
}

export interface ImageHit {
  title: string
  page_url: string
  image_url: string
  thumbnail_url: string | null
  source_engine: string
}

export interface ImageSearchOutput {
  success: boolean
  result: string                // LLM-readable summary the tool loop sees
  error?: string
  results?: ImageHit[]
  reason?: string               // "no_https_results" | "no_results" | "timeout" | "searxng_error"
}

const DEFAULT_COUNT = 4
const MAX_COUNT = 8

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}
function timeoutMs(): number {
  return intEnv("WEB_SEARCH_SEARXNG_TIMEOUT_MS", 5000)
}

const SEARXNG_URL = (process.env.SEARXNG_URL ?? "http://sandcastles-searxng:8080").replace(/\/$/, "")

interface SearxngImageRow {
  title?: string
  url?: string
  img_src?: string
  thumbnail_src?: string
  engine?: string
  template?: string
  category?: string
}

interface SearxngImagesResponse {
  query?: string
  number_of_results?: number
  results?: SearxngImageRow[]
}

export async function imageSearch(input: ImageSearchInput): Promise<ImageSearchOutput> {
  const query = (input.query ?? "").trim()
  if (!query) {
    return { success: false, result: "bad_args: query is required" }
  }
  const rawCount = typeof input.count === "number" ? input.count : DEFAULT_COUNT
  const count = Math.max(1, Math.min(MAX_COUNT, Math.floor(rawCount)))
  const safesearch = typeof input.safesearch === "number" && [0, 1, 2].includes(input.safesearch)
    ? input.safesearch
    : 1

  const params = new URLSearchParams({
    q: query,
    format: "json",
    categories: "images",
    safesearch: String(safesearch),
  })
  const url = `${SEARXNG_URL}/search?${params.toString()}`

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs())
  let resp: Response
  try {
    resp = await fetch(url, { signal: ctrl.signal })
  } catch (e) {
    clearTimeout(timer)
    const msg = e instanceof Error ? e.message : String(e)
    if (ctrl.signal.aborted) {
      return { success: false, result: `timeout: SearXNG image search exceeded ${timeoutMs()}ms`, reason: "timeout" }
    }
    return { success: false, result: `searxng_error: ${msg}`, reason: "searxng_error" }
  } finally {
    clearTimeout(timer)
  }
  if (!resp.ok) {
    return { success: false, result: `searxng_error: HTTP ${resp.status}`, reason: "searxng_error" }
  }
  let data: SearxngImagesResponse
  try {
    data = await resp.json() as SearxngImagesResponse
  } catch (e) {
    return { success: false, result: `searxng_error: bad JSON (${e instanceof Error ? e.message : String(e)})`, reason: "searxng_error" }
  }
  const rows = Array.isArray(data.results) ? data.results : []

  // Filter + map. Mandatory: img_src present, https, deduped on
  // canonical image_url. Soft-rejected: SVG icons from devicons /
  // lucide (developer-icon engines) - those are vector logos, not
  // photographs, and operator queries like "a photo of X" never
  // want them.
  const ICON_ENGINES = new Set(["devicons", "lucide"])
  const seen = new Set<string>()
  const hits: ImageHit[] = []
  for (const r of rows) {
    const img = r.img_src ?? ""
    const page = r.url ?? ""
    if (!img || !img.startsWith("https://")) continue
    if (ICON_ENGINES.has(r.engine ?? "")) continue
    if (seen.has(img)) continue
    seen.add(img)
    // Thumbnail is optional; some engines (artic, devicons) omit it.
    const thumb = (r.thumbnail_src ?? "").startsWith("https://") ? (r.thumbnail_src as string) : null
    hits.push({
      title: r.title ?? "",
      page_url: page,
      image_url: img,
      thumbnail_url: thumb,
      source_engine: r.engine ?? "searxng",
    })
    if (hits.length >= count) break
  }

  if (hits.length === 0) {
    // Two distinct empties - "SearXNG returned 0 results at all" vs
    // "SearXNG returned results but everything was http:// or icons".
    // The model can react differently (rephrase query vs fall back to
    // image_generate).
    if (rows.length === 0) {
      return { success: true, result: "no_results: SearXNG returned 0 image hits - try rephrasing the query", results: [], reason: "no_results" }
    }
    return {
      success: true,
      result: `no_https_results: ${rows.length} hits returned but none had an https image_url (or all were vector-icon engines). Consider image_generate for a custom image.`,
      results: [],
      reason: "no_https_results",
    }
  }

  // Summary for the LLM: numbered list with title + source page.
  const summary = hits
    .map((h, i) => `${i + 1}. ${h.title || "(untitled)"} - ${h.image_url} (source: ${h.page_url})`)
    .join("\n")
  return {
    success: true,
    result: `${hits.length} image result(s) (https-only, deduped):\n${summary}`,
    results: hits,
  }
}
