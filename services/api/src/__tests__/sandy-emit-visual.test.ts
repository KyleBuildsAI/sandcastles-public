/**
 * Sandy emit_visual validator - behavior tests (no mocks; pure fn).
 *
 * Guards Behavior 3 (validator half): rejects external <script>/<link>
 * + http img with SPECIFIC error strings the smart model retries on,
 * accepts good HTML/SVG/Markdown, balances SVG tags, caps size.
 */
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  validateVisualArtifact,
  checkXmlBalance,
  EMIT_VISUAL_MAX_BYTES,
} from "../lib/tools/emit-visual.js"

test("accepts a well-formed SVG", () => {
  const r = validateVisualArtifact({
    format: "svg",
    content: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect x="2" y="2" width="36" height="36"/></svg>',
  })
  assert.equal(r.success, true)
  assert.ok(r.artifact)
  assert.equal(r.artifact?.format, "svg")
})

test("accepts well-formed HTML with inline style", () => {
  const r = validateVisualArtifact({ format: "html", content: '<div style="color:#fff">hi</div>' })
  assert.equal(r.success, true)
})

test("accepts markdown without HTML/SVG validation", () => {
  const r = validateVisualArtifact({ format: "markdown", content: "| A | B |\n|---|---|\n| 1 | 2 |" })
  assert.equal(r.success, true)
})

test("rejects unknown format with bad_format", () => {
  const r = validateVisualArtifact({ format: "pdf", content: "x" })
  assert.equal(r.success, false)
  assert.match(r.result, /^bad_format:/)
})

test("rejects empty content", () => {
  const r = validateVisualArtifact({ format: "svg", content: "" })
  assert.equal(r.success, false)
  assert.match(r.result, /^empty_content:/)
})

test("rejects oversized content with byte count", () => {
  const big = "<svg>" + "a".repeat(EMIT_VISUAL_MAX_BYTES + 10) + "</svg>"
  const r = validateVisualArtifact({ format: "svg", content: big })
  assert.equal(r.success, false)
  assert.match(r.result, /^oversized:/)
})

test("rejects external <script src=> with external_script", () => {
  const r = validateVisualArtifact({ format: "html", content: '<script src="https://evil.example/x.js"></script><div>hi</div>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^external_script:/)
})

test("rejects <link rel=stylesheet> with external_stylesheet", () => {
  const r = validateVisualArtifact({ format: "html", content: '<link rel="stylesheet" href="https://evil.example/x.css"><div>hi</div>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^external_stylesheet:/)
})

test("rejects <link href=*.css> with external_stylesheet", () => {
  const r = validateVisualArtifact({ format: "html", content: '<link href="https://evil.example/x.css"><div>hi</div>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^external_stylesheet:/)
})

test("rejects http:// img src as mixed_content", () => {
  const r = validateVisualArtifact({ format: "html", content: '<img src="http://example.com/x.png"/>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^mixed_content:/)
})

test("rejects javascript: pseudo-url", () => {
  const r = validateVisualArtifact({ format: "html", content: '<a href="javascript:alert(1)">x</a>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^javascript_pseudo_url:/)
})

test("rejects SVG with no <svg> root as missing_svg_root", () => {
  const r = validateVisualArtifact({ format: "svg", content: '<rect x="0" y="0" width="5" height="5"/>' })
  assert.equal(r.success, false)
  assert.match(r.result, /^missing_svg_root:/)
})

test("rejects unbalanced SVG tags with parse_error", () => {
  const r = validateVisualArtifact({ format: "svg", content: "<svg><g><rect/></svg>" })
  assert.equal(r.success, false)
  assert.match(r.result, /^parse_error:/)
})

test("https img src is allowed", () => {
  const r = validateVisualArtifact({ format: "html", content: '<img src="https://example.com/x.png"/>' })
  assert.equal(r.success, true)
})

test("non-object args rejected with bad_args", () => {
  const r = validateVisualArtifact("nope" as unknown)
  assert.equal(r.success, false)
  assert.match(r.result, /^bad_args:/)
})

// ── checkXmlBalance unit coverage ──────────────────────────────────

test("checkXmlBalance: self-closing tags don't push the stack", () => {
  assert.equal(checkXmlBalance('<svg><rect x="0" y="0" width="5" height="5"/><circle r="2"/></svg>').ok, true)
})

test("checkXmlBalance: comments + PI + CDATA are skipped", () => {
  assert.equal(checkXmlBalance('<svg><!-- c --><?xml v?><![CDATA[ x ]]><g></g></svg>').ok, true)
})

test("checkXmlBalance: mismatched close fails with reason", () => {
  const r = checkXmlBalance("<svg><g></svg></g>")
  assert.equal(r.ok, false)
  assert.ok(r.reason.length > 0)
})

test("checkXmlBalance: unclosed tag fails", () => {
  const r = checkXmlBalance("<svg><g></svg>")
  assert.equal(r.ok, false)
})
