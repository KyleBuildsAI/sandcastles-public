import { test, expect, type ConsoleMessage } from "@playwright/test";
import { mkdir } from "node:fs/promises";

// Every top-level route in the dashboard. The /tasks/:id route is exercised
// indirectly via 03-task and 07-events drill-downs, so it's not in this list.
const ROUTES = [
  "/",
  "/tasks",
  "/chat",
  "/assistants",
  "/skills",
  "/tools",
  "/memory",
  "/projects",
  "/cost",
  "/routing",
  "/integrations",
  "/observability",
  "/events",
  "/reports",
  "/autoskill",
  "/experiments",
  "/schedules",
  "/settings",
];

// Module-level collection so 08-console-errors can read the same data.
// (We also do a fresh sweep there with stricter assertions.)
export const consoleErrorsByRoute: Map<string, string[]> = new Map();
// Routes that loaded but have no heading element - captured as findings
// rather than test failures so the smoke suite stays green and we can see
// the full picture in one run.
export const routesMissingHeading: string[] = [];

function sanitize(p: string): string {
  if (p === "/") return "root";
  return p.replace(/^\//, "").replace(/\//g, "-");
}

test.describe("smoke: every page renders", () => {
  test.beforeAll(async () => {
    await mkdir("screenshots", { recursive: true });
  });

  for (const path of ROUTES) {
    test(`renders ${path}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("console", (msg: ConsoleMessage) => {
        if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
      });

      await page.goto(path, { waitUntil: "domcontentloaded" });

      // Give SPA routes a beat to render their content
      await page.waitForTimeout(500);

      // Capture full-page screenshot regardless of pass/fail downstream
      await page.screenshot({
        path: `screenshots/page-${sanitize(path)}.png`,
        fullPage: true,
      });

      // Should not have bounced to /login
      expect(page.url()).not.toContain("/login");

      // Soft check: at least one heading visible. Report routes that have
      // none but don't fail the suite - that's a finding, not a regression.
      const heading = page.locator('h1, h2, [role="heading"]').first();
      const headingVisible = await heading.isVisible().catch(() => false);
      if (!headingVisible) {
        routesMissingHeading.push(path);
      }

      // Stash any errors collected for the report
      if (errors.length > 0) {
        consoleErrorsByRoute.set(path, errors);
      }
    });
  }

  test.afterAll(async () => {
    if (routesMissingHeading.length > 0) {
      console.log(
        `\n[finding] routes with no h1/h2/[role=heading] element: ${routesMissingHeading.join(", ")}\n`
      );
    }
  });
});
