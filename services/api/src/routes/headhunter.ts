/** Headhunter API - config, sources, jobs, runs, resume upload, CSV export. */
import express, { Router } from "express";
import { writeFile, unlink } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { UUID_REGEX } from "../lib/validation.js";
import { SOURCE_CATALOG } from "../lib/headhunter/sources.js";
import { runPipeline, isRunning } from "../lib/headhunter/pipeline.js";
import { syncHeadhunterSchedule } from "../lib/headhunter/schedule.js";
import { jobsToCsv } from "../lib/headhunter/csv.js";
import { tailorResume, writeCoverLetter, generateGapQuestions, tailorFullResume, HEADHUNTER_TAILOR_MODEL } from "../lib/headhunter/tailor.js";
import { HEADHUNTER_SCORE_MODEL } from "../lib/headhunter/scorer.js";
import * as store from "../lib/headhunter/store.js";
import * as experience from "../lib/headhunter/experience.js";
import { extractFile, resolveMime } from "../lib/files/extract.js";
import { getModelMetadata } from "../lib/router.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();
const VALID_STATUS = new Set(["new", "applied", "interview", "offer", "rejected", "skipped"]);

// ─── Config ──────────────────────────────────────────────────────────────────
router.get("/v1/headhunter/config", async (_req, res) => {
  try {
    res.json(await store.getConfig());
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.put("/v1/headhunter/config", async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (typeof b.resume_text === "string") patch.resume_text = b.resume_text.slice(0, 40000);
    if (typeof b.resume_name === "string") patch.resume_name = b.resume_name.slice(0, 200);
    if (Array.isArray(b.search_queries)) patch.search_queries = b.search_queries.map(String).filter(Boolean).slice(0, 30);
    if (Array.isArray(b.locations)) patch.locations = b.locations.map(String).filter(Boolean).slice(0, 30);
    if (Array.isArray(b.sources)) {
      const valid = new Set(SOURCE_CATALOG.map((s) => s.id));
      patch.sources = b.sources.map(String).filter((s) => valid.has(s));
    }
    if (typeof b.min_score === "number") patch.min_score = Math.max(0, Math.min(100, Math.round(b.min_score)));
    if (typeof b.us_only === "boolean") patch.us_only = b.us_only;
    if (typeof b.target_role === "string") patch.target_role = b.target_role.slice(0, 120);
    if (typeof b.remote_only === "boolean") patch.remote_only = b.remote_only;
    if (b.min_salary === null) patch.min_salary = null;
    else if (typeof b.min_salary === "number") patch.min_salary = Math.max(0, Math.round(b.min_salary));
    if (typeof b.notify_enabled === "boolean") patch.notify_enabled = b.notify_enabled;
    if (typeof b.notify_min_score === "number") patch.notify_min_score = Math.max(0, Math.min(100, Math.round(b.notify_min_score)));
    if (typeof b.auto_prepare_enabled === "boolean") patch.auto_prepare_enabled = b.auto_prepare_enabled;
    if (typeof b.auto_prepare_min_score === "number") patch.auto_prepare_min_score = Math.max(0, Math.min(100, Math.round(b.auto_prepare_min_score)));
    if (typeof b.auto_prepare_daily_cap === "number") patch.auto_prepare_daily_cap = Math.max(0, Math.min(50, Math.round(b.auto_prepare_daily_cap)));
    if (typeof b.schedule_cron === "string") patch.schedule_cron = b.schedule_cron.slice(0, 60);
    if (typeof b.schedule_enabled === "boolean") patch.schedule_enabled = b.schedule_enabled;
    // Model controls: null/"" or "auto" clears back to the built-in default.
    if (b.score_model === null || b.score_model === "" || b.score_model === "auto") patch.score_model = null;
    else if (typeof b.score_model === "string") patch.score_model = b.score_model.slice(0, 80);
    if (b.tailor_model === null || b.tailor_model === "" || b.tailor_model === "auto") patch.tailor_model = null;
    else if (typeof b.tailor_model === "string") patch.tailor_model = b.tailor_model.slice(0, 80);

    const cfg = await store.updateConfig(patch);
    // Reschedule if schedule-related fields changed.
    if ("schedule_cron" in patch || "schedule_enabled" in patch) {
      await syncHeadhunterSchedule().catch((e) => logEvent("warn", "headhunter", `reschedule failed: ${e}`));
    }
    res.json(cfg);
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Resume upload (drop-in PDF/DOCX/TXT -> extracted text) ──────────────────
// Raw-bytes upload (mirrors /v1/files/upload) so no multipart dep is needed.
// The extracted text becomes the resume every job is scored against.
router.post(
  "/v1/headhunter/resume",
  express.raw({ type: () => true, limit: "12mb" }),
  async (req, res) => {
    const buf = req.body as Buffer | undefined;
    if (!Buffer.isBuffer(buf) || buf.length === 0) { res.status(400).json({ error: "Empty upload" }); return; }
    const filename = String(req.headers["x-filename"] ?? "resume.pdf").slice(0, 200);
    const mime = resolveMime(String(req.headers["content-type"] ?? ""), filename);
    const tmp = join(tmpdir(), `hh-resume-${randomUUID()}`);
    try {
      await writeFile(tmp, buf);
      const result = await extractFile(tmp, mime);
      const text = (result.full_text ?? result.preview ?? "").trim();
      if (!text) {
        res.status(422).json({ error: "Couldn't read text from that file. Use a text-based PDF/DOCX/TXT, or paste the text instead." });
        return;
      }
      // Store the extracted text (for scoring) AND the original bytes (so the
      // resume can be viewed as its real document and edited later).
      await store.saveResumeFile(buf, mime, filename, text.slice(0, 40000));
      const cfg = await store.getConfig();
      logEvent("info", "headhunter", `resume uploaded (${filename}, ${text.length} chars, ${buf.length} bytes)`);
      res.json({ ok: true, chars: text.length, resume_name: cfg.resume_name, resume_text: cfg.resume_text, has_resume_file: cfg.has_resume_file });
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      await unlink(tmp).catch(() => {});
    }
  },
);

// ─── Resume viewing: raw file (PDF iframe / download) + rendered view ─────────
// GET /v1/headhunter/resume/file - the original bytes, inline. Same-origin +
// httpOnly cookie auth means an <iframe> can load it directly (CSP frame-src
// 'self'), which is how PDFs render in the browser's built-in viewer.
router.get("/v1/headhunter/resume/file", async (_req, res) => {
  try {
    const f = await store.getResumeFile();
    if (!f) { res.status(404).json({ error: "No resume file uploaded" }); return; }
    res.setHeader("Content-Type", f.mime);
    res.setHeader("Content-Disposition", `inline; filename="${f.name.replace(/[^\w.\- ]/g, "_")}"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(f.file);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /v1/headhunter/resume/view - how to render the resume inline.
//   pdf  → the frontend embeds /resume/file in an iframe (built-in viewer)
//   docx → server-side mammoth converts to HTML shown as a Word-like document
//   text → the stored resume text
router.get("/v1/headhunter/resume/view", async (_req, res) => {
  try {
    const cfg = await store.getConfig();
    const f = await store.getResumeFile();
    const mime = f?.mime ?? cfg.resume_mime ?? "";
    const name = cfg.resume_name || "resume";

    if (f && (mime.includes("pdf") || name.toLowerCase().endsWith(".pdf"))) {
      res.json({ kind: "pdf", name, mime });
      return;
    }
    if (f && (mime.includes("word") || mime.includes("officedocument") || /\.docx?$/i.test(name))) {
      const tmp = join(tmpdir(), `hh-view-${randomUUID()}.docx`);
      try {
        await writeFile(tmp, f.file);
        const mammoth = (await import("mammoth")) as unknown as {
          convertToHtml: (input: { path: string }) => Promise<{ value: string; messages: unknown[] }>;
        };
        const out = await mammoth.convertToHtml({ path: tmp });
        res.json({ kind: "docx", name, mime, html: out.value ?? "" });
      } finally {
        await unlink(tmp).catch(() => {});
      }
      return;
    }
    // Pasted text, a .txt upload, or nothing uploaded yet.
    res.json({ kind: cfg.resume_text.trim() ? "text" : "none", name, mime, text: cfg.resume_text });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Model transparency: which AI does what in Headhunter ────────────────────
router.get("/v1/headhunter/models", async (_req, res) => {
  try {
    const uses = [
      { task: "Scoring jobs against your resume", model: HEADHUNTER_SCORE_MODEL, why: "Runs on every job each scrape - a cheap, fast model keeps cost down." },
      { task: "Tailoring resume highlights", model: HEADHUNTER_TAILOR_MODEL, why: "Reframes your real experience per job; needs a stronger model to stay accurate." },
      { task: "Asking about experience gaps", model: HEADHUNTER_TAILOR_MODEL, why: "Finds which of a job's requirements we can't confirm from your resume, and asks you." },
      { task: "Tailoring your full resume", model: HEADHUNTER_TAILOR_MODEL, why: "Rewrites the whole resume for a job using only your confirmed experience - never fabricates." },
      { task: "Writing a cover letter (only when you ask)", model: HEADHUNTER_TAILOR_MODEL, why: "The most expensive step, so it never runs automatically." },
    ];
    const resolved = await Promise.all(uses.map(async (u) => {
      const meta = await getModelMetadata(u.model).catch(() => null);
      return { ...u, provider: meta?.provider ?? null, resolved_model: meta ? u.model : u.model };
    }));
    res.json({ models: resolved });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Sources catalog (transparency: what it scrapes) ─────────────────────────
router.get("/v1/headhunter/sources", (_req, res) => {
  res.json({ sources: SOURCE_CATALOG });
});

// ─── Jobs ────────────────────────────────────────────────────────────────────
router.get("/v1/headhunter/jobs", async (req, res) => {
  try {
    const jobs = await store.listJobs({
      minScore: req.query.min_score != null ? parseInt(String(req.query.min_score), 10) : undefined,
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      source: typeof req.query.source === "string" ? req.query.source : undefined,
      limit: req.query.limit != null ? parseInt(String(req.query.limit), 10) : undefined,
      includeFiltered: req.query.include_filtered === "true",
    });
    const stats = await store.stats();
    res.json({ jobs, stats });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.patch("/v1/headhunter/jobs/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const body = (req.body ?? {}) as { status?: unknown; favorite?: unknown; notes?: unknown };
  const hasStatus = body.status !== undefined;
  const hasFavorite = body.favorite !== undefined;
  const hasNotes = body.notes !== undefined;
  if (!hasStatus && !hasFavorite && !hasNotes) { res.status(400).json({ error: "nothing to update" }); return; }
  if (hasStatus && !VALID_STATUS.has(String(body.status))) { res.status(400).json({ error: "invalid status" }); return; }
  if (hasFavorite && typeof body.favorite !== "boolean") { res.status(400).json({ error: "favorite must be boolean" }); return; }
  if (hasNotes && typeof body.notes !== "string") { res.status(400).json({ error: "notes must be a string" }); return; }
  try {
    if (hasStatus) await store.updateStatus(id, String(body.status));
    if (hasFavorite || hasNotes) {
      await store.updateJobMeta(id, {
        favorite: hasFavorite ? (body.favorite as boolean) : undefined,
        notes: hasNotes ? (body.notes as string) : undefined,
      });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Single job (full, incl. any tailored docs) ─────────────────────────────
router.get("/v1/headhunter/jobs/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const job = await store.getJob(id);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    res.json({ job });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Tailor resume highlights for one job (no cover letter - cheap) ─────────
router.post("/v1/headhunter/jobs/:id/tailor", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const [job, cfg] = await Promise.all([store.getJob(id), store.getConfig()]);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    if (!cfg.resume_text.trim()) { res.status(400).json({ error: "Set your resume first." }); return; }
    const tailored_resume = await tailorResume(job, cfg.resume_text, cfg.target_role, cfg.tailor_model ?? undefined);
    await store.saveTailoredResume(id, tailored_resume);
    res.json({ tailored_resume });
  } catch (e) {
    logEvent("warn", "headhunter", `tailor failed: ${e instanceof Error ? e.message : String(e)}`);
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Cover letter for one job - ONLY on explicit request (token-expensive) ───
router.post("/v1/headhunter/jobs/:id/cover-letter", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const [job, cfg] = await Promise.all([store.getJob(id), store.getConfig()]);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    if (!cfg.resume_text.trim()) { res.status(400).json({ error: "Set your resume first." }); return; }
    const cover_letter = await writeCoverLetter(job, cfg.resume_text, cfg.target_role, cfg.tailor_model ?? undefined);
    await store.saveCoverLetter(id, cover_letter);
    res.json({ cover_letter });
  } catch (e) {
    logEvent("warn", "headhunter", `cover letter failed: ${e instanceof Error ? e.message : String(e)}`);
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Experience memory: what the candidate actually has experience with ─────
router.get("/v1/headhunter/experience", async (_req, res) => {
  try {
    res.json({ experience: await experience.listExperience() });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Auto-discovered experience questions: skills the scorer found missing across
// your scored job matches, ranked by how many listings want them, minus what
// you've already answered. The UI shows these as one-tap Yes/Some/No prompts so
// the experience profile fills itself in instead of being typed by hand.
router.get("/v1/headhunter/experience/suggestions", async (_req, res) => {
  try {
    const [rows, facts] = await Promise.all([store.scoredJobSkills(300), experience.listExperience()]);
    const known = experience.knownTopics(facts);
    const freq = new Map<string, { label: string; count: number; example: string }>();
    for (const j of rows) {
      const seen = new Set<string>(); // one job counts a skill once
      for (const raw of j.missing_skills || []) {
        const label = String(raw).trim();
        if (label.length < 2 || label.length > 60) continue;
        const key = label.toLowerCase();
        if (known.has(key) || seen.has(key)) continue;
        seen.add(key);
        const cur = freq.get(key) ?? { label, count: 0, example: "" };
        cur.count++;
        if (!cur.example && j.title) cur.example = `${j.title}${j.company ? ` @ ${j.company}` : ""}`;
        freq.set(key, cur);
      }
    }
    const suggestions = [...freq.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 24)
      .map((v) => ({ topic: v.label, count: v.count, example: v.example }));
    res.json({ suggestions });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// POST accepts a single fact or { facts: [...] } for batch answers.
router.post("/v1/headhunter/experience", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const items = Array.isArray(body.facts) ? body.facts : [body];
    const saved = [];
    for (const it of items as Array<Record<string, unknown>>) {
      if (!it || typeof it.topic !== "string" || !it.topic.trim()) continue;
      saved.push(await experience.upsertExperience({
        topic: it.topic as string,
        label: typeof it.label === "string" ? it.label : undefined,
        has_experience: it.has_experience as experience.HasExperience | undefined,
        years: it.years == null ? null : Number(it.years),
        detail: typeof it.detail === "string" ? it.detail : null,
        source: typeof it.source === "string" ? it.source : "asked",
      }));
    }
    if (saved.length === 0) { res.status(400).json({ error: "No valid facts (each needs a topic)" }); return; }
    res.json({ saved });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.delete("/v1/headhunter/experience/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const ok = await experience.deleteExperience(id);
    if (!ok) { res.status(404).json({ error: "not found" }); return; }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Gap questions: what to ask before tailoring this job's resume ──────────
router.post("/v1/headhunter/jobs/:id/questions", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const [job, cfg, facts] = await Promise.all([store.getJob(id), store.getConfig(), experience.listExperience()]);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    if (!cfg.resume_text.trim()) { res.status(400).json({ error: "Set your resume first." }); return; }
    const questions = await generateGapQuestions(job, cfg.resume_text, facts);
    res.json({ questions });
  } catch (e) {
    logEvent("warn", "headhunter", `questions failed: ${e instanceof Error ? e.message : String(e)}`);
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Full tailored resume, grounded in the experience memory ────────────────
router.post("/v1/headhunter/jobs/:id/tailor-full", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const [job, cfg, facts] = await Promise.all([store.getJob(id), store.getConfig(), experience.listExperience()]);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    if (!cfg.resume_text.trim()) { res.status(400).json({ error: "Set your resume first." }); return; }
    const tailored_full_resume = await tailorFullResume(job, cfg.resume_text, cfg.target_role, facts);
    await store.saveFullResume(id, tailored_full_resume);
    res.json({ tailored_full_resume });
  } catch (e) {
    logEvent("warn", "headhunter", `tailor-full failed: ${e instanceof Error ? e.message : String(e)}`);
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// PUT - save the user's hand-edited version of the tailored resume.
router.put("/v1/headhunter/jobs/:id/tailored-resume", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "invalid id" }); return; }
  const text = (req.body as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string") { res.status(400).json({ error: "text is required" }); return; }
  try {
    const job = await store.getJob(id);
    if (!job) { res.status(404).json({ error: "not found" }); return; }
    await store.saveFullResume(id, text.slice(0, 40000));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── Run (fire-and-forget; UI polls /runs + /jobs) ──────────────────────────
router.post("/v1/headhunter/run", async (_req, res) => {
  try {
    if (isRunning() || (await store.hasRunningRun())) {
      res.status(409).json({ error: "A run is already in progress", running: true });
      return;
    }
    // Kick off in-process; the run persists its own row so the UI can poll.
    void runPipeline("manual").catch((e) => logEvent("error", "headhunter", `manual run failed: ${e}`));
    res.status(202).json({ started: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.get("/v1/headhunter/runs", async (_req, res) => {
  try {
    res.json({ runs: await store.listRuns(20), running: isRunning() || (await store.hasRunningRun()) });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ─── CSV export (in-app, no Google) ──────────────────────────────────────────
router.get("/v1/headhunter/export.csv", async (req, res) => {
  try {
    const jobs = await store.listJobs({
      minScore: req.query.min_score != null ? parseInt(String(req.query.min_score), 10) : undefined,
      status: typeof req.query.status === "string" ? req.query.status : undefined,
      limit: 500,
    });
    const csv = jobsToCsv(jobs);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="headhunter-jobs-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
