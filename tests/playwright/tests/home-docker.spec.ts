/**
 * Home page must show Docker RAM usage and system usage. The Docker number is
 * the real aggregate docker cgroup memory (read via the API's /v1/status/docker),
 * so we assert a byte-formatted value and at least one container row render.
 */
import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const OUT = "screenshots";
if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}
test.beforeAll(async () => { await mkdir(OUT, { recursive: true }); });

test.describe("Home - Docker + system usage", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("renders a System usage section and a Docker RAM panel with a real value", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(800);

    await expect(page.getByRole("heading", { name: "System usage" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Docker", exact: true })).toBeVisible();

    // The Docker "RAM used" card shows a binary byte value (e.g. "519.6 MiB").
    await expect(page.getByText("RAM used")).toBeVisible();
    await expect(page.getByText(/\d+(\.\d+)?\s+(KiB|MiB|GiB)/).first()).toBeVisible();

    // The container inventory lists the known containers (e.g. postgres).
    await expect(page.getByText(/\bpostgres\b/).first()).toBeVisible();

    await page.screenshot({ path: `${OUT}/home-docker-system.png`, fullPage: true });
  });
});
