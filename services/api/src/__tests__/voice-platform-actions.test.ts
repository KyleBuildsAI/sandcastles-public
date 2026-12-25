import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { platformActions, isPlatformAction, runPlatformAction, spokenResult } from "../lib/voice/platform-actions.js";

const id = "12345678-1234-1234-1234-123456789012";
const requestId = "87654321-4321-4321-4321-210987654321";

test("platform controls are available without a provider and every mutation requires confirmation", () => {
  assert.equal(platformActions.length, 11);
  for (const action of platformActions) {
    assert.equal(isPlatformAction(action.name), true);
    assert.equal(action.requires_confirmation, !action.read_only);
    assert.equal(action.args_schema.additionalProperties, false);
  }
  assert.equal(isPlatformAction("sandcastles_arbitrary_url"), false);
});

test("all controls dispatch exactly once to an existing dashboard handler with the original body and ID", async () => {
  for (const action of platformActions) {
    const feature = action.name.includes("heartbeat") ? "heartbeat" : "schedules";
    const source = readFileSync(new URL(`../routes/${feature}.ts`, import.meta.url).pathname.replace('/dist/', '/src/'), "utf8");
    const args: Record<string, string> = {};
    if (action.args_schema.properties.id) args.id = id;
    if (action.args_schema.properties.body) args.body = JSON.stringify({ enabled: false });
    let calls = 0;
    // Build fixtures from actual route declarations so stale paths/methods fail.
    const stack = [...source.matchAll(/router\.(get|post|put|delete)\("([^"]+)"/g)].map((match) => ({ route: {
      path: match[2], methods: { [match[1]]: true }, stack: [{ handle: (req: any, res: any) => {
        calls++;
        assert.deepEqual(req.body, args.body ? { enabled: false } : {});
        assert.equal(req.params.id, args.id);
        res.status(201).json({ accepted: true });
      } }],
    } }));
    const result = await runPlatformAction(action.name, args, requestId, async selected => {
      assert.equal(selected, feature); return { default: { stack } };
    });
    assert.equal(calls, 1, action.name);
    assert.equal(result.status, "completed");
    assert.equal(result.action_id, requestId);
    assert.doesNotMatch(result.speech, /[{}"]/, "spoken, not JSON");
  }
});

test("unknown operations, invalid IDs and malformed bodies never load or invoke handlers", async () => {
  const load = async (): Promise<never> => { assert.fail("must not load a router"); };
  for (const [name, args] of [
    ["other", {}], ["sandcastles_schedule_get", { id: "../auth" }],
    ["sandcastles_schedule_create", { body: "[1]" }],
    ["sandcastles_schedule_create", { body: "null" }],
    ["sandcastles_schedule_create", { body: "{" }],
    ["sandcastles_heartbeat_get", { url: "https://example.com" }],
    ["sandcastles_schedule_create", {}],
  ] as [string, Record<string, unknown>][]) {
    await assert.rejects(runPlatformAction(name, args, requestId, load));
  }
});

test("handler errors stay failures and are never retried", async () => {
  let calls = 0;
  const load = async () => ({ default: { stack: [{ route: {
    path: "/v1/heartbeat/config", methods: { put: true }, stack: [{ handle: (_req: any, res: any) => {
      calls++; res.status(400).json({ error: "invalid setting" });
    } }],
  } }] } });
  const result = await runPlatformAction("sandcastles_heartbeat_update", { body: "{}" }, requestId, load);
  assert.equal(result.status, "failed"); assert.equal(calls, 1);
  assert.match(result.speech, /invalid setting/);
});

test("results are spoken as short sentences in the owner's time zone, never as JSON", () => {
  const list = spokenResult("sandcastles_schedules_list", 200, { schedules: [
    { name: "Morning brief", enabled: true, next_run_at: "2026-10-30T15:00:00Z" }, { name: "UFC predictions", enabled: false }] });
  assert.equal(list, "You have 2 schedules, 1 on: Morning brief, on, next Fri 8 AM; UFC predictions, off.");
  assert.equal(spokenResult("sandcastles_schedules_list", 200, { schedules: [] }), "You don't have any schedules or loops yet.");
  assert.equal(spokenResult("sandcastles_schedule_disable", 200, { schedule: { name: "morning brief" } }), "Morning brief is off.");
  assert.equal(spokenResult("sandcastles_heartbeat_get", 200, { config: { enabled: true, interval_minutes: 30, quiet_enabled: true, quiet_start: "22:00", quiet_end: "07:00" }, next_beat_at: "2026-10-30T15:30:00Z" }),
    "The heartbeat is on, every 30 minutes, next at Fri 8:30 AM, quiet from 22:00 to 07:00.");
  assert.equal(spokenResult("sandcastles_schedule_update", 404, { error: "Schedule not found" }), "SandCastles didn't accept that: Schedule not found Nothing was changed.");
});
