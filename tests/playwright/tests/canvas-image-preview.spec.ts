/**
 * Regression: a generated image artifact (created by image_generate, which has
 * NO project and a workspace-relative file_path) must be served by
 * /v1/artifacts/:id/serve so the Canvas <img> can preview it. The bug returned
 * 404 "Artifact's project has no folder" for every such artifact.
 *
 * Runs in the authenticated browser so it also exercises cookie auth + the CSP
 * (img-src 'self') that the canvas preview relies on. Discovers an image
 * artifact dynamically (no hardcoded id); skips only if the instance has none.
 */
import { test, expect } from "@playwright/test";

if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}

test("canvas image artifact serves a real image (not a 404)", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  const probe = await page.evaluate(async () => {
    const token = localStorage.getItem("sandcastles_token");
    const headers: Record<string, string> = token ? { Authorization: "Bearer " + token } : {};
    const convRes = await fetch("/v1/conversations?limit=200", { headers, credentials: "include" });
    const convs = (await convRes.json()).conversations ?? [];
    for (const c of convs) {
      const aRes = await fetch(`/v1/conversations/${c.id}/artifacts`, { headers, credentials: "include" });
      if (!aRes.ok) continue;
      const body = await aRes.json();
      const arts = Array.isArray(body) ? body : body.artifacts ?? [];
      const img = arts.find((a: { renderer_type?: string }) => a.renderer_type === "image");
      if (img) {
        const r = await fetch(`/v1/artifacts/${img.id}/serve`, { headers, credentials: "include" });
        const blob = await r.blob();
        return { found: true, id: img.id, status: r.status, type: r.headers.get("content-type"), size: blob.size };
      }
    }
    return { found: false };
  });

  test.skip(!probe.found, "no image artifacts in this instance to exercise");
  expect(probe.status, "serve must not 404").toBe(200);
  expect(probe.type ?? "").toContain("image/");
  expect(probe.size).toBeGreaterThan(1000);
});
