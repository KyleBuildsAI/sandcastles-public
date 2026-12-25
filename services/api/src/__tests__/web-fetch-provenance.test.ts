/**
 * v1.4.0 Phase D.2 - web_fetch input provenance tests.
 *
 * Locks the contract that every URL fed to webFetch must carry a
 * valid `source` field. URLs without one are rejected at the wrapper
 * before any HTTP work - no DNS lookup, no fetch, no network.
 *
 * Pure tests on the wrapper boundary. The provenance check fires
 * before SSRF validation, so missing source returns a clear error
 * regardless of whether the URL is even valid.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { webFetch } from "../lib/tools/web-fetch.js";

test("missing source field is rejected before network", async () => {
  const r = await webFetch({ url: "https://example.com/" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /a valid 'source' field is required/);
});

test("invalid source string is rejected before network", async () => {
  const r = await webFetch({ url: "https://example.com/", source: "model_memory" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /a valid 'source' field is required/);
  assert.match(r.error ?? "", /search_result, user_provided, allowlist, sitemap_discovered/);
});

test("source: 'search_result' passes provenance check (URL validation may fail downstream)", async () => {
  // Use an obviously-blocked URL so we can tell provenance passed
  // without making a real network call. SSRF block kicks in next.
  const r = await webFetch({ url: "http://localhost/", source: "search_result" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  // The error should NOT be the provenance error - it should be the
  // SSRF/host validation error from validateFetchUrl.
  assert.doesNotMatch(r.error ?? "", /'source' field is required/);
});

test("source: 'user_provided' passes provenance check", async () => {
  const r = await webFetch({ url: "http://localhost/", source: "user_provided" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error ?? "", /'source' field is required/);
});

test("source: 'allowlist' passes provenance check", async () => {
  const r = await webFetch({ url: "http://localhost/", source: "allowlist" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error ?? "", /'source' field is required/);
});

test("source: 'sitemap_discovered' passes provenance check", async () => {
  const r = await webFetch({ url: "http://localhost/", source: "sitemap_discovered" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error ?? "", /'source' field is required/);
});

test("empty string source is rejected", async () => {
  const r = await webFetch({ url: "https://example.com/", source: "" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /'source' field is required/);
});

test("uppercase source variant is rejected (exact match required)", async () => {
  const r = await webFetch({ url: "https://example.com/", source: "USER_PROVIDED" } as Parameters<typeof webFetch>[0]);
  assert.equal(r.success, false);
  assert.match(r.error ?? "", /'source' field is required/);
});
