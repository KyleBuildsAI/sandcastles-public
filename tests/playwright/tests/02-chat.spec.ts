import { test, expect } from "@playwright/test";

// The Home tab has a "Quick Ask" panel: input, assistant select, Ask button.
// On submit, the response renders below in a `bg-zinc-950` block.

test.describe("Quick Ask flow", () => {
  test("submits a question and renders a response", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/");
    await page.waitForLoadState("networkidle");

    const input = page.getByPlaceholder("Ask anything...");
    await expect(input).toBeVisible();

    await input.fill("What is two plus two? Answer with just the number.");
    await page.screenshot({ path: "screenshots/chat-before-submit.png", fullPage: true });

    // The Ask button is the only one in the Quick Ask flex row labeled "Ask"
    const askButton = page.getByRole("button", { name: "Ask", exact: true });
    await askButton.click();

    // Response renders in a div with whitespace-pre-wrap below the form.
    // Wait for any text to appear there, up to 30s.
    const response = page.locator("div.whitespace-pre-wrap").first();
    await expect(response).toBeVisible({ timeout: 30_000 });

    const text = (await response.textContent()) ?? "";
    expect(text.trim().length).toBeGreaterThan(0);

    await page.screenshot({ path: "screenshots/chat-after-response.png", fullPage: true });
  });
});
