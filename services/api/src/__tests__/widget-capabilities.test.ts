import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SAFE_WIDGET_TOOLS,
  PRIVILEGED_WIDGET_TOOLS,
  safeCapabilityNames,
  privilegedCapabilityNames,
  forbiddenCapabilityNames,
  allowedToolNames,
} from "../lib/widgets/capabilities.js";
import { selfTestWidget, type GeneratedWidget } from "../lib/widgets/synthesizer.js";
import { renderTierCPage } from "../lib/widgets/render.js";
import type { WidgetManifest } from "../types/index.js";

function manifest(caps: string[], behavior?: { instructions: string }): WidgetManifest {
  return {
    tier: "A",
    inputs: { type: "object", properties: {} },
    capabilities: caps.map((tool) => ({ tool })),
    ...(behavior ? { behavior } : {}),
  };
}

function widget(over: Partial<GeneratedWidget> = {}): GeneratedWidget {
  return {
    name: "T",
    slug: "t",
    description: "d",
    ui_html: "<div>hi {{state.x}}</div>",
    manifest: manifest([]),
    initial_state: {},
    ...over,
  };
}

// ── three tiers ──────────────────────────────────────────────────────────────

test("SAFE and PRIVILEGED tiers are disjoint and correctly populated", () => {
  for (const t of ["web_search", "web_fetch", "memory_search"]) assert.ok(SAFE_WIDGET_TOOLS.includes(t));
  for (const t of ["email_send", "file_write", "calendar_create_event", "telegram_send_message"]) {
    assert.ok(PRIVILEGED_WIDGET_TOOLS.includes(t), `${t} should be privileged`);
    assert.equal(SAFE_WIDGET_TOOLS.includes(t), false, `${t} must not be safe`);
  }
  // FORBIDDEN tools are in NEITHER tier.
  for (const t of ["code_execute", "postgres_query", "calendar_delete_event", "widget_synthesize"]) {
    assert.equal(SAFE_WIDGET_TOOLS.includes(t), false);
    assert.equal(PRIVILEGED_WIDGET_TOOLS.includes(t), false);
  }
});

test("privilegedCapabilityNames / forbiddenCapabilityNames / safeCapabilityNames classify declared caps", () => {
  const m = manifest(["web_search", "email_send", "code_execute", "file_write"]);
  assert.deepEqual(privilegedCapabilityNames(m).sort(), ["email_send", "file_write"]);
  assert.deepEqual(forbiddenCapabilityNames(m), ["code_execute"]);
  assert.deepEqual(safeCapabilityNames(m), ["web_search"]);
});

test("allowedToolNames includes a privileged cap ONLY when it is granted", () => {
  const m = manifest(["web_search", "email_send"]);
  assert.deepEqual(allowedToolNames(m, []).sort(), ["web_search"]);
  assert.deepEqual(allowedToolNames(m, ["email_send"]).sort(), ["email_send", "web_search"]);
});

test("allowedToolNames never includes a forbidden tool, even if it appears in the grant", () => {
  const m = manifest(["web_search", "code_execute"]);
  assert.deepEqual(allowedToolNames(m, ["code_execute"]).sort(), ["web_search"]);
});

test("a granted privileged name that was not declared is ignored", () => {
  const m = manifest(["web_search"]);
  assert.deepEqual(allowedToolNames(m, ["email_send"]).sort(), ["web_search"]);
});

// ── self-test gates ──────────────────────────────────────────────────────────

test("selfTestWidget passes a clean static widget", () => {
  const r = selfTestWidget(widget());
  assert.equal(r.pass, true, JSON.stringify(r.results));
});

test("selfTestWidget FAILS a widget requesting a forbidden capability", () => {
  const r = selfTestWidget(widget({ manifest: manifest(["code_execute"], { instructions: "run code" }) }));
  assert.equal(r.pass, false);
  assert.equal(r.results.find((c) => c.check === "no_forbidden_capabilities")?.pass, false);
});

test("selfTestWidget PASSES a widget requesting a privileged capability (it needs approval, not rejection)", () => {
  const r = selfTestWidget(widget({ manifest: manifest(["email_send"], { instructions: "send a digest" }) }));
  assert.equal(r.pass, true, JSON.stringify(r.results));
});

test("selfTestWidget requires behavior.instructions when capabilities are present", () => {
  const r = selfTestWidget(widget({ manifest: manifest(["web_search"]) }));
  assert.equal(r.pass, false);
  assert.equal(r.results.find((c) => c.check === "behavior_present")?.pass, false);
});

test("selfTestWidget passes a safe agentic widget", () => {
  const r = selfTestWidget(widget({ manifest: manifest(["web_search"], { instructions: "search and summarize" }) }));
  assert.equal(r.pass, true, JSON.stringify(r.results));
});

// ── Tier C (interactive) ─────────────────────────────────────────────────────

const tierManifest = (tier: "A" | "C"): WidgetManifest => ({ tier, inputs: { type: "object", properties: {} } });

test("selfTestWidget rejects an inline <script> for tier A", () => {
  const r = selfTestWidget(widget({ ui_html: "<div><script>alert(1)</script></div>", manifest: tierManifest("A") }));
  assert.equal(r.results.find((c) => c.check === "no_inline_script")?.pass, false);
  assert.equal(r.pass, false);
});

test("selfTestWidget allows an inline <script> for tier C (interactive)", () => {
  const r = selfTestWidget(widget({ ui_html: "<div id=app></div><script>document.title='ok'</script>", manifest: tierManifest("C") }));
  // the no_inline_script check is not run for tier C
  assert.equal(r.results.find((c) => c.check === "no_inline_script"), undefined);
  assert.equal(r.pass, true, JSON.stringify(r.results));
});

test("renderTierCPage injects window.__widget_state__ and interpolates the ui_html", () => {
  const html = renderTierCPage("<h1>{{state.title}}</h1><script>1</script>", { data: { title: "Hi", n: 3 } });
  assert.match(html, /window\.__widget_state__=/);
  assert.match(html, /"title":"Hi"/);
  assert.match(html, /<h1>Hi<\/h1>/); // {{state.title}} interpolated server-side
  assert.match(html, /<script>1<\/script>/); // the widget's own script survives
});

test("renderTierCPage escapes < in injected state so a value cannot break out of <script>", () => {
  const html = renderTierCPage("<div></div>", { data: { evil: "</script><img src=x>" } });
  assert.equal(html.includes("</script><img"), false);
  assert.match(html, /\\u003c\/script>/);
});
