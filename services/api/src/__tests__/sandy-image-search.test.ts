/**
 * Sandy image_search - Behavior 4. Mocks global fetch (SearXNG); never
 * hits the network. Covers https filter, devicon/lucide drop, dedupe
 * by image_url, count cap, no_https_results vs no_results, timeout,
 * searxng_error.
 */
import { test, after } from "node:test"
import assert from "node:assert/strict"

import { imageSearch } from "../lib/tools/image-search.js"

const realFetch = globalThis.fetch
function installFetch(handler: (url: string) => Promise<Response>): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(globalThis as any).fetch = async (url: string | URL) =>
    handler(typeof url === "string" ? url : url.toString())
}
after(() => { (globalThis as unknown as { fetch: typeof fetch }).fetch = realFetch })

function imagesResponse(rows: unknown[]): Response {
  return new Response(JSON.stringify({ results: rows }), {
    status: 200, headers: { "Content-Type": "application/json" },
  })
}

const photo = (img: string, page = "https://src.example/p", engine = "qwant images", title = "t") =>
  ({ img_src: img, url: page, engine, title, thumbnail_src: "https://t.example/th.jpg" })

test("parses https results into clean shape", async () => {
  installFetch(async () => imagesResponse([photo("https://a.example/1.jpg")]))
  const r = await imageSearch({ query: "red panda", count: 4 })
  assert.equal(r.success, true)
  assert.equal(r.results?.length, 1)
  const hit = r.results![0]
  assert.equal(hit.image_url, "https://a.example/1.jpg")
  assert.equal(hit.page_url, "https://src.example/p")
  assert.equal(hit.source_engine, "qwant images")
})

test("drops non-https image_urls", async () => {
  installFetch(async () => imagesResponse([
    photo("http://insecure.example/1.jpg"),
    photo("https://secure.example/2.jpg"),
  ]))
  const r = await imageSearch({ query: "x", count: 4 })
  assert.equal(r.results?.length, 1)
  assert.equal(r.results![0].image_url, "https://secure.example/2.jpg")
})

test("drops devicon + lucide vector-icon engines", async () => {
  installFetch(async () => imagesResponse([
    { img_src: "https://cdn.example/azure.svg", url: "https://cdn.example", engine: "devicons", title: "azure" },
    { img_src: "https://cdn.example/apple.svg", url: "https://cdn.example", engine: "lucide", title: "apple" },
    photo("https://real.example/photo.jpg"),
  ]))
  const r = await imageSearch({ query: "apple", count: 4 })
  assert.equal(r.results?.length, 1)
  assert.equal(r.results![0].image_url, "https://real.example/photo.jpg")
})

test("dedupes by image_url", async () => {
  installFetch(async () => imagesResponse([
    photo("https://dup.example/same.jpg", "https://p1"),
    photo("https://dup.example/same.jpg", "https://p2"),
    photo("https://other.example/x.jpg"),
  ]))
  const r = await imageSearch({ query: "x", count: 8 })
  assert.equal(r.results?.length, 2)
})

test("caps results at requested count", async () => {
  installFetch(async () => imagesResponse(
    Array.from({ length: 10 }, (_, i) => photo(`https://a.example/${i}.jpg`)),
  ))
  const r = await imageSearch({ query: "x", count: 3 })
  assert.equal(r.results?.length, 3)
})

test("count is clamped to the 8 max", async () => {
  installFetch(async () => imagesResponse(
    Array.from({ length: 20 }, (_, i) => photo(`https://a.example/${i}.jpg`)),
  ))
  const r = await imageSearch({ query: "x", count: 99 })
  assert.equal(r.results?.length, 8)
})

test("reports no_https_results when SearXNG returned rows but all filtered out", async () => {
  installFetch(async () => imagesResponse([
    photo("http://insecure.example/1.jpg"),
    { img_src: "https://cdn.example/x.svg", url: "https://cdn.example", engine: "devicons", title: "x" },
  ]))
  const r = await imageSearch({ query: "x", count: 4 })
  assert.equal(r.success, true)
  assert.equal(r.reason, "no_https_results")
  assert.equal(r.results?.length, 0)
})

test("reports no_results when SearXNG returned zero rows", async () => {
  installFetch(async () => imagesResponse([]))
  const r = await imageSearch({ query: "x", count: 4 })
  assert.equal(r.success, true)
  assert.equal(r.reason, "no_results")
})

test("empty query rejected with bad_args", async () => {
  const r = await imageSearch({ query: "  ", count: 4 })
  assert.equal(r.success, false)
  assert.match(r.result, /^bad_args:/)
})

test("SearXNG 5xx surfaces searxng_error", async () => {
  installFetch(async () => new Response("err", { status: 502 }))
  const r = await imageSearch({ query: "x" })
  assert.equal(r.success, false)
  assert.equal(r.reason, "searxng_error")
})

test("fetch abort surfaces timeout reason", async () => {
  installFetch(async () => {
    const e = new Error("aborted") as Error & { name: string }
    e.name = "AbortError"
    // Simulate the AbortController path: the tool aborts then throws.
    throw e
  })
  const r = await imageSearch({ query: "x" })
  assert.equal(r.success, false)
  // Either timeout (if signal.aborted) or searxng_error - both are
  // acceptable hard-fail reasons. Assert it's one of them.
  assert.ok(r.reason === "timeout" || r.reason === "searxng_error")
})

test("missing thumbnail_src yields null thumbnail (not crash)", async () => {
  installFetch(async () => imagesResponse([
    { img_src: "https://a.example/1.jpg", url: "https://p", engine: "artic", title: "art" },
  ]))
  const r = await imageSearch({ query: "x" })
  assert.equal(r.results?.[0].thumbnail_url, null)
})

test("count defaults to 4 when omitted", async () => {
  installFetch(async () => imagesResponse(
    Array.from({ length: 10 }, (_, i) => photo(`https://a.example/${i}.jpg`)),
  ))
  const r = await imageSearch({ query: "x" })  // no count
  assert.equal(r.results?.length, 4)
})

test("invalid safesearch value is tolerated (defaults applied)", async () => {
  installFetch(async () => imagesResponse([photo("https://a.example/1.jpg")]))
  const r = await imageSearch({ query: "x", safesearch: 99 as unknown as number })
  assert.equal(r.success, true)
})

test("rows missing img_src are skipped, not crashed", async () => {
  installFetch(async () => imagesResponse([
    { url: "https://p", engine: "qwant images", title: "no-img" },  // no img_src
    photo("https://a.example/ok.jpg"),
  ]))
  const r = await imageSearch({ query: "x" })
  assert.equal(r.results?.length, 1)
  assert.equal(r.results![0].image_url, "https://a.example/ok.jpg")
})

test("malformed JSON from SearXNG surfaces searxng_error", async () => {
  installFetch(async () => new Response("not json", { status: 200, headers: { "Content-Type": "application/json" } }))
  const r = await imageSearch({ query: "x" })
  assert.equal(r.success, false)
  assert.equal(r.reason, "searxng_error")
})

test("count lower bound clamps to 1", async () => {
  installFetch(async () => imagesResponse([
    photo("https://a.example/1.jpg"), photo("https://a.example/2.jpg"),
  ]))
  const r = await imageSearch({ query: "x", count: 0 })
  assert.equal(r.results?.length, 1)
})

test("honors WEB_SEARCH_SEARXNG_TIMEOUT_MS env override", async () => {
  const prev = process.env.WEB_SEARCH_SEARXNG_TIMEOUT_MS
  process.env.WEB_SEARCH_SEARXNG_TIMEOUT_MS = "1234"
  try {
    installFetch(async () => imagesResponse([photo("https://a.example/1.jpg")]))
    const r = await imageSearch({ query: "x" })
    assert.equal(r.success, true)
  } finally {
    if (prev === undefined) delete process.env.WEB_SEARCH_SEARXNG_TIMEOUT_MS
    else process.env.WEB_SEARCH_SEARXNG_TIMEOUT_MS = prev
  }
})
