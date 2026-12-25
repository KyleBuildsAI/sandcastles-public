/**
 * Voice / text separation - proof artifacts and assertions.
 *
 * Regular text chat (/chat -> ChatShell) and the real-time voice surface
 * (Sandy) are now distinct:
 *   - Voice lives on its own /voice route (pages/Voice.tsx -> SandyOverlay),
 *     reachable from a dedicated "Voice" sidebar entry and the header Sandy
 *     button. Both are gated on SANDY_ENABLED (baked true in the prod build).
 *   - The two conversation lists are disjoint: the chat sidebar requests
 *     /v1/conversations?source=text and the voice history rail requests
 *     source=voice, so neither surface shows the other's history.
 *
 * Desktop chrome is Layout (sidebar). On mobile the header Sandy button (in
 * AppShell) covers voice access; that path is proven by sandy-capture.spec.
 *
 * If the Voice nav entry, the /voice route, or the source-scoped requests are
 * missing, this spec FAILS - it does not fake.
 */
import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const OUT = "screenshots";

// Allow host-side runs against a LAN-reachable DNAT without editing the
// shared config; defaults to the config baseURL (in-container Caddy on :443).
if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}

test.beforeAll(async () => {
  await mkdir(OUT, { recursive: true });
});

test.describe("voice/text separation - desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("Voice nav entry routes to /voice and opens the Sandy dialog", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/chat");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(500);

    // The sidebar has a dedicated Voice entry, separate from Chat.
    const voiceNav = page.getByRole("link", { name: "Voice", exact: true });
    await expect(voiceNav).toBeVisible();
    await expect(page.getByRole("link", { name: "Chat", exact: true })).toBeVisible();
    await page.screenshot({ path: `${OUT}/voice-sep-nav.png`, fullPage: false });

    await voiceNav.click();
    await expect(page).toHaveURL(/\/voice$/);
    const overlay = page.getByRole("dialog", { name: "Sandy" });
    await expect(overlay).toBeVisible();
    await page.screenshot({ path: `${OUT}/voice-sep-voice-page.png`, fullPage: false });

    // Closing the voice surface returns to regular text chat.
    await page.getByRole("button", { name: "Close Sandy" }).click();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(overlay).not.toBeVisible();
  });

  test("header Sandy button also routes to /voice", async ({ page }) => {
    test.setTimeout(60_000);

    await page.goto("/chat");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(300);

    const btn = page.getByRole("button", { name: "Open Sandy voice" });
    await expect(btn).toBeVisible();
    await btn.click();

    await expect(page).toHaveURL(/\/voice$/);
    await expect(page.getByRole("dialog", { name: "Sandy" })).toBeVisible();
  });

  test("chat sidebar requests source=text; voice rail requests source=voice", async ({ page }) => {
    test.setTimeout(60_000);

    const convReqs: string[] = [];
    page.on("request", (req) => {
      const u = req.url();
      if (u.includes("/v1/conversations")) convReqs.push(u);
    });

    // Text chat: the sidebar must scope to source=text and must never ask
    // for the voice list.
    await page.goto("/chat");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(700);
    expect(convReqs.some((u) => /[?&]source=text(\b|&|$)/.test(u))).toBe(true);
    expect(convReqs.some((u) => /[?&]source=voice(\b|&|$)/.test(u))).toBe(false);

    // Voice surface: it must never ask for the text list, and once the
    // history rail loads it must scope to source=voice. The desktop rail is
    // opt-in (hidden by default, persisted under sandy-show-history), so
    // enable it before navigating to deterministically mount the rail.
    convReqs.length = 0;
    await page.addInitScript(() => {
      try {
        localStorage.setItem("sandy-show-history", "1");
      } catch {
        /* ignore */
      }
    });
    await page.goto("/voice");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(700);
    expect(convReqs.some((u) => /[?&]source=voice(\b|&|$)/.test(u))).toBe(true);
    expect(convReqs.some((u) => /[?&]source=text(\b|&|$)/.test(u))).toBe(false);
  });
});
