/**
 * v1.4.0.1 Issue 1 - renderToolSchemas unit tests.
 *
 * Locks the contract that web_fetch's `source` field, its enum, and
 * its REQUIRED status all reach the planner prompt. Pre-fix the
 * planner saw only tool names; post-fix it sees argument schemas
 * including new fields like `source` that the model wouldn't otherwise
 * know about from training.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderToolSchemas } from "../lib/agents/agent-planner.js";

test("renderToolSchemas: empty list returns empty string", () => {
  assert.equal(renderToolSchemas([]), "");
});

test("renderToolSchemas: web_fetch schema surfaces source field with enum (compact format)", () => {
  const block = renderToolSchemas(["web_fetch"]);
  // Heading line
  assert.match(block, /Tool argument shapes/);
  // Tool signature has `source=` followed by enum values (no `?` so it's required;
  // optional args appear in brackets).
  assert.match(block, /web_fetch\([^)]*\bsource="search_result"/);
  // Enum values all present
  assert.match(block, /"search_result"/);
  assert.match(block, /"user_provided"/);
  assert.match(block, /"allowlist"/);
  assert.match(block, /"sitemap_discovered"/);
  // Optional fields rendered in brackets
  assert.match(block, /\[maxBytes/);
  assert.match(block, /\[format/);
  // Required url appears before the optional [maxBytes]/[format] brackets
  // (the heading line contains a `[optional]` literal so use the bracket
  // attached to maxBytes specifically).
  const urlIdx = block.indexOf("url:string");
  const optBracketIdx = block.indexOf("[maxBytes");
  assert.ok(urlIdx >= 0 && optBracketIdx >= 0 && urlIdx < optBracketIdx);
});

test("renderToolSchemas: optional field appears in brackets", () => {
  const block = renderToolSchemas(["web_fetch"]);
  // maxBytes is optional in registry.ts → wrapped in []
  assert.match(block, /\[maxBytes:number\]/);
});

test("renderToolSchemas: code_execute renders with required language + code (no brackets)", () => {
  const block = renderToolSchemas(["code_execute"]);
  // Required args show without brackets, with type suffix or enum
  assert.match(block, /code_execute\(language=.*code:string/);
});

test("renderToolSchemas: unknown tool name renders fallback line, doesn't throw", () => {
  const block = renderToolSchemas(["definitely_not_a_real_tool"]);
  assert.match(block, /no schema/);
});

test("renderToolSchemas: multiple tools render in order", () => {
  const block = renderToolSchemas(["file_read", "web_fetch"]);
  const fileReadIdx = block.indexOf("file_read");
  const webFetchIdx = block.indexOf("web_fetch");
  assert.ok(fileReadIdx < webFetchIdx, "tools should render in order received");
});
