import { calendar_v3, auth as gauth } from "@googleapis/calendar";
import { existsSync } from "node:fs";
import { googleUserCredentials, connectionGeneration } from "../security/google-connect.js";

const SERVICE_ACCOUNT_PATH = process.env.GOOGLE_SERVICE_ACCOUNT_PATH ?? "";
const SERVICE_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID ?? "primary";

let calendarClient: { client: calendar_v3.Calendar; calendarId: string; generation: number } | null = null;

// The owner's own calendar when they have signed in with Google; otherwise the service account, which sees only
// calendars shared with it.
async function getCalendar(): Promise<{ client: calendar_v3.Calendar; calendarId: string }> {
  if (calendarClient && calendarClient.generation === connectionGeneration()) return calendarClient;
  const user = await googleUserCredentials();
  if (user) {
    const oauth = new gauth.OAuth2(user.clientId, user.clientSecret);
    oauth.setCredentials({ refresh_token: user.refreshToken });
    calendarClient = { client: new calendar_v3.Calendar({ auth: oauth }), calendarId: "primary", generation: connectionGeneration() };
    return calendarClient;
  }
  if (!SERVICE_ACCOUNT_PATH || !existsSync(SERVICE_ACCOUNT_PATH)) {
    throw new Error("Google Calendar not configured. Sign in with Google from Sandy's Settings, or place a service account key at config/google/service-account.json.");
  }
  const authClient = new gauth.GoogleAuth({
    keyFile: SERVICE_ACCOUNT_PATH,
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
  calendarClient = { client: new calendar_v3.Calendar({ auth: authClient }), calendarId: SERVICE_CALENDAR_ID, generation: connectionGeneration() };
  return calendarClient;
}

async function listEvents(input: Record<string, unknown>): Promise<string> {
  const { client, calendarId } = await getCalendar();
  const date = (input.date as string) ?? new Date().toISOString().split("T")[0];
  const days = (input.days as number) ?? 1;
  const maxResults = (input.max_results as number) ?? 20;

  const timeMin = new Date(`${date}T00:00:00`).toISOString();
  const timeMax = new Date(new Date(`${date}T00:00:00`).getTime() + days * 86400000).toISOString();

  const res = await client.events.list({
    calendarId,
    timeMin,
    timeMax,
    maxResults,
    singleEvents: true,
    orderBy: "startTime",
  });

  const events = res.data.items ?? [];
  if (events.length === 0) return "No events found.";

  return events.map((e) => {
    const start = e.start?.dateTime ?? e.start?.date ?? "unknown";
    const end = e.end?.dateTime ?? e.end?.date ?? "";
    return `- ${e.summary ?? "(no title)"} | ${start} → ${end}${e.location ? ` | ${e.location}` : ""}${e.id ? ` [id: ${e.id}]` : ""}`;
  }).join("\n");
}

async function createEvent(input: Record<string, unknown>): Promise<string> {
  const { client, calendarId } = await getCalendar();
  const { summary, start, end, description, location } = input as {
    summary: string; start: string; end: string; description?: string; location?: string;
  };

  if (!summary || !start || !end) return "Error: summary, start, and end are required.";

  const res = await client.events.insert({
    calendarId,
    requestBody: {
      summary,
      description,
      location,
      start: { dateTime: start },
      end: { dateTime: end },
    },
  });

  return `Event created: "${res.data.summary}" (${res.data.htmlLink ?? res.data.id})`;
}

async function updateEvent(input: Record<string, unknown>): Promise<string> {
  const { client, calendarId } = await getCalendar();
  const eventId = input.event_id as string;
  if (!eventId) return "Error: event_id is required.";

  const patch: calendar_v3.Schema$Event = {};
  if (input.summary) patch.summary = input.summary as string;
  if (input.description) patch.description = input.description as string;
  if (input.location) patch.location = input.location as string;
  if (input.start) patch.start = { dateTime: input.start as string };
  if (input.end) patch.end = { dateTime: input.end as string };

  const res = await client.events.patch({
    calendarId,
    eventId,
    requestBody: patch,
  });

  return `Event updated: "${res.data.summary}"`;
}

async function deleteEvent(input: Record<string, unknown>): Promise<string> {
  const { client, calendarId } = await getCalendar();
  const eventId = input.event_id as string;
  if (!eventId) return "Error: event_id is required.";

  await client.events.delete({
    calendarId,
    eventId,
  });

  return `Event deleted: ${eventId}`;
}

export async function executeCalendarTool(toolName: string, input: Record<string, unknown>): Promise<string> {
  try {
    switch (toolName) {
      case "calendar_list_events": return await listEvents(input);
      case "calendar_create_event": return await createEvent(input);
      case "calendar_update_event": return await updateEvent(input);
      case "calendar_delete_event": return await deleteEvent(input);
      default: return `Unknown calendar tool: ${toolName}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Calendar error: ${msg}`;
  }
}
