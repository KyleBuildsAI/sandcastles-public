import { test, expect, request as playwrightRequest } from "@playwright/test";

const SLUG = "playwright-test-skill";
const NAME = "Playwright Test Skill";

async function apiCleanupSkill(): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL: "https://localhost",
    ignoreHTTPSErrors: true,
  });
  const loginRes = await ctx.post("/v1/auth/login", { data: { pin: process.env.SC_PIN ?? "1234" } });
  const { token } = (await loginRes.json()) as { token: string };
  await ctx.delete(`/v1/skills/${SLUG}`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
  await ctx.dispose();
}

test.describe.serial("Skills CRUD with v1.1.1 enabled toggle", () => {
  test.beforeAll(async () => {
    await apiCleanupSkill();
  });
  test.afterAll(async () => {
    await apiCleanupSkill();
  });

  test("starts with 5 skills visible", async ({ page }) => {
    await page.goto("/skills");
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: "screenshots/skills-initial.png", fullPage: true });

    // The page renders skill cards each with a slug in font-mono. Loose count.
    const slugCells = page.locator(".font-mono");
    expect(await slugCells.count()).toBeGreaterThanOrEqual(5);
  });

  test("creates a new skill", async ({ page }) => {
    await page.goto("/skills");
    await page.waitForLoadState("networkidle");

    await page.getByRole("button", { name: /New Skill/i }).click();

    // Form modal - fill the fields
    await page.getByPlaceholder("Strategy Doc").fill(NAME);
    await page.getByPlaceholder("strategy-doc").fill(SLUG);
    await page.getByPlaceholder("One-line description of what this skill does").fill("Created by Playwright");
    // Category is the input with the "optional" placeholder
    await page.getByPlaceholder("optional").fill("test");
    // Instructions textarea
    await page.getByPlaceholder("You are a...").fill("This is a test skill.");

    await page.screenshot({ path: "screenshots/skills-create-form.png", fullPage: true });
    await page.getByRole("button", { name: /^Create$/ }).click();

    await expect(page.getByText(NAME).first()).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: "screenshots/skills-after-create.png", fullPage: true });
  });

  test("toggles show disabled", async ({ page }) => {
    await page.goto("/skills");
    await page.waitForLoadState("networkidle");

    const toggle = page.locator("label").filter({ hasText: "Show disabled" }).locator("input[type='checkbox']");
    await expect(toggle).toBeVisible();

    await toggle.check();
    await page.waitForTimeout(500);
    await page.screenshot({ path: "screenshots/skills-show-disabled-on.png", fullPage: true });

    await toggle.uncheck();
    await page.waitForTimeout(500);
  });

  test("disables and re-enables via API then deletes", async ({ page }) => {
    // The dashboard's Power button toggle is the v1.1.1 feature. Verify the
    // backend round-trip works by hitting the API directly, then verify the
    // dashboard reflects the change after a reload.
    const ctx = await playwrightRequest.newContext({
      baseURL: "https://localhost",
      ignoreHTTPSErrors: true,
    });
    const loginRes = await ctx.post("/v1/auth/login", { data: { pin: process.env.SC_PIN ?? "1234" } });
    const { token } = (await loginRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}` };

    // Disable
    const disableRes = await ctx.post(`/v1/skills/${SLUG}/disable`, { headers });
    expect(disableRes.status()).toBe(200);

    // Reload page - default list should NOT show the disabled skill
    await page.goto("/skills");
    await page.waitForLoadState("networkidle");
    await expect(page.getByText(NAME).first()).toBeHidden();

    // Toggle show disabled - it should reappear
    const toggle = page.locator("label").filter({ hasText: "Show disabled" }).locator("input[type='checkbox']");
    await toggle.check();
    await page.waitForTimeout(500);
    await expect(page.getByText(NAME).first()).toBeVisible();
    await page.screenshot({ path: "screenshots/skills-disabled-visible.png", fullPage: true });

    // Re-enable via API
    const enableRes = await ctx.post(`/v1/skills/${SLUG}/enable`, { headers });
    expect(enableRes.status()).toBe(200);

    // Hard delete
    const delRes = await ctx.delete(`/v1/skills/${SLUG}`, { headers });
    expect(delRes.status()).toBe(200);
    await ctx.dispose();

    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByText(NAME).first()).toBeHidden();
    await page.screenshot({ path: "screenshots/skills-after-delete.png", fullPage: true });
  });
});
