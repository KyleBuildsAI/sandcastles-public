/**
 * Session auto-allow module tests.
 *
 * Pure unit tests:
 *   - Fingerprint determinism (same inputs → same string)
 *   - Different inputs → different fingerprints
 *   - SAFE categories accepted; unsafe categories never auto-applied
 *   - findAutoAllow respects fingerprint equality + safety + custom_text non-empty
 *   - appendAutoAllow is idempotent on fingerprint, refuses unsafe
 *   - removeAutoAllow handles single-fingerprint clear
 *   - categoryForOptionId maps known triggers correctly + falls back to high_risk
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildFingerprint, findAutoAllow, appendAutoAllow, removeAutoAllow,
  isAutoAllowSafe, categoryForOptionId, SAFE_AUTO_ALLOW_CATEGORIES,
} from "../lib/agents/session-auto-allow.js";

test("(1) buildFingerprint is stable across same inputs", () => {
  const a = buildFingerprint({ question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout", plan_phase: "step-3", action_category: "retry" });
  const b = buildFingerprint({ question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout", plan_phase: "step-3", action_category: "retry" });
  assert.equal(a, b);
});

test("(2) buildFingerprint differs when ANY input changes", () => {
  const base = { question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout", plan_phase: "p1", action_category: "retry" as const };
  const fp = buildFingerprint(base);
  assert.notEqual(fp, buildFingerprint({ ...base, question_type: "missing_query" }));
  assert.notEqual(fp, buildFingerprint({ ...base, tool_name: "web_search" }));
  assert.notEqual(fp, buildFingerprint({ ...base, error_class: "rate_limit" }));
  assert.notEqual(fp, buildFingerprint({ ...base, plan_phase: "p2" }));
  assert.notEqual(fp, buildFingerprint({ ...base, action_category: "skip" }));
});

test("(3) buildFingerprint normalizes case + missing fields", () => {
  const a = buildFingerprint({ question_type: "Failed_Lookup", tool_name: "Code_Execute", error_class: " Timeout ", plan_phase: null, action_category: "retry" });
  const b = buildFingerprint({ question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout", plan_phase: undefined, action_category: "retry" });
  assert.equal(a, b);
});

test("(4) SAFE_AUTO_ALLOW_CATEGORIES covers exactly the safe set", () => {
  for (const c of ["retry", "narrow", "skip", "continue", "custom", "recommended_default"] as const) {
    assert.equal(SAFE_AUTO_ALLOW_CATEGORIES.has(c), true);
    assert.equal(isAutoAllowSafe(c), true);
  }
  for (const c of ["delete_file", "shell_destructive", "spend_over_budget", "send_external_message", "high_risk"] as const) {
    assert.equal(SAFE_AUTO_ALLOW_CATEGORIES.has(c), false);
    assert.equal(isAutoAllowSafe(c), false);
  }
});

test("(5) findAutoAllow returns matching rule on fingerprint equality", () => {
  const next = appendAutoAllow([], {
    question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout",
    plan_phase: "p1", action_category: "retry", selected_option_id: "A", selected_option_label: "Retry with a corrected query",
  });
  const fp = next[0].fingerprint;
  assert.equal(findAutoAllow(next, fp)?.selected_option_label, "Retry with a corrected query");
});

test("(6) findAutoAllow returns null on fingerprint mismatch", () => {
  const next = appendAutoAllow([], {
    question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout",
    plan_phase: "p1", action_category: "retry", selected_option_id: "A", selected_option_label: "Retry",
  });
  const otherFp = buildFingerprint({ question_type: "missing_query", tool_name: "web_search", error_class: null, plan_phase: null, action_category: "continue" });
  assert.equal(findAutoAllow(next, otherFp), null);
});

test("(7) findAutoAllow refuses unsafe categories even if persisted", () => {
  // Forge a row with an unsafe category - the helper would normally
  // refuse to append it, but if one slipped in via legacy data the
  // lookup must still refuse to apply it.
  const tampered = [{
    fingerprint: "qt=delete|tool=fs|err=_|phase=_|act=delete_file",
    question_type: "delete", tool_name: "fs", error_class: null, plan_phase: null,
    action_category: "delete_file" as const,
    selected_option_id: "A", selected_option_label: "Delete it",
    scope: "current_agent_session" as const, created_at: new Date().toISOString(),
  }];
  assert.equal(findAutoAllow(tampered, tampered[0].fingerprint), null);
});

test("(8) findAutoAllow refuses custom-category rules with empty custom_text", () => {
  const tampered = [{
    fingerprint: "qt=missing_query|tool=web_search|err=_|phase=_|act=custom",
    question_type: "missing_query", tool_name: "web_search", error_class: null, plan_phase: null,
    action_category: "custom" as const,
    selected_option_id: "X", selected_option_label: "Let me type my own",
    custom_text: "   ", // whitespace only
    scope: "current_agent_session" as const, created_at: new Date().toISOString(),
  }];
  assert.equal(findAutoAllow(tampered, tampered[0].fingerprint), null);
});

test("(9) appendAutoAllow refuses unsafe action categories silently", () => {
  const next = appendAutoAllow([], {
    question_type: "delete", tool_name: "fs", error_class: null, plan_phase: null,
    action_category: "delete_file" as never,
    selected_option_id: "A", selected_option_label: "Delete",
  });
  assert.equal(next.length, 0);
});

test("(10) appendAutoAllow refuses custom category with blank custom_text", () => {
  const next = appendAutoAllow([], {
    question_type: "missing_query", tool_name: "web_search", error_class: null, plan_phase: null,
    action_category: "custom",
    selected_option_id: "X", selected_option_label: "Custom",
    custom_text: "  ",
  });
  assert.equal(next.length, 0);
});

test("(11) appendAutoAllow is idempotent on fingerprint (replaces, doesn't stack)", () => {
  let next = appendAutoAllow([], {
    question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout",
    plan_phase: "p1", action_category: "retry", selected_option_id: "A", selected_option_label: "Retry v1",
  });
  next = appendAutoAllow(next, {
    question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout",
    plan_phase: "p1", action_category: "retry", selected_option_id: "A", selected_option_label: "Retry v2",
  });
  assert.equal(next.length, 1);
  assert.equal(next[0].selected_option_label, "Retry v2");
});

test("(12) removeAutoAllow drops by fingerprint, keeps others", () => {
  let rules = appendAutoAllow([], {
    question_type: "failed_lookup", tool_name: "code_execute", error_class: "timeout",
    plan_phase: "p1", action_category: "retry", selected_option_id: "A", selected_option_label: "L1",
  });
  rules = appendAutoAllow(rules, {
    question_type: "missing_query", tool_name: "web_search", error_class: null,
    plan_phase: "p2", action_category: "continue", selected_option_id: "A", selected_option_label: "L2",
  });
  assert.equal(rules.length, 2);
  const dropFp = rules[0].fingerprint;
  const after = removeAutoAllow(rules, dropFp);
  assert.equal(after.length, 1);
  assert.equal(after[0].selected_option_label, "L2");
});

test("(13) categoryForOptionId maps each known trigger correctly", () => {
  assert.equal(categoryForOptionId("failed_lookup", "A"), "retry");
  assert.equal(categoryForOptionId("failed_lookup", "B"), "narrow");
  assert.equal(categoryForOptionId("failed_lookup", "C"), "skip");
  assert.equal(categoryForOptionId("missing_query", "A"), "continue");
  assert.equal(categoryForOptionId("missing_query", "X"), "custom");
  assert.equal(categoryForOptionId("ambiguous_direction", "B"), "narrow");
});

test("(14) categoryForOptionId falls back to high_risk on unknown trigger/option", () => {
  assert.equal(categoryForOptionId("unknown_trigger", "A"), "high_risk");
  assert.equal(categoryForOptionId("failed_lookup", "Z"), "high_risk");
});
