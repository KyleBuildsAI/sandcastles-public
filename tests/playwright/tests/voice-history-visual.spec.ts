/**
 * Voice chat history must (1) show which voice model was used, and (2) re-render
 * visuals that were generated during the chat (they are now persisted as system
 * envelopes and rebuilt on reopen).
 *
 * Test 1 runs against real voice conversations (which carry model_used), so it
 * is a robust regression. Test 2 needs a conversation with a persisted visual
 * envelope (seeded as VISUAL_PERSIST_TEST) and skips gracefully if absent.
 */
import { test, expect } from "@playwright/test";

if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}

test.describe("voice history - model + persisted visual", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test.beforeEach(async ({ page }) => {
    // The Sandy history rail is opt-in (hidden by default), so enable it.
    await page.addInitScript(() => {
      try { localStorage.setItem("sandy-show-history", "1"); } catch { /* ignore */ }
    });
  });

  test("the history rail shows which voice model was used", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/voice");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(800);
    // Each voice conversation row renders a "Voice model: <model>" badge.
    const badge = page.locator('[title^="Voice model:"]').first();
    await expect(badge).toBeVisible();
  });

  test("reopening a voice chat re-renders its persisted visual", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/voice");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(800);

    const row = page.getByRole("button", { name: /VISUAL_PERSIST_TEST/ });
    test.skip(!(await row.count()), "no seeded visual conversation present");

    await row.click();
    await page.waitForTimeout(800);
    await expect(page.getByRole("region", { name: "Sandy visual artifact" })).toBeVisible();
    const frame = page.frameLocator('iframe[title="Sandy visual artifact"]');
    await expect(frame.getByText("Persisted visual OK")).toBeVisible({ timeout: 10_000 });
  });
});
