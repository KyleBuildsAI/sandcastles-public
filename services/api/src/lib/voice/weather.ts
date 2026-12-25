import { query } from "../db.js";

/**
 * Weather from Open-Meteo (free, no key or account) for the owner's saved home location, or a city they name.
 * Answers are built from the numbers returned, never from a model, and a failure returns null so Sandy says so.
 */
export interface Place { name: string; latitude: number; longitude: number }
export type When = "now" | "today" | "tonight" | "tomorrow" | "weekend";

const FORECAST = "https://api.open-meteo.com/v1/forecast";
const GEOCODE = "https://geocoding-api.open-meteo.com/v1/search";
const TIMEOUT_MS = 4000;
const CONDITIONS: Array<[number[], string]> = [
  [[0], "clear"], [[1], "mostly clear"], [[2], "partly cloudy"], [[3], "overcast"], [[45, 48], "foggy"],
  [[51, 53, 55, 56, 57], "drizzly"], [[61, 63, 65, 66, 67, 80, 81, 82], "rainy"], [[71, 73, 75, 77, 85, 86], "snowy"], [[95, 96, 99], "stormy"],
];

export function condition(code: unknown): string {
  return CONDITIONS.find(([codes]) => codes.includes(Number(code)))?.[1] ?? "mixed";
}

export function when(text: string): When {
  const t = text.toLowerCase();
  if (/\btomorrow\b/.test(t)) return "tomorrow";
  if (/\btonight\b|\bthis evening\b/.test(t)) return "tonight";
  if (/\bweekend\b/.test(t)) return "weekend";
  if (/\btoday\b|\bforecast\b|\bhigh\b|\blow\b|\bumbrella\b|\brain\b|\bsnow\b/.test(t)) return "today";
  return "now";
}

/** The city in "weather in Tokyo" or "forecast for Paris tomorrow", if one was named. */
export function namedPlace(text: string): string | null {
  const match = /\b(?:in|for|at)\s+([a-z][a-z .'-]{1,60}?)(?:\s+(?:today|tonight|tomorrow|right now|this (?:week|weekend|evening)))?[?.!]*$/i.exec(text.trim());
  const place = match?.[1].trim();
  // Times and rooms are not places to look up: "forecast for tomorrow", "weather at home".
  return place && !/^(?:the |my )?(?:house|home|here|living room|kitchen|bedroom|office|garage)$|^(?:today|tonight|tomorrow|now|right now|the weekend|this (?:week|weekend|evening))$/i.test(place) ? place : null;
}

export function parsePlace(value: unknown): Place | null {
  const [name, latitude, longitude] = String(value ?? "").split("|").map(part => part.trim());
  const lat = Number(latitude), lon = Number(longitude);
  return name && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { name, latitude: lat, longitude: lon } : null;
}

export async function homePlace(execute: typeof query = query): Promise<Place | null> {
  const result = await execute<{ value: unknown }>("SELECT value FROM core_memory WHERE key='weather_location'");
  return parsePlace(result.rows[0]?.value);
}

async function getJson(url: string, fetcher: typeof fetch): Promise<any> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error("weather service " + response.status);
  return response.json();
}

async function geocode(name: string, fetcher: typeof fetch): Promise<Place | null> {
  const data = await getJson(GEOCODE + "?" + new URLSearchParams({ name, count: "1", language: "en", format: "json" }), fetcher);
  const hit = data?.results?.[0];
  if (!hit || !Number.isFinite(hit.latitude) || !Number.isFinite(hit.longitude)) return null;
  // "Atlantis, Florida": say which place was found, so a surprising match is obvious.
  const region = [hit.admin1, hit.country].find(part => typeof part === "string" && part && part !== hit.name);
  return { name: String(hit.name) + (region ? ", " + region : ""), latitude: hit.latitude, longitude: hit.longitude };
}

const round = (value: unknown) => Math.round(Number(value));
function rain(chance: unknown): string {
  const percent = round(chance);
  if (!Number.isFinite(percent)) return "";
  return percent >= 50 ? `, ${percent} percent chance of rain` : percent >= 20 ? `, a ${percent} percent chance of rain` : ", no rain expected";
}
/** The rain phrase, unless the sky itself is wet: then a low chance means light rain is possible, not none. */
function rainFor(chance: unknown, sky: string): string {
  const said = rain(chance);
  return said === ", no rain expected" && /drizzly|rainy|stormy|snowy/.test(sky) ? ", only light rain likely" : said;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Saturday and Sunday from the week's forecast (only Sunday once it is Sunday). */
function weekendSpeech(daily: any, place: string, text: string): string {
  const days = (Array.isArray(daily.time) ? daily.time : []).map((date: string, index: number) => ({ index, day: new Date(date + "T12:00:00Z").getUTCDay() }))
    .filter((entry: { day: number }) => entry.day === 6 || entry.day === 0).slice(0, 2);
  if (!days.length) return `I don't have a weekend forecast for ${place}.`;
  const chance = Math.max(...days.map((entry: { index: number }) => round(daily.precipitation_probability_max?.[entry.index])).filter(Number.isFinite));
  if (/\b(?:rain|umbrella)\b/i.test(text)) {
    if (!Number.isFinite(chance)) return `I don't have a rain chance for ${place} this weekend.`;
    return chance >= 50 ? `Yes, likely. Up to ${chance} percent chance of rain in ${place} this weekend.`
      : chance >= 20 ? `Possibly. Up to ${chance} percent chance of rain in ${place} this weekend.`
      : `Unlikely. At most ${chance} percent chance of rain in ${place} this weekend.`;
  }
  const parts = days.map((entry: { index: number; day: number }) =>
    `${DAYS[entry.day]} ${condition(daily.weather_code?.[entry.index])}, high ${round(daily.temperature_2m_max?.[entry.index])}, low ${round(daily.temperature_2m_min?.[entry.index])}`);
  return `This weekend in ${place}: ${parts.join("; ")}${rain(chance)}.`;
}

/** One spoken sentence or two from Open-Meteo's numbers. */
export function weatherSpeech(data: any, period: When, place: string, text = ""): string {
  if (period === "weekend") return weekendSpeech(data?.daily ?? {}, place, text);
  const day = period === "tomorrow" ? 1 : 0, daily = data?.daily ?? {}, current = data?.current ?? {};
  const high = round(daily.temperature_2m_max?.[day]), low = round(daily.temperature_2m_min?.[day]);
  const chance = daily.precipitation_probability_max?.[day], sky = condition(daily.weather_code?.[day]);
  if (/\b(?:rain|umbrella)\b/i.test(text)) {
    const percent = round(chance), label = period === "tomorrow" ? "tomorrow" : "today";
    if (!Number.isFinite(percent)) return `I don't have a rain chance for ${place} ${label}.`;
    return percent >= 50 ? `Yes, likely. ${percent} percent chance of rain in ${place} ${label}.`
      : percent >= 20 ? `Possibly. ${percent} percent chance of rain in ${place} ${label}.`
      : `Unlikely. ${percent} percent chance of rain in ${place} ${label}.`;
  }
  if (period === "now") {
    const temperature = round(current.temperature_2m), feels = round(current.apparent_temperature);
    const feel = Number.isFinite(feels) && Math.abs(feels - temperature) >= 4 ? `, feels like ${feels}` : "";
    return `It's ${temperature} degrees and ${condition(current.weather_code)} in ${place}${feel}. Today's high is ${high}${rain(chance)}.`;
  }
  if (period === "tonight") return `Tonight in ${place}: ${condition(current.weather_code)}, down to ${low} degrees${rain(chance)}.`;
  return `${period === "tomorrow" ? "Tomorrow" : "Today"} in ${place}: ${sky}, high ${high}, low ${low}${rainFor(chance, sky)}.`;
}

const INDOORS = /\b(?:inside|indoors|in (?:the |my )?(?:house|home|room|office|bedroom|kitchen|living room|garage|apartment))\b/i;

/** Sandy's weather answer, or null when the location or the service is unavailable. */
export async function weatherReply(text: string, fetcher: typeof fetch = fetch, home: () => Promise<Place | null> = homePlace): Promise<string | null> {
  try {
    // There is no indoor sensor; say so and give the outdoor reading instead of passing one off as the other.
    if (INDOORS.test(text)) {
      const place = await home();
      if (!place) return "I don't have an indoor temperature sensor yet.";
      const params = new URLSearchParams({ latitude: String(place.latitude), longitude: String(place.longitude), timezone: "auto", current: "temperature_2m,weather_code", temperature_unit: "fahrenheit" });
      const now = (await getJson(FORECAST + "?" + params, fetcher))?.current ?? {};
      return `I don't have an indoor temperature sensor yet. Outside in ${place.name} it's ${round(now.temperature_2m)} degrees and ${condition(now.weather_code)}.`;
    }
    const named = namedPlace(text);
    const place = named ? await geocode(named, fetcher) : await home();
    if (!place) return named ? `I couldn't find a place called ${named}.` : null;
    const params = new URLSearchParams({
      latitude: String(place.latitude), longitude: String(place.longitude), timezone: "auto", forecast_days: when(text) === "weekend" ? "7" : "2",
      current: "temperature_2m,apparent_temperature,weather_code", temperature_unit: "fahrenheit",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    });
    return weatherSpeech(await getJson(FORECAST + "?" + params, fetcher), when(text), place.name, text);
  } catch {
    return null;
  }
}
