import { test, expect } from "@playwright/test";

// The Home tab from Home.tsx renders:
//   - 4 health dots (API / PostgreSQL / Redis / LiteLLM)
//   - 3 system gauges (CPU / Memory / Disk) - added in v1.1.1
//   - 4 task count cards (Active / Today / Failed / Total)
//   - Quick Ask box
//   - Active Tasks + Recent Activity panels

test.describe("Home tab", () => {
  test("renders health dots, system metrics, and task counts", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await page.screenshot({ path: "screenshots/home-initial.png", fullPage: true });

    // 4 health dot labels
    for (const name of ["API", "PostgreSQL", "Redis", "LiteLLM"]) {
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }

    // System metrics widget - three gauges, each labeled CPU/Memory/Disk.
    // "Memory" also appears in the sidebar nav, so use .first() to scope to
    // the page-content match (the gauges render before the sidebar in DOM
    // order... actually after, so first() picks the sidebar link - use the
    // main content area instead).
    const main = page.locator("main, [role='main']").first();
    const root = (await main.count()) > 0 ? main : page;
    await expect(root.getByText("CPU", { exact: true }).first()).toBeVisible();
    await expect(root.getByText("Memory", { exact: true }).first()).toBeVisible();
    await expect(root.getByText("Disk", { exact: true }).first()).toBeVisible();

    // 4 task count cards (Active / Today / Failed / Total) - labels are
    // small text under the number
    for (const label of ["Active", "Today", "Failed", "Total"]) {
      await expect(page.getByText(label, { exact: true })).toBeVisible();
    }

    // Wait one full refetch interval (5s) so the CPU sampler can pick up a
    // delta and produce non-zero values, then sanity-check the percentages.
    await page.waitForTimeout(6000);
    await page.screenshot({ path: "screenshots/home-after-refresh.png", fullPage: true });

    // The gauges show their percentage as "N.N%" - read all of them and
    // assert at least one is non-zero (memory will always be non-zero).
    const pctMatches = await page.locator("text=/\\d+(\\.\\d+)?%/").allTextContents();
    expect(pctMatches.length).toBeGreaterThan(0);
    const someNonZero = pctMatches.some((t) => {
      const n = parseFloat(t.replace("%", ""));
      return Number.isFinite(n) && n > 0;
    });
    expect(someNonZero).toBe(true);
  });
});
