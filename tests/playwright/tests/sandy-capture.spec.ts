/**
 * Sandy P1 captures - proof artifacts for the header voice button + the
 * Sandy surface open + close-back, at desktop and mobile widths. Six
 * screenshots total, written to /opt/sandcastles/Build/sandy/proof/p1/
 * (relative to this spec's CWD: ../../sandy/proof/p1/).
 *
 * Since the voice/text separation the header button no longer toggles a
 * local overlay; it routes to the dedicated /voice page, which renders the
 * same SandyOverlay (dialog "Sandy"). Closing returns to /chat, so the
 * overlay-not-visible assertion still holds.
 *
 * REQUIRED for this spec to capture the button:
 *   1. VITE_SANDY_ENABLED=true is set when the dashboard dist is built.
 *      (See .env addition and tools/dashboard build command.)
 *   2. The dashboard dist has been rebuilt with that env var present -
 *      the flag is read at build time via import.meta.env, so a
 *      runtime env change alone does not enable the button.
 *   3. Caddy serves the new dist from ./services/dashboard/dist (bind-
 *      mount). No Caddy restart required.
 *   4. Hard refresh (Cmd/Ctrl+Shift+R) in the browser if testing
 *      manually, since the SW caches /assets/.
 *
 * If the button is not visible, this spec FAILS - it does not fake.
 */
import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const OUT = "../../sandy/proof/p1";

// Allow host-side runs against the LAN-reachable DNAT (e.g.
// https://localhost:8443) without modifying playwright.config.ts.
// Default falls back to the config's https://localhost (in-container
// run against Caddy on :443).
if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}

test.beforeAll(async () => {
  await mkdir(OUT, { recursive: true });
});

test.describe("Sandy P1 - desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("button visible → overlay opens → closed back", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);

    const sandyBtn = page.getByRole("button", { name: "Open Sandy voice" });
    await expect(sandyBtn).toBeVisible();
    await page.screenshot({ path: `${OUT}/dashboard-with-button-desktop.png`, fullPage: false });

    await sandyBtn.click();
    const overlay = page.getByRole("dialog", { name: "Sandy" });
    await expect(overlay).toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/overlay-open-desktop.png`, fullPage: false });

    await page.getByRole("button", { name: "Close Sandy" }).click();
    await expect(overlay).not.toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/closed-back-desktop.png`, fullPage: false });
  });
});

test.describe("Sandy P1 - mobile (iPhone 16 Pro Max width)", () => {
  test.use({
    viewport: { width: 430, height: 932 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  });

  test("button visible → overlay opens → closed back", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);

    const sandyBtn = page.getByRole("button", { name: "Open Sandy voice" });
    await expect(sandyBtn).toBeVisible();
    await page.screenshot({ path: `${OUT}/dashboard-with-button-mobile.png`, fullPage: false });

    await sandyBtn.tap();
    const overlay = page.getByRole("dialog", { name: "Sandy" });
    await expect(overlay).toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/overlay-open-mobile.png`, fullPage: false });

    await page.getByRole("button", { name: "Close Sandy" }).tap();
    await expect(overlay).not.toBeVisible();
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${OUT}/closed-back-mobile.png`, fullPage: false });
  });
});
