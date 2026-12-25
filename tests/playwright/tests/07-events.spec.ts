import { test, expect } from "@playwright/test";

// /events renders the system event log:
//   - severity dropdown (All / Error / Warn / Info / Debug)
//   - component dropdown populated from /v1/logs/components
//   - search/from/to filters
//   - rows that expand on click to show metadata JSON
//   - "View task →" link when a row has a task_id

test.describe("Event log", () => {
  test("renders, filters by severity, expands a row", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/events");
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1500); // let TanStack Query settle the first fetch
    await page.screenshot({ path: "screenshots/events-initial.png", fullPage: true });

    // Component dropdown should be populated from /v1/logs/components.
    // The select with "All Components" as its first option is the component
    // filter; count the option elements > 1 (the placeholder + at least
    // one real component).
    const componentSelect = page.locator("select").filter({ hasText: "All Components" });
    await expect(componentSelect).toBeVisible();
    const componentOptions = await componentSelect.locator("option").count();
    expect(componentOptions).toBeGreaterThanOrEqual(2); // placeholder + ≥1 real

    // Severity dropdown - All Severities exists
    const severitySelect = page.locator("select").filter({ hasText: "All Severities" });
    await expect(severitySelect).toBeVisible();

    // Filter by error
    await severitySelect.selectOption("error");
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1500); // let TanStack Query settle the first fetch
    await page.waitForTimeout(500);
    await page.screenshot({ path: "screenshots/events-filter-error.png", fullPage: true });

    // Reset filter to "All" so we have rows to click
    await severitySelect.selectOption("");
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1500); // let TanStack Query settle the first fetch
    await page.waitForTimeout(500);

    // Click the first event row to expand it. Rows are inside a table - use
    // the first <tr> after the header.
    const firstRow = page.locator("tbody tr").first();
    if ((await firstRow.count()) > 0) {
      await firstRow.click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: "screenshots/events-row-expanded.png", fullPage: true });
    } else {
      // No log entries - capture an empty state finding but don't fail
      console.log("[finding] /events showed zero rows during the test");
    }
  });
});
