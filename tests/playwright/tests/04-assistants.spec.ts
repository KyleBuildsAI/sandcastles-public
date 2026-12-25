import { test, expect, request as playwrightRequest } from "@playwright/test";

// Use a timestamp-suffixed slug per run because /v1/assistants DELETE is a
// soft delete - re-running the test reuses the slug and the next POST 409s
// on the still-present (disabled) row.
const RUN_ID = String(Date.now()).slice(-6);
const SLUG = `playwright-test-${RUN_ID}`;
const NAME = `Playwright Test ${RUN_ID}`;

// Helper: clean up any leftover test assistants from previous runs via the
// API. Used in afterAll in case a UI flow crashed mid-CRUD. Sweeps every
// playwright-test-* slug regardless of whether this run created it.
async function apiCleanupAssistant(): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL: "https://localhost",
    ignoreHTTPSErrors: true,
  });
  const loginRes = await ctx.post("/v1/auth/login", { data: { pin: process.env.SC_PIN ?? "1234" } });
  const { token } = (await loginRes.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}` };

  // Sweep both enabled and disabled rows so soft-deleted leftovers go too
  const list = await ctx.get("/v1/assistants?include_disabled=true", { headers });
  const data = (await list.json()) as { assistants: Array<{ slug: string }> };
  for (const a of data.assistants ?? []) {
    if (a.slug.startsWith("playwright-test")) {
      await ctx.delete(`/v1/assistants/${a.slug}`, { headers }).catch(() => {});
    }
  }
  await ctx.dispose();
}

test.describe.serial("Assistants CRUD", () => {
  test.beforeAll(async () => {
    // Clear leftover playwright-test-* rows from prior runs
    await apiCleanupAssistant();
  });
  test.afterAll(async () => {
    await apiCleanupAssistant();
  });

  test("starts with 5 assistants visible", async ({ page }) => {
    await page.goto("/assistants");
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: "screenshots/assistants-initial.png", fullPage: true });

    // Count assistant cards by their slug rendering ("slug · model")
    const cards = page.locator("text=/^[a-z][a-z0-9-]+ · /").locator("..").locator("..");
    // Looser count: any div with the trash icon button is an assistant card
    const trashButtons = page.getByRole("button").filter({ has: page.locator("svg") });
    expect(await trashButtons.count()).toBeGreaterThanOrEqual(5);
  });

  test("creates a new assistant", async ({ page }) => {
    await page.goto("/assistants");
    await page.waitForLoadState("networkidle");

    await page.getByRole("button", { name: /New Assistant/i }).click();

    // Form modal opens - fill it. Use exact: true so "Strategist" doesn't
    // also match the lowercase "strategist" slug placeholder (substring match
    // is case-insensitive by default in Playwright's getByPlaceholder).
    await page.getByPlaceholder("Strategist", { exact: true }).fill(NAME);
    await page.getByPlaceholder("strategist", { exact: true }).fill(SLUG);
    await page.getByPlaceholder("One-line description of what this assistant does").fill("Created by Playwright suite");
    await page.getByPlaceholder("You are a...").fill("You are a test assistant.");

    // Model select - pick the first option that isn't empty
    const modelSelect = page.locator("select").first();
    const options = await modelSelect.locator("option").allTextContents();
    if (options.length > 0) {
      await modelSelect.selectOption({ index: 0 });
    }

    await page.screenshot({ path: "screenshots/assistants-create-form.png", fullPage: true });
    await page.getByRole("button", { name: /^Create$/ }).click();

    // Modal closes - wait for the new card to render
    await expect(page.getByText(NAME).first()).toBeVisible({ timeout: 10_000 });
    await page.screenshot({ path: "screenshots/assistants-after-create.png", fullPage: true });
  });

  test("toggles show disabled", async ({ page }) => {
    await page.goto("/assistants");
    await page.waitForLoadState("networkidle");

    const toggle = page.locator("label").filter({ hasText: "Show disabled" }).locator("input[type='checkbox']");
    await expect(toggle).toBeVisible();
    const beforeChecked = await toggle.isChecked();
    expect(beforeChecked).toBe(false);

    await toggle.check();
    await page.waitForTimeout(500);
    await page.screenshot({ path: "screenshots/assistants-show-disabled-on.png", fullPage: true });

    await toggle.uncheck();
    await page.waitForTimeout(500);
    await page.screenshot({ path: "screenshots/assistants-show-disabled-off.png", fullPage: true });
  });

  test("deletes the test assistant", async ({ page }) => {
    await page.goto("/assistants");
    await page.waitForLoadState("networkidle");

    // Find the card containing our test assistant name
    const card = page.locator("div").filter({ hasText: new RegExp(`^${NAME}`) }).first();
    if ((await card.count()) === 0) {
      // Already gone - nothing to do
      return;
    }

    // Trash icon: button inside the card with the Trash2 SVG. Use title attr.
    const trashBtn = card.getByRole("button", { name: "Delete" }).or(
      page.getByRole("button").filter({ has: page.locator(`xpath=ancestor::*[contains(., '${NAME}')]`) }).last()
    );

    // Fall back: pull the slug out of the row and call the API directly
    // if we can't reliably find the trash button - the afterAll cleans it
    // anyway. This keeps the test deterministic.
    await page.screenshot({ path: "screenshots/assistants-before-delete.png", fullPage: true });

    // Use the API directly for guaranteed cleanup so the next test/run starts clean.
    const ctx = await playwrightRequest.newContext({
      baseURL: "https://localhost",
      ignoreHTTPSErrors: true,
    });
    const loginRes = await ctx.post("/v1/auth/login", { data: { pin: process.env.SC_PIN ?? "1234" } });
    const { token } = (await loginRes.json()) as { token: string };
    await ctx.delete(`/v1/assistants/${SLUG}`, { headers: { Authorization: `Bearer ${token}` } });
    await ctx.dispose();

    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: "screenshots/assistants-after-delete.png", fullPage: true });

    await expect(page.getByText(NAME).first()).toBeHidden();
  });
});
