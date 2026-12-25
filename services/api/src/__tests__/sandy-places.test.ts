import { test } from "node:test";
import assert from "node:assert/strict";
import { placeAsk, parsePlace, rankPlaces, placesSpeech, placeCards, placeSuggestions, rememberPlaces, placeFollowUp, spokenStreet, type MapsItem } from "../lib/voice/places.js";

// Google Maps result lines for "Thai food near Springfield".
const ITEMS: MapsItem[] = [
 {
  "name": "Golden Bowl Thai Bistro",
  "href": "https://www.google.com/maps/place/Golden+Bowl+Thai+Bistro/da",
  "lines": [
   "Golden Bowl Thai Bistro",
   "Sponsored",
   "\ue5d4",
   "Golden Bowl Thai Bistro",
   "4.7(195)",
   "Thai restaurant \u00b7 21028 Harbor Boulevard",
   "Open \u00b7 Closes 9:30\u202fPM",
   "\u00a0",
   "Thai food",
   "Good Thai Food",
   "Visit Site"
  ]
 },
 {
  "name": "Blue Lotus Thai Restaurant",
  "href": "https://www.google.com/maps/place/Blue+Lotus+Thai+Restauran",
  "lines": [
   "Blue Lotus Thai Restaurant",
   "Blue Lotus Thai Restaurant",
   "4.3(193)",
   "Thai restaurant \u00b7 \ue934 \u00b7 5665 Las Palmas Rd",
   "Comfy, busy curry-&-noodle hut",
   "Open \u00b7 Closes 9\u202fPM",
   "\u00a0",
   "\uea74",
   "Order online"
  ]
 },
 {
  "name": "Thai Orchid",
  "href": "https://www.google.com/maps/place/Thai+Orchid/data=!4m7!3m6!1",
  "lines": [
   "Thai Orchid",
   "Thai Orchid",
   "4.3(121)",
   "Thai restaurant \u00b7 \ue934 \u00b7 23305 Magnolia Dr",
   "Relaxed Thai eatery with a big menu",
   "Open \u00b7 Closes 9:30\u202fPM",
   "\u00a0",
   "\uea74",
   "Order online"
  ]
 },
 {
  "name": "Saffron restaurant",
  "href": "https://www.google.com/maps/place/Saffron+restaurant/data=!4m7!",
  "lines": [
   "Saffron restaurant",
   "Saffron restaurant",
   "4.7(350)",
   "Thai restaurant \u00b7 \ue934 \u00b7 5780 Cascade Ave Ste B",
   "Open \u00b7 Closes 9\u202fPM",
   "\u00a0",
   "\uea74",
   "Order online"
  ]
 }
];

test("questions about places to go are recognized, with the town and not the next clause", () => {
  assert.deepEqual(placeAsk("I want to get some Thai food near Springfield. Where should I go?"), { what: "Thai food", near: "Springfield", openNow: false, query: "Thai food near Springfield" });
  assert.equal(placeAsk("Where can I get good coffee near Cedar Hills open now?")?.near, "Cedar Hills");
  assert.equal(placeAsk("Where can I get good coffee near Cedar Hills open now?")?.openNow, true);
  assert.equal(placeAsk("best sushi in Marlow")?.query, "sushi near Marlow");
  assert.equal(placeAsk("Find me a pharmacy nearby")?.near, null);
  for (const said of ["How do I cook Thai food?", "What's the best food for my dog?", "Tell me a joke", "What's the weather in Springfield?"]) assert.equal(placeAsk(said), null, said);
});

test("each Maps result becomes fields, and ads keep their place but not their ad copy", () => {
  const sponsored = parsePlace(ITEMS[0]);
  assert.equal(sponsored.rating, 4.7); assert.equal(sponsored.reviews, 195);
  assert.equal(sponsored.description, null);
  const basil = parsePlace(ITEMS[1]);
  assert.deepEqual([basil.category, basil.address, basil.open, basil.orderOnline], ["Thai restaurant", "5665 Las Palmas Rd", true, true]);
  assert.equal(basil.description, "Comfy, busy curry-&-noodle hut");
  assert.match(basil.hours!, /^Open · Closes 9 PM$/);
  assert.match(basil.mapsUrl ?? "", /^https:\/\/www\.google\.com\/maps\/place\//);
});

test("ranking weighs rating by review count, drops duplicates, and the spoken answer names real places", () => {
  const ranked = rankPlaces([...ITEMS, ITEMS[3]].map(parsePlace), false);
  assert.equal(ranked[0].name, "Saffron restaurant", "4.7 from 350 beats 4.7 from 195");
  assert.equal(ranked.filter(p => p.name === "Saffron restaurant").length, 1);
  const ask = placeAsk("Thai food near Springfield")!;
  const speech = placesSpeech(ask, ranked, "Springfield");
  assert.match(speech, /^Here are three good spots for Thai food near Springfield\. Saffron restaurant is the top pick, 4\.7 from 350 reviews, on Cascade Avenue, open until 9 PM\./);
  assert.doesNotMatch(speech, /sources|Tripadvisor|chat/);
  const cards = placeCards(ranked, "Springfield");
  assert.equal(cards[0].maps_query, "Saffron restaurant, 5780 Cascade Ave Ste B, Springfield");
  assert.equal(cards[0].order_url, "https://www.doordash.com/search/store/Saffron%20restaurant/");
  assert.deepEqual(placeSuggestions(ranked, ask), ["Directions to Saffron restaurant", "Order from Saffron restaurant on DoorDash", "Which ones are open late?", "More Thai food options"]);
  const closedTop = rankPlaces([{ ...parsePlace(ITEMS[3]), open: false, hours: "Closed · Opens 11 AM" }, parsePlace(ITEMS[2])], false);
  assert.equal(closedTop[0].name, "Thai Orchid", "an open place comes before a better-rated closed one");
  const fewReviews = rankPlaces([{ ...parsePlace(ITEMS[1]), name: "Tiny New Spot", rating: 5, reviews: 1 }, ...ITEMS.slice(1).map(parsePlace)], false);
  assert.notEqual(placeCards(fewReviews, "Springfield")[0].title, "Tiny New Spot", "the first card is the first place Sandy names");
  const night = ITEMS.map(parsePlace).map(p => ({ ...p, open: false, hours: "Closed · Opens 7 AM" }));
  assert.match(placesSpeech(placeAsk("coffee near Cedar Hills")!, rankPlaces(night, false), "Cedar Hills"), /^Everything I found for coffee near Cedar Hills is closed right now\. The best rated: /);
  assert.equal(spokenStreet("22776 Ventura Blvd D"), "Ventura Boulevard");
  assert.equal(spokenStreet("15928 Ventura Blvd #123"), "Ventura Boulevard");
});

test("follow-ups build on the last list: directions, open late, and more options", () => {
  const ranked = rankPlaces(ITEMS.map(parsePlace), false);
  rememberPlaces("s1", placeAsk("Thai food near Springfield")!, "Springfield", ranked);
  const directions = placeFollowUp("Directions to Saffron", "s1");
  assert.match(directions!.speech, /^Here's Saffron restaurant on Cascade Avenue/);
  assert.equal(directions!.cards!.length, 1);
  assert.match(placeFollowUp("Which ones are open late?", "s1")!.speech, /^Open latest: (Golden Bowl Thai Bistro|Thai Orchid) until 9:30 PM/);
  assert.match(placeFollowUp("More Thai food options", "s1")!.speech, /^A few more: Thai Orchid/);
  assert.equal(placeFollowUp("Directions to Saffron", "another-session"), null);
  assert.equal(placeFollowUp("What's the weather?", "s1"), null);
});
