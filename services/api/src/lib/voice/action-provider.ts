import { createHash } from "node:crypto";
import { z } from "zod";
import { config } from "../config/env.js";
import { platformActions, isPlatformAction, runPlatformAction } from "./platform-actions.js";

const Primitive = z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]);
export const ActionArguments = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), Primitive)
  .refine(value => Object.keys(value).length <= 20 && JSON.stringify(value).length <= 4000);
const Property = z.object({
  type: z.enum(["string", "number", "integer", "boolean"]),
  description: z.string().max(300).optional(),
  enum: z.array(Primitive).min(1).max(30).optional(),
  minimum: z.number().finite().optional(), maximum: z.number().finite().optional(),
  minLength: z.number().int().min(0).max(1000).optional(), maxLength: z.number().int().min(0).max(1000).optional(),
}).strict();
export const ActionManifest = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
  description: z.string().trim().min(1).max(500),
  read_only: z.boolean(),
  utterances: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  requires_confirmation: z.boolean(),
  args_schema: z.object({
    type: z.literal("object"),
    properties: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), Property),
    required: z.array(z.string()).max(20).default([]),
    additionalProperties: z.literal(false),
  }).strict(),
}).strict();
export type ProviderAction = z.infer<typeof ActionManifest>;
const Manifest = z.object({ actions: z.array(ActionManifest).max(50) }).strict();
const Result = z.object({
  action_id: z.string().uuid(), status: z.enum(["pending", "completed", "failed"]),
  speech: z.string().trim().min(1).max(1200),
}).strict();
export type ProviderResult = z.infer<typeof Result>;
export class ActionProviderError extends Error {}
export function providerConfigured(): boolean { return Boolean(config.SANDY_ACTION_PROVIDER_URL && config.SANDY_ACTION_PROVIDER_TOKEN); }
function baseUrl(): URL {
  if (!providerConfigured()) throw new ActionProviderError("No action provider is configured.");
  const url = new URL(config.SANDY_ACTION_PROVIDER_URL!);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search)
    throw new ActionProviderError("The action provider configuration is invalid.");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
async function request(path: string, body?: unknown): Promise<unknown> {
  const url = new URL(path, baseUrl());
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST", redirect: "error",
    headers: { Authorization: "Bearer " + config.SANDY_ACTION_PROVIDER_TOKEN, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(body === undefined ? 5000 : 15000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new ActionProviderError("The action provider is unavailable."); }
  const reader = response.body?.getReader();
  if (!reader) throw new ActionProviderError("The action provider returned no response.");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 262144) throw new ActionProviderError("The action provider response is too large.");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function listProviderActions(): Promise<ProviderAction[]> {
  if (!config.SANDY_ACTION_PROVIDER_URL && !config.SANDY_ACTION_PROVIDER_TOKEN) return [];
  const result = Manifest.parse(await request("actions"));
  if (new Set(result.actions.map(action => action.name)).size !== result.actions.length)
    throw new ActionProviderError("The action manifest contains duplicate names.");
  for (const action of result.actions) {
    if (Object.keys(action.args_schema.properties).length > 20 ||
      action.args_schema.required.some(key => !(key in action.args_schema.properties)))
      throw new ActionProviderError("The action argument schema is invalid.");
  }
  return result.actions;
}
export async function listActions(): Promise<ProviderAction[]> {
  // An optional home-action provider outage must not hide local platform controls.
  const external = await listProviderActions().catch(() => []);
  return [...platformActions, ...external.filter(action => !isPlatformAction(action.name))];
}
export function validateActionArgs(action: ProviderAction, value: unknown): Record<string, z.infer<typeof Primitive>> {
  const args = ActionArguments.parse(value);
  for (const key of action.args_schema.required) if (!(key in args)) throw new ActionProviderError("Required action information is missing.");
  for (const [key, val] of Object.entries(args)) {
    const rule = action.args_schema.properties[key];
    if (!rule) throw new ActionProviderError("Unexpected action argument.");
    if (rule.type === "integer" ? !Number.isInteger(val) : typeof val !== rule.type) throw new ActionProviderError("An action argument has the wrong type.");
    if (rule.enum && !rule.enum.includes(val)) throw new ActionProviderError("An action argument is not an allowed value.");
    if (typeof val === "number" && ((rule.minimum !== undefined && val < rule.minimum) || (rule.maximum !== undefined && val > rule.maximum)))
      throw new ActionProviderError("An action argument is out of range.");
    if (typeof val === "string" && ((rule.minLength !== undefined && val.length < rule.minLength) || (rule.maxLength !== undefined && val.length > rule.maxLength)))
      throw new ActionProviderError("An action argument is out of range.");
  }
  return args;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]));
  return value;
}
export function manifestHash(action: ProviderAction): string {
  return createHash("sha256").update(JSON.stringify(canonical(action))).digest("hex");
}
export async function runAction(name: string, args: unknown, requestId: string): Promise<ProviderResult> {
  if (isPlatformAction(name)) {
    const action = platformActions.find(action => action.name === name)!;
    const validated = validateActionArgs(action, args);
    try { return await runPlatformAction(name, validated, requestId); }
    catch {
      // Local operations have no provider status endpoint and must never be
      // polled there or repeated after an exception.
      return { action_id: requestId, status: "failed",
        speech: "The SandCastles operation failed. Check its current state before trying again." };
    }
  }
  const result = Result.parse(await request("actions/run", { name, args, request_id: requestId }));
  if (result.action_id !== requestId) throw new ActionProviderError("Action response identifier did not match.");
  return result;
}
export async function actionStatus(id: string): Promise<ProviderResult> {
  const result = Result.parse(await request("actions/" + encodeURIComponent(id)));
  if (result.action_id !== id) throw new ActionProviderError("Action response identifier did not match.");
  return result;
}
