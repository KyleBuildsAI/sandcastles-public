/**
 * Sandy controls SandCastles' schedules, loops and heartbeat (owner's report, 2026-10-29: "You should be able to
 * control every feature"). Written by Sandy's own repair job 91781751 and reviewed: it calls the dashboard's existing
 * handlers in process, takes no URL, shell or credential, and every change goes through Once confirmation. Results are
 * spoken as short sentences, never as the handler's JSON.
 */
import type { ProviderAction, ProviderResult } from "./action-provider.js";

// Reuse dashboard handlers, including validation and scheduler synchronization.
// No HTTP request, dashboard credential, arbitrary URL or shell is involved.
const operations = [
  ["schedules_list", "get", "/v1/schedules", "List scheduled tasks and loops"],
  ["schedule_get", "get", "/v1/schedules/:id", "Read a schedule or loop and its recent runs"],
  ["schedule_create", "post", "/v1/schedules", "Create a schedule or loop. body JSON: name, cron, timezone, exactly one of prompt or widget_id; optional description, assistant_id, project_id, enabled"],
  ["schedule_update", "put", "/v1/schedules/:id", "Update a schedule or loop. body JSON: name, description, cron, timezone, prompt, assistant_id, project_id, enabled"],
  ["schedule_delete", "delete", "/v1/schedules/:id", "Delete a schedule or loop"],
  ["schedule_enable", "post", "/v1/schedules/:id/enable", "Enable a schedule or loop"],
  ["schedule_disable", "post", "/v1/schedules/:id/disable", "Disable a schedule or loop"],
  ["schedule_run", "post", "/v1/schedules/:id/run-now", "Run a schedule or loop now"],
  ["heartbeat_get", "get", "/v1/heartbeat", "Read heartbeat settings and recent beats"],
  ["heartbeat_update", "put", "/v1/heartbeat/config", "Update heartbeat settings. body JSON: enabled, interval_minutes, checklist, quiet_enabled, quiet_start, quiet_end, notify_push"],
  ["heartbeat_run", "post", "/v1/heartbeat/beat-now", "Run a heartbeat now"],
] as const;

export const platformActions: ProviderAction[] = operations.map(([name, method, path, description]) => {
  const properties: ProviderAction["args_schema"]["properties"] = {};
  if (path.includes(":id")) properties.id = { type: "string", description: "Schedule UUID", maxLength: 36 };
  if (method === "put" || name === "schedule_create")
    properties.body = { type: "string", description: "JSON object containing the requested fields", maxLength: 1000 };
  return { name: "sandcastles_" + name, description, read_only: method === "get", requires_confirmation: method !== "get",
    args_schema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false } };
});

export function isPlatformAction(name: string): boolean {
  return platformActions.some(action => action.name === name);
}

type Handler = (req: any, res: any, next: (error?: unknown) => void) => unknown;
type Route = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: Handler }[] } };
type Loader = (feature: "schedules" | "heartbeat") => Promise<{ default: { stack: Route[] } }>;
// Express types a router's stack loosely; only path, methods and the single handler are read here.
const loadRouter: Loader = async feature => (feature === "schedules"
  ? import("../../routes/schedules.js") : import("../../routes/heartbeat.js")) as unknown as Promise<{ default: { stack: Route[] } }>;

export async function runPlatformAction(name: string, args: Record<string, unknown>, requestId: string, load: Loader = loadRouter): Promise<ProviderResult> {
  const op = operations.find(([key]) => "sandcastles_" + key === name);
  if (!op) throw new Error("Unknown SandCastles action");
  const [, method, path] = op;
  const spec = platformActions.find(action => action.name === name)!;
  if (Object.keys(args).some(key => !Object.hasOwn(spec.args_schema.properties, key)) ||
      spec.args_schema.required.some(key => typeof args[key] !== "string")) throw new Error("Invalid SandCastles arguments");
  if (path.includes(":id") && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(args.id)))
    throw new Error("Invalid schedule ID");
  const body = args.body === undefined ? {} : JSON.parse(String(args.body));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("body must be a JSON object");
  const router = (await load(path.startsWith("/v1/schedules") ? "schedules" : "heartbeat")).default;
  const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method])?.route;
  if (!route || route.stack.length !== 1) throw new Error("SandCastles handler unavailable");
  let status = 200;
  return new Promise((resolve, reject) => {
    const res = { status(code: number) { status = code; return res; }, json(value: unknown) {
      resolve({ action_id: requestId, status: status >= 400 ? "failed" : "completed", speech: spokenResult(name, status, value) }); return res;
    } };
    Promise.resolve(route.stack[0].handle({ body, params: { id: args.id }, query: {} }, res, reject)).catch(reject);
  });
}

type Row = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;
function when(value: unknown): string | null {
  const date = typeof value === "string" || value instanceof Date ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  return date.toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" }).replace(":00", "");
}
/** A schedule as words: "Morning brief, on, next Fri 8 AM". */
function scheduleLine(row: Row): string {
  const next = when(row.next_run_at);
  return [text(row.name) ?? "Unnamed", row.enabled === false ? "off" : "on", next && row.enabled !== false ? "next " + next : null].filter(Boolean).join(", ");
}
/** What Sandy says after a platform control ran. Handler errors keep their own short message. */
export function spokenResult(name: string, status: number, value: unknown): string {
  const body = (value && typeof value === "object" ? value : {}) as Row;
  if (status >= 400) return "SandCastles didn't accept that" + (text(body.error) ? ": " + String(body.error).slice(0, 160) : ".") + " Nothing was changed.";
  const schedule = (body.schedule && typeof body.schedule === "object" ? body.schedule : body) as Row;
  const label = text(schedule.name) ?? "the schedule";
  switch (name) {
    case "sandcastles_schedules_list": {
      const rows = Array.isArray(body.schedules) ? body.schedules as Row[] : [];
      if (!rows.length) return "You don't have any schedules or loops yet.";
      const on = rows.filter(row => row.enabled !== false).length;
      return `You have ${rows.length} schedule${rows.length === 1 ? "" : "s"}, ${on} on: ` + rows.slice(0, 6).map(scheduleLine).join("; ") + (rows.length > 6 ? `; and ${rows.length - 6} more.` : ".");
    }
    case "sandcastles_schedule_get": return scheduleLine(schedule) + (text(schedule.cron) ? `, cron ${schedule.cron}` : "") + ".";
    case "sandcastles_schedule_create": return `Created ${label}.` + (when(schedule.next_run_at) ? ` First run ${when(schedule.next_run_at)}.` : "");
    case "sandcastles_schedule_update": return `Updated ${label}.`;
    case "sandcastles_schedule_delete": return "Deleted it.";
    case "sandcastles_schedule_enable": return `${label[0].toUpperCase() + label.slice(1)} is on.`;
    case "sandcastles_schedule_disable": return `${label[0].toUpperCase() + label.slice(1)} is off.`;
    case "sandcastles_schedule_run": return `Started ${label} now.`;
    case "sandcastles_heartbeat_get": {
      const config = (body.config && typeof body.config === "object" ? body.config : {}) as Row;
      if (config.enabled === false) return "The heartbeat is off.";
      const parts = [`The heartbeat is on, every ${config.interval_minutes ?? 30} minutes`];
      if (when(body.next_beat_at)) parts.push(`next at ${when(body.next_beat_at)}`);
      if (config.quiet_enabled) parts.push(`quiet from ${config.quiet_start} to ${config.quiet_end}`);
      return parts.join(", ") + ".";
    }
    case "sandcastles_heartbeat_update": return "Heartbeat settings updated.";
    case "sandcastles_heartbeat_run": return "Running a heartbeat now.";
    default: return "Done.";
  }
}
