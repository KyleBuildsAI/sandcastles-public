import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectSituation, normalizeUtterance, situationalReply, pick, LINES, faultLine, REPORTED, UNREPORTED,
  spokenModel, spokenTime, partOfDay, localTimeContext, _resetOwnerForTests, _resetRecentForTests, type LineDeps,
} from "../lib/voice/sandy-lines.js";

// 2026-10-22 18:12 in San Francisco (01:12 UTC the next day).
const EVENING = new Date("2026-10-23T01:12:00Z");
const MORNING = new Date("2026-10-22T16:05:00Z");
const NIGHT = new Date("2026-10-23T08:30:00Z");

function deps(overrides: Partial<LineDeps> = {}): LineDeps & { saved: string[] } {
  const saved: string[] = [];
  return {
    saved,
    now: () => EVENING,
    random: () => 0,
    activity: async () => ({ earlierToday: 3, previousAt: new Date(EVENING.getTime() - 600000) }),
    snapshot: async () => "Nothing's running right now. I'm idle.",
    model: async () => ({ name: "or-anthropic-claude-haiku-5-5", unavailable: false }),
    lastReply: async () => "The build finished. Two warnings, no errors.",
    saveFeedback: async kind => { saved.push(kind); return true; },
    lastAction: async () => ({ route: "model", situation: null }),
    ...overrides,
  };
}
async function reply(text: string, overrides: Partial<LineDeps> = {}) {
  return (await situationalReply(text, deps(overrides)))?.speech ?? null;
}

test.beforeEach(() => { _resetOwnerForTests("Alex"); _resetRecentForTests(); });

test("address words are removed so the request itself is matched", () => {
  assert.equal(normalizeUtterance("Hey Sandy, what time is it?"), "what time is it");
  assert.equal(normalizeUtterance("Thanks, Sandy!"), "thanks");
  assert.equal(normalizeUtterance("Hey Sandy"), "hey");
  assert.equal(normalizeUtterance("Please repeat that"), "repeat that");
});

test("everyday situations are recognized only for the whole utterance", () => {
  const cases: Array<[string, string | null]> = [
    ["Hello", "greeting"], ["Good morning, Sandy.", "greeting"], ["Sandy?", "greeting"],
    ["Are you there?", "presence"], ["Testing, testing", "mic_check"], ["Who are you?", "identity"],
    ["Are you Jarvis?", "jarvis"], ["Who made you?", "creator"], ["Thank you so much!", "thanks"],
    ["Nice work", "compliment"], ["Never mind.", "cancel"], ["Good night", "goodnight"], ["See you later", "goodbye"],
    ["I'm home", "back"], ["How's Sandy doing?", "status"], ["Status report", "status"], ["What time is it?", "time"],
    ["What's the date today?", "date"], ["Say that again", "repeat"], ["Play some Spotify", "music"],
    ["Play Daft Punk on Spotify", "music"], ["What's the weather like today?", "weather"], ["Do I need an umbrella?", "weather"],
    ["Why did you do that?", "explain"], ["Ugh, this isn't working", "frustration"], ["That's not what I asked", "frustration"], ["You're not listening", "frustration"],
    // Real requests that merely contain those words go to the model.
    ["Thanks for the help earlier, now turn off the porch light", null], ["Fix the login page, it isn't working", null],
    ["What time is the game tonight?", null], ["Hello world program in Python please", null], ["Play the next step of the plan", null],
  ];
  for (const [text, expected] of cases) assert.equal(detectSituation(text), expected, text);
});

test("the first greeting of the day uses the owner's local time and verified status", async () => {
  assert.equal(await reply("Good evening", { activity: async () => ({ earlierToday: 0, previousAt: null }) }),
    "Good evening, Alex. Nothing's running right now. I'm idle.");
  assert.equal(await reply("Hi", { now: () => MORNING, activity: async () => ({ earlierToday: 0, previousAt: null }) }),
    "Good morning, Alex. Nothing's running right now. I'm idle.");
  // Later greetings are short, and a mismatched part of day is gently corrected.
  assert.ok(LINES.greeting_again.map(line => line.replace("{name}", ", Alex")).includes((await reply("Hey"))!));
  assert.match((await reply("Good morning"))!, /evening/);
  // Late at night there is no status recital.
  assert.ok(!/running/.test((await reply("Hello", { now: () => NIGHT, activity: async () => ({ earlierToday: 0, previousAt: null }) }))!));
});

test("coming back after days away says how long it has been", async () => {
  const speech = await reply("Hello", { activity: async () => ({ earlierToday: 0, previousAt: new Date(EVENING.getTime() - 5 * 86400000) }) });
  assert.equal(speech, "Welcome back, Alex. It's been 5 days. Nothing's running right now. I'm idle.");
});

test("status reports name the model only from verified runtime and admit an outage", async () => {
  assert.equal(await reply("Status report"), "Status report. Nothing's running right now. I'm idle. Conversation is running on Claude Haiku 5.5.");
  assert.match((await reply("How are you?"))!, /Nothing's running/);
  assert.match((await reply("How's Sandy doing?", { model: async () => ({ name: "local", unavailable: true }) }))!, /unreachable/);
});

test("time, date and repeat answer exactly", async () => {
  assert.equal(await reply("What time is it?"), "It's 6:12 PM.");
  assert.equal(await reply("What day is it?"), "Today is Thursday, October 22.");
  assert.equal(await reply("Repeat that"), "The build finished. Two warnings, no errors.");
  assert.match((await reply("Repeat that", { lastReply: async () => null }))!, /yet/);
  assert.equal(await reply("Huh?", { lastReply: async () => null }), null);
});

test("frustration is logged before Sandy says it was, and never claimed when saving fails", async () => {
  const saving = deps();
  const saved = (await situationalReply("This isn't working", saving))!.speech;
  assert.deepEqual(saving.saved, ["frustration"]);
  assert.match(saved, /saved|logged/i);
  const unsaved = await reply("This isn't working", { saveFeedback: async () => false });
  assert.doesNotMatch(unsaved!, /saved|logged/i);
});

test("asked why, Sandy explains how she produced the previous answer", async () => {
  assert.match((await reply("Why did you do that?"))!, /language model, Claude Haiku 5\.5/);
  assert.match((await reply("How did you know that?", { lastAction: async () => ({ route: "local_response", situation: "time" }) }))!, /built-in/);
  assert.match((await reply("What just happened?", { lastAction: async () => null }))!, /yet|starting/);
});

test("phrasings rotate and skip the last three used", () => {
  const seen = [0, 1, 2, 3].map(() => pick("thanks", () => 0));
  assert.equal(new Set(seen).size, 4);
});

test("failure lines mention a bug report only when it was stored", () => {
  assert.ok(faultLine("model_failed", true).includes(REPORTED));
  assert.ok(faultLine("model_failed", false).includes(UNREPORTED));
  assert.ok(!faultLine("parse_failed", false).includes(REPORTED));
});

test("every line follows house style", () => {
  for (const [set, lines] of Object.entries(LINES)) for (const line of lines) {
    assert.doesNotMatch(line, /[—–]/, set);
    assert.doesNotMatch(line, /\b(?:he|him|his|she|her)\b/i, set + ": " + line);
  }
});

test("model names and the owner's clock are spoken naturally", () => {
  assert.equal(spokenModel("or-anthropic-claude-haiku-5-5"), "Claude Haiku 5.5");
  assert.equal(spokenModel("local-qwen3-4b"), "qwen3 4b");
  assert.equal(spokenTime(MORNING), "9:05 AM");
  assert.equal(partOfDay(NIGHT), "night");
  assert.match(localTimeContext(EVENING), /Thursday, October 22, 2026 at 6:12 PM PDT \(evening\)/);
});
