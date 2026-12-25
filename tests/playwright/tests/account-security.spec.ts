/**
 * Account & Security page - proof artifacts + a real 2FA enrollment cycle.
 *
 * Test 1 (read-only): the Account nav entry routes to /account and every
 * section renders (Profile, Security credentials, 2FA, SSO, Remote, the
 * coming-soon autonomous-agents card).
 *
 * Test 2 (mutating, with bulletproof cleanup): enroll TOTP through the UI,
 * computing the live code from the displayed secret with a self-contained
 * RFC 6238 implementation, confirm recovery codes are shown, then disable it
 * again. A try/finally force-disables via the API; the runner ALSO hard-resets
 * security_config after the suite, so the live instance never stays 2FA-gated.
 *
 * If a section is missing or the enrollment fails, this spec FAILS.
 */
import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { createHmac } from "node:crypto";

const OUT = "screenshots";
const PIN = process.env.SC_PIN ?? "1234";

if (process.env.PLAYWRIGHT_BASE_URL) {
  test.use({ baseURL: process.env.PLAYWRIGHT_BASE_URL });
}
test.beforeAll(async () => { await mkdir(OUT, { recursive: true }); });

// ── self-contained TOTP (mirrors services/api/src/lib/security/totp.ts) ──────
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0, value = 0; const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secretB32: string, atMs = Date.now()): string {
  const counter = Math.floor(atMs / 1000 / 30);
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(secretB32)).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[off] & 0x7f) << 24) | ((hmac[off + 1] & 0xff) << 16) | ((hmac[off + 2] & 0xff) << 8) | (hmac[off + 3] & 0xff);
  return (code % 1_000_000).toString().padStart(6, "0");
}

test.describe("Account & Security - desktop", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("nav routes to /account and all sections render", async ({ page }) => {
    test.setTimeout(60_000);
    await page.goto("/account");
    await page.waitForLoadState("networkidle");
    await page.waitForTimeout(400);

    await expect(page.getByRole("heading", { name: /Account .* Security/ })).toBeVisible();
    for (const name of [
      /^Profile$/, /Security credentials/, /Two-factor authentication/,
      /Single sign-on/, /Remote access/, /Fully autonomous coding agents/,
    ]) {
      await expect(page.getByRole("heading", { name })).toBeVisible();
    }
    // Coming-soon badge + the SSO redirect URI surface.
    await expect(page.getByText("Coming soon")).toBeVisible();
    await expect(page.getByText("/v1/auth/google/callback")).toBeVisible();
    await page.screenshot({ path: `${OUT}/account-sections.png`, fullPage: true });
  });

  test("2FA enroll cycle: enable with a live code, see recovery codes, disable", async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto("/account");
    await page.waitForLoadState("networkidle");

    try {
      await page.getByRole("button", { name: /Enable two-factor authentication/ }).click();

      // The base32 secret is rendered as a <code>; read it and compute a code.
      const secretEl = page.getByText(/^[A-Z2-7]{32}$/).first();
      await expect(secretEl).toBeVisible();
      const secret = (await secretEl.textContent())!.trim();
      await page.screenshot({ path: `${OUT}/account-2fa-setup.png`, fullPage: false });

      await page.getByPlaceholder("123456").fill(totpCode(secret));
      await page.getByRole("button", { name: /Verify and enable/ }).click();

      // Recovery codes shown once; the badge flips to Enabled.
      await expect(page.getByText("Save your recovery codes")).toBeVisible({ timeout: 10_000 });
      await expect(page.locator("text=/^[0-9a-f]{5}-[0-9a-f]{5}$/").first()).toBeVisible();
      await expect(page.getByText("Enabled", { exact: true })).toBeVisible();
      await page.screenshot({ path: `${OUT}/account-2fa-recovery.png`, fullPage: false });

      await page.getByRole("button", { name: /I have saved these/ }).click();
      await expect(page.getByText(/recovery codes remaining/)).toBeVisible();

      // Disable again with the PIN. Exact match: several inputs contain "PIN".
      await page.getByPlaceholder("PIN", { exact: true }).fill(PIN);
      await page.getByRole("button", { name: /Disable 2FA/ }).click();
      await expect(page.getByText("Disabled", { exact: true })).toBeVisible({ timeout: 10_000 });
    } finally {
      // Belt-and-suspenders: force 2FA off via the API regardless of outcome.
      await page.evaluate(async (pin) => {
        const t = localStorage.getItem("sandcastles_token");
        await fetch("/v1/account/2fa/disable", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(t ? { Authorization: "Bearer " + t } : {}) },
          body: JSON.stringify({ pin }),
        }).catch(() => {});
      }, PIN);
    }
  });
});
