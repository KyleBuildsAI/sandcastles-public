/**
 * Tests for the AI-theme-generation validation gates (routes/appearance.ts).
 * The endpoint trusts an LLM for the colors, so these server-side checks are the
 * only thing guaranteeing a generated theme is a usable DARK theme with legible
 * text and an accent that carries white button text.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateTheme, luminance, contrast, TOKEN_NAMES } from "../lib/theme-validate.js";

function validTheme(): { label: string; accent: string; tokens: Record<string, string> } {
  return {
    label: "Test Theme",
    accent: "#2563EB",
    tokens: {
      bg: "#0a0a0a", "bg-raised": "#0f0f0f", surface: "#18181b", row: "#1a1a1f",
      hover: "#1f1f23", elevated: "#27272a", "bubble-user": "#27272a",
      border: "#27272a", "border-strong": "#3f3f46", "code-bg": "#09090b",
      text: "#fafafa", "text-bright": "#e4e4e7", "text-secondary": "#d4d4d8",
      muted: "#a1a1aa", dim: "#71717a", meta: "#52525b", "text-strong": "#f4f4f5",
    },
  };
}

test("luminance and contrast are WCAG-correct at the extremes", () => {
  assert.ok(luminance("#000000") < 0.001);
  assert.ok(luminance("#ffffff") > 0.999);
  assert.ok(Math.abs(contrast("#ffffff", "#000000") - 21) < 0.01);
  assert.ok(Math.abs(contrast("#abc123", "#abc123") - 1) < 0.001);
});

test("a valid dark theme passes and is normalized", () => {
  const result = validateTheme(validTheme());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.theme.accent, "#2563EB");
    assert.equal(Object.keys(result.theme.tokens).length, TOKEN_NAMES.length);
    for (const name of TOKEN_NAMES) assert.match(result.theme.tokens[name], /^#[0-9a-fA-F]{6}$/);
  }
});

test("a missing label falls back instead of failing", () => {
  const t = validTheme();
  delete (t as Record<string, unknown>).label;
  const result = validateTheme(t);
  assert.equal(result.ok, true);
  if (result.ok) assert.ok(result.theme.label.length > 0);
});

test("rejects a non-object", () => {
  assert.equal(validateTheme(null).ok, false);
  assert.equal(validateTheme("nope").ok, false);
  assert.equal(validateTheme([1, 2]).ok, false);
});

test("rejects a non-hex accent", () => {
  const t = validTheme();
  t.accent = "blue";
  const r = validateTheme(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /accent/);
});

test("rejects a missing or malformed token", () => {
  const missing = validTheme();
  delete missing.tokens.bg;
  const r1 = validateTheme(missing);
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.match(r1.reason, /bg/);

  const bad = validTheme();
  bad.tokens.surface = "#xyz";
  assert.equal(validateTheme(bad).ok, false);
});

test("rejects a light background (dark themes only)", () => {
  const t = validTheme();
  t.tokens.bg = "#eeeeee";
  const r = validateTheme(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /background is too light|DARK/);
});

test("rejects low text-on-background contrast", () => {
  const t = validTheme();
  t.tokens.text = "#333333"; // dim text on a dark bg => well below 7:1
  const r = validateTheme(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /text-on-background/);
});

test("rejects a pale accent that white text can't sit on", () => {
  const t = validTheme();
  t.accent = "#dddddd"; // white-on-pale contrast ~1.2, far below 4.0
  const r = validateTheme(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /accent/);
});
