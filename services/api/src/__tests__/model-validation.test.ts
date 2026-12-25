/**
 * Pre-execution model-validation guard tests.
 *
 * Pure unit tests on lib/model-validation.ts - db.query is mocked so
 * we don't need a live Postgres. Verifies the four code paths a caller
 * can hit:
 *   (1) ok: model exists, enabled, never tested  → pass-through
 *   (2) ok: model exists, enabled, last test was 'working' → pass-through
 *   (3) reason=unknown: model not in registry
 *   (4) reason=disabled: row exists but enabled=false
 *   (5) reason=health_failed: last connection test failed
 *   (6) allowFailedHealth=true bypasses the health gate (used by the
 *       per-row "Test" button in the UI - operator wants to retest)
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface FakeRow {
  name: string;
  provider: string;
  litellm_model: string;
  enabled: boolean;
  health_status: string | null;
  health_error_category: string | null;
  health_error_message: string | null;
}

const fakeRegistry: Map<string, FakeRow> = new Map();

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (_sql: string, params?: unknown[]) => {
      const name = (params ?? [])[0] as string;
      const row = fakeRegistry.get(name);
      return { rows: row ? [row] : [] };
    },
  },
});

const { validateModelForExecution } = await import("../lib/model-validation.js");

function seed(rows: FakeRow[]): void {
  fakeRegistry.clear();
  for (const r of rows) fakeRegistry.set(r.name, r);
}

test("(1) untested model passes - gate is opt-in (failed only)", async () => {
  seed([{ name: "claude-opus-4-7", provider: "anthropic", litellm_model: "claude-opus-4-7", enabled: true, health_status: null, health_error_category: null, health_error_message: null }]);
  const out = await validateModelForExecution("claude-opus-4-7");
  assert.equal(out.ok, true);
  if (out.ok) assert.equal(out.litellm_model, "claude-opus-4-7");
});

test("(2) working model passes", async () => {
  seed([{ name: "claude-opus-4-7", provider: "anthropic", litellm_model: "claude-opus-4-7", enabled: true, health_status: "working", health_error_category: null, health_error_message: null }]);
  const out = await validateModelForExecution("claude-opus-4-7");
  assert.equal(out.ok, true);
});

test("(3) unknown model rejected with reason=unknown", async () => {
  seed([]);
  const out = await validateModelForExecution("not-a-real-model");
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.reason, "unknown");
    assert.match(out.message, /not in the registry/);
  }
});

test("(4) disabled model rejected with reason=disabled", async () => {
  seed([{ name: "claude-haiku-4-5", provider: "anthropic", litellm_model: "claude-haiku-4-5", enabled: false, health_status: null, health_error_category: null, health_error_message: null }]);
  const out = await validateModelForExecution("claude-haiku-4-5");
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.reason, "disabled");
    assert.match(out.message, /disabled/);
  }
});

test("(5) failed-health model rejected with reason=health_failed", async () => {
  seed([{
    name: "or-x-ai-grok-4-3",
    provider: "openrouter",
    litellm_model: "or-x-ai-grok-4-3",
    enabled: true,
    health_status: "failed",
    health_error_category: "invalid_model_name",
    health_error_message: "LiteLLM rejected the model name",
  }]);
  const out = await validateModelForExecution("or-x-ai-grok-4-3");
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.reason, "health_failed");
    assert.match(out.message, /failed its last connection test/);
    assert.equal((out.details as Record<string, unknown>).category, "invalid_model_name");
  }
});

test("(6) allowFailedHealth bypasses the health gate", async () => {
  seed([{
    name: "or-x-ai-grok-4-3",
    provider: "openrouter",
    litellm_model: "or-x-ai-grok-4-3",
    enabled: true,
    health_status: "failed",
    health_error_category: "invalid_model_name",
    health_error_message: "x",
  }]);
  const out = await validateModelForExecution("or-x-ai-grok-4-3", { allowFailedHealth: true });
  assert.equal(out.ok, true);
});
