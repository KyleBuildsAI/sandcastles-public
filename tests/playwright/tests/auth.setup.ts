import { test as setup, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const STATE_FILE = "playwright/.auth/state.json";
const PIN = process.env.SC_PIN ?? "1234";

setup("authenticate via PIN", async ({ page }) => {
  await mkdir(dirname(STATE_FILE), { recursive: true });

  await page.goto("/login");
  // Login.tsx renders a single password input + a "Login" button
  await page.locator('input[type="password"]').first().fill(PIN);
  await page.getByRole("button", { name: /log\s*in/i }).click();

  // Wait for the dashboard to render - the redirect target is "/"
  await page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 });
  await expect(page.locator("h1, header").first()).toBeVisible();

  await page.context().storageState({ path: STATE_FILE });
});
