import { test } from "node:test";
import assert from "node:assert/strict";
import { askJev, startJev, parseJev, jevRequest, jevRoute, jevEffort, jevNotMeaningful, JevError, type JevRead } from "../lib/voice/jev.js";

const keyed = async () => ({ key: "ts_test", enabled: true, from: "settings" as const });
const answer = (intent: string, confidence: number, effort: Record<string, number> = { "0": 0.9, "1": 0.1, "2": 0 }, meaningful?: number) => ({
  model: "jev-1.13.0",
  answers: {
    intent: { type: "choice", choice: intent, confidence, probabilities: {} },
    effort: { type: "score", score: 0.1, confidence: 0.8, probabilities: effort },
    ...(meaningful === undefined ? {} : { meaningful: { type: "noul", noul: meaningful } }),
  },
});
const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("one Jev request asks every question at once, with the meaningful check only for speech", () => {
  const spoken = jevRequest("lights off", ["Owner: hi"], true), typed = jevRequest("lights off", [], false);
  assert.equal(spoken.model, "jev-latest");
  assert.deepEqual(Object.keys(spoken.questions), ["intent", "effort", "meaningful"]);
  assert.deepEqual(Object.keys(typed.questions), ["intent", "effort"]);
  assert.deepEqual((spoken.state as { earlier_in_conversation: string[] }).earlier_in_conversation, ["Owner: hi"]);
  assert.equal("earlier_in_conversation" in typed.state, false, "no empty list for the model to read into");
});

test("Jev's answers are read into typed judgments, and malformed ones are rejected", async () => {
  let sent: { url: string; init: RequestInit } | null = null;
  const read = await askJev("Do I have new mail?", [], true, { settings: keyed, fetch: (async (url: string, init: RequestInit) => { sent = { url, init }; return reply(answer("inbox", 0.93, { "0": 0.2, "1": 0.7, "2": 0.1 }, 0.97))(); }) as typeof fetch });
  assert.equal(sent!.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal((sent!.init.headers as Record<string, string>).Authorization, "Bearer ts_test");
  assert.deepEqual([read.intent, read.intent_confidence, read.effort, read.meaningful], ["inbox", 0.93, "medium", 0.97]);
  assert.equal(parseJev({ answers: { intent: { choice: "launch_rockets", confidence: 1 }, effort: { confidence: 1, probabilities: { "0": 1, "1": 0, "2": 0 } } } }, 5), null);
  assert.equal(parseJev({ answers: {} }, 5), null);
});

test("a failed Jev call is an error, never an answer, and the turn falls back to normal routing", async () => {
  await assert.rejects(askJev("x", [], false, { settings: async () => ({ key: null, enabled: true, from: null }) }), (e: unknown) => e instanceof JevError && e.reason === "no_key");
  await assert.rejects(askJev("x", [], false, { settings: keyed, fetch: reply({ error: "bad key" }, 401) as typeof fetch }), (e: unknown) => e instanceof JevError && e.reason === "unauthorized");
  await assert.rejects(askJev("x", [], false, { settings: keyed, fetch: reply({}, 429) as typeof fetch }), (e: unknown) => e instanceof JevError && e.reason === "rate_limited");
  const failing = startJev("x", [], false, 1000, async () => { throw new JevError("network"); });
  assert.equal(await failing(), null);
});

test("a slow Jev never holds a turn past its deadline", async () => {
  const slow = startJev("x", Promise.resolve([]), false, 30, () => new Promise(resolve => setTimeout(() => resolve({} as JevRead), 500)));
  const started = Date.now();
  assert.equal(await slow(), null);
  assert.ok(Date.now() - started < 300);
});

const read = (intent: JevRead["intent"], intent_confidence: number, extra: Partial<JevRead> = {}): JevRead =>
  ({ intent, intent_confidence, effort: "low", effort_confidence: 0.9, meaningful: null, model: "jev", ms: 90, ...extra });

test("Jev routes only above each route's threshold, and starting a fix asks the most of it", () => {
  assert.equal(jevRoute(read("inbox", 0.8)), "inbox");
  assert.equal(jevRoute(read("inbox", 0.6)), null);
  assert.equal(jevRoute(read("bug_report", 0.8)), null, "a repair job needs 0.85");
  assert.equal(jevRoute(read("bug_report", 0.9)), "bug_report");
  assert.equal(jevRoute(read("other", 1)), null);
  assert.equal(jevRoute(null), null);
});

test("Jev raises the thinking effort when fairly sure, and never lowers it", () => {
  assert.equal(jevEffort("low", read("other", 1, { effort: "high", effort_confidence: 0.7 })), "high");
  assert.equal(jevEffort("low", read("other", 1, { effort: "high", effort_confidence: 0.4 })), "low", "unsure");
  assert.equal(jevEffort("high", read("other", 1, { effort: "low", effort_confidence: 0.99 })), "high");
  assert.equal(jevEffort("medium", null), "medium");
});

test("only short speech Jev is nearly sure wasn't for Sandy is treated as noise", () => {
  assert.equal(jevNotMeaningful(read("other", 1, { meaningful: 0.03 }), "and then the dragon"), true);
  assert.equal(jevNotMeaningful(read("other", 1, { meaningful: 0.2 }), "and then the dragon"), false);
  assert.equal(jevNotMeaningful(read("other", 1, { meaningful: 0.01 }), "one two three four five six seven"), false, "longer speech goes to the model");
  assert.equal(jevNotMeaningful(read("other", 1, { meaningful: null }), "hm"), false, "typed turns are never asked");
});
