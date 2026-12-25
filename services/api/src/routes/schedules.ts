import { Router } from "express";
import cronParser from "cron-parser";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";

const { parseExpression } = cronParser;
import {
  syncSchedule,
  removeRepeatable,
  runScheduledTask,
  validateCron,
  type Schedule,
} from "../lib/schedules.js";
import { UUID_REGEX } from "../lib/validation.js";
import { listSystemJobs, listSystemJobCrons, runSystemJobNow, rearmSystemJob, getSystemJobLogs } from "../lib/system-schedules.js";

const router = Router();

// v1.5.0 - System-managed background jobs (codebase-owned, not in
// the user `schedules` table). Surfaced under the Schedules page so
// the operator can see when each one is due to run, force a manual
// run, or re-arm a job whose delayed entry was lost.
router.get("/v1/schedules/system", async (_req, res) => {
  try {
    const jobs = await listSystemJobs();
    res.json({ jobs });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/schedules/system/:jobId/run-now", async (req, res) => {
  const { jobId } = req.params;
  try {
    const result = await runSystemJobNow(jobId);
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.startsWith("Unknown system job") ? 404 : 500).json({ error: msg });
  }
});

router.get("/v1/schedules/system/:jobId/logs", async (req, res) => {
  const { jobId } = req.params;
  const limit = parseInt((req.query.limit as string) ?? "20", 10) || 20;
  try {
    const entries = await getSystemJobLogs(jobId, limit);
    res.json({ entries });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.startsWith("Unknown system job") ? 404 : 500).json({ error: msg });
  }
});

router.post("/v1/schedules/system/:jobId/rearm", async (req, res) => {
  const { jobId } = req.params;
  try {
    const result = await rearmSystemJob(jobId);
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(msg.startsWith("Unknown system job") ? 404 : 500).json({ error: msg });
  }
});


interface ScheduleInput {
  name?: string;
  description?: string | null;
  cron?: string;
  timezone?: string | null;
  prompt?: string;
  widget_id?: string | null;
  assistant_id?: string | null;
  project_id?: string | null;
  enabled?: boolean;
}

function validateScheduleInput(body: ScheduleInput, isUpdate: boolean): string | null {
  if (!isUpdate || body.name !== undefined) {
    if (typeof body.name !== "string" || body.name.length < 1 || body.name.length > 100) {
      return "name is required (1-100 chars)";
    }
  }
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== "string" || body.description.length > 500) {
      return "description must be 0-500 chars";
    }
  }
  if (!isUpdate || body.cron !== undefined) {
    if (typeof body.cron !== "string" || body.cron.length === 0) {
      return "cron is required";
    }
  }
  // Target: a create needs exactly one of prompt / widget_id (workflow
  // schedules are created via workflow trigger nodes, not this route).
  if (!isUpdate) {
    const hasPrompt = typeof body.prompt === "string" && body.prompt.length > 0;
    const hasWidget = typeof body.widget_id === "string" && body.widget_id.length > 0;
    if (hasPrompt === hasWidget) {
      return "provide exactly one of prompt or widget_id";
    }
    if (hasPrompt && (body.prompt as string).length > 10000) {
      return "prompt must be 1-10000 chars";
    }
  } else if (body.prompt !== undefined) {
    if (typeof body.prompt !== "string" || body.prompt.length < 1 || body.prompt.length > 10000) {
      return "prompt must be 1-10000 chars";
    }
  }
  if (body.timezone !== undefined && body.timezone !== null) {
    if (typeof body.timezone !== "string") return "timezone must be a string";
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    return "enabled must be boolean";
  }
  return null;
}

// POST /v1/schedules/generate-from-prompt
//
// Takes a natural-language description of a desired schedule and
// returns a draft FormState the dashboard can drop into the create
// modal. The LLM only PROPOSES - the user reviews/edits before any
// row is inserted. Honors a per-call `model` override (validated
// against model_registry - same pattern as /v1/drawings/generate).
// "auto" or unset → claude-haiku.
//
// Output contract is JSON-only:
//   {
//     "name":        "<short-title>",
//     "description": "<one-line>",
//     "cron":        "<5-field POSIX cron>",
//     "timezone":    "America/Los_Angeles" | "<IANA TZ>",
//     "prompt":      "<the full prompt the schedule will fire each time>"
//   }
router.post("/v1/schedules/generate-from-prompt", async (req, res) => {
  const { description, model, default_timezone } = req.body as {
    description?: string;
    model?: string;
    default_timezone?: string;
  };
  if (!description || typeof description !== "string" || description.trim().length === 0) {
    res.status(400).json({ error: "description is required" });
    return;
  }
  if (description.length > 2000) {
    res.status(400).json({ error: "description too long (max 2000 chars)" });
    return;
  }

  const tzDefault = (typeof default_timezone === "string" && default_timezone.length > 0)
    ? default_timezone
    : "America/Los_Angeles";

  // Centralized health-aware guard (lib/model-validation). Rejects
  // unknown / disabled / failed-health models before the LLM call.
  // "auto" and unset fall back to claude-haiku.
  const SCHEDULE_DEFAULT_MODEL = "claude-haiku";
  let generatorModel = SCHEDULE_DEFAULT_MODEL;
  if (model && typeof model === "string" && model !== "auto" && model !== SCHEDULE_DEFAULT_MODEL) {
    const { validateModelForExecution } = await import("../lib/model-validation.js");
    const v = await validateModelForExecution(model);
    if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
    generatorModel = model;
  }

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    const today = new Date().toISOString().slice(0, 10);

    const system = `You design SandCastles scheduled tasks from natural-language descriptions.

Return ONLY a single JSON object with EXACTLY these fields:
  - "name":        a 1-60 character title (no quotes, no trailing period)
  - "description": a single sentence (≤200 chars) explaining what the
                   schedule does. Empty string if redundant with name.
  - "cron":        a valid 5-field POSIX cron expression
                   (minute hour day-of-month month day-of-week).
                   Use ranges/lists/steps as needed (e.g. "0 9 * * 1-5"
                   for weekdays at 9am, "*/30 * * * *" every 30 min).
                   NEVER use 6-field "second"-precision cron.
  - "timezone":    an IANA timezone string. Default: "${tzDefault}".
                   If the user named a city or "PT/ET/UTC" etc., map
                   to the correct IANA zone.
  - "prompt":      the full prompt the schedule will send each time it
                   fires, written in second person addressing the
                   assistant (e.g. "Summarize today's calendar...").
                   Should be self-contained - the schedule has no
                   conversation history to lean on.

Rules:
  - Output ONLY the JSON object. No markdown fences, no preamble.
  - When the user says "every morning" without a time, use 8am.
  - When the user says "weekdays", use 1-5 in the day-of-week field.
  - When the user says "weekly" without a day, use Monday.
  - When the user says "monthly" without a day, use the 1st.
  - If the request is ambiguous, pick reasonable defaults and let
    the user edit in the dashboard. Never refuse - always emit JSON.
  - Today's date for context: ${today}.

Examples:
  Input:  "Summarize my calendar every weekday morning"
  Output: {"name":"Daily Calendar Summary","description":"Summarize today's calendar each weekday morning.","cron":"0 8 * * 1-5","timezone":"${tzDefault}","prompt":"Summarize today's calendar events with times, attendees, and a one-line agenda for each. Flag any conflicts."}

  Input:  "Email me a weekly report on Fridays at 5pm"
  Output: {"name":"Weekly Report","description":"Generate a weekly summary email every Friday at 5pm.","cron":"0 17 * * 5","timezone":"${tzDefault}","prompt":"Compile a weekly report covering completed tasks, key conversations, and notable spend. Format as a clean email with sections."}`;

    const response = await chatCompletion(
      [
        { role: "system", content: system },
        { role: "user", content: description.trim() },
      ],
      generatorModel,
      { costContext: "schedule-generate", maxTokens: 800, temperature: 0.3 }
    );

    let parsed: Record<string, unknown>;
    const raw = response.content.trim();
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Strip markdown fences the model might still emit, then retry.
      const cleaned = raw.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        const match = raw.match(/\{[\s\S]*"cron"[\s\S]*\}/);
        if (match) {
          try { parsed = JSON.parse(match[0]); }
          catch { res.status(502).json({ error: "Generator did not return valid JSON", raw }); return; }
        } else {
          res.status(502).json({ error: "Generator did not return valid JSON", raw });
          return;
        }
      }
    }

    // Validate the generated cron against the same parser the live
    // route uses. If invalid, surface the error so the dashboard can
    // still drop the partial draft into the form for the user to fix.
    let cronValid = true;
    let cronError: string | null = null;
    if (typeof parsed.cron !== "string" || parsed.cron.length === 0) {
      cronValid = false;
      cronError = "no cron field returned";
    } else {
      const tz = typeof parsed.timezone === "string" ? parsed.timezone : tzDefault;
      const err = validateCron(parsed.cron, tz);
      if (err) { cronValid = false; cronError = err; }
    }

    res.json({
      draft: {
        name: typeof parsed.name === "string" ? parsed.name : "",
        description: typeof parsed.description === "string" ? parsed.description : "",
        cron: typeof parsed.cron === "string" ? parsed.cron : "",
        timezone: typeof parsed.timezone === "string" ? parsed.timezone : tzDefault,
        prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      },
      cron_valid: cronValid,
      cron_error: cronError,
      model_used: response.model,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/schedules - list, optional ?enabled=true|false filter
router.get("/v1/schedules", async (req, res) => {
  try {
    const enabled = req.query.enabled;
    let where = "";
    if (enabled === "true") where = "WHERE s.enabled = true";
    else if (enabled === "false") where = "WHERE s.enabled = false";
    // Widget-backed schedules mirror the widget's *current* name, so a rename
    // on the Widgets page stays consistent here instead of showing a stale
    // snapshot taken when the schedule was created.
    const result = await query<Schedule & { source_name: string | null }>(
      `SELECT s.*, wg.name AS source_name
         FROM schedules s
         LEFT JOIN widgets wg ON wg.id = s.widget_id
         ${where}
         ORDER BY COALESCE(wg.name, s.name)`
    );
    const schedules = result.rows.map(({ source_name, ...row }) => ({
      ...row,
      name: source_name ?? row.name,
    }));
    res.json({ schedules });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/schedules/preview-cron - return next 5 occurrences for a cron+tz
// (Registered before /v1/schedules/:id so it can't be shadowed by the wildcard.)
router.post("/v1/schedules/preview-cron", async (req, res) => {
  try {
    const { cron, timezone } = req.body as { cron?: string; timezone?: string };
    if (!cron || typeof cron !== "string") {
      res.status(400).json({ error: "cron is required" });
      return;
    }
    const tz = timezone || "America/Los_Angeles";
    try {
      const it = parseExpression(cron, { tz });
      const next: string[] = [];
      for (let i = 0; i < 5; i++) {
        next.push(it.next().toString());
      }
      res.json({ next });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "invalid cron" });
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/schedules/calendar?from=<ISO>&to=<ISO> - expand every enabled user
// schedule + codebase-owned system job into individual run occurrences within
// the window, so the dashboard can render a calendar. Occurrences are computed
// with the same cron engine + per-schedule timezone the executor uses.
// Registered before /v1/schedules/:id so the literal path isn't swallowed by
// the UUID wildcard.
router.get("/v1/schedules/calendar", async (req, res) => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const PER_SOURCE_CAP = 500; // guards against a `* * * * *` blowing up the range
  const TOTAL_CAP = 4000;
  const MAX_WINDOW_MS = 92 * DAY_MS; // ~3 months

  try {
    const now = Date.now();
    const fromParam = typeof req.query.from === "string" ? Date.parse(req.query.from) : NaN;
    const toParam = typeof req.query.to === "string" ? Date.parse(req.query.to) : NaN;
    const from = new Date(Number.isNaN(fromParam) ? now : fromParam);
    let to = new Date(Number.isNaN(toParam) ? from.getTime() + 42 * DAY_MS : toParam);
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) to = new Date(from.getTime() + MAX_WINDOW_MS);
    if (to.getTime() <= from.getTime()) {
      res.json({ from: from.toISOString(), to: to.toISOString(), occurrences: [], truncated: false });
      return;
    }

    interface Occurrence {
      source_id: string;
      kind: "user" | "system";
      name: string;
      at: string;
      timezone: string;
      cron: string;
      category: string | null;
    }
    const occurrences: Occurrence[] = [];
    let truncated = false;

    const expand = (opts: { source_id: string; kind: "user" | "system"; name: string; cron: string; tz: string; category: string | null }) => {
      if (occurrences.length >= TOTAL_CAP) { truncated = true; return; }
      let interval: ReturnType<typeof parseExpression>;
      try {
        interval = parseExpression(opts.cron, { currentDate: from, endDate: to, tz: opts.tz });
      } catch {
        return; // skip an invalid cron rather than failing the whole calendar
      }
      let count = 0;
      while (interval.hasNext()) {
        if (occurrences.length >= TOTAL_CAP || count >= PER_SOURCE_CAP) { truncated = true; break; }
        // Without the `iterator` option, next() yields a CronDate (has toDate());
        // the lib's union return type still includes IteratorResult, so narrow it.
        let at: string;
        try { at = (interval.next() as { toDate(): Date }).toDate().toISOString(); } catch { break; }
        occurrences.push({
          source_id: opts.source_id,
          kind: opts.kind,
          name: opts.name,
          at,
          timezone: opts.tz,
          cron: opts.cron,
          category: opts.category,
        });
        count++;
      }
    };

    // Enabled user schedules - a calendar shows only what will actually fire.
    // Widget-backed rows use the widget's current name (see GET /v1/schedules).
    const userRows = (await query<{ id: string; name: string; cron: string; timezone: string }>(
      `SELECT s.id, COALESCE(wg.name, s.name) AS name, s.cron, s.timezone
         FROM schedules s
         LEFT JOIN widgets wg ON wg.id = s.widget_id
         WHERE s.enabled = true`,
    )).rows;
    for (const s of userRows) {
      expand({ source_id: s.id, kind: "user", name: s.name, cron: s.cron, tz: s.timezone || "America/Los_Angeles", category: null });
    }

    // Codebase-owned system jobs. Uses the lightweight cron-only lister so the
    // calendar doesn't pay for BullMQ/DB round-trips (best-effort - any failure
    // must not blank out the user's occurrences).
    try {
      const jobs = await listSystemJobCrons();
      for (const j of jobs) {
        expand({ source_id: j.jobId, kind: "system", name: j.name, cron: j.cron, tz: "America/Los_Angeles", category: j.category });
      }
    } catch {
      /* ignore system-job failures for the calendar */
    }

    occurrences.sort((a, b) => a.at.localeCompare(b.at));
    res.json({ from: from.toISOString(), to: to.toISOString(), occurrences, truncated });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/schedules/:id - detail with recent runs
router.get("/v1/schedules/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const scheduleResult = await query<Schedule>(
      "SELECT * FROM schedules WHERE id = $1",
      [req.params.id]
    );
    if (scheduleResult.rows.length === 0) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }

    const recentRuns = await query<{
      id: string; status: string; created_at: Date; completed_at: Date | null; error_details: unknown | null;
    }>(
      `SELECT id, status, created_at, completed_at, error_details
       FROM tasks
       WHERE schedule_id = $1
       ORDER BY created_at DESC
       LIMIT 10`,
      [req.params.id]
    );

    res.json({
      schedule: scheduleResult.rows[0],
      recent_runs: recentRuns.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/schedules - create
router.post("/v1/schedules", async (req, res) => {
  try {
    const body = req.body as ScheduleInput;
    const validationError = validateScheduleInput(body, false);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    const tz = body.timezone || "America/Los_Angeles";
    const cronErr = validateCron(body.cron!, tz);
    if (cronErr) {
      res.status(400).json({ error: `Invalid cron: ${cronErr}` });
      return;
    }

    if (body.assistant_id) {
      const a = await query("SELECT 1 FROM assistants WHERE id = $1 AND enabled = true", [body.assistant_id]);
      if (a.rows.length === 0) {
        res.status(400).json({ error: "assistant_id not found or disabled" });
        return;
      }
    }
    if (body.project_id) {
      const p = await query("SELECT 1 FROM projects WHERE id = $1", [body.project_id]);
      if (p.rows.length === 0) {
        res.status(400).json({ error: "project_id not found" });
        return;
      }
    }

    let schedule: Schedule;
    if (body.widget_id) {
      // Widget target: no per-schedule conversation; prompt stays NULL.
      const w = await query("SELECT 1 FROM widgets WHERE id = $1", [body.widget_id]);
      if (w.rows.length === 0) {
        res.status(400).json({ error: "widget_id not found" });
        return;
      }
      const insert = await query<Schedule>(
        `INSERT INTO schedules (name, description, cron, timezone, widget_id, project_id, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [body.name, body.description ?? null, body.cron, tz, body.widget_id, body.project_id ?? null, body.enabled ?? true]
      );
      schedule = insert.rows[0];
    } else {
      // Prompt target: create the per-schedule conversation.
      const conv = await query<{ id: string }>(
        "INSERT INTO conversations (title) VALUES ($1) RETURNING id",
        [`Schedule: ${body.name}`]
      );
      const conversationId = conv.rows[0].id;
      const insert = await query<Schedule>(
        `INSERT INTO schedules (name, description, cron, timezone, prompt, assistant_id, project_id, conversation_id, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [
          body.name,
          body.description ?? null,
          body.cron,
          tz,
          body.prompt,
          body.assistant_id ?? null,
          body.project_id ?? null,
          conversationId,
          body.enabled ?? true,
        ]
      );
      schedule = insert.rows[0];
    }

    await syncSchedule(schedule.id);

    // Re-fetch to return the updated next_run_at
    const refetch = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [schedule.id]);
    res.status(201).json(refetch.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/schedules/:id - partial update
router.put("/v1/schedules/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const existing = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [req.params.id]);
    if (existing.rows.length === 0) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }

    // Strip system-managed fields from the body
    const body = req.body as ScheduleInput & Record<string, unknown>;
    delete body.id;
    delete body.created_at;
    delete body.updated_at;
    delete body.last_run_at;
    delete body.next_run_at;
    delete body.run_count;
    delete body.conversation_id;

    const validationError = validateScheduleInput(body, true);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    // Re-validate cron if changed
    if (body.cron !== undefined) {
      const tz = body.timezone || existing.rows[0].timezone;
      const cronErr = validateCron(body.cron, tz);
      if (cronErr) {
        res.status(400).json({ error: `Invalid cron: ${cronErr}` });
        return;
      }
    }

    if (body.assistant_id !== undefined && body.assistant_id !== null) {
      const a = await query("SELECT 1 FROM assistants WHERE id = $1 AND enabled = true", [body.assistant_id]);
      if (a.rows.length === 0) {
        res.status(400).json({ error: "assistant_id not found or disabled" });
        return;
      }
    }
    if (body.project_id !== undefined && body.project_id !== null) {
      const p = await query("SELECT 1 FROM projects WHERE id = $1", [body.project_id]);
      if (p.rows.length === 0) {
        res.status(400).json({ error: "project_id not found" });
        return;
      }
    }

    // Build dynamic UPDATE
    const editableFields: Array<keyof ScheduleInput> = [
      "name", "description", "cron", "timezone", "prompt", "assistant_id", "project_id", "enabled",
    ];
    const updates: string[] = [];
    const params: unknown[] = [];
    let idx = 1;
    for (const field of editableFields) {
      if (body[field] !== undefined) {
        updates.push(`${field} = $${idx++}`);
        params.push(body[field]);
      }
    }

    if (updates.length === 0) {
      res.json(existing.rows[0]);
      return;
    }

    updates.push("updated_at = NOW()");
    params.push(req.params.id);

    const updateResult = await query<Schedule>(
      `UPDATE schedules SET ${updates.join(", ")} WHERE id = $${idx} RETURNING *`,
      params
    );

    await syncSchedule(req.params.id);

    // Re-fetch to get updated next_run_at
    const refetch = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [req.params.id]);
    res.json(refetch.rows[0] ?? updateResult.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/schedules/:id - hard delete (task history preserved via FK SET NULL)
router.delete("/v1/schedules/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const existing = await query<{ id: string; conversation_id: string | null }>(
      "SELECT id, conversation_id FROM schedules WHERE id = $1",
      [req.params.id]
    );
    if (existing.rows.length === 0) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }
    const conversationId = existing.rows[0].conversation_id;

    // Remove the BullMQ repeatable first
    await removeRepeatable(req.params.id);

    // Delete the schedule (tasks.schedule_id ON DELETE SET NULL preserves task history)
    await query("DELETE FROM schedules WHERE id = $1", [req.params.id]);

    // Clean up the per-schedule conversation thread (messages CASCADE on conversations).
    // Best-effort: don't fail the whole delete if cleanup hits an unexpected error.
    if (conversationId) {
      try {
        await query("DELETE FROM conversations WHERE id = $1", [conversationId]);
      } catch (cleanupErr) {
        // Log only - the schedule itself is gone, which is what matters
        logEvent("error", "scheduler", `Schedule conversation cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`, {
          metadata: { schedule_id: req.params.id, conversation_id: conversationId },
        });
      }
    }

    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/schedules/:id/enable
router.post("/v1/schedules/:id/enable", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const result = await query<Schedule>(
      "UPDATE schedules SET enabled = true, updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }
    await syncSchedule(req.params.id);
    const refetch = await query<Schedule>("SELECT * FROM schedules WHERE id = $1", [req.params.id]);
    res.json(refetch.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/schedules/:id/disable
router.post("/v1/schedules/:id/disable", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const result = await query<Schedule>(
      "UPDATE schedules SET enabled = false, updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Schedule not found" });
      return;
    }
    await syncSchedule(req.params.id);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/schedules/:id/run-now - fire immediately, returns the new task_id
router.post("/v1/schedules/:id/run-now", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid schedule ID" });
    return;
  }

  try {
    const taskId = await runScheduledTask(req.params.id, true);
    res.json({ ok: true, task_id: taskId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "Schedule not found") {
      res.status(404).json({ error: msg });
      return;
    }
    if (msg === "Schedule disabled") {
      res.status(400).json({ error: msg });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

export default router;
