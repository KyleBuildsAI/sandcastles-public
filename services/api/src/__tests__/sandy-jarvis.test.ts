import { test } from "node:test";
import assert from "node:assert/strict";
import { isFeedback } from "../lib/voice/feedback-phrases.js";
import { condition, namedPlace, parsePlace, weatherReply, weatherSpeech, when } from "../lib/voice/weather.js";
import { spokenModel, situationalReply, followUp, _resetOwnerForTests, _resetRecentForTests, type LineDeps } from "../lib/voice/sandy-lines.js";
import { checkInternet } from "../lib/voice/connectivity.js";

// Regression findings, each pinned so it cannot come back.

test("asking to log something saves it as feedback, including the recognizer's 'book report'", () => {
  for (const text of [
    "Log it as you should have only mentioned the voice.",
    "Okay, you're interrupting me too quickly when I'm talking on mobile. Log it for a bug report.",
    "OK I'm noting a book report that it shouldn't take me to another page",
    "File a bug report. Maybe this was over scoped.",
    "Final bug report, maybe...",
    "Note that for later.",
    "That's wrong.",
  ]) assert.equal(isFeedback(text), true, text);
  for (const text of [
    "Do you file bug reports automatically?",
    "Fix the bug report page.",
    "Log into my Amazon account.",
    "What's the weather?",
    "Tell me about the book reports I wrote in school",
  ]) assert.equal(isFeedback(text), false, text);
});

test("account and backup models are named the way people say them", () => {
  assert.equal(spokenModel("gpt-6.1-sol"), "GPT-6.1 Sol");
  assert.equal(spokenModel("gpt-6-luna"), "GPT-6 Luna");
  assert.equal(spokenModel("or-anthropic-claude-haiku-5-5"), "Claude Haiku 5.5");
});

test("weather questions name the period and the place when one is given", () => {
  assert.equal(when("What's the weather like?"), "now");
  assert.equal(when("Will it rain today?"), "today");
  assert.equal(when("Forecast for tomorrow"), "tomorrow");
  assert.equal(when("How cold is it tonight?"), "tonight");
  assert.equal(namedPlace("What's the weather in Tokyo?"), "Tokyo");
  assert.equal(namedPlace("What's the weather in New York tomorrow?"), "New York");
  assert.equal(namedPlace("Forecast for tomorrow"), null);
  assert.equal(namedPlace("How's the weather at home?"), null);
  assert.equal(namedPlace("What's the weather like outside?"), null);
  assert.deepEqual(parsePlace("San Francisco|37.7749|-122.4194"), { name: "San Francisco", latitude: 37.7749, longitude: -122.4194 });
  assert.equal(parsePlace("San Francisco|999|0"), null);
  assert.equal(parsePlace(undefined), null);
  assert.equal(condition(0), "clear");
  assert.equal(condition(63), "rainy");
  assert.equal(condition(1234), "mixed");
});

const SAMPLE = {
  current: { temperature_2m: 67.6, apparent_temperature: 61.2, weather_code: 1 },
  daily: { weather_code: [2, 61], temperature_2m_max: [74.4, 70.1], temperature_2m_min: [57.8, 55.2], precipitation_probability_max: [10, 70] },
};

test("weather is spoken from the service's numbers in one or two sentences", () => {
  assert.equal(weatherSpeech(SAMPLE, "now", "San Francisco"), "It's 68 degrees and mostly clear in San Francisco, feels like 61. Today's high is 74, no rain expected.");
  assert.equal(weatherSpeech(SAMPLE, "today", "San Francisco"), "Today in San Francisco: partly cloudy, high 74, low 58, no rain expected.");
  assert.equal(weatherSpeech(SAMPLE, "tomorrow", "San Francisco"), "Tomorrow in San Francisco: rainy, high 70, low 55, 70 percent chance of rain.");
  assert.equal(weatherSpeech(SAMPLE, "tomorrow", "San Francisco", "Will it rain tomorrow?"), "Yes, likely. 70 percent chance of rain in San Francisco tomorrow.");
  assert.equal(weatherSpeech(SAMPLE, "today", "San Francisco", "Do I need an umbrella today?"), "Unlikely. 10 percent chance of rain in San Francisco today.");
  for (const period of ["now", "today", "tonight", "tomorrow"] as const) assert.doesNotMatch(weatherSpeech(SAMPLE, period, "X"), /[—–]|NaN|undefined/);
});

test("the weather service is asked for home or a named city, and a failure is never guessed over", async () => {
  const urls: string[] = [];
  const fetcher = (async (url: string) => {
    urls.push(url);
    if (url.includes("geocoding")) return new Response(JSON.stringify({ results: [{ name: "Tokyo", admin1: "Tokyo", country: "Japan", latitude: 35.68, longitude: 139.69 }] }));
    return new Response(JSON.stringify(SAMPLE));
  }) as unknown as typeof fetch;
  const home = async () => ({ name: "San Francisco", latitude: 37.77, longitude: -122.42 });
  assert.match((await weatherReply("What's the weather?", fetcher, home))!, /San Francisco/);
  assert.match(urls[0], /latitude=37\.77.*temperature_unit=fahrenheit/);
  assert.match((await weatherReply("What's the weather in Tokyo?", fetcher, home))!, /in Tokyo, Japan/);
  assert.match(urls[1], /geocoding.*name=Tokyo/);
  const failing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  assert.equal(await weatherReply("What's the weather?", failing, home), null);
  assert.equal(await weatherReply("What's the weather?", fetcher, async () => null), null);
  const nowhere = (async () => new Response(JSON.stringify({}))) as unknown as typeof fetch;
  assert.equal(await weatherReply("What's the weather in Atlantis?", nowhere, home), "I couldn't find a place called Atlantis.");
});

function deps(overrides: Partial<LineDeps> = {}): LineDeps {
  return {
    now: () => new Date("2026-10-23T01:12:00Z"), random: () => 0,
    activity: async () => ({ earlierToday: 3, previousAt: new Date() }), snapshot: async () => "Nothing's running.",
    model: async () => ({ name: "gpt-6.1-sol", unavailable: false }), lastReply: async () => null,
    saveFeedback: async () => true, lastAction: async () => null, ...overrides,
  };
}

test("weather and music answers come from live facts, not stale lines", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  const weather = await situationalReply("What's the weather in Tokyo tomorrow?", deps({ weather: async text => "Tomorrow in Tokyo: " + text.length }));
  assert.equal(weather?.situation, "weather");
  assert.match(weather!.speech, /^Tomorrow in Tokyo/);
  const offline = await situationalReply("Is it going to rain today?", deps({ weather: async () => null }));
  assert.match(offline!.speech, /weather service/);
  for (const text of ["What's the forecast for tomorrow?", "How's the weather outside?", "Do I need an umbrella today?", "Weather in Seattle"])
    assert.equal((await situationalReply(text, deps({ weather: async () => "ok" })))?.situation, "weather", text);
  const music = await situationalReply("Play some Spotify", deps());
  assert.match(music!.speech, /Spotify is (?:connected|linked) (?:to|in) Music Assistant/);
  assert.match(music!.speech, /Home Assistant/);
});

test("indoor temperature is never answered with the outdoor reading", async () => {
  const fetcher = (async () => new Response(JSON.stringify({ current: { temperature_2m: 72.6, weather_code: 0 } }))) as unknown as typeof fetch;
  const home = async () => ({ name: "San Francisco", latitude: 37.77, longitude: -122.42 });
  assert.equal(await weatherReply("What's the temperature in the house?", fetcher, home), "I don't have an indoor temperature sensor yet. Outside in San Francisco it's 73 degrees and clear.");
  assert.match((await weatherReply("Is it cold inside?", fetcher, home))!, /^I don't have an indoor/);
});

test("corrections and mid-sentence log requests are feedback", () => {
  for (const text of ["Okay, that was kind of a dumb answer. Log it as you should have only mentioned the voice.", "You got the drive count wrong. There are four.", "That was a bad answer."])
    assert.equal(isFeedback(text), true, text);
  for (const text of ["Log into my Amazon account.", "Was that a dumb question?"]) assert.equal(isFeedback(text), false, text);
});

test("today's weather is a weather question", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  for (const text of ["What's today's weather?", "What's the weather looking like?", "What's tomorrow's forecast?"])
    assert.equal((await situationalReply(text, deps({ weather: async () => "ok" })))?.situation, "weather", text);
});

test("the morning brief gives the time, weather and work, and says what it can't see", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  for (const text of ["Give me the morning brief.", "Brief me", "Catch me up", "What's my daily briefing?"])
    assert.equal((await situationalReply(text, deps({ weather: async () => "It's 70 degrees." })))?.situation, "brief", text);
  const reply = await situationalReply("Morning brief", deps({ now: () => new Date("2026-10-22T16:05:00Z"), weather: async () => "It's 70 degrees and clear in San Francisco." }));
  assert.equal(reply!.speech, "Good morning, Alex. It's 9:05 AM. It's 70 degrees and clear in San Francisco. Nothing's running. I couldn't check your email. Your calendar isn't connected yet.");
  const mail = await situationalReply("Brief me", deps({ weather: async () => "It's 70 degrees.", unreadEmail: async () => 3 }));
  assert.match(mail!.speech, /You have 3 unread emails; ask me what's in your inbox\./);
  const offline = await situationalReply("Brief me", deps({ weather: async () => null }));
  assert.match(offline!.speech, /couldn't reach the weather service/);
});

test("stop and a full systems check are answered instantly", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  for (const [text, situation] of [["Sandy, stop.", "cancel"], ["Stop talking", "cancel"], ["Run a full systems check.", "status"], ["Run diagnostics", "status"]] as const)
    assert.equal((await situationalReply(text, deps()))?.situation, situation, text);
});

test("asked if she is Jarvis, every built-in answer says she is Sandy", async () => {
  const { LINES } = await import("../lib/voice/sandy-lines.js");
  for (const line of LINES.jarvis) assert.match(line, /Sandy/, line);
});

test("the internet check is live: any probe answering means online, none means offline", async () => {
  const answering = (async (url: string) => {
    if (url.includes("down")) throw new Error("unreachable");
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  assert.equal((await checkInternet(answering, ["https://down.invalid/", "https://up.invalid/"])).online, true);
  assert.deepEqual(await checkInternet(answering, ["https://down.invalid/", "https://down2.invalid/"]), { online: false, ms: null });
  const broken = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
  assert.equal((await checkInternet(broken, ["https://a.invalid/"])).online, false);
});

test("is the internet up, and every status report, are answered from the live check", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  let checks = 0;
  const online = deps({ internet: async () => { checks++; return { online: true, ms: 140 }; } });
  for (const text of ["Is the internet up?", "Sandy, is the internet down?", "Are we online?", "Check the internet connection."]) {
    const reply = await situationalReply(text, online);
    assert.equal(reply?.situation, "internet", text);
    assert.equal(reply!.speech, "Yes, the server's internet is up. It reached the web in 140 milliseconds.");
  }
  const offline = deps({ internet: async () => ({ online: false, ms: null }) });
  assert.match((await situationalReply("Is the internet up?", offline))!.speech, /can't reach the internet right now/);
  assert.equal(await situationalReply("Is the internet up?", deps()), null);
  checks = 0;
  assert.equal((await situationalReply("Run a full systems check.", online))!.speech, "Status report. Internet is up. Nothing's running. Conversation is running on GPT-6.1 Sol.");
  assert.match((await situationalReply("Status report", offline))!.speech, /^Status report\. The server can't reach the internet/);
  await situationalReply("How are you?", online);
  assert.equal(checks, 1, "a plain how are you stays instant");
});

test("spending questions are answered from the cost log with the owner's budget", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  const asked: string[] = [];
  const spend = deps({ spend: async period => { asked.push(period); return period === "today" ? { spent: 0.1935, budget: 10 } : { spent: 41.5, budget: 100 }; } });
  for (const text of ["How much have I spent on models today?", "What's my AI spend today?", "How much did we spend today?"]) {
    const reply = await situationalReply(text, spend);
    assert.equal(reply?.situation, "spend", text);
    assert.equal(reply!.speech, "You've spent 19 cents on models today, against your 10 dollar daily budget. Our conversations through your ChatGPT account aren't billed per call, so they're not in that.");
  }
  assert.match((await situationalReply("How much have I spent this month?", spend))!.speech, /^You've spent 41\.50 dollars on models this month, against your 100 dollar monthly budget\./);
  assert.deepEqual(asked.slice(-1), ["month"]);
  assert.match((await situationalReply("How much have I spent today?", deps({ spend: async () => null })))!.speech, /couldn't read the cost log/);
  assert.equal(await situationalReply("How much have I spent today?", deps()), null);
  assert.equal(await situationalReply("How much did I spend on groceries today?", spend), null);
});

test("a short follow-up continues the last built-in answer: same place, new day; same day, new place", async () => {
  _resetOwnerForTests("Alex"); _resetRecentForTests();
  const after = (asked: string, situation = "weather") => deps({ lastAction: async () => ({ route: "local_response", situation, asked }) });
  assert.deepEqual(await followUp("And tomorrow?", after("What's the weather in Tokyo?")), { situation: "weather", asked: "What's the weather in Tokyo tomorrow" });
  assert.deepEqual(await followUp("What about London?", after("Will it rain tomorrow?")), { situation: "weather", asked: "What's the weather in London tomorrow" });
  assert.deepEqual(await followUp("And Tokyo?", after("What's the weather?")), { situation: "weather", asked: "What's the weather in Tokyo" });
  assert.deepEqual(await followUp("What about the weekend?", after("Will it rain tomorrow?")), { situation: "weather", asked: "Will it rain this weekend" });
  assert.deepEqual(await followUp("And this month?", after("How much have I spent on models today?", "spend")), { situation: "spend", asked: "How much have I spent this month" });
  // Not follow-ups: a lowercase topic, an answer that came from the model, a whole new request.
  assert.equal(await followUp("And the humidity?", after("What's the weather?")), null);
  assert.equal(await followUp("And tomorrow?", deps({ lastAction: async () => ({ route: "model", situation: null, asked: null }) })), null);
  assert.equal(await followUp("Book me a table for two tomorrow at the usual place please", after("What's the weather?")), null);
  // The whole turn: the forecast is asked for the continued question, and that question is what gets remembered.
  const asked: string[] = [];
  const reply = await situationalReply("And tomorrow?", deps({ lastAction: async () => ({ route: "local_response", situation: "weather", asked: "What's the weather in Tokyo?" }), weather: async text => { asked.push(text); return "Tomorrow in Tokyo: clear."; } }));
  assert.deepEqual([reply?.situation, reply?.speech, reply?.asked, asked[0]], ["weather", "Tomorrow in Tokyo: clear.", "What's the weather in Tokyo tomorrow", "What's the weather in Tokyo tomorrow"]);
});

test("the weekend forecast covers Saturday and Sunday from the week's numbers", async () => {
  assert.equal(when("Will it rain this weekend?"), "weekend");
  assert.equal((await situationalReply("Will it rain this weekend?", deps({ weather: async () => "ok" })))?.situation, "weather");
  const week = { daily: { time: ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"],
    weather_code: [0, 0, 0, 1, 61, 0, 0], temperature_2m_max: [70, 70, 70, 74.4, 66.2, 70, 70], temperature_2m_min: [55, 55, 55, 58.1, 54.6, 55, 55],
    precipitation_probability_max: [0, 0, 0, 10, 60, 0, 0] } };
  assert.equal(weatherSpeech(week, "weekend", "San Francisco"), "This weekend in San Francisco: Saturday mostly clear, high 74, low 58; Sunday rainy, high 66, low 55, 60 percent chance of rain.");
  assert.equal(weatherSpeech(week, "weekend", "San Francisco", "Will it rain this weekend?"), "Yes, likely. Up to 60 percent chance of rain in San Francisco this weekend.");
  assert.equal(weatherSpeech({ daily: {} }, "weekend", "San Francisco"), "I don't have a weekend forecast for San Francisco.");
});

test("adding to a bug report and asking for a feature are saved, not answered", async () => {
  const { isFeatureRequest } = await import("../lib/voice/feedback-phrases.js");
  for (const text of ["Add it to a bug report", "Also when you are responding, I can't type. Please add it to the bug report", "Make it a feature request", "Well that should be a feature", "File a feature request for Gmail sign-in"])
    assert.equal(isFeedback(text), true, text);
  for (const text of ["Make it a feature request", "Well that should be a feature", "File a feature request for Gmail sign-in"]) assert.equal(isFeatureRequest(text), true, text);
  for (const text of ["Add it to a bug report", "What features do you have?", "Add a feature to my app that exports CSV"]) assert.equal(isFeatureRequest(text), false, text);
});

test("the persona gives Sandy full authority and a fix for every filed report", async () => {
  const { readFileSync } = await import("node:fs");
  const persona = readFileSync(new URL("../../config/sandy-persona.txt", import.meta.url), "utf8");
  assert.match(persona, /Never tell them you lack authority or permission/);
  assert.match(persona, /a bug report or feature request also starts a fix at once/);
  assert.doesNotMatch(persona, /saving it as a bug report for the next review/);
});

test("inbox questions read the mailbox; writing, replying and other topics don't", async () => {
  const { emailLookup, emailCount } = await import("../lib/voice/email-voice.js");
  assert.deepEqual(emailLookup("Do I have any new emails?"), { tool: "email_list_unread", input: { limit: 10 } });
  assert.deepEqual(emailLookup("Check my Gmail"), { tool: "email_list_unread", input: { limit: 10 } });
  assert.deepEqual(emailLookup("Did I get an email from Sarah?"), { tool: "email_search", input: { query: "Sarah", limit: 6 } });
  for (const text of ["Send an email to Sarah saying I'm late", "Reply to that email", "What's the weather?", "Email is broken, file a bug report", "Build me an email parser"])
    assert.equal(emailLookup(text), null, text);
  assert.equal(emailCount("[UID 851] 2026-10-25 From: a - [New] x\n[UID 852] 2026-10-26 From: b - y"), 2);
  assert.equal(emailCount("No unread emails."), 0);
});

test("a wet sky with a low rain chance never says no rain", async () => {
  const drizzle = { daily: { weather_code: [51], temperature_2m_max: [74], temperature_2m_min: [61], precipitation_probability_max: [10] } };
  assert.equal(weatherSpeech(drizzle, "today", "San Francisco"), "Today in San Francisco: drizzly, high 74, low 61, only light rain likely.");
  assert.equal(weatherSpeech(SAMPLE, "today", "San Francisco"), "Today in San Francisco: partly cloudy, high 74, low 58, no rain expected.");
});
