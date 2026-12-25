import { test, expect } from "@playwright/test";

// iPhone 16 Pro Max - 430 x 932 CSS pixels, devicePixelRatio 3.
// Apple's actual logical viewport for portrait Safari/Chrome.
test.use({
  viewport: { width: 430, height: 932 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
});

interface Geometry {
  selector: string
  text: string
  left: number
  right: number
  width: number
  outerWidth: number
}

async function auditPage(page: import("@playwright/test").Page, label: string) {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(800);

  const result = await page.evaluate(() => {
    const r = {
      url: location.href,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      visualViewport: window.visualViewport
        ? { w: window.visualViewport.width, h: window.visualViewport.height, offsetLeft: window.visualViewport.offsetLeft }
        : null,
      htmlScrollWidth: document.documentElement.scrollWidth,
      htmlClientWidth: document.documentElement.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      bodyOffsetWidth: document.body.offsetWidth,
      hasHorizontalScroll: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      // Per-element check: anything that extends past viewport width
      offenders: [] as Geometry[],
      // App shell + main + bottom nav alignment
      appShell: null as Geometry | null,
      mainContent: null as Geometry | null,
      bottomNav: null as Geometry | null,
      header: null as Geometry | null,
      // Computed CSS on root + body for any width / overflow surprises
      htmlComputed: {
        width: getComputedStyle(document.documentElement).width,
        overflowX: getComputedStyle(document.documentElement).overflowX,
        margin: getComputedStyle(document.documentElement).margin,
      },
      bodyComputed: {
        width: getComputedStyle(document.body).width,
        overflowX: getComputedStyle(document.body).overflowX,
        margin: getComputedStyle(document.body).margin,
      },
    };

    const W = window.innerWidth;
    const all = document.querySelectorAll("*");
    for (const el of Array.from(all)) {
      const rect = (el as HTMLElement).getBoundingClientRect();
      // Anything whose right edge is past the viewport, or whose
      // left edge is below 0, is a candidate culprit.
      if (rect.width > 0 && (rect.right > W + 0.5 || rect.left < -0.5)) {
        // Skip absolutely-positioned offscreen drawers that are
        // intentionally hidden via visibility/display, and
        // pointer-events-none decoratives.
        const cs = getComputedStyle(el as HTMLElement);
        if (cs.visibility === "hidden" || cs.display === "none") continue;
        const tag = (el.tagName || "").toLowerCase();
        const cls = (el.getAttribute("class") || "").slice(0, 80);
        const id = el.id ? `#${el.id}` : "";
        r.offenders.push({
          selector: `${tag}${id}.${cls}`,
          text: ((el.textContent || "").trim().slice(0, 40)),
          left: Math.round(rect.left * 100) / 100,
          right: Math.round(rect.right * 100) / 100,
          width: Math.round(rect.width * 100) / 100,
          outerWidth: (el as HTMLElement).offsetWidth ?? -1,
        });
      }
    }

    const captureFirst = (sel: string): Geometry | null => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        selector: sel,
        text: ((el.textContent || "").trim().slice(0, 40)),
        left: Math.round(rect.left * 100) / 100,
        right: Math.round(rect.right * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        outerWidth: el.offsetWidth ?? -1,
      };
    };
    r.appShell = captureFirst('div.min-h-dvh');
    r.mainContent = captureFirst('main');
    r.bottomNav = captureFirst('nav[aria-label="Primary"]');
    r.header = captureFirst('header');
    return r;
  });

  console.log(`\n========== ${label} (${result.url}) ==========`);
  console.log(`viewport: ${result.viewport.w}x${result.viewport.h}`);
  console.log(`html: scroll=${result.htmlScrollWidth} client=${result.htmlClientWidth} -> overflowX=${result.hasHorizontalScroll}`);
  console.log(`body: scroll=${result.bodyScrollWidth} offset=${result.bodyOffsetWidth}`);
  console.log(`html css: width=${result.htmlComputed.width} overflowX=${result.htmlComputed.overflowX} margin=${result.htmlComputed.margin}`);
  console.log(`body css: width=${result.bodyComputed.width} overflowX=${result.bodyComputed.overflowX} margin=${result.bodyComputed.margin}`);
  if (result.appShell) console.log(`appShell: left=${result.appShell.left} right=${result.appShell.right} width=${result.appShell.width}`);
  if (result.mainContent) console.log(`main: left=${result.mainContent.left} right=${result.mainContent.right} width=${result.mainContent.width}`);
  if (result.header) console.log(`header: left=${result.header.left} right=${result.header.right} width=${result.header.width}`);
  if (result.bottomNav) console.log(`bottomNav: left=${result.bottomNav.left} right=${result.bottomNav.right} width=${result.bottomNav.width}`);
  console.log(`offenders (${result.offenders.length}):`);
  for (const o of result.offenders.slice(0, 25)) {
    console.log(`  L=${o.left} R=${o.right} W=${o.width} | ${o.selector.slice(0, 100)} | "${o.text}"`);
  }
  return result;
}

test("audit /chat mobile layout", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/chat");
  const r = await auditPage(page, "/chat");
  await page.screenshot({ path: "screenshots/audit-chat.png", fullPage: false });
  expect(r.hasHorizontalScroll, `horizontal scroll on /chat`).toBe(false);
  expect(r.bodyScrollWidth).toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});

test("audit / (home) mobile layout", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/");
  const r = await auditPage(page, "/");
  await page.screenshot({ path: "screenshots/audit-home.png", fullPage: false });
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});

test("audit /agents mobile layout", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/agents");
  const r = await auditPage(page, "/agents");
  await page.screenshot({ path: "screenshots/audit-agents.png", fullPage: false });
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});

test("audit /tasks mobile layout", async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto("/tasks");
  const r = await auditPage(page, "/tasks");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});

test("audit /cost mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/cost"); const r = await auditPage(page, "/cost");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
test("audit /observability mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/observability"); const r = await auditPage(page, "/observability");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
test("audit /settings mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/settings"); const r = await auditPage(page, "/settings");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
test("audit /memory mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/memory"); const r = await auditPage(page, "/memory");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
test("audit /wallets mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/wallets"); const r = await auditPage(page, "/wallets");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
test("audit /models mobile layout", async ({ page }) => {
  test.setTimeout(60_000); await page.goto("/models"); const r = await auditPage(page, "/models");
  expect(r.hasHorizontalScroll, "no horizontal scroll").toBe(false);
  expect(r.bodyScrollWidth, "body width must fit viewport").toBeLessThanOrEqual(r.viewport.w);
  expect(r.appShell?.left ?? -1).toBe(0);
  expect(r.appShell?.right ?? -1).toBe(r.viewport.w);
  expect(r.bottomNav?.left ?? -1).toBe(0);
  expect(r.bottomNav?.right ?? -1).toBe(r.viewport.w);
});
