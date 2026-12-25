/**
 * End-to-end smoke test (`npm run smoke`).
 *
 * Assumes the docker compose stack is UP. Submits one trivial orchestrated
 * task through the REAL API (POST /v1/tasks) and polls until it completes.
 * This is the only test in the repo that touches live services; it proves
 * API -> planner -> queue -> worker -> Postgres wiring end to end.
 *
 * Model cost note: model choice is owned by the server's routing rules,
 * not by this test. Planning is pinned to the frontier tier by the
 * 'orchestrator-planning' routing rule; execution follows the assigned
 * assistant's tier (cheap fast-tier by default for a trivial one-step
 * task). When the LM Studio workstation is up, local-first rules make
 * execution free. Expect roughly a cent per run, dominated by the single
 * planning call.
 *
 * Env:
 *   API_URL           default http://localhost:3100 (inside the lxc)
 *   SANDCASTLES_TOKEN optional bearer token when auth is enabled
 *   SMOKE_TIMEOUT_MS  default 300000 (5 minutes)
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const API_URL = (process.env.API_URL ?? "http://localhost:3100").replace(/\/$/, "");
const TOKEN = process.env.SANDCASTLES_TOKEN ?? "";
const TIMEOUT_MS = parseInt(process.env.SMOKE_TIMEOUT_MS ?? "300000", 10);
const POLL_MS = 3000;

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

function headers(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (TOKEN) h["Authorization"] = `Bearer ${TOKEN}`;
  return h;
}

async function getJson(path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_URL}${path}`, { headers: headers() });
  const body = await res.json() as Record<string, unknown>;
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

test("smoke: a trivial task submitted through the real API runs to completion", async () => {
  // Health first, so a down stack fails in one second with a clear message.
  const health = await fetch(`${API_URL}/health`).catch((err) => {
    throw new Error(`API unreachable at ${API_URL} (${err instanceof Error ? err.message : err}). Is docker compose up?`);
  });
  assert.ok(health.ok, `API /health returned ${health.status}`);

  const submit = await fetch(`${API_URL}/v1/tasks`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      message:
        "Smoke test: reply with the single word OK. This is a trivial one-step request; " +
        "plan exactly one subtask and do not use any tools.",
    }),
  });
  const submitted = await submit.json() as { task_id?: string; status?: string; error?: string };
  assert.equal(submit.status, 202, `POST /v1/tasks -> ${submit.status}: ${JSON.stringify(submitted)}`);
  assert.ok(submitted.task_id, "response carries a task_id");
  const taskId = submitted.task_id as string;
  console.log(`[smoke] submitted task ${taskId} (status: ${submitted.status})`);

  const deadline = Date.now() + TIMEOUT_MS;
  let last = "";
  for (;;) {
    const task = await getJson(`/v1/tasks/${taskId}`);
    const status = String(task.status);
    if (status !== last) {
      console.log(`[smoke] task ${taskId} -> ${status}`);
      last = status;
    }
    if (TERMINAL.has(status)) {
      if (status !== "completed") {
        throw new Error(
          `task ${taskId} ended '${status}': ${JSON.stringify(task.error_details ?? {})}`
        );
      }
      const result = String(task.result ?? "");
      const subtasks = (task.subtasks ?? []) as Array<{ key: string; status: string; assistant_slug: string }>;
      console.log(`[smoke] result: ${result.slice(0, 200)}`);
      console.log(`[smoke] subtasks: ${subtasks.map((s) => `${s.key}=${s.status} (${s.assistant_slug})`).join(", ")}`);
      assert.ok(result.trim().length > 0, "completed task produced a non-empty result");
      assert.ok(subtasks.length >= 1, "at least one subtask ran");
      assert.ok(subtasks.every((s) => s.status === "completed"), "every subtask completed");
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`task ${taskId} still '${status}' after ${TIMEOUT_MS}ms`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
});
