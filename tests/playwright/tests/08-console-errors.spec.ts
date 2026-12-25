import { test, expect, type ConsoleMessage } from "@playwright/test";

// Walks every route, attaches console listeners, asserts there are zero
// non-trivial console errors per route. Allow-listed noise per the spec:
//   - 401 on /v1/auth/verify (stale session)
//   - /favicon 404
//   - service worker registration errors (surfaced via Settings UI instead)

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

const ALLOW = [
  /\/v1\/auth\/verify.*401/i,
  /favicon/i,
  /service\s*worker/i,
  /sw\.js/i,
  /SSL certificate error.*fetching the script/i,
  // Rate limiting (429) is expected behavior from the H2 rate limiter -
  // the Playwright suite fires many requests in quick succession.
  /status of 429/i,
];

function isAllowed(text: string): boolean {
  return ALLOW.some((re) => re.test(text));
}

test.describe("console error sweep", () => {
  for (const route of ROUTES) {
    test(`no console errors on ${route}`, async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (err) => {
        if (!isAllowed(err.message)) errors.push(`pageerror: ${err.message}`);
      });
      page.on("console", (msg: ConsoleMessage) => {
        if (msg.type() === "error") {
          const text = msg.text();
          if (!isAllowed(text)) errors.push(`console.error: ${text}`);
        }
      });

      await page.goto(route, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500); // let async fetches settle and deferred errors fire

      // Soft expectation - record the error list in the assertion message so
      // the report can quote it verbatim.
      expect(errors, `console errors on ${route}:\n${errors.join("\n")}`).toEqual([]);
    });
  }
});
