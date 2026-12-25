/**
 * Library tests for services/api/src/lib/synthesizer/gaps.ts.
 *
 * Not a route - there is no Express router. The harness mocks the single
 * I/O dependency (../db.js's `query`) BEFORE a cache-busting dynamic import
 * (the `?t=` template-literal technique from wallets-routes.test.ts's
 * startApp), then calls the exported submitGap directly and asserts return
 * shapes + the exact SQL the mock received.
 *
 * MOCKED: ../lib/db.js (query - the only dependency; mocked so no real PG
 * connection is opened at module load). No pure helpers worth keeping real
 * beyond Date.now()/string slicing which run unmocked inside submitGap.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the db mock ───────────────────────────────

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface State {
  sqlCalls: SqlCall[];
  // When set, the prompt_patterns INSERT throws (exercises the fallback).
  patternsThrow: boolean;
  // id returned by the prompt_patterns INSERT
  patternId: string;
  // id returned by the skill_candidates INSERT
  candidateId: string;
}

const S: State = {
  sqlCalls: [],
  patternsThrow: false,
  patternId: "pat-1111",
  candidateId: "cand-2222",
};

function reset(): void {
  S.sqlCalls = [];
  S.patternsThrow = false;
  S.patternId = "pat-1111";
  S.candidateId = "cand-2222";
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake (no real connection at import time) ────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: Array<{ id: string }> }> => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      if (s.startsWith("INSERT INTO prompt_patterns")) {
        if (S.patternsThrow) throw new Error("prompt_patterns synthetic row rejected");
        return { rows: [{ id: S.patternId }] };
      }
      if (s.startsWith("INSERT INTO skill_candidates")) {
        return { rows: [{ id: S.candidateId }] };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type GapsModule = typeof import("../lib/synthesizer/gaps.js");
async function load(): Promise<GapsModule> {
  return import(`../lib/synthesizer/gaps.js?t=${Date.now()}-${Math.random()}`) as Promise<GapsModule>;
}

const findCall = (prefix: string): SqlCall | undefined =>
  S.sqlCalls.find((c) => norm(c.sql).startsWith(prefix));

// ─── Non-skill gaps → logged_only (Rule: desired_kind !== "skill") ────────────

test("non-skill gap (tool) with source_candidate_id → logged_only, no SQL", async () => {
  reset();
  const { submitGap } = await load();
  const res = await submitGap({
    description: "shell out to ffmpeg",
    desired_kind: "tool",
    source_candidate_id: "wc-77",
  });

  assert.equal(res.routed_to, "logged_only");
  assert.equal(res.candidate_id, undefined);
  assert.match(res.message, /tool gap recorded on candidate wc-77/);
  assert.match(res.message, /require human review/);
  // No DB writes at all for non-skill gaps.
  assert.equal(S.sqlCalls.length, 0);
});

test("non-skill gap (mcp) WITHOUT source_candidate_id → shows '(none)'", async () => {
  reset();
  const { submitGap } = await load();
  const res = await submitGap({ description: "talk to an MCP server", desired_kind: "mcp" });

  assert.equal(res.routed_to, "logged_only");
  assert.match(res.message, /mcp gap recorded on candidate \(none\)/);
  assert.equal(S.sqlCalls.length, 0);
});

test("non-skill gap (agent) → logged_only with kind interpolated", async () => {
  reset();
  const { submitGap } = await load();
  const res = await submitGap({ description: "spin up a sub-agent", desired_kind: "agent" });
  assert.equal(res.routed_to, "logged_only");
  assert.match(res.message, /^agent gap recorded/);
});

test("non-skill gap (model) → logged_only", async () => {
  reset();
  const { submitGap } = await load();
  const res = await submitGap({ description: "need a bigger model", desired_kind: "model" });
  assert.equal(res.routed_to, "logged_only");
  assert.match(res.message, /^model gap recorded/);
  assert.equal(S.sqlCalls.length, 0);
});

// ─── Skill gap, prompt_patterns INSERT throws → logged_only fallback ──────────

test("skill gap - prompt_patterns rejects → logged_only fallback WITH source", async () => {
  reset();
  S.patternsThrow = true;
  const { submitGap } = await load();
  const res = await submitGap({
    description: "fetch weather for a city",
    desired_kind: "skill",
    source_candidate_id: "wc-99",
  });

  assert.equal(res.routed_to, "logged_only");
  assert.equal(res.candidate_id, undefined);
  assert.match(res.message, /Skill gap recorded on candidate wc-99/);
  assert.match(res.message, /prompt_patterns synthetic row was rejected/);
  // The prompt_patterns INSERT was attempted; skill_candidates was NOT reached.
  assert.ok(findCall("INSERT INTO prompt_patterns"));
  assert.equal(findCall("INSERT INTO skill_candidates"), undefined);
  assert.equal(S.sqlCalls.length, 1);
});

test("skill gap - prompt_patterns rejects, no source → fallback shows '(none)'", async () => {
  reset();
  S.patternsThrow = true;
  const { submitGap } = await load();
  const res = await submitGap({ description: "do a thing", desired_kind: "skill" });

  assert.equal(res.routed_to, "logged_only");
  assert.match(res.message, /Skill gap recorded on candidate \(none\)/);
  assert.match(res.message, /gap stays in the candidate's gap_report/);
});

// ─── Skill gap success → skill_candidates ─────────────────────────────────────

test("skill gap success WITH source → routes to skill_candidates", async () => {
  reset();
  S.patternId = "PATTERN-AAA";
  S.candidateId = "CAND-BBB";
  const { submitGap } = await load();
  const res = await submitGap({
    description: "Fetch Weather For A City!!",
    desired_kind: "skill",
    source_candidate_id: "wc-123",
  });

  assert.equal(res.routed_to, "skill_candidates");
  assert.equal(res.candidate_id, "CAND-BBB");
  assert.match(res.message, /candidate CAND-BBB/);
  assert.match(res.message, /Synthetic prompt_pattern: PATTERN-AAA/);

  // prompt_patterns INSERT: description prefixed with [synthesizer-gap] in $1.
  const pat = findCall("INSERT INTO prompt_patterns");
  assert.ok(pat);
  assert.equal((pat.params[0] as string), "[synthesizer-gap] Fetch Weather For A City!!");

  // skill_candidates INSERT params: [patternId, name, slug, description, instructions]
  const cand = findCall("INSERT INTO skill_candidates");
  assert.ok(cand);
  assert.equal(cand.params[0], "PATTERN-AAA");
  assert.equal(cand.params[1], "Synthesizer gap: Fetch Weather For A City!!");
  // slug: lowercased, non-alnum collapsed to single dashes, trimmed.
  const slug = cand.params[2] as string;
  assert.match(slug, /^gap-[a-z0-9]+-fetch-weather-for-a-city$/);
  assert.equal(cand.params[3], "Fetch Weather For A City!!");
  // instructions include the description AND the source line for the with-source case.
  const instructions = cand.params[4] as string;
  assert.match(instructions, /\[Auto-submitted by synthesizer\]/);
  assert.match(instructions, /Source: workflow_candidate wc-123/);

  assert.equal(S.sqlCalls.length, 2);
});

test("skill gap success WITHOUT source → instructions omit the Source line", async () => {
  reset();
  const { submitGap } = await load();
  const res = await submitGap({ description: "summarize a pdf", desired_kind: "skill" });

  assert.equal(res.routed_to, "skill_candidates");
  assert.equal(res.candidate_id, "cand-2222");

  const cand = findCall("INSERT INTO skill_candidates");
  assert.ok(cand);
  const instructions = cand.params[4] as string;
  assert.match(instructions, /\[Auto-submitted by synthesizer\]/);
  assert.doesNotMatch(instructions, /Source: workflow_candidate/);
});

test("skill gap - long description is sliced for name (80) and pattern (480)", async () => {
  reset();
  const { submitGap } = await load();
  const longDesc = "x".repeat(600);
  await submitGap({ description: longDesc, desired_kind: "skill" });

  const pat = findCall("INSERT INTO prompt_patterns");
  assert.ok(pat);
  // "[synthesizer-gap] " (18 chars) + 480 sliced description chars.
  assert.equal((pat.params[0] as string).length, 18 + 480);

  const cand = findCall("INSERT INTO skill_candidates");
  assert.ok(cand);
  // name = "Synthesizer gap: " (17) + 80 sliced description chars.
  assert.equal((cand.params[1] as string).length, 17 + 80);
  // full (unsliced) description preserved in $4.
  assert.equal((cand.params[3] as string).length, 600);
});

test("skill gap - slug dashes trimmed on leading/trailing punctuation", async () => {
  reset();
  const { submitGap } = await load();
  await submitGap({ description: "  !!Hello, World!!  ", desired_kind: "skill" });
  const cand = findCall("INSERT INTO skill_candidates");
  assert.ok(cand);
  const slug = cand.params[2] as string;
  // No leading/trailing dash beyond the "gap-<base36>-" prefix; ends at "world".
  assert.match(slug, /^gap-[a-z0-9]+-hello-world$/);
});
